import { randomUUID } from 'node:crypto'
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createClient } from '@clickhouse/client'
import {
  backfillFirstSeen,
  createClickhouseMaintenance,
  firstSeenFillRecorded,
  migrateClickHouse,
} from '@openanalytics/clickhouse'
import { DELETION_CLICKHOUSE_TARGETS } from '@openanalytics/domain'
import {
  claimFinalizerSite,
  createDatabase,
  createPool,
  createSiteWithOwner,
  listDeletionTargets,
  newId,
  releaseFinalizerSite,
  startSiteDeletion,
  type Database,
} from '@openanalytics/postgres'
import { createCapturedLogger } from '@openanalytics/testkit'
import { Client, type Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createFirstSeenFence } from '../../apps/worker/src/sessions/first-seen-fence.ts'
import { applyPostgresStreams } from '../support/postgres-streams.ts'

/**
 * The first-seen history fill across an upgrade, with a site deletion in
 * flight (ClickHouse migration 0034; ADR-0030's finalizer fence).
 *
 * The fill reads sites from the session facts, and a site being deleted still
 * has every one of its facts until the purge. So without a fence the upgrade
 * itself — migrate, then fill — would write a deleting site's visitors into
 * `visitor_first_seen`, and for a deletion that began BEFORE the migration
 * nothing would ever take them out again: its target snapshot was written when
 * the table did not exist.
 *
 * Driven end to end against both stores, in the order an upgrade happens:
 *
 *   1. the old schema, with sites that have history
 *   2. a deletion begins, and its snapshot has no first-seen target
 *   3. the migration adds the table
 *   4. the fill runs, with the worker's real fence over the real Postgres
 *
 * Skipped without TEST_POSTGRES_URL and TEST_CLICKHOUSE_URL; CI provides both.
 */

const POSTGRES_URL = process.env['TEST_POSTGRES_URL']
const CLICKHOUSE_URL = process.env['TEST_CLICKHOUSE_URL']
const USERNAME = process.env['TEST_CLICKHOUSE_USER'] ?? 'default'
const PASSWORD = process.env['TEST_CLICKHOUSE_PASSWORD'] ?? ''
const describeIfStores = POSTGRES_URL && CLICKHOUSE_URL ? describe : describe.skip

const MIGRATIONS_DIR = fileURLToPath(
  new URL('../../packages/clickhouse/migrations/', import.meta.url),
)
const FIRST_SEEN_MIGRATION = '0034_visitor_first_seen.sql'

describeIfStores('first-seen fill: an upgrade with a deletion in flight', () => {
  const url = CLICKHOUSE_URL as string
  const database = `fsfill_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  const schemaName = `fsfill_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let client: ReturnType<typeof createClient>
  let maintenance: ReturnType<typeof createClickhouseMaintenance>
  let pool: Pool
  let db: Database
  let ownerId: string
  let before0034: string

  /** Its history is filled. */
  let active: string
  /** Deletion began before the migration: no first-seen target in its snapshot. */
  let deletingBefore: string
  /** A finalizer run holds its lease when the fill arrives. */
  let busy: string
  /** Its deletion begins while the fill is on its way to it. */
  let deletedMidway: string
  /** Has facts and no row in Postgres at all. */
  const unknown = randomUUID()

  const makeSite = async (): Promise<string> => {
    const { siteId } = await createSiteWithOwner(db, {
      slug: `s-${newId()}`,
      name: 'S',
      ownerUserId: ownerId,
    })
    return siteId
  }

  /** Two sessions of one cookie visitor, a month apart. */
  const seedFacts = async (siteId: string): Promise<void> => {
    const row = (id: string, start: string) => ({
      site_id: siteId,
      session_id: `sess-${id}`,
      version: 1,
      visitor_id: 'v_returning',
      user_id: '',
      anonymous_id: 'v_returning',
      session_hint: `h-${id}`,
      session_hints: [`h-${id}`],
      midnight_bridged: 0,
      session_start: start,
      session_end: start,
      pageviews: 1,
      engaged: 0,
      active_duration_ms: 0,
      session_duration_ms: 0,
      entry_page_path: '/',
      exit_page_path: '/',
      referrer_domain: '',
      country: '',
      finalized: 1,
      retracted: 0,
      computed_at: '2026-07-16 00:00:00.000',
    })
    await client.insert({
      table: 'session_facts_versions',
      values: [row('june', '2026-06-10 10:00:00.000'), row('july', '2026-07-10 10:00:00.000')],
      format: 'JSONEachRow',
    })
  }

  const firstSeenRows = async (siteId: string): Promise<number> =>
    await maintenance.countSiteRows('visitor_first_seen', siteId)

  const fill = async (overrides: Partial<Parameters<typeof backfillFirstSeen>[0]> = {}) =>
    await backfillFirstSeen({
      url,
      username: USERNAME,
      password: PASSWORD,
      database,
      logger: createCapturedLogger().logger,
      fence: createFirstSeenFence({ db, claimedBy: `backfill-first-seen:${randomUUID()}` }),
      holdWaitMs: 0,
      ...overrides,
    })

  beforeAll(async () => {
    const admin = new Client({ connectionString: POSTGRES_URL })
    await admin.connect()
    try {
      await admin.query(`CREATE SCHEMA ${schemaName}`)
    } finally {
      await admin.end()
    }
    const scoped = new URL(POSTGRES_URL as string)
    scoped.searchParams.set('options', `-c search_path=${schemaName}`)
    const { logger } = createCapturedLogger()
    await applyPostgresStreams({ connectionString: scoped.toString(), logger })
    pool = createPool(scoped.toString())
    db = createDatabase(pool)
    ownerId = newId()
    await pool.query(
      `INSERT INTO users (id, name, email, email_verified) VALUES ($1, 'U', $2, true)`,
      [ownerId, `${ownerId}@example.com`],
    )

    // 1. The schema of the release before: every migration but the last.
    before0034 = mkdtempSync(join(tmpdir(), 'oa-before-0034-'))
    for (const file of readdirSync(MIGRATIONS_DIR)) {
      if (file.endsWith('.sql') && file < FIRST_SEEN_MIGRATION) {
        cpSync(join(MIGRATIONS_DIR, file), join(before0034, file))
      }
    }
    await migrateClickHouse({
      url,
      username: USERNAME,
      password: PASSWORD,
      database,
      directory: `${before0034}/`,
      logger,
    })
    client = createClient({
      url,
      username: USERNAME,
      password: PASSWORD,
      database,
      clickhouse_settings: { async_insert: 0, wait_for_async_insert: 1 },
    })
    maintenance = createClickhouseMaintenance({
      url,
      database,
      username: USERNAME,
      password: PASSWORD,
    })

    active = await makeSite()
    deletingBefore = await makeSite()
    busy = await makeSite()
    deletedMidway = await makeSite()
    for (const siteId of [active, deletingBefore, busy, deletedMidway, unknown]) {
      await seedFacts(siteId)
    }

    // 2. A deletion begins on the old release. Its snapshot is the old
    //    vocabulary's: the release that wrote it had never heard of the table.
    const started = await startSiteDeletion(db, {
      siteId: deletingBefore,
      requestedByUserId: ownerId,
    })
    await pool.query(
      `DELETE FROM deletion_targets WHERE deletion_request_id = $1 AND target = 'visitor_first_seen'`,
      [started.deletionRequestId],
    )
    const snapshot = await listDeletionTargets(db, {
      deletionRequestId: started.deletionRequestId,
      store: 'clickhouse',
    })
    expect(snapshot.map((target) => target.target)).not.toContain('visitor_first_seen')
    expect(snapshot).toHaveLength(DELETION_CLICKHOUSE_TARGETS.length - 1)

    // 3. The upgrade's migration.
    await migrateClickHouse({
      url,
      username: USERNAME,
      password: PASSWORD,
      database,
      directory: MIGRATIONS_DIR,
      logger,
    })
  }, 180_000)

  afterAll(async () => {
    await maintenance?.close()
    if (client) {
      await client.command({ query: `DROP DATABASE IF EXISTS ${database}` })
      await client.close()
    }
    await pool?.end()
    if (before0034) rmSync(before0034, { recursive: true, force: true })
    const admin = new Client({ connectionString: POSTGRES_URL })
    await admin.connect()
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`)
    } finally {
      await admin.end()
    }
  })

  it('starts from a migrated, empty table: the view saw none of the history', async () => {
    for (const siteId of [active, deletingBefore, busy, deletedMidway, unknown]) {
      expect(await firstSeenRows(siteId)).toBe(0)
    }
  })

  it('fills the live sites and never opens the deleting one, the busy one or the unknown one', async () => {
    // A finalizer run has `busy`.
    expect(
      await claimFinalizerSite(db, { siteId: busy, claimedBy: 'worker-a', leaseTtlMs: 60_000 }),
    ).not.toBeNull()

    // `deletedMidway` is live when the sites are listed and deleting by the
    // time its lease is held: the deletion begins inside the fill's own claim.
    const real = createFirstSeenFence({ db, claimedBy: `backfill-first-seen:${randomUUID()}` })
    let began = false
    const fence = {
      ...real,
      hold: async (siteId: string, ttlMs: number) => {
        const held = await real.hold(siteId, ttlMs)
        if (siteId === deletedMidway && !began) {
          began = true
          await startSiteDeletion(db, { siteId, requestedByUserId: ownerId })
        }
        return held
      },
    }

    const result = await fill({ fence })

    expect(result.sites).toBe(5)
    expect(result.sitesFilled).toBe(1)
    expect(result.rows).toBe(2)
    expect([...result.sitesSkipped].sort((a, b) => a.siteId.localeCompare(b.siteId))).toEqual(
      [
        { siteId: deletingBefore, reason: 'not_writable' },
        { siteId: unknown, reason: 'not_writable' },
        { siteId: busy, reason: 'lease_held' },
        { siteId: deletedMidway, reason: 'not_writable' },
      ].sort((a, b) => a.siteId.localeCompare(b.siteId)),
    )

    expect(await firstSeenRows(active)).toBe(2)
    // The point of the suite. Its deletion has no target for this table, so a
    // row written here would have outlived the site.
    expect(await firstSeenRows(deletingBefore)).toBe(0)
    expect(await firstSeenRows(deletedMidway)).toBe(0)
    expect(await firstSeenRows(busy)).toBe(0)
    expect(await firstSeenRows(unknown)).toBe(0)

    // A site was left for later, so the run is not the fill having happened.
    expect(result.complete).toBe(false)
    expect(result.ledgerRecorded).toBe(false)
    expect(await firstSeenFillRecorded(client)).toBe(false)
  })

  it('gives every lease back, and leaves the finalizer’s own alone', async () => {
    const leases = await pool.query<{ site_id: string; claimed_by: string | null }>(
      `SELECT site_id, claimed_by FROM session_finalizer_state WHERE claimed_by IS NOT NULL`,
    )
    expect(leases.rows).toEqual([{ site_id: busy, claimed_by: 'worker-a' }])
  })

  it('--if-needed comes back for the site it left, and then has nothing to do', async () => {
    // Not recorded, so the next start runs it again. The finalizer is done.
    await releaseFinalizerSite(db, { siteId: busy, claimedBy: 'worker-a' })

    const second = await fill({ ifNeeded: true })
    expect(second).toMatchObject({
      skipped: false,
      sitesFilled: 1,
      rows: 2,
      complete: true,
      ledgerRecorded: true,
    })
    expect(await firstSeenRows(busy)).toBe(2)
    expect(await firstSeenRows(deletingBefore)).toBe(0)
    expect(await firstSeenRows(deletedMidway)).toBe(0)

    // Every start after that reads the ledger and no history.
    const third = await fill({ ifNeeded: true })
    expect(third).toMatchObject({ skipped: true, sites: 0, rows: 0, ledgerRecorded: false })
  })

  it('keeps a deletion out while it writes, and is kept out by one', async () => {
    const fence = createFirstSeenFence({ db, claimedBy: 'backfill-first-seen:test' })

    // The fill holds the site: the deletion's `finalizer_fence` waits.
    expect(await fence.hold(active, 60_000)).toBe(true)
    expect(
      await claimFinalizerSite(db, {
        siteId: active,
        claimedBy: 'deletion:job-1',
        leaseTtlMs: 60_000,
      }),
    ).toBeNull()
    // Extending is the holder's to do, and is what happens before every statement.
    expect(await fence.hold(active, 60_000)).toBe(true)

    // Released, the deletion takes it, and now the fill is the one refused.
    await fence.release(active)
    expect(
      await claimFinalizerSite(db, {
        siteId: active,
        claimedBy: 'deletion:job-1',
        leaseTtlMs: 60_000,
      }),
    ).not.toBeNull()
    expect(await fence.hold(active, 60_000)).toBe(false)

    // A release by somebody who does not hold it changes nothing.
    await fence.release(active)
    expect(await fence.hold(active, 60_000)).toBe(false)
    await releaseFinalizerSite(db, { siteId: active, claimedBy: 'deletion:job-1' })
  })
})
