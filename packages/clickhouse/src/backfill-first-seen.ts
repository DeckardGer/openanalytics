import type { Logger } from '@openanalytics/observability'
import { createClient, type ClickHouseClient } from '@clickhouse/client'
import { readBackfillLedger, recordBackfill } from './backfill-ledger.ts'

/**
 * History fill of `visitor_first_seen` (ClickHouse migration 0035).
 *
 * The table is fed by a materialized view over `session_facts_versions`, and a
 * view writes only what is inserted after it exists. Without this, every
 * visitor an install already knew would be "new" on their next visit.
 *
 * ## A reconcile, not a copy
 *
 * The table holds one row per (identity, session), stamped with the version of
 * the session fact it was derived from, and its truth is the latest row of
 * each pair (migration 0035). So what the facts say the table should hold is
 * computable — the stable identities of the latest live version of every
 * session — and this compares the two and writes the difference:
 *
 *   - **missing**: an identity the latest live version of a session carries
 *     and the table does not hold, or holds at a lower version. Written at the
 *     fact's version, with the view's own expression, so the row is the one
 *     the view would have written
 *   - **stale**: a live row for an identity the session's latest version no
 *     longer carries. The view never leaves one when the writer keeps the
 *     contract of 0035 (a tombstone before an ownership change); this is the
 *     repair for a writer that did not, such as a worker older than the
 *     migration. Retracted at the session's latest fact version
 *
 * Both are last-writer-wins on the fact version, so a second run writes
 * nothing, a run after a partial one writes the rest, and a row written here
 * can never override a later fact.
 *
 * ## One site at a time, under that site's lease
 *
 * A site being deleted still has its session facts right up until the purge,
 * so a fill that enumerated sites from the facts alone would write a deleting
 * site's visitors into a table the purge is about to verify as empty — or has
 * verified already — and they would outlive the site. And a deletion that
 * began before migration 0035 has no `visitor_first_seen` target in its
 * snapshot at all, so nothing would ever remove them.
 *
 * ClickHouse cannot answer "may this site still be written to". Postgres can,
 * and the session finalizer already has the protocol: a per-site lease the
 * deletion job takes and holds before it purges (`finalizer_fence`), and a
 * status check made again after the claim. This fill does not reimplement
 * either; it is handed them as a `FirstSeenFence` and cannot be called
 * without one:
 *
 *   1. sites the fence does not call writable are left out
 *   2. before every statement the lease is taken (or extended), and the status
 *      is asked again while holding it
 *   3. every statement is capped at half the lease, so it cannot still be
 *      writing when a lease it no longer holds is taken by a deletion
 *
 * A site whose lease is held — a finalizer run, or a deletion — is waited for
 * briefly and then skipped, and a run that skipped a site is not complete.
 *
 * ## One statement per site and month
 *
 * The facts are partitioned by the month of `session_start`, so a statement
 * reads one site's sessions of one month, and its memory is that month's
 * visitors rather than every visitor the site ever had (the sort and the
 * aggregation spill to disk well under the ceiling).
 *
 * ## A month the table holds nothing for is copied, not compared
 *
 * `visitor_first_seen` is ordered by identity, so "the rows of this month" is
 * not a range of it: the comparison reads every row the site has, once per
 * month. On the upgrade this fill exists for, that made it quadratic — each
 * month re-read everything the months before it had just written (measured:
 * 2.68M rows read to fill a 400k-session site over eight months).
 *
 * So the site's rows are counted per month once, under the lease, before
 * anything is written. A month with no row has nothing to compare against and
 * nothing that could be stale: every identity its facts carry is missing, and
 * the fill writes them straight from the facts (`firstSeenBulkSelect`), the
 * same rows the comparison would have produced. Only a month that already
 * holds rows — a second run, a repair, or the sessions the view wrote since
 * the migration — is compared.
 *
 * A row the view writes into such a month after the count changes nothing:
 * the copy is last-writer-wins on the fact version like every other write
 * here, and a row written by the view under the contract of 0035 is never the
 * stale kind.
 *
 * ## The ledger
 *
 * A complete run records itself in `backfill_ledger` as `visitor_first_seen`
 * with the model it filled. `ifNeeded` reads that row and returns without
 * opening a fact when a fill of this model completed: once history is in, the
 * view keeps the table right, and the self-hosted migrate container runs this
 * on every start. This is the one fill whose ledger row is a decision input,
 * because the alternative is a scan of every site's history on every start.
 *
 * Runs under the migration credential.
 */

export const VISITOR_FIRST_SEEN_TABLE = 'visitor_first_seen'

/**
 * The shape of the table this fills. Recorded with a complete run, so a fill
 * of an earlier shape does not excuse this one.
 *
 * 2: per-(identity, session) rows that can be retracted. (1 was one minimum
 * per identity, which never shipped.)
 */
export const FIRST_SEEN_MODEL = 2

/**
 * The stable identities of one session fact row, hashed, as migration 0035's
 * view spells them. Kept here so the fill inserts exactly what the view would
 * have; the migration test compares the two.
 */
export const FIRST_SEEN_IDENTITY_HASHES = [
  'sipHash128(arrayJoin(arrayConcat(',
  "if(startsWith(f.anonymous_id, 'v_'), [f.anonymous_id], emptyArrayString()),",
  "if(f.user_id != '', [f.user_id], emptyArrayString()))))",
].join(' ')

export const FIRST_SEEN_WHERE = "(startsWith(f.anonymous_id, 'v_') OR f.user_id != '')"

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const MONTH = /^\d{4}-\d{2}-01 00:00:00\.000$/

export interface FirstSeenWindow {
  /** `YYYY-MM-01 00:00:00.000`, UTC: the first instant of a month. */
  readonly from: string
  /** The first instant of the next month. Exclusive. */
  readonly to: string
}

function bounds(siteId: string, window: FirstSeenWindow): { site: string; lo: string; hi: string } {
  if (!UUID.test(siteId)) throw new RangeError('site id must be a UUID')
  if (!MONTH.test(window.from) || !MONTH.test(window.to)) {
    throw new RangeError('a first-seen window is one UTC month')
  }
  return {
    site: `toUUID('${siteId}')`,
    lo: `toDateTime64('${window.from}', 3, 'UTC')`,
    hi: `toDateTime64('${window.to}', 3, 'UTC')`,
  }
}

/** The latest version of every session of the site that began in the window. */
function latestFacts(siteId: string, window: FirstSeenWindow): string {
  const { site, lo, hi } = bounds(siteId, window)
  return [
    'SELECT sfv.session_id AS session_id, sfv.version AS version,',
    '       sfv.session_start AS session_start, sfv.retracted AS retracted,',
    '       sfv.anonymous_id AS anonymous_id, sfv.user_id AS user_id',
    '  FROM session_facts_versions AS sfv',
    ` WHERE sfv.site_id = ${site}`,
    `   AND sfv.session_start >= ${lo} AND sfv.session_start < ${hi}`,
    ' ORDER BY sfv.site_id, sfv.session_id, sfv.version DESC',
    ' LIMIT 1 BY sfv.site_id, sfv.session_id',
  ].join('\n')
}

/**
 * What the facts and the table disagree on for one site and month: one row per
 * (identity, session) either side names, with what each holds.
 *
 * One pass over each, one aggregation, no join.
 */
export function firstSeenDiffSelect(siteId: string, window: FirstSeenWindow): string {
  const { site, lo, hi } = bounds(siteId, window)
  return [
    'SELECT u.identity_hash AS identity_hash, u.session_id AS session_id,',
    '       max(u.is_fact) AS wanted,',
    '       maxIf(u.version, u.is_fact = 1) AS want_version,',
    '       max(u.is_row) AS held,',
    '       maxIf(u.version, u.is_row = 1) AS have_version,',
    '       maxIf(u.retracted, u.is_row = 1) AS have_retracted,',
    '       max(u.session_start) AS started',
    'FROM (',
    `  SELECT ${FIRST_SEEN_IDENTITY_HASHES} AS identity_hash, f.session_id AS session_id,`,
    '         f.version AS version, f.session_start AS session_start,',
    '         1 AS is_fact, 0 AS is_row, 0 AS retracted',
    '    FROM (',
    indent(latestFacts(siteId, window), '      '),
    '    ) AS f',
    `   WHERE f.retracted = 0 AND ${FIRST_SEEN_WHERE}`,
    '  UNION ALL',
    '  SELECT c.identity_hash AS identity_hash, c.session_id AS session_id,',
    '         c.version AS version, c.session_start AS session_start,',
    '         0 AS is_fact, 1 AS is_row, c.retracted AS retracted',
    '    FROM (',
    '      SELECT fsx.identity_hash AS identity_hash, fsx.session_id AS session_id,',
    '             fsx.version AS version, fsx.session_start AS session_start,',
    '             fsx.retracted AS retracted',
    `        FROM ${VISITOR_FIRST_SEEN_TABLE} AS fsx`,
    `       WHERE fsx.site_id = ${site}`,
    `         AND fsx.session_start >= ${lo} AND fsx.session_start < ${hi}`,
    '       ORDER BY fsx.site_id, fsx.identity_hash, fsx.session_id, fsx.version DESC',
    '       LIMIT 1 BY fsx.site_id, fsx.identity_hash, fsx.session_id',
    '    ) AS c',
    ') AS u',
    'GROUP BY u.identity_hash, u.session_id',
  ].join('\n')
}

/**
 * Each identity's first seen, as the table holds it now: the earliest start
 * among the latest, live rows of its sessions. The read contract of migration
 * 0035 in one statement, for an operator looking and for the tests; the
 * gateway never needs the minimum itself, only whether one row is before a
 * range (`apps/query-gateway/src/operations.ts`).
 *
 * `identity` is the hex of the stored hash: `hex(sipHash128('<identity>'))`.
 */
export function firstSeenBySiteSelect(siteId: string): string {
  if (!UUID.test(siteId)) throw new RangeError('site id must be a UUID')
  return [
    'SELECT hex(c.identity_hash) AS identity,',
    '       toString(toUnixTimestamp64Milli(min(c.session_start))) AS first_seen_ms,',
    '       count() AS sessions',
    'FROM (',
    '  SELECT fsx.identity_hash AS identity_hash, fsx.session_start AS session_start,',
    '         fsx.retracted AS retracted',
    `    FROM ${VISITOR_FIRST_SEEN_TABLE} AS fsx`,
    `   WHERE fsx.site_id = toUUID('${siteId}')`,
    '   ORDER BY fsx.site_id, fsx.identity_hash, fsx.session_id, fsx.version DESC',
    '   LIMIT 1 BY fsx.site_id, fsx.identity_hash, fsx.session_id',
    ') AS c',
    'WHERE c.retracted = 0',
    'GROUP BY c.identity_hash',
  ].join('\n')
}

/**
 * What a site and month with no row in the table are owed: one row per stable
 * identity of the latest live version of every session — exactly the rows
 * `firstSeenDiffSelect` calls missing when nothing is held. One pass over the
 * month's facts, and the table is not read at all.
 */
export function firstSeenBulkSelect(siteId: string, window: FirstSeenWindow): string {
  return [
    `SELECT ${FIRST_SEEN_IDENTITY_HASHES} AS identity_hash, f.session_id AS session_id,`,
    '       f.version AS version, f.session_start AS session_start',
    '  FROM (',
    indent(latestFacts(siteId, window), '    '),
    '  ) AS f',
    ` WHERE f.retracted = 0 AND ${FIRST_SEEN_WHERE}`,
  ].join('\n')
}

/** How many rows `firstSeenBulkFillStatement` would write. */
export function firstSeenBulkCount(siteId: string, window: FirstSeenWindow): string {
  return [
    'SELECT count() AS missing, 0 AS stale',
    'FROM (',
    indent(firstSeenBulkSelect(siteId, window), '  '),
    ') AS b',
  ].join('\n')
}

/** Write a month the table holds nothing for, straight from the facts. */
export function firstSeenBulkFillStatement(siteId: string, window: FirstSeenWindow): string {
  const { site } = bounds(siteId, window)
  return [
    `INSERT INTO ${VISITOR_FIRST_SEEN_TABLE}`,
    '  (site_id, identity_hash, session_id, version, session_start, retracted)',
    `SELECT ${site}, b.identity_hash, b.session_id, b.version, b.session_start, 0`,
    'FROM (',
    indent(firstSeenBulkSelect(siteId, window), '  '),
    ') AS b',
  ].join('\n')
}

/**
 * The months of `session_start` the table holds any row for, for one site, as
 * window starts. One pass over the site's rows, reading one column.
 */
export function firstSeenHeldMonths(siteId: string): string {
  if (!UUID.test(siteId)) throw new RangeError('site id must be a UUID')
  return [
    "SELECT DISTINCT formatDateTime(toStartOfMonth(fsx.session_start), '%F 00:00:00.000') AS from",
    `  FROM ${VISITOR_FIRST_SEEN_TABLE} AS fsx`,
    ` WHERE fsx.site_id = toUUID('${siteId}')`,
  ].join('\n')
}

const MISSING = 'g.wanted = 1 AND (g.held = 0 OR g.have_version < g.want_version)'
const STALE = 'g.wanted = 0 AND g.held = 1 AND g.have_retracted = 0'

function indent(sql: string, by: string): string {
  return sql
    .split('\n')
    .map((line) => `${by}${line}`)
    .join('\n')
}

/** How many rows of each kind one site and month are off by. */
export function firstSeenDiffCount(siteId: string, window: FirstSeenWindow): string {
  return [
    `SELECT countIf(${MISSING}) AS missing, countIf(${STALE}) AS stale`,
    'FROM (',
    indent(firstSeenDiffSelect(siteId, window), '  '),
    ') AS g',
  ].join('\n')
}

/** Write the rows the facts hold and the table does not. */
export function firstSeenFillStatement(siteId: string, window: FirstSeenWindow): string {
  const { site } = bounds(siteId, window)
  return [
    `INSERT INTO ${VISITOR_FIRST_SEEN_TABLE}`,
    '  (site_id, identity_hash, session_id, version, session_start, retracted)',
    `SELECT ${site}, g.identity_hash, g.session_id, g.want_version, g.started, 0`,
    'FROM (',
    indent(firstSeenDiffSelect(siteId, window), '  '),
    ') AS g',
    `WHERE ${MISSING}`,
  ].join('\n')
}

/**
 * Retract the live rows the facts no longer vouch for, at the session's latest
 * fact version — strictly above the row being retracted, so the two never tie,
 * and never above a version a later fact could write.
 *
 * A stale row whose session has no fact at all is left alone and counted by
 * the caller: there is no version to retract it at.
 */
export function firstSeenRetractStatement(siteId: string, window: FirstSeenWindow): string {
  const { site } = bounds(siteId, window)
  const stale = [
    'SELECT g.identity_hash AS identity_hash, g.session_id AS session_id,',
    '       g.have_version AS have_version, g.started AS started',
    'FROM (',
    indent(firstSeenDiffSelect(siteId, window), '  '),
    ') AS g',
    `WHERE ${STALE}`,
  ].join('\n')
  return [
    `INSERT INTO ${VISITOR_FIRST_SEEN_TABLE}`,
    '  (site_id, identity_hash, session_id, version, session_start, retracted)',
    `SELECT ${site}, s.identity_hash, s.session_id, l.version, s.started, 1`,
    'FROM (',
    indent(stale, '  '),
    ') AS s',
    'INNER JOIN (',
    '  SELECT f.session_id AS session_id, f.version AS version',
    '    FROM (',
    indent(latestFacts(siteId, window), '      '),
    '    ) AS f',
    '   WHERE f.session_id IN (',
    '     SELECT t.session_id FROM (',
    indent(stale, '       '),
    '     ) AS t',
    '   )',
    ') AS l ON l.session_id = s.session_id',
    'WHERE l.version > s.have_version',
  ].join('\n')
}

/**
 * Who may be written to, and the lease that keeps a deletion out while it is.
 *
 * The worker builds it from Postgres: `filterFinalizableSites` and the session
 * finalizer's per-site lease, which is the one a site deletion takes before it
 * purges. See the module header for the protocol.
 */
export interface FirstSeenFence {
  /** The ids among `siteIds` that are not being deleted and are not deleted. */
  writable(siteIds: readonly string[]): Promise<readonly string[]>
  /**
   * Take the site's lease for `ttlMs` from now, or extend one already held by
   * this caller. False when somebody else holds it.
   */
  hold(siteId: string, ttlMs: number): Promise<boolean>
  release(siteId: string): Promise<void>
}

export interface BackfillFirstSeenOptions {
  readonly url: string
  readonly username: string
  readonly password: string
  readonly database: string
  readonly logger: Logger
  /** Required. There is no unfenced fill. */
  readonly fence: FirstSeenFence
  /** Count the difference instead of writing it. Takes no lease. */
  readonly dryRun?: boolean
  /** Return at once when the ledger holds a complete fill of this model. */
  readonly ifNeeded?: boolean
  /** Only these sites. Default: every site with a stored session fact. */
  readonly sites?: readonly string[]
  /**
   * Per-statement memory ceiling. Default 600 MB: the fill runs beside live
   * reads and ingest on a host whose ClickHouse may have 2 GB in all. Sorts
   * and aggregations spill to disk at four tenths of it.
   */
  readonly maxMemoryBytes?: number
  /**
   * The most one statement may run, in seconds. Default 300. The lease is
   * taken for twice this, so a statement is over before its lease is.
   */
  readonly statementSeconds?: number
  /** How long to wait for a held lease before skipping the site. Default 30 s. */
  readonly holdWaitMs?: number
  /** Injected so a test does not sleep. */
  readonly sleep?: (ms: number) => Promise<void>
}

export type FirstSeenSkipReason = 'not_writable' | 'lease_held'

export interface BackfillFirstSeenResult {
  readonly dryRun: boolean
  /** True when `ifNeeded` found a complete fill and nothing was read. */
  readonly skipped: boolean
  /** Sites with at least one stored session fact (or the ones asked for). */
  readonly sites: number
  /** Sites that were off by at least one row. */
  readonly sitesFilled: number
  /** Sites left out, and why. A `lease_held` site makes the run incomplete. */
  readonly sitesSkipped: readonly {
    readonly siteId: string
    readonly reason: FirstSeenSkipReason
  }[]
  /** Rows written — or, on a dry run, the rows the fill would write. */
  readonly rows: number
  /** Stale rows retracted — or, on a dry run, found. */
  readonly retracted: number
  /** Stale rows left: their session has no stored fact to retract them at. */
  readonly unreconciled: number
  /** Every writable site was reconciled in full. */
  readonly complete: boolean
  readonly durationMs: number
  readonly ledgerRecorded: boolean
}

/** Whether the ledger's latest `visitor_first_seen` row is a complete fill of this model. */
export async function firstSeenFillRecorded(client: ClickHouseClient): Promise<boolean> {
  const entry = (await readBackfillLedger(client)).find((row) => row.name === 'visitor_first_seen')
  if (entry === undefined || typeof entry.detail !== 'object' || entry.detail === null) return false
  const detail = entry.detail as { model?: unknown; complete?: unknown }
  return detail.model === FIRST_SEEN_MODEL && detail.complete === true
}

export async function backfillFirstSeen(
  options: BackfillFirstSeenOptions,
): Promise<BackfillFirstSeenResult> {
  const maxMemory = options.maxMemoryBytes ?? 600_000_000
  const spill = String(Math.floor(maxMemory * 0.4))
  const statementSeconds = options.statementSeconds ?? 300
  const client = createClient({
    url: options.url,
    username: options.username,
    password: options.password,
    database: options.database,
    clickhouse_settings: {
      async_insert: 0,
      wait_for_async_insert: 1,
      max_memory_usage: String(maxMemory),
      max_bytes_before_external_group_by: spill,
      // Every statement sorts the month's fact versions to take the latest.
      max_bytes_before_external_sort: spill,
      // This runs beside live reads on a small host.
      max_threads: 2,
      max_insert_threads: '1',
      // The bound the lease protocol rests on: a statement that outlives it is
      // stopped by the server, so it cannot write after its lease is gone.
      max_execution_time: statementSeconds,
      timeout_overflow_mode: 'throw',
    },
    request_timeout: (statementSeconds + 30) * 1000,
  })
  try {
    return await run(client, options, statementSeconds)
  } finally {
    await client.close()
  }
}

async function run(
  client: ClickHouseClient,
  options: BackfillFirstSeenOptions,
  statementSeconds: number,
): Promise<BackfillFirstSeenResult> {
  const dryRun = options.dryRun === true
  const startedAt = Date.now()
  const sleep =
    options.sleep ?? (async (ms: number) => await new Promise((resolve) => setTimeout(resolve, ms)))
  const leaseMs = statementSeconds * 2 * 1000
  const holdWaitMs = options.holdWaitMs ?? 30_000

  if (options.ifNeeded === true && (await firstSeenFillRecorded(client))) {
    return {
      dryRun,
      skipped: true,
      sites: 0,
      sitesFilled: 0,
      sitesSkipped: [],
      rows: 0,
      retracted: 0,
      unreconciled: 0,
      complete: true,
      durationMs: Date.now() - startedAt,
      ledgerRecorded: false,
    }
  }

  const count = async (query: string): Promise<Record<string, number>> => {
    const resultSet = await client.query({ query, format: 'JSONEachRow' })
    const [row] = await resultSet.json<Record<string, string>>()
    return Object.fromEntries(Object.entries(row ?? {}).map(([key, value]) => [key, Number(value)]))
  }

  let candidates = options.sites
  if (candidates === undefined) {
    const resultSet = await client.query({
      query:
        'SELECT DISTINCT toString(site_id) AS site_id FROM session_facts_versions ORDER BY site_id',
      format: 'JSONEachRow',
    })
    candidates = (await resultSet.json<{ site_id: string }>()).map((row) => row.site_id)
  }

  // The outer check: a deleting site is never opened. Not sufficient alone —
  // a deletion can begin a moment later — which is what `claim` below is for.
  const writable = new Set(await options.fence.writable(candidates))
  const sitesSkipped: { siteId: string; reason: FirstSeenSkipReason }[] = candidates
    .filter((siteId) => !writable.has(siteId))
    .map((siteId) => ({ siteId, reason: 'not_writable' as const }))

  /**
   * Take or extend the lease, then ask again whether the site may be written
   * — in that order, as the finalizer does: a deletion that began before the
   * claim is seen by the check, and one that begins after it waits for the
   * lease.
   */
  const claim = async (siteId: string): Promise<FirstSeenSkipReason | null> => {
    if (dryRun) return null
    const deadline = Date.now() + holdWaitMs
    while (!(await options.fence.hold(siteId, leaseMs))) {
      if (Date.now() >= deadline) return 'lease_held'
      await sleep(Math.min(1000, holdWaitMs))
    }
    return (await options.fence.writable([siteId])).length === 1 ? null : 'not_writable'
  }

  let rows = 0
  let retracted = 0
  let unreconciled = 0
  let sitesFilled = 0

  for (const siteId of candidates) {
    if (!writable.has(siteId)) continue
    let siteRows = 0
    let siteRetracted = 0
    let skip: FirstSeenSkipReason | null = null
    try {
      skip = await claim(siteId)
      const windows =
        skip === null
          ? await (
              await client.query({
                query: `SELECT DISTINCT
                          formatDateTime(toStartOfMonth(session_start), '%F 00:00:00.000') AS from,
                          formatDateTime(addMonths(toStartOfMonth(session_start), 1), '%F 00:00:00.000') AS to
                          FROM session_facts_versions
                         WHERE site_id = {site:UUID}
                         ORDER BY from`,
                query_params: { site: siteId },
                format: 'JSONEachRow',
              })
            ).json<FirstSeenWindow>()
          : []

      // Which months the table already holds rows for, read once and before
      // anything is written. Every other month is copied instead of compared.
      const held =
        skip === null && windows.length > 0
          ? new Set(
              (
                await (
                  await client.query({
                    query: firstSeenHeldMonths(siteId),
                    format: 'JSONEachRow',
                  })
                ).json<{ from: string }>()
              ).map((row) => row.from),
            )
          : new Set<string>()

      for (const window of windows) {
        if (!held.has(window.from)) {
          if (dryRun) {
            siteRows += (await count(firstSeenBulkCount(siteId, window)))['missing'] ?? 0
            continue
          }
          skip = await claim(siteId)
          if (skip !== null) break
          const result = await client.command({ query: firstSeenBulkFillStatement(siteId, window) })
          siteRows += Number(result.summary?.written_rows ?? 0)
          continue
        }
        const off = await count(firstSeenDiffCount(siteId, window))
        const missing = off['missing'] ?? 0
        const stale = off['stale'] ?? 0
        if (missing === 0 && stale === 0) continue
        if (dryRun) {
          siteRows += missing
          siteRetracted += stale
          continue
        }
        if (missing > 0) {
          skip = await claim(siteId)
          if (skip !== null) break
          const result = await client.command({ query: firstSeenFillStatement(siteId, window) })
          siteRows += Number(result.summary?.written_rows ?? 0)
        }
        if (stale > 0) {
          skip = await claim(siteId)
          if (skip !== null) break
          const result = await client.command({ query: firstSeenRetractStatement(siteId, window) })
          const written = Number(result.summary?.written_rows ?? 0)
          siteRetracted += written
          unreconciled += stale - written
        }
      }
    } finally {
      if (!dryRun) {
        await options.fence.release(siteId).catch((err: unknown) => {
          options.logger.warn('backfill_first_seen_release_failed', {
            store: 'postgres',
            site_id: siteId,
            retryable: false,
            err,
          })
        })
      }
    }

    if (skip !== null) {
      sitesSkipped.push({ siteId, reason: skip })
      options.logger.info('backfill_first_seen_site_skipped', {
        store: 'clickhouse',
        site_id: siteId,
        reason: skip,
      })
    }
    rows += siteRows
    retracted += siteRetracted
    if (siteRows > 0 || siteRetracted > 0) {
      sitesFilled += 1
      options.logger.info('backfill_first_seen_site', {
        store: 'clickhouse',
        site_id: siteId,
        rows: siteRows,
        retracted: siteRetracted,
        dry_run: dryRun,
      })
    }
  }

  // A site that is being deleted has nothing to wait for. A site whose lease
  // was held does, and the next run has to come back for it.
  const complete = !sitesSkipped.some((site) => site.reason === 'lease_held')
  const report = {
    dryRun,
    skipped: false,
    sites: candidates.length,
    sitesFilled,
    sitesSkipped,
    rows,
    retracted,
    unreconciled,
    complete,
    durationMs: Date.now() - startedAt,
  }

  // Only a complete run over every site is recorded: `ifNeeded` reads the
  // latest row, and a partial or a one-site run must not stand in for one.
  let ledgerRecorded = false
  if (
    !dryRun &&
    complete &&
    options.sites === undefined &&
    (rows > 0 || retracted > 0 || !(await firstSeenFillRecorded(client)))
  ) {
    await recordBackfill(client, {
      name: 'visitor_first_seen',
      detail: { model: FIRST_SEEN_MODEL, ...report },
    })
    ledgerRecorded = true
  }
  return { ...report, ledgerRecorded }
}
