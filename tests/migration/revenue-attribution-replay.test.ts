import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  advanceRevenueAttributionReplay,
  advanceRevenueAttributionWatermark,
  claimRevenueAttributionSite,
  createDatabase,
  createPool,
  createSiteWithOwner,
  getRevenueAttributionState,
  listSitesForRevenueAttribution,
  migratePostgres,
  newId,
  readRevenueMatchHintsByOrder,
  settleRevenueRenormalization,
  type Database,
} from '@openanalytics/postgres'
import { revenueRenormalizeGeneration } from '@openanalytics/domain'
import { createCapturedLogger } from '@openanalytics/testkit'
import { Client, type Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { renormalizeRevenueOnce } from '../../apps/worker/src/revenue/renormalize.ts'
import { PRODUCT_MIGRATIONS_DIR } from '../support/postgres-streams.ts'

/**
 * Migration 0056 and the history replay's control state.
 *
 * The migration is applied to a database that already holds state (up to 0055
 * first, rows written, then 0056), because what it must NOT do is the point:
 * it leaves every watermark where it was. The first draft moved them to the
 * epoch, which put a site's whole history through one pass and let a worker
 * from before the change consume the reset.
 *
 * Then the fence. A replay's cursor and its completion move only for the run
 * that still holds the claim it started under.
 */

const CONNECTION_STRING = process.env['TEST_POSTGRES_URL']
const describeIfPostgres = CONNECTION_STRING ? describe : describe.skip

describeIfPostgres('migration 0056: the attribution history replay', () => {
  const connectionString = CONNECTION_STRING as string
  const schemaName = `m0056_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  const directory = mkdtempSync(join(tmpdir(), 'oa-m0056-'))
  let scoped: string
  let pool: Pool
  let db: Database
  let existingSite: string
  const polar = {
    needy: { site: '', credential: '' },
    complete: { site: '', credential: '' },
    disabled: { site: '', credential: '' },
    walking: { site: '', credential: '' },
  }

  const copyMigrations = (through: string): void => {
    for (const file of readdirSync(PRODUCT_MIGRATIONS_DIR)) {
      if (file.endsWith('.sql') && file.slice(0, 4) <= through) {
        copyFileSync(join(PRODUCT_MIGRATIONS_DIR, file), join(directory, file))
      }
    }
  }

  const newSite = async (): Promise<string> => {
    const ownerId = newId()
    await pool.query(
      `INSERT INTO users (id, name, email, email_verified) VALUES ($1, 'U', $2, true)`,
      [ownerId, `${ownerId}@example.com`],
    )
    const { siteId } = await createSiteWithOwner(db, {
      slug: `s-${newId()}`,
      name: 'S',
      ownerUserId: ownerId,
    })
    return siteId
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

    copyMigrations('0055')
    const { logger } = createCapturedLogger()
    await migratePostgres({ connectionString: scoped, directory, logger })
    pool = createPool(scoped)
    db = createDatabase(pool)

    existingSite = await newSite()
    await pool.query(
      `INSERT INTO revenue_attribution_state (site_id, computed_through, run_seq)
       VALUES ($1, '2026-12-01T00:00:00Z', 41)`,
      [existingSite],
    )

    // --- Polar credentials, before the migration --------------------------
    const credential = async (
      siteId: string,
      options: { status?: string; generation?: number } = {},
    ): Promise<string> => {
      const id = newId()
      const status = options.status ?? 'active'
      const { rows } = await pool.query<{ owner_user_id: string }>(
        `SELECT owner_user_id FROM sites WHERE id = $1`,
        [siteId],
      )
      await pool.query(
        `INSERT INTO revenue_credentials
           (id, site_id, provider, encrypted_api_key, encrypted_webhook_secret, key_version,
            api_key_last4, webhook_token, status, created_by_user_id, backfill_generation)
         VALUES ($1, $2, 'polar', $3, $3, 'v1', '1234', $4, $5, $6, $7)`,
        [
          id,
          siteId,
          status === 'disabled' ? null : 'enc',
          `tok_${id}`,
          status,
          rows[0]!.owner_user_id,
          options.generation ?? 3,
        ],
      )
      return id
    }
    const order = async (
      siteId: string,
      objectId: string,
      normalized: Record<string, unknown>,
    ): Promise<void> => {
      await pool.query(
        `INSERT INTO revenue_objects
           (id, site_id, provider, object_kind, object_id, version, projected_version,
            snapshot_at, payload_hash, normalized)
         VALUES ($1, $2, 'polar', 'charge', $3, 1, 1, now(), 'h', $4::jsonb)`,
        [newId(), siteId, objectId, JSON.stringify(normalized)],
      )
    }
    const sub = { subscription_id: 'sub_1', gross_minor: 2900 }

    // A renewal with no checkout, and an older trial start.
    polar.needy.site = await newSite()
    polar.needy.credential = await credential(polar.needy.site)
    await order(polar.needy.site, 'ord_renewal', {
      ...sub,
      checkout_session_id: '',
      occurred_at: '2026-06-01T10:00:00Z',
    })
    await order(polar.needy.site, 'ord_trial', {
      ...sub,
      gross_minor: 0,
      checkout_session_id: 'chk_1',
      occurred_at: '2025-11-03T08:30:00Z',
    })
    // Only one-time purchases, and a subscription order that has everything.
    polar.complete.site = await newSite()
    polar.complete.credential = await credential(polar.complete.site)
    await order(polar.complete.site, 'ord_once', {
      subscription_id: '',
      gross_minor: 0,
      checkout_session_id: '',
      occurred_at: '2026-06-01T10:00:00Z',
    })
    await order(polar.complete.site, 'ord_first', {
      ...sub,
      checkout_session_id: 'chk_2',
      occurred_at: '2026-06-01T10:00:00Z',
    })
    // Affected orders, but no key to list with.
    polar.disabled.site = await newSite()
    polar.disabled.credential = await credential(polar.disabled.site, { status: 'disabled' })
    await order(polar.disabled.site, 'ord_renewal', {
      ...sub,
      checkout_session_id: '',
      occurred_at: '2026-06-01T10:00:00Z',
    })
    // Affected orders, and a backfill already walking.
    polar.walking.site = await newSite()
    polar.walking.credential = await credential(polar.walking.site)
    await order(polar.walking.site, 'ord_renewal', {
      ...sub,
      checkout_session_id: '',
      occurred_at: '2026-06-01T10:00:00Z',
    })
    await pool.query(
      `INSERT INTO jobs (id, type, subject_id, payload, idempotency_key, status)
       VALUES ($1, 'revenue_backfill', $2, '{}'::jsonb, $3, 'running')`,
      [newId(), polar.walking.credential, `revenue_backfill:${polar.walking.credential}:3`],
    )

    copyMigrations('0056')
    const result = await migratePostgres({ connectionString: scoped, directory, logger })
    expect(result.applied).toContain('0056')
    // Exercise current repository code only after the upgrade reaches the
    // current schema, including the paid-rollup flag on the lease row.
    copyMigrations('9999')
    await migratePostgres({ connectionString: scoped, directory, logger })
  }, 120_000)

  afterAll(async () => {
    await pool?.end()
    rmSync(directory, { recursive: true, force: true })
    const admin = new Client({ connectionString })
    await admin.connect()
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`)
    } finally {
      await admin.end()
    }
  })

  it('marks an existing site due for replay and leaves its watermark exactly where it was', async () => {
    const state = await getRevenueAttributionState(db, existingSite)
    expect(state?.computedThrough.toISOString()).toBe('2026-12-01T00:00:00.000Z')
    expect(state?.runSeq).toBe(41)
    expect(state?.replayGeneration).toBe(0)
    expect(state?.replayCursor).toBeNull()
  })

  describe('the targeted Polar re-list', () => {
    // The first draft enqueued the re-list from the migration, as an ordinary
    // backfill job. A worker from before the release could claim it, walk the
    // ordinary window with the adapter it had and complete it, and the
    // history was then "re-read" by code that reads nothing new. So the
    // migration only adds the marker, and the worker that knows the
    // generation owns the rest.
    const GENERATION = revenueRenormalizeGeneration('polar')
    const jobsFor = async (credentialId: string) =>
      (
        await pool.query<{
          id: string
          status: string
          payload: Record<string, unknown>
          idempotency_key: string
        }>(
          `SELECT id, status, payload, idempotency_key FROM jobs
            WHERE type = 'revenue_backfill' AND subject_id = $1 ORDER BY created_at, id`,
          [credentialId],
        )
      ).rows
    const stateOf = async (credentialId: string) =>
      (
        await pool.query<{ backfill_generation: number; renormalized_generation: number }>(
          `SELECT backfill_generation, renormalized_generation
             FROM revenue_credentials WHERE id = $1`,
          [credentialId],
        )
      ).rows[0]!
    const sweep = () => renormalizeRevenueOnce({ db, logger: createCapturedLogger().logger })

    it('names a generation for Polar and none for a provider with nothing to re-read', () => {
      expect(GENERATION).toBe(1)
      expect(revenueRenormalizeGeneration('stripe')).toBe(0)
    })

    it('the migration enqueues nothing and marks nothing done', async () => {
      for (const entry of [polar.needy, polar.complete, polar.disabled]) {
        expect(await stateOf(entry.credential)).toEqual({
          backfill_generation: 3,
          renormalized_generation: 0,
        })
        expect(await jobsFor(entry.credential)).toEqual([])
      }
    })

    it('the sweep enqueues one backfill reaching back to the oldest affected order', async () => {
      await sweep()
      expect(await stateOf(polar.needy.credential)).toEqual({
        backfill_generation: 4,
        renormalized_generation: 0,
      })
      expect((await jobsFor(polar.needy.credential)).map(({ id: _id, ...job }) => job)).toEqual([
        {
          status: 'queued',
          idempotency_key: `revenue_backfill:${polar.needy.credential}:4`,
          payload: {
            site_id: polar.needy.site,
            provider: 'polar',
            generation: 4,
            renormalize_from: '2025-11-03T08:30:00.000Z',
          },
        },
      ])
    })

    it('a second sweep leaves the live job alone', async () => {
      await sweep()
      expect((await stateOf(polar.needy.credential)).backfill_generation).toBe(4)
      expect(await jobsFor(polar.needy.credential)).toHaveLength(1)
    })

    it('marks a site whose orders lack nothing as done, without a job', async () => {
      expect(await stateOf(polar.complete.credential)).toEqual({
        backfill_generation: 3,
        renormalized_generation: GENERATION,
      })
      expect(await jobsFor(polar.complete.credential)).toEqual([])
    })

    it('leaves alone a disabled credential, and waits out a backfill that is already running', async () => {
      expect(await stateOf(polar.disabled.credential)).toEqual({
        backfill_generation: 3,
        renormalized_generation: 0,
      })
      expect(await jobsFor(polar.disabled.credential)).toEqual([])
      expect(await stateOf(polar.walking.credential)).toEqual({
        backfill_generation: 3,
        renormalized_generation: 0,
      })
      expect((await jobsFor(polar.walking.credential)).map((job) => job.status)).toEqual([
        'running',
      ])
    })

    it('a job an older worker completed leaves the credential due, and the next sweep asks again', async () => {
      // What a worker from before the release does with the job: walks its
      // own window with its own adapter and succeeds. It has never heard of
      // the marker, so it does not write it.
      const [job] = await jobsFor(polar.needy.credential)
      await pool.query(`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = $1`, [
        job!.id,
      ])
      expect((await stateOf(polar.needy.credential)).renormalized_generation).toBe(0)

      await sweep()
      expect((await stateOf(polar.needy.credential)).backfill_generation).toBe(5)
      const jobs = await jobsFor(polar.needy.credential)
      expect(jobs.map((entry) => entry.status).sort()).toEqual(['queued', 'succeeded'])
      expect(jobs.find((entry) => entry.status === 'queued')?.payload['renormalize_from']).toBe(
        '2025-11-03T08:30:00.000Z',
      )
    })

    it('a walk that did not reach the oldest affected order does not complete it', async () => {
      const settled = await settleRevenueRenormalization(db, {
        credentialId: polar.needy.credential,
        siteId: polar.needy.site,
        provider: 'polar',
        walkedFrom: new Date('2026-01-01T00:00:00Z'),
      })
      expect(settled).toBe(false)
      expect((await stateOf(polar.needy.credential)).renormalized_generation).toBe(0)
    })

    it('a walk this build finished from the oldest affected order completes it, once', async () => {
      const settled = await settleRevenueRenormalization(db, {
        credentialId: polar.needy.credential,
        siteId: polar.needy.site,
        provider: 'polar',
        walkedFrom: new Date('2025-11-03T00:00:00Z'),
      })
      expect(settled).toBe(true)
      expect((await stateOf(polar.needy.credential)).renormalized_generation).toBe(GENERATION)

      const [queued] = (await jobsFor(polar.needy.credential)).filter(
        (entry) => entry.status === 'queued',
      )
      await pool.query(`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = $1`, [
        queued!.id,
      ])
      await sweep()
      expect((await stateOf(polar.needy.credential)).backfill_generation).toBe(5)
      expect(
        (await jobsFor(polar.needy.credential)).filter((entry) => entry.status === 'queued'),
      ).toEqual([])
    })
  })

  it('makes a site due on its replay generation alone, and only for a worker that names one', async () => {
    // A head is what puts a site in discovery at all, and this one is older
    // than the watermark, so no other trigger fires.
    const siteId = await newSite()
    await pool.query(
      `INSERT INTO revenue_objects
         (id, site_id, provider, object_kind, object_id, version, projected_version,
          snapshot_at, payload_hash, normalized, updated_at)
       VALUES ($1, $2, 'polar', 'charge', 'ord_1', 1, 1, '2026-01-01T00:00:00Z', 'h',
               '{"occurred_at":"2026-01-01T00:00:00Z"}'::jsonb, '2026-01-01T00:00:00Z')`,
      [newId(), siteId],
    )
    await pool.query(
      `INSERT INTO revenue_attribution_state (site_id, computed_through) VALUES ($1, now())`,
      [siteId],
    )
    const staleBefore = new Date(Date.now() - 3_600_000)

    // What a worker from before 0056 asks: nothing about a generation.
    expect(await listSitesForRevenueAttribution(db, { staleBefore, limit: 100 })).not.toContain(
      siteId,
    )
    expect(
      await listSitesForRevenueAttribution(db, { staleBefore, limit: 100, replayGeneration: 2 }),
    ).toContain(siteId)

    await pool.query(
      `UPDATE revenue_attribution_state SET replay_generation = 2 WHERE site_id = $1`,
      [siteId],
    )
    expect(
      await listSitesForRevenueAttribution(db, { staleBefore, limit: 100, replayGeneration: 2 }),
    ).not.toContain(siteId)
  })

  it('stamps the generation on a row the claim CREATES, and never on one that exists', async () => {
    const fresh = await newSite()
    const created = await claimRevenueAttributionSite(db, {
      siteId: fresh,
      claimedBy: 'w1',
      leaseTtlMs: 60_000,
      replayGeneration: 2,
    })
    // Its first pass reads from the epoch under this model: nothing to replay.
    expect(created?.computedThrough.getTime()).toBe(0)
    expect(created?.replayGeneration).toBe(2)

    const existing = await claimRevenueAttributionSite(db, {
      siteId: existingSite,
      claimedBy: 'w1',
      leaseTtlMs: 60_000,
      replayGeneration: 2,
    })
    expect(existing?.replayGeneration).toBe(0)
  })

  it('moves the cursor and finishes only for the run that still holds its claim', async () => {
    const siteId = await newSite()
    await pool.query(`INSERT INTO revenue_attribution_state (site_id) VALUES ($1)`, [siteId])

    const first = await claimRevenueAttributionSite(db, {
      siteId,
      claimedBy: 'w1',
      leaseTtlMs: 60_000,
    })
    // The same worker name claims again (a restart, or a tick that overran its
    // lease): the name still matches, the claim generation does not.
    const second = await claimRevenueAttributionSite(db, {
      siteId,
      claimedBy: 'w1',
      leaseTtlMs: 60_000,
    })
    expect(second!.rollupGenerationSeq).toBeGreaterThan(first!.rollupGenerationSeq)

    const cursor = new Date('2025-03-01T00:00:00Z')
    // The run that lost its claim: nothing moves, neither the cursor…
    expect(
      await advanceRevenueAttributionReplay(db, {
        siteId,
        claimedBy: 'w1',
        claimGeneration: first!.rollupGenerationSeq,
        cursor,
        completeGeneration: null,
      }),
    ).toBe(false)
    // …nor the completion…
    expect(
      await advanceRevenueAttributionReplay(db, {
        siteId,
        claimedBy: 'w1',
        claimGeneration: first!.rollupGenerationSeq,
        cursor: null,
        completeGeneration: 2,
      }),
    ).toBe(false)
    // …nor the watermark.
    await advanceRevenueAttributionWatermark(db, {
      siteId,
      claimedBy: 'w1',
      computedThrough: new Date('2026-12-10T00:00:00Z'),
      claimGeneration: first!.rollupGenerationSeq,
    })
    let state = await getRevenueAttributionState(db, siteId)
    expect(state?.replayCursor).toBeNull()
    expect(state?.replayGeneration).toBe(0)
    expect(state?.computedThrough.getTime()).toBe(0)
    expect(state?.claimedBy).toBe('w1')

    // Another worker's name is refused too.
    expect(
      await advanceRevenueAttributionReplay(db, {
        siteId,
        claimedBy: 'w2',
        claimGeneration: second!.rollupGenerationSeq,
        cursor,
        completeGeneration: null,
      }),
    ).toBe(false)

    // The holder moves the cursor, then finishes.
    expect(
      await advanceRevenueAttributionReplay(db, {
        siteId,
        claimedBy: 'w1',
        claimGeneration: second!.rollupGenerationSeq,
        cursor,
        completeGeneration: null,
      }),
    ).toBe(true)
    state = await getRevenueAttributionState(db, siteId)
    expect(state?.replayCursor?.toISOString()).toBe(cursor.toISOString())
    expect(state?.replayGeneration).toBe(0)

    expect(
      await advanceRevenueAttributionReplay(db, {
        siteId,
        claimedBy: 'w1',
        claimGeneration: second!.rollupGenerationSeq,
        cursor: null,
        completeGeneration: 2,
      }),
    ).toBe(true)
    state = await getRevenueAttributionState(db, siteId)
    expect(state?.replayCursor).toBeNull()
    expect(state?.replayGeneration).toBe(2)
  })

  it('an advance that does not name a generation, as an older worker sends it, leaves the replay state alone', async () => {
    const siteId = await newSite()
    await pool.query(
      `INSERT INTO revenue_attribution_state (site_id, replay_cursor) VALUES ($1, '2025-03-01T00:00:00Z')`,
      [siteId],
    )
    await claimRevenueAttributionSite(db, { siteId, claimedBy: 'old', leaseTtlMs: 60_000 })
    await advanceRevenueAttributionWatermark(db, {
      siteId,
      claimedBy: 'old',
      computedThrough: new Date('2026-12-10T00:00:00Z'),
    })
    const state = await getRevenueAttributionState(db, siteId)
    expect(state?.computedThrough.toISOString()).toBe('2026-12-10T00:00:00.000Z')
    expect(state?.replayGeneration).toBe(0)
    expect(state?.replayCursor?.toISOString()).toBe('2025-03-01T00:00:00.000Z')
  })

  it('looks up hints for 70,000 order ids, more than one statement can bind as parameters', async () => {
    const siteId = await newSite()
    await pool.query(
      `INSERT INTO revenue_match_hints
         (id, site_id, provider, checkout_session_id, order_id, client_reference_id, occurred_at)
       VALUES ($1, $2, 'stripe', 'cs_first', 'pi_first', 'u1', now()),
              ($3, $2, 'stripe', 'cs_last', $4, 'u2', now())`,
      [newId(), siteId, newId(), 'pi_"quoted\\last'],
    )
    const orderIds = ['pi_first']
    for (let index = 0; index < 70_000; index += 1) orderIds.push(`pi_${String(index)}`)
    // An id with the two characters an array literal has to escape.
    orderIds.push('pi_"quoted\\last')

    const hints = await readRevenueMatchHintsByOrder(db, { siteId, provider: 'stripe', orderIds })
    expect([...hints.keys()].sort()).toEqual(['pi_"quoted\\last', 'pi_first'])
    expect(hints.get('pi_first')?.checkoutSessionId).toBe('cs_first')
  }, 60_000)
})
