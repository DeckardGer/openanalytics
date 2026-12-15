import {
  advanceSearchConsoleRange,
  createDatabase,
  createPool,
  createSiteWithOwner,
  deleteSearchConsoleConnection,
  listDueSearchConsoleConnections,
  newId,
  purgeSitePostgres,
  readSearchConsoleConnection,
  recordSearchConsoleSync,
  saveSearchConsoleAuthorization,
  selectSearchConsoleProperty,
  startSiteDeletion,
  type Database,
} from '@openanalytics/postgres'
import { createCapturedLogger } from '@openanalytics/testkit'
import { Client, type Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { applyPostgresStreams } from '../support/postgres-streams.ts'

/**
 * Migration 0053 (Google Search Console) against a real Postgres.
 *
 * 1. The OAuth callback's save: a first connect waits for a property; a
 *    reconnect that keeps the property keeps the stored range.
 * 2. Picking a property: the same one keeps the range, another starts over.
 * 3. The range moves only for the connection a sync read.
 * 4. A sync's outcome; `unauthorized` stops polling.
 * 5. The due list: active connections with a property on active sites only.
 * 6. Disconnect returns the ciphertext for revocation; the audit carries no
 *    property and no token.
 * 7. Site deletion drops the token at start; a save after that refuses.
 * 8. The CHECKs: an active connection names a property, the range is ordered.
 */

const CONNECTION_STRING = process.env['TEST_POSTGRES_URL']
const describeIfPostgres = CONNECTION_STRING ? describe : describe.skip
const PROPERTY = 'sc-domain:example.com'
const TOKEN_CIPHERTEXT = 'k1.bm9uY2U=.Y2lwaGVydGV4dA=='

describeIfPostgres('google search console (migration 0053)', () => {
  const connectionString = CONNECTION_STRING as string
  const schemaName = `search_console_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let pool: Pool
  let scoped: string
  let db: Database
  let ownerId: string

  const makeSite = async (): Promise<string> => {
    const { siteId } = await createSiteWithOwner(db, {
      slug: `s-${newId()}`,
      name: 'S',
      ownerUserId: ownerId,
    })
    return siteId
  }

  const authorize = async (
    siteId: string,
    keepProperty: { property: string; permissionLevel: 'siteOwner' } | null = null,
    now?: Date,
  ) => {
    const saved = await saveSearchConsoleAuthorization(db, {
      siteId,
      encryptedRefreshToken: TOKEN_CIPHERTEXT,
      keyVersion: 'k1',
      keepProperty,
      actorUserId: ownerId,
      ...(now ? { now } : {}),
    })
    if (!saved.ok) throw new Error(`save refused: ${saved.conflict}`)
    return saved.connection
  }

  const pick = async (siteId: string, property = PROPERTY) => {
    const row = await selectSearchConsoleProperty(db, {
      siteId,
      property,
      permissionLevel: 'siteOwner',
      actorUserId: ownerId,
    })
    if (row === null) throw new Error('no connection')
    return row
  }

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
    scoped = url.toString()
    const { logger } = createCapturedLogger()
    await applyPostgresStreams({ connectionString: scoped, logger })
    pool = createPool(scoped)
    db = createDatabase(pool)
    ownerId = newId()
    await pool.query(
      `INSERT INTO users (id, name, email, email_verified) VALUES ($1, 'Olga', $2, true)`,
      [ownerId, `${ownerId}@example.com`],
    )
  }, 120_000)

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

  it('waits for a property after a first connect, then syncs once one is picked', async () => {
    const siteId = await makeSite()
    const first = await authorize(siteId)
    expect(first).toMatchObject({
      status: 'needs_property',
      property: null,
      syncedThrough: null,
      backfillCursor: null,
      backfillComplete: false,
      lastError: null,
    })
    expect(
      await listDueSearchConsoleConnections(db, { now: new Date(Date.now() + 1000), limit: 50 }),
    ).not.toContainEqual(expect.objectContaining({ siteId }))
    const picked = await pick(siteId)
    expect(picked).toMatchObject({
      status: 'active',
      property: PROPERTY,
      permissionLevel: 'siteOwner',
    })
    const due = await listDueSearchConsoleConnections(db, {
      now: new Date(Date.now() + 1000),
      limit: 50,
    })
    expect(due.map((row) => row.siteId)).toContain(siteId)
  })

  it('moves the range only for the connection the sync read, and keeps it across a same-property reconnect', async () => {
    const siteId = await makeSite()
    await authorize(siteId)
    const row = await pick(siteId)
    const identity = { siteId, connectedAt: row.connectedAt, property: PROPERTY }
    expect(
      await advanceSearchConsoleRange(db, {
        ...identity,
        syncedThrough: '2026-12-12',
        backfillCursor: '2026-12-01',
        backfillComplete: false,
      }),
    ).toBe(true)
    // A sync that read another property is refused.
    expect(
      await advanceSearchConsoleRange(db, {
        ...identity,
        property: 'sc-domain:other.test',
        syncedThrough: '2026-12-13',
        backfillCursor: '2026-12-01',
        backfillComplete: false,
      }),
    ).toBe(false)

    // A reconnect that keeps the property keeps the run.
    const again = await authorize(
      siteId,
      { property: PROPERTY, permissionLevel: 'siteOwner' },
      new Date(Date.now() + 5000),
    )
    expect(again).toMatchObject({
      status: 'active',
      syncedThrough: '2026-12-12',
      backfillCursor: '2026-12-01',
    })
    // ...and the old sync, holding the old connected_at, can no longer move it.
    expect(
      await advanceSearchConsoleRange(db, {
        ...identity,
        syncedThrough: '2026-12-14',
        backfillCursor: '2026-12-01',
        backfillComplete: false,
      }),
    ).toBe(false)

    // Another property starts the history over.
    const switched = await pick(siteId, 'https://www.example.com/')
    expect(switched).toMatchObject({
      syncedThrough: null,
      backfillCursor: null,
      backfillComplete: false,
    })
  })

  it('stops polling when Google refuses the grant, until the owner connects again', async () => {
    const siteId = await makeSite()
    await authorize(siteId)
    const row = await pick(siteId)
    const at = new Date()
    expect(
      await recordSearchConsoleSync(db, {
        siteId,
        connectedAt: row.connectedAt,
        property: PROPERTY,
        at,
        error: 'unauthorized',
        nextSyncAt: new Date(at.getTime() + 3_600_000),
      }),
    ).toBe(true)
    const stopped = await readSearchConsoleConnection(db, siteId)
    expect(stopped).toMatchObject({
      status: 'needs_reconnect',
      lastError: 'unauthorized',
      lastSyncedAt: null,
    })
    const due = await listDueSearchConsoleConnections(db, {
      now: new Date(at.getTime() + 7_200_000),
      limit: 50,
    })
    expect(due.map((r) => r.siteId)).not.toContain(siteId)

    // A transient error keeps it active, and a success clears the error.
    const back = await authorize(
      siteId,
      { property: PROPERTY, permissionLevel: 'siteOwner' },
      new Date(Date.now() + 1000),
    )
    await recordSearchConsoleSync(db, {
      siteId,
      connectedAt: back.connectedAt,
      property: PROPERTY,
      at,
      error: 'rate_limited',
      nextSyncAt: at,
    })
    expect(await readSearchConsoleConnection(db, siteId)).toMatchObject({
      status: 'active',
      lastError: 'rate_limited',
    })
    await recordSearchConsoleSync(db, {
      siteId,
      connectedAt: back.connectedAt,
      property: PROPERTY,
      at,
      error: null,
      nextSyncAt: at,
    })
    expect(await readSearchConsoleConnection(db, siteId)).toMatchObject({
      lastError: null,
      lastSyncedAt: at,
    })
  })

  it('lists undecryptable and misconfigured connections at start-up whatever their schedule', async () => {
    const siteId = await makeSite()
    await authorize(siteId)
    const row = await pick(siteId)
    const later = new Date(Date.now() + 86_400_000)
    await recordSearchConsoleSync(db, {
      siteId,
      connectedAt: row.connectedAt,
      property: PROPERTY,
      at: new Date(),
      error: 'misconfigured',
      nextSyncAt: later,
    })
    const now = new Date()
    expect(
      (await listDueSearchConsoleConnections(db, { now, limit: 50 })).map((r) => r.siteId),
    ).not.toContain(siteId)
    expect(
      (
        await listDueSearchConsoleConnections(db, { now, limit: 50, includeUndecryptable: true })
      ).map((r) => r.siteId),
    ).toContain(siteId)
  })

  it('returns the ciphertext on disconnect and audits neither it nor the property', async () => {
    const siteId = await makeSite()
    await authorize(siteId)
    await pick(siteId)
    expect(await deleteSearchConsoleConnection(db, { siteId, actorUserId: ownerId })).toEqual({
      deleted: true,
      encryptedRefreshToken: TOKEN_CIPHERTEXT,
    })
    expect(await readSearchConsoleConnection(db, siteId)).toBeNull()
    expect(await deleteSearchConsoleConnection(db, { siteId, actorUserId: ownerId })).toEqual({
      deleted: false,
    })
    const audits = await pool.query<{ action: string; metadata: unknown }>(
      `SELECT action, metadata FROM audit_logs WHERE site_id = $1 AND action LIKE 'site.search_console.%' ORDER BY occurred_at`,
      [siteId],
    )
    expect(audits.rows.map((r) => r.action)).toEqual([
      'site.search_console.connected',
      'site.search_console.property_selected',
      'site.search_console.disconnected',
    ])
    const text = JSON.stringify(audits.rows)
    expect(text).not.toContain(TOKEN_CIPHERTEXT)
    expect(text).not.toContain('example.com')
  })

  it('drops the token when the site’s deletion starts, refuses a save after it, and purges what is left', async () => {
    const siteId = await makeSite()
    await authorize(siteId)
    await pick(siteId)
    await startSiteDeletion(db, { siteId, requestedByUserId: ownerId })
    expect(await readSearchConsoleConnection(db, siteId)).toBeNull()
    const refused = await saveSearchConsoleAuthorization(db, {
      siteId,
      encryptedRefreshToken: TOKEN_CIPHERTEXT,
      keyVersion: 'k1',
      keepProperty: null,
      actorUserId: ownerId,
    })
    expect(refused).toEqual({ ok: false, conflict: 'site_unavailable' })
    const purged = await purgeSitePostgres(db, { siteId })
    expect(purged.deleted['search_console_connections']).toBe(0)
  })

  it('refuses an active connection without a property, and an unordered range', async () => {
    const siteId = await makeSite()
    await authorize(siteId)
    await expect(
      pool.query(`UPDATE search_console_connections SET status = 'active' WHERE site_id = $1`, [
        siteId,
      ]),
    ).rejects.toThrow(/search_console_connections_active_property_check/)
    await expect(
      pool.query(
        `UPDATE search_console_connections SET synced_through = '2026-01-01', backfill_cursor = '2026-02-01' WHERE site_id = $1`,
        [siteId],
      ),
    ).rejects.toThrow(/search_console_connections_range_check/)
    await expect(
      pool.query(
        `UPDATE search_console_connections SET property = 'example.com' WHERE site_id = $1`,
        [siteId],
      ),
    ).rejects.toThrow(/search_console_connections_property_check/)
  })
})
