import type { Logger } from '@openanalytics/observability'
import { createClient, type ClickHouseClient } from '@clickhouse/client'
import { hasBackfillRecord, recordBackfill } from './backfill-ledger.ts'

/**
 * History fill of `visitor_first_seen` (ClickHouse migration 0034).
 *
 * The table is fed by a materialized view over `session_facts_versions`, and a
 * view aggregates only what is inserted after it exists. Without this, every
 * visitor an install already knew would be "new" on their next visit. The fill
 * reads the stored session facts and writes, per site, the earliest session
 * start of each stable identity — with the view's own SELECT, so a row it
 * writes is the row the view would have written had it existed all along.
 *
 * It is a **gap fill**, and it never refuses:
 *
 *   - a row is written only for an identity the table does not hold, or holds
 *     with a later first seen than the facts prove. So a second run writes
 *     nothing, and a run after a partial one writes the rest
 *   - the stored value is a minimum, and a minimum is idempotent: a row this
 *     writes while the view is writing the same identity leaves the same
 *     answer whichever lands first. There is no seam, no live bucket to stay
 *     away from, and it is safe beside a running worker
 *
 * One statement per site. Both tables lead their sort key with `site_id`, so a
 * statement reads one site's facts and one site's rows and nothing else, and
 * its memory is that site's distinct visitors (the aggregation spills to disk
 * past half the ceiling).
 *
 * Every stored non-retracted version is read, not only the current one, which
 * is how the view sees them: it fires per inserted version. The two can still
 * differ in what they were shown — `ReplacingMergeTree(version)` merges a
 * superseded version away, so the fill usually finds one version per session
 * where the view saw each as it was written — and under the pipeline's rules
 * that changes nothing: a later version's start is never later than the one
 * it replaced, and a retracted session's events are in the session that
 * replaced it (migration 0034 argues both).
 *
 * Runs under the migration credential. A run that wrote something, and the
 * first run that found nothing, record themselves in `backfill_ledger` as
 * `visitor_first_seen`.
 */

export const VISITOR_FIRST_SEEN_TABLE = 'visitor_first_seen'

/**
 * The stable identities of one session fact row, as migration 0034's view
 * spells them. Kept here so the fill inserts exactly what the view would have;
 * the migration test compares the two.
 */
export const FIRST_SEEN_IDENTITIES = [
  'arrayJoin(arrayConcat(',
  "if(startsWith(anonymous_id, 'v_'), [anonymous_id], emptyArrayString()),",
  "if(user_id != '', [user_id], emptyArrayString())))",
].join(' ')

export const FIRST_SEEN_WHERE =
  "retracted = 0 AND (startsWith(anonymous_id, 'v_') OR user_id != '')"

/**
 * The rows one site is missing: identities the facts hold and the table does
 * not, or holds later. One pass over both, one aggregation, no join.
 */
export function firstSeenGapSelect(siteId: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(siteId)) throw new RangeError('site id must be a UUID')
  const site = `toUUID('${siteId}')`
  return [
    'SELECT g.site_id AS site_id, g.identity AS identity, g.fact_first_seen AS first_seen',
    'FROM (',
    '  SELECT u.site_id AS site_id, u.identity AS identity,',
    '         minIf(u.seen, u.stored = 0) AS fact_first_seen,',
    '         minIf(u.seen, u.stored = 1) AS stored_first_seen,',
    '         countIf(u.stored = 0) AS in_facts,',
    '         countIf(u.stored = 1) AS in_store',
    '  FROM (',
    `    SELECT site_id, ${FIRST_SEEN_IDENTITIES} AS identity, session_start AS seen, 0 AS stored`,
    '      FROM session_facts_versions',
    `     WHERE site_id = ${site} AND ${FIRST_SEEN_WHERE}`,
    '    UNION ALL',
    '    SELECT site_id, identity, first_seen AS seen, 1 AS stored',
    `      FROM ${VISITOR_FIRST_SEEN_TABLE}`,
    `     WHERE site_id = ${site}`,
    '  ) AS u',
    '  GROUP BY u.site_id, u.identity',
    ') AS g',
    'WHERE g.in_facts > 0 AND (g.in_store = 0 OR g.stored_first_seen > g.fact_first_seen)',
  ].join('\n')
}

export function firstSeenBackfillStatement(siteId: string): string {
  return `INSERT INTO ${VISITOR_FIRST_SEEN_TABLE} (site_id, identity, first_seen)\n${firstSeenGapSelect(siteId)}`
}

export interface BackfillFirstSeenOptions {
  readonly url: string
  readonly username: string
  readonly password: string
  readonly database: string
  readonly logger: Logger
  /** Count the gap instead of writing it. */
  readonly dryRun?: boolean
  /** Only these sites. Default: every site with a stored session fact. */
  readonly sites?: readonly string[]
  /** Per-statement memory ceiling. Default 1 GB. */
  readonly maxMemoryBytes?: number
}

export interface BackfillFirstSeenResult {
  readonly dryRun: boolean
  /** Sites with at least one stored session fact (or the ones asked for). */
  readonly sites: number
  /** Sites that were missing at least one row. */
  readonly sitesFilled: number
  /** Rows written — or, on a dry run, the rows the fill would write. */
  readonly rows: number
  readonly durationMs: number
  readonly ledgerRecorded: boolean
}

export async function backfillFirstSeen(
  options: BackfillFirstSeenOptions,
): Promise<BackfillFirstSeenResult> {
  const maxMemory = options.maxMemoryBytes ?? 1_000_000_000
  const client = createClient({
    url: options.url,
    username: options.username,
    password: options.password,
    database: options.database,
    clickhouse_settings: {
      async_insert: 0,
      wait_for_async_insert: 1,
      max_memory_usage: String(maxMemory),
      max_bytes_before_external_group_by: String(Math.floor(maxMemory / 2)),
      // This runs beside live reads on a small host.
      max_threads: 2,
      max_insert_threads: '1',
      max_execution_time: 0,
    },
    request_timeout: 30 * 60 * 1000,
  })
  try {
    return await run(client, options)
  } finally {
    await client.close()
  }
}

async function run(
  client: ClickHouseClient,
  options: BackfillFirstSeenOptions,
): Promise<BackfillFirstSeenResult> {
  const dryRun = options.dryRun === true
  const startedAt = Date.now()

  let sites = options.sites
  if (sites === undefined) {
    const resultSet = await client.query({
      query:
        'SELECT DISTINCT toString(site_id) AS site_id FROM session_facts_versions ORDER BY site_id',
      format: 'JSONEachRow',
    })
    sites = (await resultSet.json<{ site_id: string }>()).map((row) => row.site_id)
  }

  let rows = 0
  let sitesFilled = 0
  for (const siteId of sites) {
    let written: number
    if (dryRun) {
      const resultSet = await client.query({
        query: `SELECT count() AS c FROM (${firstSeenGapSelect(siteId)})`,
        format: 'JSONEachRow',
      })
      const [row] = await resultSet.json<{ c: string }>()
      written = Number(row?.c ?? 0)
    } else {
      const result = await client.command({ query: firstSeenBackfillStatement(siteId) })
      written = Number(result.summary?.written_rows ?? 0)
    }
    if (written > 0) {
      sitesFilled += 1
      rows += written
      options.logger.info('backfill_first_seen_site', {
        store: 'clickhouse',
        site_id: siteId,
        rows: written,
        dry_run: dryRun,
      })
    }
  }

  const report = {
    dryRun,
    sites: sites.length,
    sitesFilled,
    rows,
    durationMs: Date.now() - startedAt,
  }

  let ledgerRecorded = false
  if (!dryRun && (rows > 0 || !(await hasBackfillRecord(client, 'visitor_first_seen')))) {
    await recordBackfill(client, { name: 'visitor_first_seen', detail: report })
    ledgerRecorded = true
  }
  return { ...report, ledgerRecorded }
}
