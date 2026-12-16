import {
  addMember,
  advanceSearchConsoleRange,
  createDatabase,
  createPool,
  createSiteWithOwner,
  deleteSearchConsoleConnection,
  listDueSearchConsoleConnections,
  newId,
  claimFinalizerSite,
  purgeAccountPostgres,
  purgeSitePostgres,
  readSearchConsoleConnection,
  recordSearchConsoleSync,
  removeMember,
  saveSearchConsoleAuthorization,
  selectSearchConsoleProperty,
  startSiteDeletion,
  transferSiteOwnership,
  updateMemberRole,
  type Database,
} from '@openanalytics/postgres'
import type { SearchConsoleRowInsert, SearchConsoleStore } from '@openanalytics/clickhouse'
import { searchConsoleCredentialAad } from '@openanalytics/domain'
import {
  createCredentialVault,
  type GoogleSearchConsoleClient,
  type SearchAnalyticsInput,
} from '@openanalytics/integrations'
import type { Metrics } from '@openanalytics/observability'
import { createCapturedLogger } from '@openanalytics/testkit'
import { randomBytes } from 'node:crypto'
import { Client, type Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSearchConsoleFence } from '../../apps/worker/src/search-console/fence.ts'
import { syncSearchConsoleOnce } from '../../apps/worker/src/search-console/sync.ts'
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
 * 9. Whose Google account it is: the connection names the owner who
 *    authorized it, only they pick its property, and it goes -- token and all
 *    -- in the transaction that ends their ownership of the site, whichever
 *    way that happens.
 * 10. A site deletion and the worker's sync: nothing is written for a site
 *    whose deletion has started, and an insert and the purge exclude each
 *    other through the site's lease.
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

  describe('whose Google account it is', () => {
    const makeUser = async (): Promise<string> => {
      const id = newId()
      await pool.query(
        `INSERT INTO users (id, name, email, email_verified) VALUES ($1, 'Co', $2, true)`,
        [id, `${id}@example.com`],
      )
      return id
    }

    /** A site `ownerId` owns of record, with a second owner who connected Google. */
    const connectedByCoOwner = async () => {
      const siteId = await makeSite()
      const coOwner = await makeUser()
      await addMember(db, { siteId, userId: coOwner, role: 'owner' })
      const saved = await saveSearchConsoleAuthorization(db, {
        siteId,
        encryptedRefreshToken: TOKEN_CIPHERTEXT,
        keyVersion: 'k1',
        keepProperty: { property: PROPERTY, permissionLevel: 'siteOwner' },
        actorUserId: coOwner,
      })
      if (!saved.ok) throw new Error(`save refused: ${saved.conflict}`)
      return { siteId, coOwner, connection: saved.connection }
    }

    const tokenRows = async (siteId: string) =>
      (await pool.query(`SELECT 1 FROM search_console_connections WHERE site_id = $1`, [siteId]))
        .rowCount

    it('records who authorized it, and a reconnect by another owner makes it theirs', async () => {
      const { siteId, coOwner, connection } = await connectedByCoOwner()
      expect(connection.authorizedByUserId).toBe(coOwner)
      expect((await authorize(siteId)).authorizedByUserId).toBe(ownerId)
    })

    it('refuses a save by somebody who is not an owner of the site', async () => {
      const siteId = await makeSite()
      const admin = await makeUser()
      await addMember(db, { siteId, userId: admin, role: 'admin' })
      for (const actorUserId of [admin, await makeUser()]) {
        expect(
          await saveSearchConsoleAuthorization(db, {
            siteId,
            encryptedRefreshToken: TOKEN_CIPHERTEXT,
            keyVersion: 'k1',
            keepProperty: null,
            actorUserId,
          }),
        ).toEqual({ ok: false, conflict: 'not_owner' })
      }
      expect(await tokenRows(siteId)).toBe(0)
    })

    it('lets only the authorizing owner pick the property', async () => {
      const { siteId, coOwner } = await connectedByCoOwner()
      expect(
        await selectSearchConsoleProperty(db, {
          siteId,
          property: 'sc-domain:another-client.test',
          permissionLevel: 'siteOwner',
          actorUserId: ownerId,
        }),
      ).toBeNull()
      expect((await readSearchConsoleConnection(db, siteId))?.property).toBe(PROPERTY)
      expect(
        (
          await selectSearchConsoleProperty(db, {
            siteId,
            property: 'sc-domain:example.org',
            permissionLevel: 'siteOwner',
            actorUserId: coOwner,
          })
        )?.property,
      ).toBe('sc-domain:example.org')
    })

    it('goes when the authorizing owner is removed from the site', async () => {
      const { siteId, coOwner } = await connectedByCoOwner()
      await removeMember(db, { siteId, userId: coOwner, actorUserId: ownerId })
      expect(await tokenRows(siteId)).toBe(0)
      const audits = await pool.query<{ actor_type: string; metadata: unknown }>(
        `SELECT actor_type, metadata FROM audit_logs
          WHERE site_id = $1 AND action = 'site.search_console.disconnected'`,
        [siteId],
      )
      expect(audits.rows).toEqual([
        { actor_type: 'system', metadata: { reason: 'authorizer_lost_ownership' } },
      ])
    })

    it('goes when the authorizing owner is demoted', async () => {
      const { siteId, coOwner } = await connectedByCoOwner()
      await updateMemberRole(db, { siteId, userId: coOwner, role: 'admin', actorUserId: ownerId })
      expect(await tokenRows(siteId)).toBe(0)
    })

    it('goes when the authorizing owner is cut over by a successor', async () => {
      const siteId = await makeSite()
      const successor = await makeUser()
      await addMember(db, { siteId, userId: successor, role: 'owner' })
      await authorize(siteId, { property: PROPERTY, permissionLevel: 'siteOwner' })
      await db.transaction(async (tx) => {
        await transferSiteOwnership(tx, {
          siteId,
          successorUserId: successor,
          actorUserId: successor,
          mode: 'removal_cutover',
        })
      })
      expect(await tokenRows(siteId)).toBe(0)
    })

    it('goes when the authorizing owner deletes their account', async () => {
      const { siteId, coOwner } = await connectedByCoOwner()
      await purgeAccountPostgres(db, { userId: coOwner })
      expect(await tokenRows(siteId)).toBe(0)
    })

    it('stays when somebody else leaves, and when ownership is handed over', async () => {
      const { siteId, coOwner } = await connectedByCoOwner()
      const third = await makeUser()
      await addMember(db, { siteId, userId: third, role: 'owner' })
      await updateMemberRole(db, { siteId, userId: third, role: 'viewer', actorUserId: ownerId })
      await removeMember(db, { siteId, userId: third, actorUserId: ownerId })
      // A handover keeps the previous owner of record as an owner member.
      await db.transaction(async (tx) => {
        await transferSiteOwnership(tx, {
          siteId,
          successorUserId: coOwner,
          actorUserId: coOwner,
          mode: 'voluntary_handover',
        })
      })
      expect((await readSearchConsoleConnection(db, siteId))?.authorizedByUserId).toBe(coOwner)
    })
  })

  describe('a site deletion and the sync', () => {
    const vault = createCredentialVault(
      JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
    )

    /** The database's clock: Docker's can differ from this host's. */
    const databaseNow = async (): Promise<Date> =>
      (await pool.query<{ now: Date }>(`SELECT now() AS now`)).rows[0]!.now

    /** A connected site, active and due, with a token this vault can read. */
    const syncable = async (): Promise<string> => {
      const siteId = await makeSite()
      const encrypted = vault.encrypt('refresh-token', searchConsoleCredentialAad({ siteId }))
      const saved = await saveSearchConsoleAuthorization(db, {
        siteId,
        encryptedRefreshToken: encrypted.stored,
        keyVersion: encrypted.keyVersion,
        keepProperty: { property: PROPERTY, permissionLevel: 'siteOwner' },
        actorUserId: ownerId,
      })
      if (!saved.ok) throw new Error(`save refused: ${saved.conflict}`)
      return siteId
    }

    /** Google with one row per dataset a day; `onQuery` runs before each answer. */
    const google = (
      onQuery: (input: SearchAnalyticsInput) => Promise<void>,
    ): GoogleSearchConsoleClient => ({
      exchangeCode: async () => {
        throw new Error('not reached')
      },
      listProperties: async () => {
        throw new Error('not reached')
      },
      revoke: async () => false,
      refreshAccessToken: async () => ({ ok: true, accessToken: 'access-token' }),
      query: async (input) => {
        await onQuery(input)
        const single = input.startDate === input.endDate
        return {
          ok: true,
          rows: [
            {
              date: input.endDate,
              query: single ? 'q' : '',
              page: '',
              country: '',
              device: '',
              clicks: 5,
              impressions: 50,
              position: 2.5,
            },
          ],
          skipped: 0,
          pages: 1,
          capped: false,
        }
      },
    })

    const recordingStore = (beforeInsert?: (siteId: string) => Promise<void>) => {
      const inserted: SearchConsoleRowInsert[] = []
      const store: SearchConsoleStore = {
        writeDataset: async (write) => {
          await beforeInsert?.(write.siteId)
          inserted.push(...write.rows)
          return { token: 't' }
        },
        insertRows: async () => {
          throw new Error('the worker writes whole datasets')
        },
        close: async () => {},
      }
      return { store, inserted }
    }

    const metrics = {
      increment: () => {},
      gauge: () => {},
      observe: () => {},
    } as unknown as Metrics

    const run = async (
      client: GoogleSearchConsoleClient,
      store: SearchConsoleStore,
      siteIds: readonly string[],
    ) => {
      const now = new Date((await databaseNow()).getTime() + 60_000)
      // Only this test's sites: the schema is shared with the tests above,
      // and their connections are due too.
      await pool.query(
        `UPDATE search_console_connections SET next_sync_at = 'infinity' WHERE NOT (site_id = ANY($1::uuid[]))`,
        [siteIds],
      )
      return await syncSearchConsoleOnce({
        db,
        logger: createCapturedLogger().logger,
        metrics,
        client,
        store,
        fence: createSearchConsoleFence({ db, claimedBy: 'search-console:test', now: () => now }),
        vault,
        daysPerSync: 1,
        leaseWaitMs: 0,
        now: () => now,
      })
    }

    it('writes nothing for a site deleted while the worker was busy with the one before it', async () => {
      const first = await syncable()
      const second = await syncable()
      // Soonest first, then by id: whichever the worker reaches last is the
      // one deleted while it is still reading the other from Google.
      const [early, late] = [first, second].sort()
      let deleted = false
      const { store, inserted } = recordingStore()
      const result = await run(
        google(async (input) => {
          if (deleted || input.startDate !== input.endDate) return
          deleted = true
          await startSiteDeletion(db, { siteId: late!, requestedByUserId: ownerId })
        }),
        store,
        [early!, late!],
      )
      expect(deleted).toBe(true)
      expect(result.sites).toBe(2)
      expect([...new Set(inserted.map((row) => row.site_id))]).toEqual([early])
    })

    it('stops in the middle of a site whose deletion starts between two inserts', async () => {
      const siteId = await syncable()
      let started = false
      const { store, inserted } = recordingStore()
      await run(
        google(async (input) => {
          // The day's third dataset: two have been written by now.
          if (input.startDate === input.endDate && input.dataset === 'page' && !started) {
            started = true
            await startSiteDeletion(db, { siteId, requestedByUserId: ownerId })
          }
        }),
        store,
        [siteId],
      )
      expect(started).toBe(true)
      expect(inserted.map((row) => row.dataset)).toEqual(['totals', 'query'])
    })

    it('holds the site’s lease for the insert, so a purge cannot start under it', async () => {
      const siteId = await syncable()
      const during: (boolean | null)[] = []
      const { store, inserted } = recordingStore(async () => {
        // What a deletion's `finalizer_fence` phase does, and again before
        // every purge phase: null means it waits.
        const at = new Date((await databaseNow()).getTime() + 60_000)
        const claim = await claimFinalizerSite(db, {
          siteId,
          claimedBy: 'deletion:job-1',
          leaseTtlMs: 60_000,
          now: at,
        })
        during.push(claim === null ? null : true)
      })
      await run(
        google(async () => {}),
        store,
        [siteId],
      )
      expect(inserted.length).toBeGreaterThan(0)
      expect(during.length).toBeGreaterThan(0)
      expect(during.every((claim) => claim === null)).toBe(true)
      // And released after it: the deletion's next poll takes the lease.
      const after = await claimFinalizerSite(db, {
        siteId,
        claimedBy: 'deletion:job-1',
        leaseTtlMs: 60_000,
        now: new Date((await databaseNow()).getTime() + 60_000),
      })
      expect(after).not.toBeNull()
    })

    it('writes nothing while a deletion holds the lease, and leaves the site due', async () => {
      const siteId = await syncable()
      const at = new Date((await databaseNow()).getTime() + 60_000)
      await claimFinalizerSite(db, {
        siteId,
        claimedBy: 'deletion:job-2',
        leaseTtlMs: 600_000,
        now: at,
      })
      const { store, inserted } = recordingStore()
      const before = (await readSearchConsoleConnection(db, siteId))?.nextSyncAt
      const result = await run(
        google(async () => {}),
        store,
        [siteId],
      )
      expect(result).toEqual({ sites: 1, failed: 0, days: 0 })
      expect(inserted).toEqual([])
      expect((await readSearchConsoleConnection(db, siteId))?.nextSyncAt).toEqual(before)
    })
  })
})
