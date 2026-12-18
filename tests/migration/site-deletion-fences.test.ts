import {
  DELETION_CLICKHOUSE_TARGETS,
  SITE_DELETION_TARGETS,
  SITE_DELETION_VOCABULARY,
} from '@openanalytics/domain'
import {
  claimNextAlertDelivery,
  createAlertChannel,
  createDatabase,
  createPool,
  createSiteWithOwner,
  enqueueOutbox,
  finalizeSiteDeletion,
  listDeletionTargets,
  newId,
  purgeSitePostgres,
  readSiteMemberId,
  reconcileSiteDeletionTargets,
  recordAlert,
  setAlertEmailOptIn,
  startSiteDeletion,
  type Database,
} from '@openanalytics/postgres'
import { createRecordingMetrics } from '@openanalytics/observability'
import { createCapturedLogger } from '@openanalytics/testkit'
import { Client, type Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createAlertsDeliveryStore,
  deliverAlertsOnce,
} from '../../apps/worker/src/alerts/deliver.ts'
import { executeSiteDeletion } from '../../apps/worker/src/jobs/site-deletion.ts'
import { applyPostgresStreams } from '../support/postgres-streams.ts'

/**
 * Two things a site deletion has to be fenced against, on a real Postgres.
 *
 * **An alert email.** The email channel renders a message -- the site's name,
 * its numbers, a sale's amount -- and leaves it in the shared outbox for the
 * mail drain. The outbox belongs to no site, so nothing purged it: a deleted
 * site's rendered alerts stayed in the database. And a delivery claimed a
 * moment before the deletion started could put one there afterwards.
 *
 * **A worker from another release.** The target snapshot is written by
 * whichever API started the deletion and worked by whichever worker claims
 * the job, and during an upgrade those are not the same build. An older API
 * writes a snapshot without the targets this release added. An older worker
 * handed a newer snapshot settles the ClickHouse targets it has never heard
 * of as "retired" and marks the Postgres ones completed after a purge that
 * did not touch them -- and then writes the tombstone over data that is still
 * there.
 */

const CONNECTION_STRING = process.env['TEST_POSTGRES_URL']
const describeIfPostgres = CONNECTION_STRING ? describe : describe.skip

const PACE = { private: 0, group: 0 }

/** Targets a worker of the last release before the vocabulary was versioned
 * (v0.11.1) has never heard of. The last two Postgres names and the Redis one
 * arrived with vocabulary 3 (customer emails, Postgres 0064). */
const UNKNOWN_TO_OLD_WORKER = {
  redis: ['identity_email_inbox'],
  clickhouse: [
    'search_console_rows',
    'crawler_hits',
    'crawler_hits_15m',
    'visitor_first_seen',
    'history_events',
    'history_sessions',
    'history_attributions',
    'history_crawler_hits',
  ],
  postgres: [
    'search_console_connections',
    'alert_rules',
    'alert_channels',
    'alert_email_recipients',
    'alert_telegram_links',
    'alert_events',
    'alert_deliveries',
    'alert_email_outbox',
    'history_emails',
    'identity_emails',
    'revenue_customer_email_inbox',
  ],
}

describeIfPostgres('site deletion fences', () => {
  const connectionString = CONNECTION_STRING as string
  const schemaName = `delfence_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let pool: Pool
  let db: Database
  let ownerId: string

  const makeSite = async (): Promise<string> => {
    const { siteId } = await createSiteWithOwner(db, {
      slug: `s-${newId()}`,
      name: 'Confidential Shop',
      ownerUserId: ownerId,
    })
    return siteId
  }

  /** The database's clock: Docker's can differ from this host's. */
  const databaseNow = async (): Promise<Date> =>
    (await pool.query<{ now: Date }>(`SELECT now() AS now`)).rows[0]!.now

  const emailChannel = async (siteId: string) => {
    const created = await createAlertChannel(db, {
      siteId,
      kind: 'email',
      label: 'Email',
      includeRevenue: true,
      actorUserId: ownerId,
    })
    if (!created.ok) throw new Error(created.conflict)
    const memberId = await readSiteMemberId(db, { siteId, userId: ownerId })
    await setAlertEmailOptIn(db, { siteId, memberId: memberId ?? '', subscribed: true })
    return created.channel
  }

  const recordSale = async (siteId: string, channelId: string, at: Date): Promise<void> => {
    await recordAlert(db, {
      siteId,
      event: 'sale',
      dedupeKey: `charge:stripe:${newId()}`,
      title: 'New sale: $1,234.00',
      payload: { amount_minor: 123_400, currency: 'usd', product: 'Confidential Plan' },
      isRevenue: true,
      occurredAt: at,
      channels: [{ id: channelId, kind: 'email', label: 'Email' }],
    })
  }

  /** One drain of the production delivery store, scoped to a site. */
  const deliver = async (
    siteId: string,
    now: Date,
    afterClaim?: () => Promise<void>,
  ): Promise<void> => {
    const real = createAlertsDeliveryStore(db)
    await deliverAlertsOnce({
      store: {
        ...real,
        claim: async (at) => {
          const claimed = await claimNextAlertDelivery(db, {
            now: at,
            leaseMs: 60_000,
            hourlyLimit: 30,
            telegramPaceMs: PACE,
            siteId,
          })
          if (claimed !== null) await afterClaim?.()
          return claimed
        },
      },
      vault: undefined,
      telegram: async () => null,
      webhook: async () => ({ ok: true, status: 200 }),
      logger: createCapturedLogger().logger,
      appBaseUrl: undefined,
      now: () => now,
    })
  }

  const alertEmails = async (siteId: string) =>
    (
      await pool.query<{ id: string; payload: { html: string; subject: string } }>(
        `SELECT id, payload FROM outbox
          WHERE topic = 'email.send' AND payload -> 'alert' ->> 'site_id' = $1`,
        [siteId],
      )
    ).rows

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
    ownerId = newId()
    await pool.query(
      `INSERT INTO users (id, name, email, email_verified) VALUES ($1, 'U', $2, true)`,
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

  describe('the alert emails in the outbox', () => {
    it('are removed by the purge, counted, and nobody else’s mail is touched', async () => {
      const siteId = await makeSite()
      const other = await makeSite()
      const now = new Date((await databaseNow()).getTime() + 1_000)
      for (const id of [siteId, other]) {
        const channel = await emailChannel(id)
        await recordSale(id, channel.id, now)
        await deliver(id, now)
      }
      // Mail that is not an alert, and so names no site: a sign-in link.
      const signIn = await enqueueOutbox(db, {
        topic: 'email.send',
        payload: { kind: 'magic_link', to: 'someone@example.com', subject: 'Sign in' },
        idempotencyKey: `magic:${newId()}`,
      })

      const queued = await alertEmails(siteId)
      expect(queued).toHaveLength(1)
      // What is at stake: the rendered message, with the sale in it.
      expect(queued[0]?.payload.html).toContain('1,234.00')

      await startSiteDeletion(db, { siteId, requestedByUserId: ownerId })
      const result = await purgeSitePostgres(db, { siteId })

      expect(await alertEmails(siteId)).toEqual([])
      expect(result.deleted['alert_email_outbox']).toBe(1)
      expect(await alertEmails(other)).toHaveLength(1)
      const survivors = await pool.query(`SELECT 1 FROM outbox WHERE id = $1`, [signIn.id])
      expect(survivors.rowCount).toBe(1)
    })

    it('are a target of the snapshot', async () => {
      expect(SITE_DELETION_TARGETS).toContainEqual({
        store: 'postgres',
        target: 'alert_email_outbox',
      })
    })

    it('cannot be queued by a delivery that was claimed before the deletion started', async () => {
      const siteId = await makeSite()
      const channel = await emailChannel(siteId)
      const now = new Date((await databaseNow()).getTime() + 1_000)
      await recordSale(siteId, channel.id, now)

      // The worker holds the delivery, the channel as it read it and all;
      // then the site is deleted; then the worker renders and queues.
      await deliver(siteId, now, async () => {
        await startSiteDeletion(db, { siteId, requestedByUserId: ownerId })
      })

      expect(await alertEmails(siteId)).toEqual([])
    })
  })

  describe('a worker or an API from another release', () => {
    const targetRows = async (requestId: string) =>
      (
        await pool.query<{
          store: string
          target: string
          phase: string
          verified: boolean
          mutation_id: string | null
          verification: Record<string, unknown> | null
        }>(
          `SELECT store, target, phase, verified, mutation_id, verification
             FROM deletion_targets WHERE deletion_request_id = $1 ORDER BY store, target`,
          [requestId],
        )
      ).rows

    /** A deletion whose acceptance window has already closed. */
    const startedLongAgo = async (siteId: string) =>
      await startSiteDeletion(db, {
        siteId,
        requestedByUserId: ownerId,
        now: new Date((await databaseNow()).getTime() - 3_600_000),
      })

    /** The snapshot as the API of the previous release writes it. */
    const dropUnknownTargets = async (requestId: string): Promise<void> => {
      for (const [store, targets] of Object.entries(UNKNOWN_TO_OLD_WORKER)) {
        await pool.query(
          `DELETE FROM deletion_targets
            WHERE deletion_request_id = $1 AND store = $2 AND target = ANY($3)`,
          [requestId, store, targets],
        )
      }
    }

    /**
     * What the previous release's worker leaves behind when it works a
     * snapshot of this one. Every statement is that worker's own: it settles
     * a ClickHouse target outside its vocabulary as retired, and completes
     * every outstanding Postgres target after its own purge with whatever
     * count it has, which for a table it never deleted from is zero.
     */
    const oldWorkerWorksEverything = async (requestId: string): Promise<void> => {
      await pool.query(
        `UPDATE deletion_targets
            SET phase = 'completed', verified = true, attempts = attempts + 1,
                verification = CASE
                  WHEN store = 'clickhouse' AND target = ANY($2)
                    THEN jsonb_build_object('count', 0, 'mutation_id', NULL, 'retired',
                           'target left the deletion vocabulary: its table was dropped by a migration')
                  WHEN store = 'clickhouse'
                    THEN jsonb_build_object('count', 0, 'mutation_id', 'mut-old')
                  WHEN store = 'postgres' THEN jsonb_build_object('deleted', 0)
                  WHEN store = 'object' THEN verification
                  ELSE jsonb_build_object('done', true)
                END,
                mutation_id = CASE
                  WHEN store = 'clickhouse' AND NOT (target = ANY($2)) THEN 'mut-old'
                END
          WHERE deletion_request_id = $1`,
        [requestId, UNKNOWN_TO_OLD_WORKER.clickhouse],
      )
    }

    /** The previous release's `finalizeSiteDeletion`, statement for statement. */
    const oldWorkerWritesTombstone = async (requestId: string, siteId: string): Promise<void> => {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await client.query(`DELETE FROM session_finalizer_state WHERE site_id = $1`, [siteId])
        await client.query(
          `UPDATE sites SET status = 'deleted', name = '', slug = $2, updated_at = now()
            WHERE id = $1`,
          [siteId, `deleted-${siteId}`],
        )
        await client.query(
          `UPDATE deletion_requests SET status = 'completed', completed_at = now() WHERE id = $1`,
          [requestId],
        )
        await client.query('COMMIT')
      } catch (err) {
        await client.query('ROLLBACK')
        throw err
      } finally {
        client.release()
      }
    }

    const fakeRedis = () => ({
      lrange: async () => await Promise.resolve([] as string[]),
      zrange: async () => await Promise.resolve([] as string[]),
      xdel: async () => await Promise.resolve(0),
      del: async () => await Promise.resolve(0),
      hlen: async () => await Promise.resolve(0),
      srem: async () => await Promise.resolve(0),
    })

    const runWorker = async (requestId: string, siteId: string, phase: string | null) => {
      const submitted: string[] = []
      const phases: string[] = []
      const { logger, find } = createCapturedLogger()
      let current = phase
      // The job is re-claimed until it settles, as the runner would.
      for (let claim = 0; claim < 6; claim += 1) {
        const outcome = await executeSiteDeletion({
          job: {
            id: 'job-fence',
            type: 'site_deletion',
            subjectId: siteId,
            payload: { deletion_request_id: requestId },
            phase: current,
            attempts: 1,
            claimedBy: 'w-new',
            leaseExpiresAt: new Date(),
            createdAt: new Date(),
          },
          db,
          logger,
          metrics: createRecordingMetrics(),
          resources: {
            deletionPolicy: {
              siteQueueIndexTtlDays: 2,
              ingestConfigCacheTtlSeconds: 30,
              deletionAcceptanceMarginMs: 30_000,
              ceilingAlertConsecutiveDays: 3,
              leaseTtlMs: 60_000,
            },
            queue: fakeRedis(),
            realtime: fakeRedis(),
            clickhouse: {
              submitSiteDelete: async (table: string) => {
                submitted.push(table)
                return await Promise.resolve({ mutationId: `mut-${table}` })
              },
              pollMutation: async () =>
                await Promise.resolve({ done: true, failReason: null, missing: false }),
              countSiteRows: async () => await Promise.resolve(0),
            },
          },
          extendLease: async () => await Promise.resolve(true),
          updatePhase: async (next: string) => {
            phases.push(next)
            current = next
            return await Promise.resolve(true)
          },
        } as unknown as Parameters<typeof executeSiteDeletion>[0])
        if (outcome === 'succeeded') return { outcome, submitted, phases, find }
      }
      return { outcome: 'unsettled' as const, submitted, phases, find }
    }

    const statusOf = async (siteId: string, requestId: string) => ({
      site: (
        await pool.query<{ status: string }>(`SELECT status FROM sites WHERE id = $1`, [siteId])
      ).rows[0]?.status,
      request: (
        await pool.query<{ status: string }>(`SELECT status FROM deletion_requests WHERE id = $1`, [
          requestId,
        ])
      ).rows[0]?.status,
    })

    it('the database names the vocabulary this build declares', async () => {
      const { rows } = await pool.query<{ required: number }>(
        `SELECT site_deletion_vocabulary() AS required`,
      )
      expect(rows[0]?.required).toBe(SITE_DELETION_VOCABULARY)
    })

    it('reconcile adds the targets an older API left out of the snapshot', async () => {
      const siteId = await makeSite()
      const started = await startSiteDeletion(db, { siteId, requestedByUserId: ownerId })
      await dropUnknownTargets(started.deletionRequestId)
      expect(await targetRows(started.deletionRequestId)).toHaveLength(
        SITE_DELETION_TARGETS.length - Object.values(UNKNOWN_TO_OLD_WORKER).flat().length,
      )

      const first = await reconcileSiteDeletionTargets(db, {
        deletionRequestId: started.deletionRequestId,
        siteId,
      })
      expect(first.added.map((target) => `${target.store}:${target.target}`).sort()).toEqual(
        Object.entries(UNKNOWN_TO_OLD_WORKER)
          .flatMap(([store, targets]) => targets.map((target) => `${store}:${target}`))
          .sort(),
      )
      expect(first.reset).toEqual([])
      const rows = await targetRows(started.deletionRequestId)
      expect(rows).toHaveLength(SITE_DELETION_TARGETS.length)
      expect(rows.every((row) => row.phase === 'pending' && !row.verified)).toBe(true)

      // And it is a no-op the second time.
      const second = await reconcileSiteDeletionTargets(db, {
        deletionRequestId: started.deletionRequestId,
        siteId,
      })
      expect(second).toEqual({ added: [], reset: [] })
    })

    it('reconcile reopens what an older worker settled without doing', async () => {
      const siteId = await makeSite()
      const started = await startSiteDeletion(db, { siteId, requestedByUserId: ownerId })
      await oldWorkerWorksEverything(started.deletionRequestId)

      const result = await reconcileSiteDeletionTargets(db, {
        deletionRequestId: started.deletionRequestId,
        siteId,
      })
      const reopened = result.reset.map((target) => `${target.store}:${target.target}`).sort()
      // Every Postgres target (a purge by a build that did not say which
      // vocabulary it ran proves nothing about a table it may not know), the
      // ClickHouse targets settled as retired that are not retired, and the
      // Redis target that worker has no purge for: it completed it having
      // deleted nothing.
      expect(reopened).toEqual(
        [
          ...UNKNOWN_TO_OLD_WORKER.clickhouse.map((target) => `clickhouse:${target}`),
          ...UNKNOWN_TO_OLD_WORKER.redis.map((target) => `redis:${target}`),
          ...SITE_DELETION_TARGETS.filter((target) => target.store === 'postgres').map(
            (target) => `postgres:${target.target}`,
          ),
        ].sort(),
      )

      const rows = await targetRows(started.deletionRequestId)
      const state = (store: string, target: string) =>
        rows.find((row) => row.store === store && row.target === target)
      expect(state('clickhouse', 'visitor_first_seen')).toMatchObject({
        phase: 'pending',
        verified: false,
        mutation_id: null,
      })
      expect(state('postgres', 'alert_events')).toMatchObject({ phase: 'pending', verified: false })
      // What the older worker recorded is kept beside the reopened target.
      expect(state('postgres', 'site_members')?.verification).toEqual({
        superseded: { deleted: 0 },
      })
      // A mutation it really ran and counted stays settled.
      expect(state('clickhouse', 'events_raw')).toMatchObject({
        phase: 'completed',
        verified: true,
        mutation_id: 'mut-old',
      })
      expect(state('redis', 'queue_index')).toMatchObject({ phase: 'completed', verified: true })
    })

    it('reconcile leaves alone what this build completed', async () => {
      const siteId = await makeSite()
      const started = await startedLongAgo(siteId)
      const run = await runWorker(started.deletionRequestId, siteId, null)
      expect(run.outcome).toBe('succeeded')
      // Reopen the request only, to ask the question of a finished snapshot.
      const result = await reconcileSiteDeletionTargets(db, {
        deletionRequestId: started.deletionRequestId,
        siteId,
      })
      expect(result).toEqual({ added: [], reset: [] })
    })

    it('an older worker cannot write the tombstone', async () => {
      const siteId = await makeSite()
      const started = await startSiteDeletion(db, { siteId, requestedByUserId: ownerId })
      await oldWorkerWorksEverything(started.deletionRequestId)

      await expect(
        oldWorkerWritesTombstone(started.deletionRequestId, siteId),
      ).rejects.toMatchObject({ code: 'OA003' })
      // Its whole transaction went with it: the site is not a tombstone.
      expect(await statusOf(siteId, started.deletionRequestId)).toEqual({
        site: 'deleting',
        request: 'pending',
      })
    })

    it('this build can, and only by declaring the vocabulary', async () => {
      const siteId = await makeSite()
      const started = await startSiteDeletion(db, { siteId, requestedByUserId: ownerId })
      await finalizeSiteDeletion(db, { deletionRequestId: started.deletionRequestId, siteId })
      expect(await statusOf(siteId, started.deletionRequestId)).toEqual({
        site: 'deleted',
        request: 'completed',
      })
      // A failure or a revival is not a completion and is not fenced.
      const other = await makeSite()
      const second = await startSiteDeletion(db, { siteId: other, requestedByUserId: ownerId })
      await pool.query(`UPDATE deletion_requests SET status = 'failed' WHERE id = $1`, [
        second.deletionRequestId,
      ])
    })

    it('a snapshot from an older API is completed and worked in full by this worker', async () => {
      const siteId = await makeSite()
      const channel = await emailChannel(siteId)
      const now = new Date((await databaseNow()).getTime() + 1_000)
      await recordSale(siteId, channel.id, now)
      await deliver(siteId, now)
      const started = await startedLongAgo(siteId)
      await dropUnknownTargets(started.deletionRequestId)

      const run = await runWorker(started.deletionRequestId, siteId, null)

      expect(run.outcome).toBe('succeeded')
      expect([...run.submitted].sort()).toEqual([...DELETION_CLICKHOUSE_TARGETS].sort())
      const rows = await targetRows(started.deletionRequestId)
      expect(rows).toHaveLength(SITE_DELETION_TARGETS.length)
      expect(rows.every((row) => row.phase === 'completed' && row.verified)).toBe(true)
      expect(await alertEmails(siteId)).toEqual([])
      expect(await statusOf(siteId, started.deletionRequestId)).toEqual({
        site: 'deleted',
        request: 'completed',
      })
    })

    it('a snapshot an older worker "finished" is redone before the tombstone', async () => {
      const siteId = await makeSite()
      const channel = await emailChannel(siteId)
      const now = new Date((await databaseNow()).getTime() + 1_000)
      await recordSale(siteId, channel.id, now)
      await deliver(siteId, now)
      const started = await startedLongAgo(siteId)
      // The older worker ran every phase. Its Postgres purge does not know the
      // alert tables or the outbox, so the site's alert history is still here.
      await oldWorkerWorksEverything(started.deletionRequestId)
      await expect(
        oldWorkerWritesTombstone(started.deletionRequestId, siteId),
      ).rejects.toMatchObject({ code: 'OA003' })
      expect(await alertEmails(siteId)).toHaveLength(1)

      // This worker takes the job where the older one left it.
      const run = await runWorker(started.deletionRequestId, siteId, 'verify_finalize')

      expect(run.outcome).toBe('succeeded')
      expect([...run.submitted].sort()).toEqual([...UNKNOWN_TO_OLD_WORKER.clickhouse].sort())
      expect(await alertEmails(siteId)).toEqual([])
      const history = await pool.query(`SELECT 1 FROM alert_events WHERE site_id = $1`, [siteId])
      expect(history.rowCount).toBe(0)
      const rows = await listDeletionTargets(db, { deletionRequestId: started.deletionRequestId })
      expect(rows.every((row) => row.phase === 'completed' && row.verified)).toBe(true)
      expect(
        rows
          .filter((row) => row.store === 'postgres')
          .every((row) => row.verification?.['vocabulary'] === SITE_DELETION_VOCABULARY),
      ).toBe(true)
      expect(await statusOf(siteId, started.deletionRequestId)).toEqual({
        site: 'deleted',
        request: 'completed',
      })
    })
  })
})
