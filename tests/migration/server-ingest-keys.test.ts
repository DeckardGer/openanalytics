import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  CRAWLER_RANGE_SOURCE_KEYS,
  CRAWLER_RANGE_SOURCES,
  crawlerByKey,
  createCrawlerVerifier,
  type CrawlerEntry,
} from '@openanalytics/domain'
import {
  applyDepartureToApiKeys,
  createApiKey,
  createDatabase,
  createPool,
  createSiteWithOwner,
  hasLiveServerIngestKey,
  listApiKeys,
  listCrawlerRanges,
  newId,
  resolveIngestConfig,
  resolveReadApiKey,
  resolveServerIngestConfig,
  resolveTrackingKey,
  revokeApiKey,
  type Database,
} from '@openanalytics/postgres'
import { createRecordingMetrics, type Metrics } from '@openanalytics/observability'
import { createCapturedLogger } from '@openanalytics/testkit'
import { Client, type Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createCrawlerRangeStore,
  createServerIngestConfigStore,
} from '../../apps/collector/src/index.ts'
import { refreshCrawlerRangesOnce } from '../../apps/worker/src/crawlers/range-refresh.ts'
import { transferSiteOwnership } from '../../packages/postgres/src/repositories/site-ownership.ts'
import { applyPostgresStreams } from '../support/postgres-streams.ts'

/**
 * Postgres migration 0054: the `server_ingest` key type and the published
 * crawler ranges, against a real database.
 *
 * The key half is about separation: three key types, three resolvers, and no
 * resolver that answers for a type that is not its own. The range half runs
 * the worker's refresh against the recorded vendor files, then reads the
 * result back through the collector's store, so the whole road from "a vendor
 * published this" to "this hit is verified" is one test.
 */

const CONNECTION_STRING = process.env['TEST_POSTGRES_URL']
const describeIfPostgres = CONNECTION_STRING ? describe : describe.skip

const FIXTURES = fileURLToPath(new URL('../support/fixtures/crawler-ranges/', import.meta.url))

/** Recorded files by the URL the worker fetches them from. */
const RECORDED: Readonly<Record<string, string>> = {
  [CRAWLER_RANGE_SOURCES['openai-gptbot'].url]: 'openai-gptbot',
  [CRAWLER_RANGE_SOURCES['openai-searchbot'].url]: 'openai-searchbot',
  [CRAWLER_RANGE_SOURCES.anthropic.url]: 'anthropic',
  [CRAWLER_RANGE_SOURCES['perplexity-user'].url]: 'perplexity-user',
  [CRAWLER_RANGE_SOURCES['google-user-triggered-agents'].url]: 'google-agents',
  [CRAWLER_RANGE_SOURCES['mistralai-user'].url]: 'mistral-user',
  [CRAWLER_RANGE_SOURCES.ccbot.url]: 'ccbot',
  [CRAWLER_RANGE_SOURCES.amazonbot.url]: 'amazonbot',
  [CRAWLER_RANGE_SOURCES.applebot.url]: 'applebot',
}

function entry(key: string): CrawlerEntry {
  const found = crawlerByKey(key)
  if (found === null) throw new Error(`no crawler ${key}`)
  return found
}

describeIfPostgres('server ingest keys and crawler ranges (migration 0054)', () => {
  const connectionString = CONNECTION_STRING as string
  const schemaName = `srvingest_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let pool: Pool
  let db: Database
  let siteId: string
  let userId: string

  beforeAll(async () => {
    const admin = new Client({ connectionString })
    await admin.connect()
    try {
      await admin.query(`CREATE SCHEMA ${schemaName}`)
    } finally {
      await admin.end()
    }
    const url = new URL(connectionString)
    url.searchParams.set('options', `-c search_path=${schemaName}`)
    const scoped = url.toString()

    const { logger } = createCapturedLogger()
    await applyPostgresStreams({ connectionString: scoped, logger })

    pool = createPool(scoped)
    db = createDatabase(pool)
    userId = newId()
    await pool.query(
      `INSERT INTO users (id, name, email, email_verified) VALUES ($1, 'U', $2, true)`,
      [userId, `${userId}@example.com`],
    )
    const created = await createSiteWithOwner(db, {
      slug: `s-${newId()}`,
      name: 'S',
      ownerUserId: userId,
    })
    siteId = created.siteId
  })

  afterAll(async () => {
    await pool?.end()
    const admin = new Client({ connectionString })
    await admin.connect()
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`)
    } finally {
      await admin.end()
    }
  })

  describe('the server_ingest key', () => {
    it('reports no ingest key on an install that has none', async () => {
      expect(await hasLiveServerIngestKey(db)).toBe(false)
    })

    it('is minted secret, hash-only, site-held, with its one grant', async () => {
      const key = await createApiKey(db, {
        siteId,
        type: 'server_ingest',
        name: 'edge worker',
        createdByUserId: userId,
      })
      expect(key.rawToken.startsWith('oa_ik_')).toBe(true)
      expect(key.keyPrefix).toBe(key.rawToken.slice(0, 12))

      const stored = await pool.query<{ row: Record<string, unknown> }>(
        `SELECT to_jsonb(t) AS row FROM api_keys t WHERE id = $1`,
        [key.id],
      )
      const row = stored.rows[0]?.row ?? {}
      expect(JSON.stringify(row)).not.toContain(key.rawToken)
      expect(row['public_token']).toBeNull()
      expect(row['scopes']).toEqual(['ingest:write'])
      expect(row['held_by']).toBe('site')

      const audit = await pool.query<{ row: unknown }>(
        `SELECT to_jsonb(t) AS row FROM audit_logs t WHERE target_id = $1`,
        [key.id],
      )
      expect(JSON.stringify(audit.rows)).not.toContain(key.rawToken)

      const listed = (await listApiKeys(db, siteId)).find((item) => item.id === key.id)
      expect(listed).toMatchObject({
        type: 'server_ingest',
        scopes: ['ingest:write'],
        heldBy: 'site',
        publicToken: null,
      })
    })

    it('ignores a read scope and a holder the caller tries to give it', async () => {
      const key = await createApiKey(db, {
        siteId,
        type: 'server_ingest',
        scopes: ['site:read', 'analytics:read'],
        heldBy: 'user',
      })
      const listed = (await listApiKeys(db, siteId)).find((item) => item.id === key.id)
      expect(listed?.scopes).toEqual(['ingest:write'])
      expect(listed?.heldBy).toBe('site')
    })

    it('resolves on the server ingest path, with the site’s config and the key id', async () => {
      const key = await createApiKey(db, { siteId, type: 'server_ingest' })
      const resolved = await resolveServerIngestConfig(db, key.rawToken)
      expect(resolved?.keyId).toBe(key.id)
      expect(resolved?.resolved.config.siteId).toBe(siteId)
      expect(resolved?.resolved.config.status).toBe('active')
    })

    it('resolves on no other path, and no other key resolves on its path', async () => {
      const ingest = await createApiKey(db, { siteId, type: 'server_ingest' })
      const read = await createApiKey(db, {
        siteId,
        type: 'private_read',
        scopes: ['site:read', 'analytics:read'],
      })
      const tracking = await createApiKey(db, { siteId, type: 'tracking_write' })

      // The ingest key reads nothing and is not a tracking key.
      expect(await resolveReadApiKey(db, ingest.rawToken)).toBeNull()
      expect(await resolveTrackingKey(db, ingest.rawToken)).toBeNull()
      expect(await resolveIngestConfig(db, ingest.rawToken)).toBeNull()

      // And neither of the other two can send server ingest.
      expect(await resolveServerIngestConfig(db, read.rawToken)).toBeNull()
      expect(await resolveServerIngestConfig(db, tracking.rawToken)).toBeNull()
      expect(await resolveServerIngestConfig(db, 'oa_ik_nobody')).toBeNull()
    })

    it('stops resolving the moment it is revoked', async () => {
      const key = await createApiKey(db, { siteId, type: 'server_ingest' })
      expect(await resolveServerIngestConfig(db, key.rawToken)).not.toBeNull()
      await revokeApiKey(db, { id: key.id, siteId })
      expect(await resolveServerIngestConfig(db, key.rawToken)).toBeNull()
    })

    it('does not resolve past its expiry', async () => {
      const key = await createApiKey(db, {
        siteId,
        type: 'server_ingest',
        expiresAt: new Date(Date.now() - 1_000),
      })
      expect(await resolveServerIngestConfig(db, key.rawToken)).toBeNull()
    })

    it('is flagged for rotation, not revoked, when its creator leaves the site', async () => {
      const site = await createSiteWithOwner(db, {
        slug: `s-${newId()}`,
        name: 'Departure',
        ownerUserId: userId,
      })
      const ingest = await createApiKey(db, {
        siteId: site.siteId,
        type: 'server_ingest',
        createdByUserId: userId,
      })
      const outcome = await applyDepartureToApiKeys(db, {
        siteId: site.siteId,
        userId,
        actorUserId: userId,
        now: new Date(),
      })
      expect(outcome).toEqual({ revoked: 0, flagged: 1 })

      const row = (await listApiKeys(db, site.siteId)).find((item) => item.id === ingest.id)
      // The edge worker keeps sending; the owner is told a stranger knows the key.
      expect(row?.revokedAt).toBeNull()
      expect(row?.rotationRequiredAt).toBeInstanceOf(Date)
      expect(await resolveServerIngestConfig(db, ingest.rawToken)).not.toBeNull()
    })

    it('is revoked, not flagged, when its creator is removed as owner', async () => {
      const successorId = newId()
      await pool.query(
        `INSERT INTO users (id, name, email, email_verified) VALUES ($1, 'N', $2, true)`,
        [successorId, `${successorId}@example.com`],
      )
      const site = await createSiteWithOwner(db, {
        slug: `s-${newId()}`,
        name: 'Takeover',
        ownerUserId: userId,
      })
      await pool.query(
        `INSERT INTO site_members (id, site_id, user_id, role) VALUES ($1, $2, $3, 'owner')`,
        [newId(), site.siteId, successorId],
      )
      const ingest = await createApiKey(db, {
        siteId: site.siteId,
        type: 'server_ingest',
        createdByUserId: userId,
      })
      const tracking = await createApiKey(db, {
        siteId: site.siteId,
        type: 'tracking_write',
        createdByUserId: userId,
      })

      await db.transaction((tx) =>
        transferSiteOwnership(tx, {
          siteId: site.siteId,
          successorUserId: successorId,
          actorUserId: successorId,
          mode: 'removal_cutover',
        }),
      )

      // A removal severs the person: they keep nothing that can write into
      // the site. The public tracker token is nobody's secret and stays.
      expect(await resolveServerIngestConfig(db, ingest.rawToken)).toBeNull()
      expect(await resolveIngestConfig(db, tracking.rawToken)).not.toBeNull()
    })

    it('is what the collector’s server key store resolves, and only that', async () => {
      const ingest = await createApiKey(db, { siteId, type: 'server_ingest' })
      const tracking = await createApiKey(db, { siteId, type: 'tracking_write' })
      const store = createServerIngestConfigStore({
        db,
        policy: { INGEST_CONFIG_CACHE_TTL_SECONDS: 30 },
      })
      const resolved = await store.resolve(ingest.rawToken)
      expect(resolved?.keyId).toBe(ingest.id)
      expect(resolved?.config.siteId).toBe(siteId)
      expect(await store.resolve(tracking.rawToken)).toBeNull()
    })

    it('reports that an ingest key exists once one does', async () => {
      expect(await hasLiveServerIngestKey(db)).toBe(true)
    })

    it('still refuses a key type nobody defined', async () => {
      await expect(
        pool.query(
          `INSERT INTO api_keys (id, site_id, type, key_prefix, key_hash) VALUES ($1, $2, 'admin_all', 'x', $3)`,
          [newId(), siteId, `hash-${newId()}`],
        ),
      ).rejects.toThrow(/api_keys_type_check/)
    })

    it('still forbids a raw token on a secret key', async () => {
      await expect(
        pool.query(
          `INSERT INTO api_keys (id, site_id, type, key_prefix, key_hash, public_token) VALUES ($1, $2, 'server_ingest', 'x', $3, 'oa_ik_raw')`,
          [newId(), siteId, `hash-${newId()}`],
        ),
      ).rejects.toThrow(/api_keys_private_no_raw_check/)
    })
  })

  describe('the crawler range refresh', () => {
    const NOW = new Date('2026-12-15T12:00:00.000Z')
    const requested: { url: string; redirect: unknown; headers: unknown }[] = []

    /** Serves the recorded files; every other vendor is "down". */
    const recordedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      requested.push({ url, redirect: init?.redirect, headers: init?.headers })
      const fixture = RECORDED[url]
      if (fixture === undefined) return new Response('nope', { status: 503 })
      return new Response(readFileSync(`${FIXTURES}${fixture}.json`), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    const deps = (overrides: Partial<Parameters<typeof refreshCrawlerRangesOnce>[0]> = {}) => {
      const { logger, lines } = createCapturedLogger()
      const metrics = createRecordingMetrics()
      return {
        lines,
        metrics,
        deps: {
          db,
          logger,
          metrics: metrics as Metrics,
          fetchImpl: recordedFetch,
          now: () => NOW,
          ...overrides,
        },
      }
    }

    it('fetches nothing while no site can send crawler hits', async () => {
      requested.length = 0
      const { deps: skipped } = deps({ hasIngestKeys: async () => false })
      const result = await refreshCrawlerRangesOnce(skipped)
      expect(result).toEqual({ ran: false, outcomes: [] })
      expect(requested).toHaveLength(0)
      expect(await listCrawlerRanges(db)).toEqual([])
    })

    it('stores every published file it can read and records the ones it cannot', async () => {
      requested.length = 0
      const { deps: run, metrics } = deps()
      const result = await refreshCrawlerRangesOnce(run)

      expect(result.ran).toBe(true)
      expect(result.outcomes.map((outcome) => outcome.source)).toEqual([
        ...CRAWLER_RANGE_SOURCE_KEYS,
      ])
      const ok = result.outcomes.filter((outcome) => outcome.status === 'ok')
      expect(ok.map((outcome) => outcome.source).sort()).toEqual(
        [
          'amazonbot',
          'anthropic',
          'applebot',
          'ccbot',
          'google-user-triggered-agents',
          'mistralai-user',
          'openai-gptbot',
          'openai-searchbot',
          'perplexity-user',
        ].sort(),
      )
      expect(
        result.outcomes
          .filter((outcome) => outcome.status !== 'ok')
          .every((outcome) => outcome.status === 'unavailable'),
      ).toBe(true)
      expect(metrics.countOf('worker_crawler_range_fetch')).toBe(CRAWLER_RANGE_SOURCE_KEYS.length)

      const stored = await listCrawlerRanges(db)
      expect(stored.map((row) => row.source).sort()).toEqual(ok.map((o) => o.source).sort())
      expect(stored.find((row) => row.source === 'openai-gptbot')?.prefixes).toContain(
        '132.196.86.0/24',
      )
      // A vendor that was down has a row saying so, and no list.
      const failed = await pool.query<{ last_error: string; fetched_at: Date | null }>(
        `SELECT last_error, fetched_at FROM crawler_ip_ranges WHERE source = 'bingbot'`,
      )
      expect(failed.rows[0]).toEqual({ last_error: 'unavailable', fetched_at: null })
    })

    it('asks each vendor’s own https host, anonymously, and follows no redirect', async () => {
      expect(requested.map((request) => request.url).sort()).toEqual(
        Object.values(CRAWLER_RANGE_SOURCES)
          .map((source) => source.url)
          .sort(),
      )
      for (const request of requested) {
        expect(request.url).toMatch(/^https:\/\//)
        expect(request.redirect).toBe('error')
        // Nothing that says who is asking: no site, no key, no cookie.
        expect(Object.keys(request.headers as Record<string, string>)).toEqual(['accept'])
      }
    })

    it('is what the collector verifies a hit against', async () => {
      const store = createCrawlerRangeStore({ db, now: () => NOW.getTime() })
      const verifier = await store.current()
      expect(verifier.verdictFor(entry('gptbot'), '132.196.86.17')).toBe('verified')
      expect(verifier.verdictFor(entry('gptbot'), '203.0.113.9')).toBe('unverified')
      expect(verifier.verdictFor(entry('claude-user'), '216.73.216.44')).toBe('verified')
      // bingbot's file never arrived: unknown, not spoofed.
      expect(verifier.verdictFor(entry('bingbot'), '203.0.113.9')).toBe('unknown')
    })

    it('keeps yesterday’s list when today’s fetch fails or parses to nothing', async () => {
      const broken = (async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url === CRAWLER_RANGE_SOURCES['openai-gptbot'].url) {
          return new Response(JSON.stringify({ prefixes: [] }), { status: 200 })
        }
        if (url === CRAWLER_RANGE_SOURCES.anthropic.url) {
          return new Response('<html>maintenance</html>', { status: 200 })
        }
        throw new Error('network is down')
      }) as typeof fetch
      const later = new Date(NOW.getTime() + 24 * 60 * 60 * 1000)
      const { deps: run } = deps({ fetchImpl: broken, now: () => later })
      const result = await refreshCrawlerRangesOnce(run)

      const status = (source: string) =>
        result.outcomes.find((outcome) => outcome.source === source)?.status
      expect(status('openai-gptbot')).toBe('unparseable')
      expect(status('anthropic')).toBe('unparseable')
      expect(status('perplexity-user')).toBe('unavailable')

      // The stored lists and their fetch time are exactly what they were.
      const stored = await listCrawlerRanges(db)
      const gptbot = stored.find((row) => row.source === 'openai-gptbot')
      expect(gptbot?.prefixes).toContain('132.196.86.0/24')
      expect(gptbot?.fetchedAt.toISOString()).toBe(NOW.toISOString())
      const error = await pool.query<{ last_error: string }>(
        `SELECT last_error FROM crawler_ip_ranges WHERE source = 'openai-gptbot'`,
      )
      expect(error.rows[0]?.last_error).toBe('unparseable')

      // So a genuine GPTBot is still verified the day after...
      const nextDay = createCrawlerVerifier(stored, { now: later })
      expect(nextDay.verdictFor(entry('gptbot'), '132.196.86.17')).toBe('verified')
      // ...and after eight days of failures nobody is called spoofed.
      const nextWeek = createCrawlerVerifier(stored, {
        now: new Date(NOW.getTime() + 8 * 24 * 60 * 60 * 1000),
      })
      expect(nextWeek.verdictFor(entry('gptbot'), '203.0.113.9')).toBe('unknown')
    })

    it('refuses a file larger than the cap without storing it', async () => {
      const huge = (async (input: RequestInfo | URL) => {
        if (String(input) !== CRAWLER_RANGE_SOURCES.ccbot.url) throw new Error('down')
        return new Response('x'.repeat(2 * 1024 * 1024 + 10), { status: 200 })
      }) as typeof fetch
      const { deps: run } = deps({ fetchImpl: huge })
      const result = await refreshCrawlerRangesOnce(run)
      expect(result.outcomes.find((outcome) => outcome.source === 'ccbot')?.status).toBe(
        'too_large',
      )
    })

    it('replaces a list whole on the next successful fetch', async () => {
      const moved = (async (input: RequestInfo | URL) => {
        if (String(input) !== CRAWLER_RANGE_SOURCES['openai-gptbot'].url) throw new Error('down')
        return new Response(JSON.stringify({ prefixes: [{ ipv4Prefix: '198.51.100.0/24' }] }), {
          status: 200,
        })
      }) as typeof fetch
      const { deps: run } = deps({ fetchImpl: moved })
      await refreshCrawlerRangesOnce(run)
      const gptbot = (await listCrawlerRanges(db)).find((row) => row.source === 'openai-gptbot')
      expect(gptbot?.prefixes).toEqual(['198.51.100.0/24'])
    })

    it('serves every verdict unknown when the store cannot read Postgres', async () => {
      const failures: unknown[] = []
      const store = createCrawlerRangeStore({
        db: {
          select: () => {
            throw new Error('postgres is down')
          },
        } as unknown as Database,
        onError: (error) => failures.push(error),
      })
      const verifier = await store.current()
      expect(failures).toHaveLength(1)
      expect(verifier.verdictFor(entry('gptbot'), '132.196.86.17')).toBe('unknown')
    })
  })
})
