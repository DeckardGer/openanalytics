import type {
  SearchConsoleDatasetWrite,
  SearchConsoleRowInsert,
  SearchConsoleStore,
} from '@openanalytics/clickhouse'
import {
  SEARCH_CONSOLE_BACKFILL_PACE_MINUTES,
  SEARCH_CONSOLE_DATASETS,
  SEARCH_CONSOLE_DAYS_PER_SYNC,
  SEARCH_CONSOLE_PROBE_DAYS,
  SEARCH_CONSOLE_QUOTA_WAIT_MINUTES,
  SEARCH_CONSOLE_SYNC_INTERVAL_HOURS,
  planSearchConsoleSync,
  searchConsoleCredentialAad,
  searchConsoleErrorStopsSync,
  searchConsoleHistoryFloor,
  searchConsoleToday,
  shiftUtcDate,
  type SearchAnalyticsRow,
  type SearchConsoleError,
} from '@openanalytics/domain'
import type { CredentialVault, GoogleSearchConsoleClient } from '@openanalytics/integrations'
import type { Logger, Metrics } from '@openanalytics/observability'
import {
  advanceSearchConsoleRange,
  dbErrorFacts,
  listDueSearchConsoleConnections,
  recordSearchConsoleSync,
  type Database,
  type SearchConsoleConnectionRecord,
  type SearchConsoleSyncIdentity,
} from '@openanalytics/postgres'
import { WORKER_METRICS } from '../ingest/metrics.ts'

/**
 * The Google Search Console sync (Postgres 0053, ClickHouse 0032).
 *
 * Every tick picks up to five connections that are active and due, soonest
 * first, and syncs them one after another. A sync:
 *
 * 1. decrypts the site's refresh token and asks Google for an access token,
 *    which lives in memory for this sync only;
 * 2. probes the newest final day: the per-day totals of the last ten Pacific
 *    days, as Google's guide suggests (data is typically 2-3 days behind);
 * 3. reads, day by day, every dataset of every day the plan names
 *    (`planSearchConsoleSync`): the days newer than what is stored first, then
 *    history back to Google's sixteen-month floor, at most fourteen days a
 *    sync;
 * 4. writes each (dataset, day) to ClickHouse in one insert at one
 *    generation, a read that returned no rows included (the store writes its
 *    generation marker alone, which is what makes the day read as empty), and
 *    moves the stored range in Postgres only once every dataset of a day is
 *    written.
 *
 * The stored range is always one contiguous run of days, so a sync cut short
 * by a quota, an outage or a restart resumes where it stopped, and a day is
 * never half-counted: the gateway reads only a day's highest generation.
 *
 * | outcome                        | next sync                          | tick    |
 * |--------------------------------|------------------------------------|---------|
 * | ok, history done               | in 6 hours                         | goes on |
 * | ok, history left               | in 10 minutes (one load chunk)     | goes on |
 * | `unauthorized`, `forbidden`,   | never: `needs_reconnect` until the | goes on |
 * | `scope_missing`                | owner connects again               |         |
 * | `misconfigured`,               | in 6 hours, and on the first tick  | goes on |
 * | `credential_undecryptable`     | after the worker starts            |         |
 * | `rate_limited`                 | in 15 minutes (Google's advice)    | stops   |
 * | `unavailable`                  | in an hour                         | stops   |
 * | `invalid_response`, a store or | in an hour                         | goes on |
 * | database failure               |                                    |         |
 * | the site's lease is held       | unchanged: the next tick           | goes on |
 * | the site or connection is gone | never: nothing is recorded         | goes on |
 *
 * **A site deletion.** The tick lists its connections once and works them one
 * after another, and a sync is minutes of Google requests, so a site can be
 * deleted, and its ClickHouse rows purged, between the list and a write. The
 * ingest pipeline's fence does not cover this writer (it is keyed by batch
 * manifest), so every insert is fenced on its own, with the protocol the
 * first-seen history fill uses (`SearchConsoleFence`):
 *
 * 1. take the site's lease, the one a deletion takes before it purges and
 *    re-takes before every purge phase. Held by a finalizer run or a deletion:
 *    wait briefly, then leave the site for the next tick
 * 2. holding it, ask Postgres whether this connection is still live: the same
 *    connection, on a site that is still `active`. A deletion's first
 *    transaction makes that false, so nothing is written from then on
 * 3. insert, capped on the server at well under half the lease, so the insert
 *    cannot still be running when a lease this sync no longer holds is taken
 * 4. release
 *
 * So an insert either finishes before the purge starts, and is purged, or is
 * never issued. The lease is held for one insert, not for the sync: the
 * session finalizer shares it and must not wait out a backfill.
 *
 * **Quotas.** A day is six requests (seven or eight for a site that fills a
 * second page of queries or pairs), so a sync is about a hundred, far under
 * the 1,200 a minute Google allows per site and per user. What a long backfill
 * can meet is the load quota, measured in ten-minute chunks: a backfilling
 * site waits ten minutes between syncs, and a quota error stops the whole loop
 * for fifteen, because the project's quota is shared by every site.
 *
 * **What it never logs.** The refresh token, the access token, anything that
 * could carry one (a request URL, a thrown error's message, Google's message)
 * and the property. Lines carry the site id, a category, a detail built from
 * status codes, and counts.
 *
 * **It never throws.** It shares a process with batch ingest.
 */

const DEFAULT_TICK_MS = 5 * 60_000
const DEFAULT_BATCH_SIZE = 5
const HOUR_MS = 3_600_000
const MINUTE_MS = 60_000
/** How long one insert holds the site's lease. */
const LEASE_MS = 120_000
/**
 * The server-side ceiling on one insert. Under half the lease, and under the
 * store client's sixty-second request timeout, so the server gives up first.
 */
const INSERT_MAX_SECONDS = 50
/** A finalizer run holds the lease for seconds: ask this many times, this far apart. */
const LEASE_ATTEMPTS = 5
const DEFAULT_LEASE_WAIT_MS = 1_000

/**
 * Who may be written to, and the lease that keeps a deletion out while it is.
 * The worker builds it from Postgres (`fence.ts`); the module header has the
 * protocol.
 */
export interface SearchConsoleFence {
  /**
   * Take the site's lease for `ttlMs` from now. False when somebody else holds
   * it: a session finalizer run, or a site deletion.
   */
  hold(siteId: string, ttlMs: number): Promise<boolean>
  /** Whether this connection is still the site's, active, on an active site. */
  live(identity: SearchConsoleSyncIdentity): Promise<boolean>
  release(siteId: string): Promise<void>
}

export interface SearchConsoleSyncDeps {
  readonly db: Database
  readonly logger: Logger
  readonly metrics: Metrics
  readonly client: GoogleSearchConsoleClient
  readonly store: SearchConsoleStore
  /** Required. There is no unfenced write. */
  readonly fence: SearchConsoleFence
  /** How long to wait between asks for a held lease. */
  readonly leaseWaitMs?: number
  /** The credential keyring: the token is decrypted per sync, never cached. */
  readonly vault: CredentialVault
  readonly batchSize?: number
  readonly daysPerSync?: number
  readonly tickMs?: number
  readonly now?: () => Date
  /** Until when the loop makes no Google call at all, in epoch ms. */
  readonly backoff?: { until: number }
  /** List `credential_undecryptable` and `misconfigured` connections as due. */
  readonly retryUndecryptable?: boolean
  readonly stopped?: () => boolean
  readonly signal?: AbortSignal
}

export interface SearchConsoleSyncResult {
  readonly sites: number
  readonly failed: number
  /** Days whose every dataset was written. */
  readonly days: number
}

type Outcome = {
  readonly status: string
  readonly error: SearchConsoleError | null
  readonly days: number
  readonly stopTick: boolean
}

/** One tick. Extracted so tests drive it directly rather than through a timer. */
export async function syncSearchConsoleOnce(
  deps: SearchConsoleSyncDeps,
): Promise<SearchConsoleSyncResult> {
  const now = deps.now ?? (() => new Date())
  const backoff = deps.backoff ?? { until: 0 }
  const isStopped = () => deps.stopped?.() === true || deps.signal?.aborted === true
  let sites = 0
  let failed = 0
  let days = 0
  if (backoff.until > now().getTime()) return { sites, failed, days }

  try {
    const due = await listDueSearchConsoleConnections(deps.db, {
      now: now(),
      limit: deps.batchSize ?? DEFAULT_BATCH_SIZE,
      ...(deps.retryUndecryptable === true ? { includeUndecryptable: true } : {}),
    })
    for (const connection of due) {
      if (isStopped()) break
      // Listed as active, so it names a property (a CHECK makes that so).
      if (connection.property === null) continue
      sites += 1
      const outcome = await syncSite(deps, connection, connection.property, now, backoff)
      days += outcome.days
      if (outcome.error !== null) failed += 1
      deps.metrics.increment(WORKER_METRICS.searchConsoleSync, { status: outcome.status })
      if (outcome.stopTick) {
        deps.logger.warn('search_console_sync_backing_off', {
          site_id: connection.siteId,
          remaining_sites: due.length - sites,
          backoff_until: new Date(backoff.until).toISOString(),
          retryable: true,
        })
        break
      }
    }
  } catch (err) {
    deps.logger.error('search_console_sync_tick_failed', { ...dbErrorFacts(err), retryable: true })
  }
  return { sites, failed, days }
}

/** A ClickHouse error's numeric code, if it has one; never its message. */
function storeErrorCode(err: unknown): string | null {
  if (typeof err !== 'object' || err === null) return null
  const code = (err as { code?: unknown }).code
  return typeof code === 'string' && /^[0-9]{1,5}$/u.test(code) ? code : null
}

class StoreFailed extends Error {
  readonly code: string | null
  constructor(code: string | null) {
    super('search console store failed')
    this.code = code
  }
}

async function syncSite(
  deps: SearchConsoleSyncDeps,
  connection: SearchConsoleConnectionRecord,
  property: string,
  now: () => Date,
  backoff: { until: number },
): Promise<Outcome> {
  const at = now()
  const identity: SearchConsoleSyncIdentity = {
    siteId: connection.siteId,
    connectedAt: connection.connectedAt,
    property,
  }
  const record = async (error: SearchConsoleError | null, nextSyncAt: number) => {
    await recordSearchConsoleSync(deps.db, {
      ...identity,
      at,
      error,
      nextSyncAt: new Date(nextSyncAt),
    })
  }
  const options = deps.signal === undefined ? undefined : { signal: deps.signal }
  const firstSync = connection.syncedThrough === null
  let written = 0

  const fail = async (
    error: SearchConsoleError,
    detail: string,
    stage: string,
  ): Promise<Outcome> => {
    let wait: number
    switch (error) {
      case 'rate_limited':
        wait = SEARCH_CONSOLE_QUOTA_WAIT_MINUTES * MINUTE_MS
        backoff.until = Math.max(backoff.until, at.getTime() + wait)
        break
      case 'unavailable':
      case 'invalid_response':
        wait = HOUR_MS
        break
      default:
        wait = SEARCH_CONSOLE_SYNC_INTERVAL_HOURS * HOUR_MS
    }
    await record(error, at.getTime() + wait)
    deps.logger.warn('search_console_sync_failed', {
      site_id: connection.siteId,
      reason: error,
      stage,
      // Built by the client from the HTTP status and Google's machine code.
      detail,
      first_sync: firstSync,
      days: written,
      retryable: !searchConsoleErrorStopsSync(error),
    })
    return {
      status: error,
      error,
      days: written,
      stopTick: error === 'rate_limited' || error === 'unavailable',
    }
  }

  const isStopped = () => deps.stopped?.() === true || deps.signal?.aborted === true
  const superseded = (): Outcome => {
    deps.logger.info('search_console_sync_superseded', {
      site_id: connection.siteId,
      first_sync: firstSync,
    })
    return { status: 'superseded', error: null, days: written, stopTick: false }
  }

  /**
   * One fenced insert. `gone` when the site or the connection no longer is
   * what this sync started from; `busy` when the lease stayed held.
   */
  const write = async (read: SearchConsoleDatasetWrite): Promise<'written' | 'gone' | 'busy'> => {
    let held = false
    for (let attempt = 0; attempt < LEASE_ATTEMPTS && !held; attempt += 1) {
      if (attempt > 0) {
        if (isStopped()) break
        const waitMs = deps.leaseWaitMs ?? DEFAULT_LEASE_WAIT_MS
        if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs))
      }
      held = await deps.fence.hold(connection.siteId, LEASE_MS)
    }
    if (!held) return 'busy'
    try {
      if (!(await deps.fence.live(identity))) return 'gone'
      try {
        await deps.store.writeDataset(read, { maxExecutionSeconds: INSERT_MAX_SECONDS })
      } catch (err) {
        throw new StoreFailed(storeErrorCode(err))
      }
      return 'written'
    } finally {
      await deps.fence.release(connection.siteId)
    }
  }

  try {
    // Before the token is decrypted or Google is asked anything: a site
    // deleted since the tick listed it is not synced at all.
    if (!(await deps.fence.live(identity))) return superseded()

    const decrypted = deps.vault.decrypt(
      connection.encryptedRefreshToken,
      searchConsoleCredentialAad({ siteId: connection.siteId }),
    )
    if (!decrypted.ok) {
      // Ours, not Google's: the ring lost the key the row names, or the row
      // was altered. Polling goes on, and the first tick after a restart
      // retries it at once. Google is never called.
      deps.logger.error('search_console_token_undecryptable', {
        site_id: connection.siteId,
        reason: decrypted.reason,
        retryable: true,
      })
      await record(
        'credential_undecryptable',
        at.getTime() + SEARCH_CONSOLE_SYNC_INTERVAL_HOURS * HOUR_MS,
      )
      return {
        status: 'credential_undecryptable',
        error: 'credential_undecryptable',
        days: 0,
        stopTick: false,
      }
    }

    const refreshed = await deps.client.refreshAccessToken(decrypted.plaintext, options)
    if (!refreshed.ok) return await fail(refreshed.reason, refreshed.detail, 'refresh')
    const accessToken = refreshed.accessToken

    const today = searchConsoleToday(at)
    const probe = await deps.client.query(
      {
        accessToken,
        property,
        dataset: 'totals',
        startDate: shiftUtcDate(today, -SEARCH_CONSOLE_PROBE_DAYS),
        endDate: today,
      },
      options,
    )
    if (!probe.ok) return await fail(probe.reason, probe.detail, 'probe')
    // A property with no data in ten days still has history: anchor on the
    // tenth day back, which is final whatever Google's delay.
    const latest =
      probe.rows.reduce<string | null>(
        (max, row) => (max === null || row.date > max ? row.date : max),
        null,
      ) ?? shiftUtcDate(today, -SEARCH_CONSOLE_PROBE_DAYS)

    const plan = planSearchConsoleSync({
      today,
      latest,
      syncedThrough: connection.syncedThrough,
      backfillCursor: connection.backfillCursor,
      budget: deps.daysPerSync ?? SEARCH_CONSOLE_DAYS_PER_SYNC,
    })
    const floor = searchConsoleHistoryFloor(today)
    let syncedThrough = connection.syncedThrough
    let cursor = connection.backfillCursor
    const generation = at.getTime()
    const writtenAt = at.toISOString().replace('T', ' ').replace('Z', '')

    /** Every dataset of one day, each in one fenced insert. */
    const syncDay = async (
      day: string,
    ): Promise<
      | { ok: true }
      | { ok: false; reason: SearchConsoleError; detail: string }
      | { ok: false; fenced: 'gone' | 'busy' }
    > => {
      for (const dataset of SEARCH_CONSOLE_DATASETS) {
        const read = await deps.client.query(
          { accessToken, property, dataset, startDate: day, endDate: day },
          options,
        )
        if (!read.ok) return { ok: false, reason: read.reason, detail: read.detail }
        const rows = read.rows.map((row: SearchAnalyticsRow): SearchConsoleRowInsert => ({
          site_id: connection.siteId,
          property,
          dataset,
          date: row.date,
          query: row.query,
          page: row.page,
          country: row.country,
          device: row.device,
          generation,
          clicks: row.clicks,
          impressions: row.impressions,
          position: row.position,
          written_at: writtenAt,
        }))
        // Written even when Google returned nothing: the store records the
        // read's generation, so an empty day replaces what was stored for it.
        const wrote = await write({
          siteId: connection.siteId,
          property,
          dataset,
          date: day,
          generation,
          writtenAt,
          rows,
        })
        if (wrote !== 'written') return { ok: false, fenced: wrote }
        if (rows.length > 0) {
          deps.metrics.increment(WORKER_METRICS.searchConsoleRows, { dataset }, rows.length)
        }
      }
      return { ok: true }
    }

    /** A day that was not written because of the fence, not because of Google. */
    const fenced = (reason: 'gone' | 'busy'): Outcome => {
      if (reason === 'gone') return superseded()
      // Nothing is recorded: `next_sync_at` is unchanged, so the next tick
      // lists the site again, after the finalizer run that held the lease.
      deps.logger.info('search_console_sync_deferred', {
        site_id: connection.siteId,
        first_sync: firstSync,
        days: written,
        retryable: true,
      })
      return { status: 'deferred', error: null, days: written, stopTick: false }
    }

    for (const day of plan.recent) {
      if (isStopped()) break
      const done = await syncDay(day)
      if (!done.ok && 'fenced' in done) return fenced(done.fenced)
      if (!done.ok) return await fail(done.reason, done.detail, 'recent')
      syncedThrough = day
      cursor ??= day
      const moved = await advanceSearchConsoleRange(deps.db, {
        ...identity,
        syncedThrough,
        backfillCursor: cursor,
        backfillComplete: connection.backfillComplete,
      })
      if (!moved) return superseded()
      written += 1
    }
    for (const day of plan.backfill) {
      if (isStopped()) break
      const done = await syncDay(day)
      if (!done.ok && 'fenced' in done) return fenced(done.fenced)
      if (!done.ok) return await fail(done.reason, done.detail, 'backfill')
      syncedThrough ??= day
      cursor = day
      const moved = await advanceSearchConsoleRange(deps.db, {
        ...identity,
        syncedThrough,
        backfillCursor: cursor,
        backfillComplete: day <= floor,
      })
      if (!moved) return superseded()
      written += 1
    }

    const remaining = plan.backfillRemaining || written < plan.recent.length + plan.backfill.length
    await record(
      null,
      at.getTime() +
        (remaining
          ? SEARCH_CONSOLE_BACKFILL_PACE_MINUTES * MINUTE_MS
          : SEARCH_CONSOLE_SYNC_INTERVAL_HOURS * HOUR_MS),
    )
    deps.logger.info(remaining ? 'search_console_backfilling' : 'search_console_synced', {
      site_id: connection.siteId,
      first_sync: firstSync,
      days: written,
      synced_through: syncedThrough,
      backfill_cursor: cursor,
    })
    return { status: remaining ? 'backfilling' : 'ok', error: null, days: written, stopTick: false }
  } catch (err) {
    const store = err instanceof StoreFailed
    // A database or store error. Never the error itself: its message carries
    // the statement's parameters.
    deps.logger.error(
      store ? 'search_console_sync_store_failed' : 'search_console_sync_db_failed',
      {
        site_id: connection.siteId,
        ...(store ? { clickhouse_code: err.code } : dbErrorFacts(err)),
        days: written,
        retryable: true,
      },
    )
    try {
      await record('invalid_response', at.getTime() + HOUR_MS)
    } catch (recordErr) {
      deps.logger.error('search_console_sync_record_failed', {
        site_id: connection.siteId,
        ...dbErrorFacts(recordErr),
        retryable: true,
      })
    }
    return {
      status: store ? 'store_failed' : 'error',
      error: 'invalid_response',
      days: written,
      stopTick: false,
    }
  }
}

export interface SearchConsoleSync {
  stop(): Promise<void>
}

/**
 * The loop, in `meta-sync.ts`'s shape: a tick every five minutes, one tick at
 * a time, and a stop that waits for the tick in flight. How often a site is
 * synced is its `next_sync_at`.
 */
export function startSearchConsoleSync(deps: SearchConsoleSyncDeps): SearchConsoleSync {
  let running = false
  let stopped = false
  const controller = new AbortController()
  const backoff = deps.backoff ?? { until: 0 }
  // The keyring and the OAuth client are read once, at start: the first tick
  // is the one moment a token that could not be used before may work now.
  let firstTick = true

  const tick = async (): Promise<void> => {
    if (running || stopped) return
    running = true
    const retryUndecryptable = firstTick
    firstTick = false
    try {
      await syncSearchConsoleOnce({
        ...deps,
        backoff,
        retryUndecryptable,
        stopped: () => stopped,
        signal: controller.signal,
      })
    } catch (err) {
      deps.logger.error('search_console_sync_tick_failed', {
        ...dbErrorFacts(err),
        retryable: true,
      })
    } finally {
      running = false
    }
  }

  setImmediate(() => void tick())
  const timer = setInterval(() => void tick(), deps.tickMs ?? DEFAULT_TICK_MS)
  timer.unref()

  return {
    async stop() {
      stopped = true
      clearInterval(timer)
      controller.abort()
      while (running) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    },
  }
}
