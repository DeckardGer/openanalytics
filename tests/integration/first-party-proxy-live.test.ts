import { randomUUID } from 'node:crypto'
import { persistedEventSchema } from '@openanalytics/contracts'
import { deriveVisitorContext, loadPolicy } from '@openanalytics/domain'
import {
  createLogger,
  createRecordingMetrics,
  createServiceMetadata,
  type Metrics,
} from '@openanalytics/observability'
import {
  createApiKey,
  createDatabase,
  createPool,
  createSiteWithOwner,
  hasLiveServerIngestKey,
  listApiKeys,
  newId,
  revokeApiKey,
  type Database,
} from '@openanalytics/postgres'
import type {
  EnqueueBatchResult,
  EnqueueInput,
  EventStreamQueue,
  ExcludedEnqueueInput,
  RealtimeCache,
} from '@openanalytics/redis'
import { createCapturedLogger } from '@openanalytics/testkit'
import { Client, type Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createApp,
  createFallbackLimiter,
  createIngestConfigStore,
  createServerIngestConfigStore,
  type CollectorDeps,
} from '../../apps/collector/src/index.ts'
import { applyPostgresStreams } from '../support/postgres-streams.ts'

/**
 * The first-party proxy's key, resolved by the real stores against a real
 * Postgres.
 *
 * The unit suite proves what the gate decides for a key a double resolves.
 * What only a database can answer is whether the key a site owner actually
 * mints — `createApiKey`, the same call the Installation tab makes — is the
 * key the collector's real `server_ingest` resolver finds, scoped to its own
 * site, and whether a revocation reaches the decision once the cache entry
 * ages out. The queue and the realtime store are in-memory: neither takes part
 * in the question.
 */

const CONNECTION_STRING = process.env['TEST_POSTGRES_URL']
const describeIfPostgres = CONNECTION_STRING ? describe : describe.skip

const POLICY = loadPolicy({})
const IDENTITY_KEY = { keyVersion: 1, secret: 'live-proxy-identity-secret-0000' }
const CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'
const PROXY_IP = '192.0.2.10'
const VISITOR_IP = '203.0.113.77'

function uuidV7(): string {
  const base = randomUUID()
  return `${base.slice(0, 14)}7${base.slice(15, 19)}${base.slice(19)}`.replace(
    /^(.{19})(.)/,
    (_all, head: string, variant: string) => `${head}${'89ab'.includes(variant) ? variant : '8'}`,
  )
}

class MemoryQueue implements EventStreamQueue {
  readonly stream: EnqueueInput[] = []
  async enqueueBatch(
    inputs: readonly (EnqueueInput | ExcludedEnqueueInput)[],
  ): Promise<EnqueueBatchResult> {
    const results = inputs.map((input) => {
      if (input.excluded !== true) this.stream.push(input)
      return {
        outcome: 'enqueued' as const,
        enqueued: true as const,
        streamId: `${this.stream.length}-0`,
        firstAcceptedAt: input.acceptedAt,
      }
    })
    return { outcome: 'accepted', results }
  }
  async enqueue(): Promise<never> {
    throw new Error('unused')
  }
}

const memoryRealtime = {
  chargeRateLimits: async () => ({ ipSite: 1, identity: 1, site: 1, siteDaily: 1 }),
  touchVisitor: async () => undefined,
  countBot: async () => undefined,
  markGeoResolved: async () => undefined,
} as unknown as RealtimeCache

describeIfPostgres('first-party proxy keys against a live Postgres', () => {
  const connectionString = CONNECTION_STRING as string
  const schemaName = `proxy_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let pool: Pool
  let db: Database
  let userId: string
  let clock = Date.now()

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
    const { logger } = createCapturedLogger()
    await applyPostgresStreams({ connectionString: url.toString(), logger })
    pool = createPool(url.toString())
    db = createDatabase(pool)
    userId = newId()
    await pool.query(
      `INSERT INTO users (id, name, email, email_verified) VALUES ($1, 'U', $2, true)`,
      [userId, `${userId}@example.com`],
    )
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

  async function site() {
    const created = await createSiteWithOwner(db, {
      slug: `s-${newId()}`,
      name: 'S',
      ownerUserId: userId,
    })
    const tracking = await createApiKey(db, {
      siteId: created.siteId,
      type: 'tracking_write',
      createdByUserId: userId,
    })
    return { siteId: created.siteId, trackingKey: tracking.rawToken }
  }

  function collector() {
    const queue = new MemoryQueue()
    const metrics = createRecordingMetrics()
    const logs: string[] = []
    const now = () => clock
    const deps: CollectorDeps = {
      configStore: createIngestConfigStore({ db, policy: POLICY, now }),
      queue,
      realtime: memoryRealtime,
      policy: POLICY,
      identityKey: IDENTITY_KEY,
      metrics: metrics as Metrics,
      fallbackLimiter: createFallbackLimiter({ perMinute: 120, maxEntries: 100 }),
      now: () => new Date(clock),
      server: {
        keyStore: createServerIngestConfigStore({ db, policy: POLICY, now }),
        crawlerRanges: {
          current: async () => {
            throw new Error('unused')
          },
        },
      },
    }
    const service = createServiceMetadata({
      name: 'collector',
      version: '0.0.0',
      commit: 'test',
      environment: 'test',
    })
    const app = createApp({
      service,
      logger: createLogger({ service, sink: (line) => logs.push(line) }),
      env: { ...POLICY, PORT: 0 } as never,
      ingest: deps,
    })
    const send = async (trackingKey: string, proxyKey: string) => {
      const response = await app.request('/v1/events', {
        method: 'POST',
        headers: {
          'content-type': 'text/plain;charset=UTF-8',
          'user-agent': CHROME,
          origin: 'https://www.example.com',
          'x-real-ip': PROXY_IP,
          'x-oa-client-ip': VISITOR_IP,
          'x-oa-proxy-key': proxyKey,
        },
        body: JSON.stringify({
          schema_version: 1,
          tracking_key: trackingKey,
          sent_at: new Date(clock).toISOString(),
          context: { sdk: 'web', sdk_version: '2.0.0' },
          events: [
            {
              event_id: uuidV7(),
              type: 'page_view',
              occurred_at: new Date(clock).toISOString(),
              page: { url: 'https://www.example.com/' },
            },
          ],
        }),
      })
      expect(response.status).toBe(202)
      const last = queue.stream.at(-1)
      return persistedEventSchema.parse(JSON.parse(last?.payload ?? '{}'))
    }
    /** A server-route post under `token`, as a backend would send one. */
    const postServer = async (token: string) => {
      const response = await app.request('/v1/server/events', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({
          events: [
            {
              event_id: `evt-${newId()}`,
              type: 'page_view',
              url: 'https://www.example.com/',
              ip: VISITOR_IP,
              user_agent: CHROME,
            },
          ],
        }),
      })
      return { status: response.status, queued: queue.stream.length }
    }
    return { send, postServer, logs, metrics }
  }

  const visitorOf = (siteId: string, ip: string) =>
    deriveVisitorContext({
      ip,
      userAgent: CHROME,
      siteId,
      occurredAt: new Date(clock),
      key: IDENTITY_KEY,
    }).anonymousId

  it('trusts the forwarded address under a key the site minted', async () => {
    const { siteId, trackingKey } = await site()
    const proxyKey = await createApiKey(db, {
      siteId,
      type: 'server_ingest',
      name: 'First-party proxy',
      createdByUserId: userId,
    })
    const { send, logs } = collector()

    const event = await send(trackingKey, proxyKey.rawToken)
    expect(event.anonymous_id).toBe(visitorOf(siteId, VISITOR_IP))
    expect(logs.join('\n')).not.toContain(proxyKey.rawToken)
  })

  it('trusts a proxy-only key, which the server routes refuse', async () => {
    const { siteId, trackingKey } = await site()
    const proxyKey = await createApiKey(db, {
      siteId,
      type: 'server_ingest',
      name: 'First-party proxy',
      ingestScope: 'ingest:proxy',
      createdByUserId: userId,
    })
    const { send, postServer } = collector()

    expect((await send(trackingKey, proxyKey.rawToken)).anonymous_id).toBe(
      visitorOf(siteId, VISITOR_IP),
    )
    const queuedBefore = (await postServer(proxyKey.rawToken)).queued
    const refused = await postServer(proxyKey.rawToken)
    expect(refused.status).toBe(403)
    expect(refused.queued).toBe(queuedBefore)

    // The row states the grant it has, and the keys list shows it.
    const listed = (await listApiKeys(db, siteId)).find((key) => key.id === proxyKey.id)
    expect(listed?.scopes).toEqual(['ingest:proxy'])
  })

  it('still lets an ingest:write key post, and vouch', async () => {
    const { siteId, trackingKey } = await site()
    const writeKey = await createApiKey(db, {
      siteId,
      type: 'server_ingest',
      createdByUserId: userId,
    })
    const { send, postServer } = collector()
    expect((await send(trackingKey, writeKey.rawToken)).anonymous_id).toBe(
      visitorOf(siteId, VISITOR_IP),
    )
    expect((await postServer(writeKey.rawToken)).status).toBe(202)
  })

  it('does not count a proxy-only key as a reason to fetch crawler ranges', async () => {
    // Only meaningful while no other test's write key is live in this schema.
    await pool.query(`UPDATE api_keys SET revoked_at = now() WHERE type = 'server_ingest'`)
    const { siteId } = await site()
    await createApiKey(db, {
      siteId,
      type: 'server_ingest',
      ingestScope: 'ingest:proxy',
      createdByUserId: userId,
    })
    expect(await hasLiveServerIngestKey(db)).toBe(false)
    await createApiKey(db, { siteId, type: 'server_ingest', createdByUserId: userId })
    expect(await hasLiveServerIngestKey(db)).toBe(true)
  })

  it('does not trust a key minted for another site', async () => {
    const { siteId, trackingKey } = await site()
    const other = await site()
    const otherKey = await createApiKey(db, {
      siteId: other.siteId,
      type: 'server_ingest',
      createdByUserId: userId,
    })
    const { send } = collector()

    const event = await send(trackingKey, otherKey.rawToken)
    expect(event.anonymous_id).toBe(visitorOf(siteId, PROXY_IP))
  })

  it('does not take the site’s own public tracking key as proof', async () => {
    const { siteId, trackingKey } = await site()
    const { send } = collector()
    const event = await send(trackingKey, trackingKey)
    expect(event.anonymous_id).toBe(visitorOf(siteId, PROXY_IP))
  })

  it('stops trusting a revoked key once its cache entry ages out', async () => {
    const { siteId, trackingKey } = await site()
    const proxyKey = await createApiKey(db, {
      siteId,
      type: 'server_ingest',
      createdByUserId: userId,
    })
    const { send } = collector()
    expect((await send(trackingKey, proxyKey.rawToken)).anonymous_id).toBe(
      visitorOf(siteId, VISITOR_IP),
    )

    await revokeApiKey(db, { id: proxyKey.id, siteId, actorUserId: userId })
    clock += (POLICY.INGEST_CONFIG_CACHE_TTL_SECONDS + 1) * 1000

    expect((await send(trackingKey, proxyKey.rawToken)).anonymous_id).toBe(
      visitorOf(siteId, PROXY_IP),
    )
  })
})
