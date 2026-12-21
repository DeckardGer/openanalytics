import { historySql, paymentCreditsSql, paymentSessionsSql } from './history.ts'
import {
  ApiError,
  LINKING_EVENT_NAMES,
  DATAFAST_ALIAS_EVENT,
  DATACENTER_SOURCES,
  OUTBOUND_LINK_EVENT,
  propertyKeySchema,
  timezoneSchema,
  utcInstantSchema,
} from '@openanalytics/contracts'
import {
  PAID_CHARGE_STATUSES,
  DEFAULT_ANALYTICS_QUERY_CONFIG,
  historyReadPolicy,
  FILTER_OPERATORS,
  MAX_EVENT_FILTER_CLAUSES,
  MAX_FILTER_CLAUSES,
  MAX_FILTER_PROPERTY_VALUE_LENGTH,
  MAX_FILTER_VALUES,
  MAX_FILTER_VALUE_LENGTH,
  MAX_SOURCE_TUPLES,
  RESOLVED_FILTER_DIMENSIONS,
  SESSION_FILTER_COLUMNS,
  SOURCE_TUPLE_DIMENSION,
  STABLE_VISITOR_PREFIX,
  VISITOR_TYPES,
  isEventFilterDimension,
  isNegativeOperator,
  isSubstringOperator,
  isUtcDayAligned,
  isUtcMinuteAligned,
  isUtcQuarterAligned,
  isVisitorType,
  visitorTypeSelection,
  LIFETIME_VALUE_COHORT_MAX_MONTHS,
  LIFETIME_VALUE_MAX_SPAN_DAYS,
  MAX_FUNNEL_STEP_CONDITIONS,
  MAX_REFERRER_PATH_LENGTH,
  OUTBOUND_LINKS_MAX_ROWS,
  REFERRER_PATHS_MAX_HOSTS,
  REFERRER_PATHS_MAX_PER_HOST,
  funnelPagePatternToLike,
  funnelStepsSchema,
  linkingHintPredicateRefusal,
  parseFunnelStep,
  REVENUE_SEGMENT_MIN_VISITORS,
  REVENUE_SEGMENT_PRIOR_K,
  SEARCH_CONSOLE_GENERATION_DATASET,
  type RollupResolution,
} from '@openanalytics/domain'
import { z } from 'zod'
import type { QueryParameterValue } from './clickhouse.ts'

/**
 * Allowlisted operation registry (docs snapshot 05, D-208; plan Milestone 7
 * items 1, 4 and 7).
 *
 * The gateway accepts an operation ID with typed parameters, never SQL, never a
 * table name, never a free-form filter. The shape enforces that structurally
 * rather than by convention:
 *
 * - `sql` is a **constant string** fixed at module load — assembled from literal
 *   table/dimension/measure lists in the factories below, never from a request
 *   value. A builder that took parameters could concatenate them; one that
 *   cannot see them cannot. Every value reaches ClickHouse through a
 *   `{name:Type}` placeholder.
 * - `bind` maps validated parameters onto those placeholder names, and the bound
 *   key set is cross-checked against the placeholders present in `sql`, so a
 *   renamed placeholder fails loudly at load time instead of binding nothing.
 * - An unregistered ID is rejected by `findOperation` before any connection is
 *   opened, so an unknown operation never reaches ClickHouse at all.
 *
 * Every analytics operation reads a **rollup** table only. None reads
 * `events_raw` — the plan's acceptance criterion is literally "overview/pages/
 * source queries do not GROUP BY raw events" (docs snapshot 04, Milestone 7),
 * and §15 forbids the raw table for overview/pages/sources/geo/devices/charts.
 * Unique visitors are read with `uniqMerge` (never a sum of `uniq` states) and
 * percentiles with `quantilesTDigestMerge(0.5, 0.75, 0.9, 0.95, 0.99)`, whose
 * parameter list must match the stored `AggregateFunction` column type
 * (migration 0012).
 *
 * Every analytics operation binds `site_id` — or, since ADR-0080, the explicit
 * `site_ids` list a single screen reads its whole account through — and requires
 * site scope, so the registry is also the boundary that makes a cross-site read
 * impossible: there is no operation that omits the site filter, and the api
 * passes only ids the caller is already a member of.
 */

const CONFIG = DEFAULT_ANALYTICS_QUERY_CONFIG
const MS_PER_HOUR = 3_600_000
const MS_PER_DAY = 86_400_000

const MAX_SPAN_MINUTE_MS = CONFIG.MAX_SPAN_MINUTE_HOURS * MS_PER_HOUR
const MAX_SPAN_HOUR_MS = CONFIG.MAX_SPAN_HOUR_DAYS * MS_PER_DAY
const MAX_SPAN_DAY_MS = CONFIG.MAX_SPAN_DAY_DAYS * MS_PER_DAY

/** Bounds on a top-N report's row count. */
const TOP_N_DEFAULT = 100
const TOP_N_MAX = 500

const PLACEHOLDER = /\{(\w+):[^}]+\}/g

export interface QueryOperation {
  readonly id: string
  readonly summary: string
  /**
   * Whether the operation may only be executed against a single site.
   *
   * Site scope is not advisory: a scoped operation must bind `site_id`, and that
   * is asserted at definition time. Docs snapshot 01 §3.4 — cross-site leakage
   * in legacy came from a filter that was merely *usually* applied.
   */
  readonly requiresSiteScope: boolean
  readonly sql: string
  /** Upper bound on rows this operation may return, independent of the query. */
  readonly maxRows: number
  /**
   * Whether the result may be served from the bounded query cache. A watermark
   * or liveness probe must always hit ClickHouse; a bucketed read may not.
   */
  readonly cacheable: boolean
  /**
   * Which cache TTL band this operation's result lives in. `'default'` is the
   * short TTL every rollup read gets, because a recent bucket is still filling.
   * `'finalized'` is the long TTL for a read the API has already proven is over a
   * finalized session range (the ADR-0011 refinement: a longer TTL for
   * provably-finalized ranges once the response carries a finalized watermark).
   */
  readonly cacheProfile: 'default' | 'finalized'
  /** Validates untrusted input and produces the ClickHouse parameter map. */
  bindParams(input: unknown): Readonly<Record<string, QueryParameterValue>>
  /**
   * The admission class a bound request of this operation runs under, or null
   * for the ordinary door limit alone.
   *
   * `visitor_lookup` is a read that classifies visitors as new or returning:
   * the split itself, and any filtered statement whose filter set names
   * `visitor_type`. It is the one family that reads a second table and holds
   * sets the size of the window's visitors, so the gateway lets only a few of
   * them run at once (`QUERY_VISITOR_LOOKUP_MAX_CONCURRENCY`).
   *
   * `heavy` is a read that aggregates `events_raw` per visitor over the whole
   * range: the visitor search, the profile reads, the funnels and the filtered
   * lifetime-value family. Most are never cached, and one holds a state per
   * visitor of the range, so they have their own, smaller limit
   * (`QUERY_HEAVY_MAX_CONCURRENCY`) instead of the door's.
   */
  admissionClass(parameters: Readonly<Record<string, QueryParameterValue>>): AdmissionClass | null
}

export type AdmissionClass = 'visitor_lookup' | 'heavy'

function placeholdersOf(sql: string): Set<string> {
  return new Set(Array.from(sql.matchAll(PLACEHOLDER), (match) => match[1] as string))
}

// In mixed traffic/money reads, insert the payment predicate *after*
// partitioning. Money may name a live session before cutover or an
// imported journey, even when the traffic denominator hides overlap.
const LIVE_PAYMENTS = '__LIVE_SELECTED_PAYMENTS__'
// Segment queries always need the payment plan, even for a post-cutover
// range. Expand their traffic denominator separately from the purchase joins.
const SEGMENT_VISITS = '__SEGMENT_VISITS__'
const historyPlans = new Map<string, string>()
function defineOperation<TSchema extends z.ZodType>(definition: {
  id: string
  summary: string
  requiresSiteScope: boolean
  params: TSchema
  sql: string | ((withBrowserLinks: boolean) => string)
  maxRows: number
  cacheable?: boolean
  cacheProfile?: 'default' | 'finalized'
  /**
   * Whether this operation is permitted to read `events_raw`. False for the whole
   * additive analytics family — overview/pages/sources/geo/devices/charts must
   * read a rollup only (docs snapshot 02 §15). True for the funnel operation,
   * which §15 explicitly computes over the event facts with a bounded query, cache
   * and timeout ("dynamic funnels are computed over the session/event facts").
   */
  allowRawEvents?: boolean
  /**
   * The admission class of every request of this operation. Leave it unset for
   * a filtered statement: one that carries the `visitor_type` slot is classed
   * per request, by whether the slot was switched on (`{vt_on}`).
   */
  admission?: AdmissionClass
  bind: (params: z.infer<TSchema>) => Record<string, QueryParameterValue>
}): QueryOperation {
  const policy = historyReadPolicy(definition.id)
  const template = typeof definition.sql === 'string' ? definition.sql : definition.sql(false)
  const historyTemplate = typeof definition.sql === 'string' ? definition.sql : definition.sql(true)
  const expanded = template.replaceAll(LIVE_PAYMENTS, () => revenueSelectedPaymentsSql())
  const expandVisits = (statement: string, history: boolean) =>
    statement.replaceAll(SEGMENT_VISITS, () => {
      const visits = definition.id.startsWith('analytics.filtered_')
        ? filteredSegmentSessionsSql()
        : SEGMENT_SESSIONS
      return history ? historySql(visits) : visits
    })
  const sql = expandVisits(expanded, false).replaceAll(
    '__PAYMENT_VISITS__',
    'session_facts_versions',
  )
  const historical =
    policy === 'payments'
      ? expandVisits(paymentSessionsSql(expanded), true)
      : policy === 'range' || policy === 'lookback'
        ? historySql(historyTemplate, definition.id).replaceAll(LIVE_PAYMENTS, () =>
            paymentSessionsSql(revenueSelectedPaymentsSql()),
          )
        : sql
  historyPlans.set(definition.id, policy === 'live' ? sql : paymentCreditsSql(historical))
  const placeholders = placeholdersOf(sql)
  const cardPlaceholders =
    definition.id === 'analytics.sites_all_time'
      ? placeholdersOf(historyPlans.get(definition.id)!)
      : undefined

  // Definition-time assertions. These run at module load, so a malformed
  // operation fails the process at startup and every test run, not on the first
  // request that happens to use it.
  if (/;|--|\/\*/.test(sql)) {
    throw new Error(`operation "${definition.id}" sql must be a single statement without comments`)
  }
  // Site scope is "names its sites", not "names one site" (ADR-0080). The site
  // card operations bind `{site_ids:Array(UUID)}` because one screen reads the
  // whole account; either placeholder satisfies the boundary, because the
  // boundary is that the api decides the id set and the statement cannot widen
  // it. An operation binding neither could read every site in the cluster, which
  // is what this assertion has always existed to make impossible.
  if (
    definition.requiresSiteScope &&
    !placeholders.has('site_id') &&
    !placeholders.has('site_ids')
  ) {
    throw new Error(
      `operation "${definition.id}" is site-scoped but never binds {site_id:...} or {site_ids:...}`,
    )
  }
  // No analytics operation may read the raw event table (docs snapshot 02 §15,
  // plan Milestone 7 acceptance criterion). Asserted structurally so a future
  // edit that points an operation at events_raw fails at load, not in review. The
  // funnel operation opts in explicitly (allowRawEvents), because §15 computes
  // funnels over the event facts under a bounded, site-scoped, capped query.
  if (!definition.allowRawEvents && /\bevents_raw\b/i.test(sql)) {
    throw new Error(`operation "${definition.id}" reads events_raw; rollup operations must not`)
  }

  return {
    id: definition.id,
    summary: definition.summary,
    requiresSiteScope: definition.requiresSiteScope,
    sql,
    maxRows: definition.maxRows,
    cacheable: definition.cacheable ?? true,
    cacheProfile: definition.cacheProfile ?? 'default',
    admissionClass(parameters) {
      if (definition.admission !== undefined) return definition.admission
      return placeholders.has('vt_on') && parameters['vt_on'] === 1 ? 'visitor_lookup' : null
    },
    bindParams(input: unknown) {
      const parsed = definition.params.safeParse(input ?? {})
      if (!parsed.success) {
        throw new ApiError('VALIDATION_FAILED', 'Operation parameters are invalid', {
          details: {
            operation: definition.id,
            issues: parsed.error.issues.map((issue) => ({
              path: issue.path.join('.') || '(root)',
              message: issue.message,
            })),
          },
        })
      }

      const bound = definition.bind(parsed.data as z.infer<TSchema>)
      const boundKeys = new Set(Object.keys(bound))
      const expected =
        cardPlaceholders && boundKeys.has('history_runs') ? cardPlaceholders : placeholders

      // Both directions: an unbound placeholder is a ClickHouse error at
      // execution time, and an extra bound value means the operation thinks it
      // is filtering by something the SQL ignores — the more dangerous of the two.
      for (const name of expected) {
        if (!boundKeys.has(name)) {
          throw new Error(`operation "${definition.id}" left placeholder {${name}} unbound`)
        }
      }
      for (const name of boundKeys) {
        if (!expected.has(name)) {
          throw new Error(`operation "${definition.id}" bound unused parameter "${name}"`)
        }
      }

      return bound
    },
  }
}

// ---------------------------------------------------------------------------
// Shared parameter shapes
// ---------------------------------------------------------------------------

/**
 * UTC-bucket boundary alignment the range must satisfy for its source rollup.
 *
 * `quarter` — the fifteen-minute atom (ADR-0079) — replaced `hour` in step 3,
 * because every read that used to be routed to an hour table is now routed to
 * its `*_15m` twin and its range is snapped a quarter-hour at a time. It is the
 * looser of the two: every UTC-hour boundary is also a quarter-hour boundary, so
 * nothing a caller could send before is refused now.
 */
type RangeAlignment = 'minute' | 'quarter' | 'day'

/** What the refusal message calls each boundary. */
const ALIGNMENT_LABEL: Record<RangeAlignment, string> = {
  minute: 'minute',
  quarter: 'quarter-hour',
  day: 'day',
}

function isAligned(alignment: RangeAlignment, instant: string): boolean {
  switch (alignment) {
    case 'minute':
      return isUtcMinuteAligned(instant)
    case 'quarter':
      return isUtcQuarterAligned(instant)
    case 'day':
      return isUtcDayAligned(instant)
  }
}

interface RangeParamsOptions {
  /** Longest span this operation's source rollup may scan. */
  readonly maxRangeMs: number
  /** Boundary the half-open range endpoints must land on. */
  readonly alignment: RangeAlignment
  readonly withTimezone: boolean
  readonly withLimit: boolean
  /**
   * How this operation participates in the import partition (ADR-0032, D2b/D4).
   *
   * `'cutover'` is the live breakdowns: they only need to know where live data
   * starts, because their imported rows arrive through a separate operation and
   * are merged in the api. `'full'` is everything that actually reads a staged
   * row and therefore has to name the run the pointer published.
   */
  readonly withImport?: false | 'cutover' | 'full'
}

/** `YYYY-MM-DD`, the wire form of the cutover (ADR-0032, D4). */
const cutoverDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

/**
 * Builds the typed parameter schema for a range operation.
 *
 * The endpoint-alignment refinement is the structural guard behind the rollup
 * choice: a quarter operation reads UTC quarter-hour buckets, so a range whose
 * endpoints are not quarter-hour boundaries is rejected here rather than
 * answered with misattributed buckets. A day operation likewise refuses anything
 * but a UTC-midnight boundary, which is why it is only ever routed a UTC request
 * (`chooseResolution` composes non-UTC days from the atom operation instead).
 */
function rangeParamsSchema(options: RangeParamsOptions) {
  const shape: Record<string, z.ZodTypeAny> = {
    site_id: z.uuid(),
    from: utcInstantSchema,
    to: utcInstantSchema,
  }
  if (options.withTimezone) shape['timezone'] = timezoneSchema
  if (options.withLimit) {
    shape['limit'] = z.number().int().min(1).max(TOP_N_MAX).default(TOP_N_DEFAULT)
  }
  if (options.withImport === 'cutover' || options.withImport === 'full') {
    // Required, not optional, and that is the whole safety of the design: a
    // caller that forgot them cannot get a read that silently ignores the
    // cutover partition. "No import published" is expressed by *values* — the
    // nil UUID and the epoch sentinel — never by omission.
    shape['import_cutover'] = cutoverDateSchema
    if (options.withImport === 'full') shape['import_run_id'] = z.uuid()
  }

  return z
    .strictObject(shape)
    .superRefine((value: Record<string, unknown>, ctx: z.RefinementCtx) => {
      const from = value['from'] as string
      const to = value['to'] as string
      const fromMs = Date.parse(from)
      const toMs = Date.parse(to)

      if (fromMs >= toMs) {
        ctx.addIssue({ code: 'custom', message: 'range must be half-open with from < to' })
        return
      }
      if (toMs - fromMs > options.maxRangeMs) {
        ctx.addIssue({
          code: 'custom',
          message: `range span exceeds this operation's ${options.maxRangeMs}ms maximum`,
        })
      }
      if (!isAligned(options.alignment, from) || !isAligned(options.alignment, to)) {
        ctx.addIssue({
          code: 'custom',
          message: `range endpoints must align to a UTC ${ALIGNMENT_LABEL[options.alignment]} boundary`,
        })
      }
    })
}

/** `2026-07-01T00:00:00.000Z` → `2026-07-01 00:00:00.000` (the DateTime64 form). */
function toClickHouseInstant(instant: string): string {
  return new Date(instant).toISOString().replace('T', ' ').replace('Z', '')
}

// Column references are qualified through the `t` table alias everywhere a
// SELECT alias shares a source column's name. `sum(events) AS events` shadows
// the column, so a later bare `events` — `sumIf(events, …)` — resolves to the
// alias and nests one aggregate inside another: ILLEGAL_AGGREGATION (found by
// this suite's first CI run against ClickHouse 26.3). `t.events` always names
// the column.
const RANGE_FILTER = [
  'WHERE t.site_id = {site_id:UUID}',
  "  AND t.bucket_start >= toDateTime64({from:String}, 3, 'UTC')",
  "  AND t.bucket_start < toDateTime64({to:String}, 3, 'UTC')",
].join('\n')

/**
 * Renders a timezone-local bucket expression as a UTC instant.
 *
 * Every stored bucket column is `DateTime('UTC')` or `DateTime64(3, 'UTC')`, and
 * ClickHouse renders a DateTime in the timezone carried by its *type*. A
 * `toStartOf*(col, {tz:String})` call picks the correct instant — the start of
 * the local minute/hour/day — but the value it returns is typed in `tz`, so it
 * serializes as that zone's wall clock with no offset attached to say so. The
 * API reads a bucket string as a UTC instant (it appends "Z"), which turned a
 * +03:00 zone's buckets into instants three hours in the future: buckets past
 * the end of the requested half-open range, an empty "yesterday" and hours that
 * have not happened yet.
 *
 * `toDateTime64(…, 3, 'UTC')` changes the rendering timezone and nothing else —
 * it is the same instant, printed as UTC wall clock. The local grouping is
 * unaffected: `toStartOf*` has already decided which rows share a bucket, and
 * relabelling the group key cannot move a row between groups. DST-correct 23h and
 * 25h local days are therefore still exactly as `toStartOfDay(col, tz)` grouped
 * them; only the name of each day changes, from local midnight to the UTC instant
 * that local midnight *is*.
 *
 * Non-timezone bucket expressions read a UTC column straight through and need no
 * wrapper — wrapping them would only change their wire format for no reason.
 */
function bucketUtc(expression: string): string {
  return `toDateTime64(${expression}, 3, 'UTC')`
}

// ---------------------------------------------------------------------------
// The imported side (ADR-0032, D2/D2b/D4)
// ---------------------------------------------------------------------------

/**
 * Where a provider's calendar day sits on the timeline.
 *
 * An aggregate-only export has one row per calendar day and no finer grain, so a
 * staged day has to be *placed* somewhere before it can be bucketed or filtered
 * beside live data. It is placed at the start of that calendar day **in the
 * request's timezone**, which is the only placement under which an imported day
 * and the live day it continues carry the same label: a viewer in Berlin sees
 * "2024-03-01" begin at 23:00Z on both sides of the cutover.
 *
 * **Every surface places a provider day the same way**, and that uniformity is
 * the correctness property rather than a tidiness one. When the chart placed a
 * day in the request's zone while the range totals and the breakdowns placed it
 * at UTC midnight, the three disagreed about which days a range contains: for a
 * viewer west of UTC a whole provider day fell outside the totals' window while
 * the chart showed it, and for a viewer east of UTC the seam day was counted on
 * both sides. A KPI card that does not equal the sum of its own chart is the
 * symptom, and it is the kind nobody reports as a bug.
 *
 * The two UTC-bucketed charts still pass `'UTC'` — they are only ever routed a
 * UTC request, so the zone *is* UTC there.
 */
function importedDayInstant(zone: string): string {
  return bucketUtc(`toDateTime(i.date, ${zone})`)
}

/**
 * The instant the live branch opens at (D4's read rule).
 *
 * The cutover is a calendar *date* and the live filter is over instants, so it is
 * rendered the same way an imported day is — the start of that date in the
 * request's zone. The two together are a strict partition: nothing before the
 * boundary comes from live, nothing at or after it comes from the import.
 *
 * `{import_cutover:Date}` is bound, never spliced, and a site with no published
 * import binds the epoch sentinel, which no bucket can precede.
 *
 * The `bucketUtc` wrapper is inert here — this value is compared, never selected,
 * and a comparison is between instants regardless of either side's rendering
 * timezone. It is kept so the boundary is written exactly like the bucket
 * expression it has to agree with.
 */
function cutoverBoundary(zone: string): string {
  return bucketUtc(`toDateTime({import_cutover:Date}, ${zone})`)
}

/** The imported branch's own WHERE: the run the pointer names, the cutover
 * partition, and the requested range applied to the placed day. */
function importedFilter(table: string, zone: string): string {
  const placed = importedDayInstant(zone)
  return [
    `FROM ${table} AS i`,
    'WHERE i.site_id = {site_id:UUID}',
    '  AND i.import_run_id = {import_run_id:UUID}',
    '  AND i.date < {import_cutover:Date}',
    `  AND ${placed} >= toDateTime64({from:String}, 3, 'UTC')`,
    `  AND ${placed} <  toDateTime64({to:String}, 3, 'UTC')`,
  ].join('\n')
}

const maxRangeFor: Record<RollupResolution, number> = {
  '1m': MAX_SPAN_MINUTE_MS,
  '15m': MAX_SPAN_HOUR_MS,
  '1d': MAX_SPAN_DAY_MS,
}

// ---------------------------------------------------------------------------
// Timeseries operations (the metrics chart: events, pageviews, visitors / time)
// ---------------------------------------------------------------------------

/** Indents a block by two spaces, so a branch reads the same inside a subquery
 * as it does at the top level. */
function indent(block: string): string {
  return block
    .split('\n')
    .map((line) => `  ${line}`)
    .join('\n')
}

function defineTimeseries(definition: {
  id: string
  table: string
  source: RollupResolution
  /**
   * Group key. `bucket_start` reads pre-bucketed rows; a `toStartOf*` call
   * re-buckets to a timezone-local grain. Must be a constant expression.
   *
   * A timezone-local re-bucketing must come back as a UTC instant, so it is
   * wrapped in `toDateTime64(…, 3, 'UTC')` — see `bucketUtc` above.
   */
  bucketExpr: string
  /**
   * The same grouping applied to a staged provider day (ADR-0032, D2b). Present
   * only on the day and week operations: minute and hour grains have no imported
   * branch at all, because an aggregate-only export has no sub-day grain and a
   * fabricated hourly split would be a number nobody measured. Absent here means
   * the operation is live-only and its SQL is byte-identical to CP2's.
   */
  importedBucketExpr?: string
  alignment: RangeAlignment
  withTimezone: boolean
  maxRows: number
  summary: string
}): QueryOperation {
  const zone = definition.withTimezone ? '{tz:String}' : "'UTC'"
  const imported = definition.importedBucketExpr

  const liveBranch = [
    'SELECT',
    `  ${definition.bucketExpr} AS bucket,`,
    '  sum(t.events) AS events,',
    "  sumIf(t.events, t.event_type = 'page_view') AS pageviews,",
    // The merge is filtered to the same population `pageviews` counts — the
    // contract sentence this implements is `OverviewTotals.visitors` in
    // openapi.yaml (ADR-0036): a bucket's visitors are the distinct anonymous
    // ids with at least one page view IN THAT BUCKET, so visitors <= pageviews
    // on every point. A bare `uniqMerge` also counted the states under every
    // other event_type, where a departure beacon landing in the next bucket
    // made a "visitor" with zero pageviews, and where the identify-typed state
    // holds the user_id half of an identified person the page_view state
    // already counts as their anonymous id.
    "  uniqMergeIf(t.visitors, t.event_type = 'page_view') AS visitors",
    `FROM ${definition.table} AS t`,
    RANGE_FILTER,
    // **Every timeseries takes the cutover, including the ones with no imported
    // branch.** A minute or hour chart cannot show imported data honestly — an
    // aggregate-only export has no sub-day grain — but it must not show live data
    // the day chart is hiding either: two charts of the same range disagreeing
    // about whether the pre-cutover days exist is worse than one of them being
    // empty, and the empty one is at least explained by `estimated`.
    `  AND t.bucket_start >= ${cutoverBoundary(zone)}`,
    'GROUP BY bucket',
  ].join('\n')

  const sql =
    imported === undefined
      ? [liveBranch, 'ORDER BY bucket'].join('\n')
      : [
          'SELECT',
          '  u.bucket AS bucket,',
          '  sum(u.events) AS events,',
          '  sum(u.pageviews) AS pageviews,',
          // **Not `uniqMerge`, and it cannot be.** The live branch has already
          // merged its states into a count and the imported branch never had a
          // state to merge — an aggregate-only provider ships a daily visitor
          // number and explicitly refuses to add its own days together. Adding
          // them is therefore the only arithmetic available across the seam, and
          // saying so is what D5's `estimated` is for; the alternative would be a
          // `uniqState` conjured out of a count, which is a fabricated identity
          // set rather than an approximation.
          '  sum(u.visitors) AS visitors',
          'FROM (',
          indent(liveBranch),
          '  UNION ALL',
          indent(
            [
              'SELECT',
              `  ${imported} AS bucket,`,
              // An aggregate-only export counts page views and nothing else in
              // its daily totals, so `events` is the pageview count rather than a
              // total this provider never measured. Custom-event counts live in
              // their own report and are read through the breakdown path — which
              // makes `events` the one measure here that is *not* a provider row
              // unmodified, and D5's `provider_defined` claim excludes it.
              '  toUInt64(sum(i.pageviews)) AS events,',
              '  toUInt64(sum(i.pageviews)) AS pageviews,',
              '  toUInt64(sum(i.visitors)) AS visitors',
              importedFilter('imported_metrics_1d', zone),
              'GROUP BY bucket',
            ].join('\n'),
          ),
          ') AS u',
          'GROUP BY bucket',
          'ORDER BY bucket',
        ].join('\n')

  return defineOperation({
    id: definition.id,
    summary: definition.summary,
    requiresSiteScope: true,
    params: rangeParamsSchema({
      maxRangeMs: maxRangeFor[definition.source],
      alignment: definition.alignment,
      withTimezone: definition.withTimezone,
      withLimit: false,
      withImport: imported === undefined ? 'cutover' : 'full',
    }),
    sql,
    maxRows: definition.maxRows,
    bind: (params: Record<string, unknown>) => ({
      site_id: params['site_id'] as string,
      from: toClickHouseInstant(params['from'] as string),
      to: toClickHouseInstant(params['to'] as string),
      ...(definition.withTimezone ? { tz: params['timezone'] as string } : {}),
      import_cutover: params['import_cutover'] as string,
      ...(imported === undefined ? {} : { import_run_id: params['import_run_id'] as string }),
    }),
  })
}

const timeseriesOperations: readonly QueryOperation[] = [
  defineTimeseries({
    id: 'analytics.timeseries_minute',
    summary: 'Events, pageviews and unique visitors per timezone-local minute (metrics_1m).',
    table: 'metrics_1m',
    source: '1m',
    bucketExpr: bucketUtc('toStartOfMinute(t.bucket_start, {tz:String})'),
    alignment: 'minute',
    withTimezone: true,
    maxRows: 3_000,
  }),
  defineTimeseries({
    id: 'analytics.timeseries_hour',
    summary: 'Events, pageviews and unique visitors per timezone-local hour (metrics_15m).',
    table: 'metrics_15m',
    source: '15m',
    bucketExpr: bucketUtc('toStartOfHour(t.bucket_start, {tz:String})'),
    alignment: 'quarter',
    withTimezone: true,
    maxRows: 1_000,
  }),
  defineTimeseries({
    id: 'analytics.timeseries_day',
    summary:
      'Events, pageviews and unique visitors per timezone-local day, composed from metrics_15m so DST 23/25h days are correct, unioned with the published import before the cutover.',
    table: 'metrics_15m',
    source: '15m',
    bucketExpr: bucketUtc('toStartOfDay(t.bucket_start, {tz:String})'),
    // A provider day *is* a local day, so the placement is the whole bucketing:
    // no re-grouping, just the same label the live side computes.
    importedBucketExpr: importedDayInstant('{tz:String}'),
    alignment: 'quarter',
    withTimezone: true,
    maxRows: 500,
  }),
  defineTimeseries({
    id: 'analytics.timeseries_day_utc',
    summary:
      'Events, pageviews and unique visitors per UTC day, read straight from metrics_1d and unioned with the published import before the cutover.',
    table: 'metrics_1d',
    source: '1d',
    bucketExpr: 't.bucket_start',
    // Deliberately **not** `bucketUtc(…)`, unlike every timezone-local bucket:
    // the live side of this union selects the raw `DateTime('UTC')` column, and a
    // `DateTime64(3, 'UTC')` branch beside it would widen the union's supertype
    // and start rendering every bucket of every live-only site with a
    // milliseconds suffix. Same instant, different bytes on the wire — and this
    // operation's whole contract with CP2 is that a site with no import reads
    // byte-identically.
    importedBucketExpr: "toDateTime(i.date, 'UTC')",
    alignment: 'day',
    withTimezone: false,
    maxRows: 4_000,
  }),
  // ISO weeks (CP3). There is no week rollup and there should not be one: a week
  // begins on the *request timezone's* Monday, so a stored UTC-week bucket would
  // be the wrong seven days for every zone but UTC. Both operations therefore
  // group at read time, and both take unique visitors from `uniqMerge` over the
  // whole week — a week's visitors are emphatically not the sum of its days'.
  defineTimeseries({
    id: 'analytics.timeseries_week_utc',
    summary:
      'Events, pageviews and unique visitors per ISO week (Monday start) in UTC, grouped over metrics_1d.',
    table: 'metrics_1d',
    source: '1d',
    // Mode 1 is the ISO reading of `toStartOfWeek`: weeks begin on Monday. The
    // call returns a `Date` (the Monday), and `toDateTime64(Date, 3, 'UTC')`
    // reads that date's midnight in UTC — which for a UTC week *is* the week's
    // start instant. Not a `bucketUtc` case: there is no zone-typed value to
    // relabel here, the wrapper is doing the Date → instant widening itself.
    bucketExpr: "toDateTime64(toStartOfWeek(t.bucket_start, 1), 3, 'UTC')",
    // `toStartOfWeek` over a `Date` returns the Monday as a Date, which
    // `toDateTime64(…, 3, 'UTC')` reads as that date's UTC midnight — the same
    // instant, computed the same way, as the live branch above.
    importedBucketExpr: "toDateTime64(toStartOfWeek(i.date, 1), 3, 'UTC')",
    alignment: 'day',
    withTimezone: false,
    maxRows: 600,
  }),
  defineTimeseries({
    id: 'analytics.timeseries_week',
    summary:
      'Events, pageviews and unique visitors per timezone-local ISO week (Monday start), composed from metrics_15m.',
    table: 'metrics_15m',
    source: '15m',
    // Three steps, each undoing an ambiguity the previous one leaves:
    //   toStartOfWeek(col, 1, tz) → the local Monday, as a `Date` — a calendar
    //     date with no instant attached, so it cannot be a bucket label yet.
    //   toDateTime(date, tz)      → that date's midnight *in tz*: the instant
    //     the local week actually starts at (03:00Z behind UTC, 21:00Z of the
    //     previous Sunday ahead of it).
    //   bucketUtc(…)              → renders that instant as UTC wall clock, the
    //     CP1 rule every timezone-local bucket obeys.
    bucketExpr: bucketUtc('toDateTime(toStartOfWeek(t.bucket_start, 1, {tz:String}), {tz:String})'),
    // The provider day belongs to the ISO week of its own calendar date, and the
    // label is that Monday's local midnight — exactly as on the live side.
    //
    // **`toStartOfWeek` takes no timezone here, and must not.** The live branch
    // passes one because its argument is a `DateTime` that has to be reduced to a
    // local calendar date first. `i.date` is already a `Date`, and ClickHouse
    // rejects a timezone argument on a Date-typed call of the `toStartOf*` family
    // with ILLEGAL_TYPE_OF_ARGUMENT (43) rather than ignoring it. It would be
    // meaningless anyway: no zone can move a calendar date into a different ISO
    // week. The zone belongs on the `toDateTime` that turns the resulting Monday
    // back into an instant, which is where it is.
    importedBucketExpr: bucketUtc('toDateTime(toStartOfWeek(i.date, 1), {tz:String})'),
    alignment: 'quarter',
    withTimezone: true,
    maxRows: 600,
  }),
]

// ---------------------------------------------------------------------------
// Overview totals (single-row summary of the metrics family over a range)
// ---------------------------------------------------------------------------

/**
 * Range totals, live plus the published import (ADR-0032, D2b).
 *
 * A total has no bucket to label, and it still takes the request's timezone —
 * because the *window* it sums over has to contain the same provider days the
 * chart of that window plots. Placing a day at UTC midnight here while the chart
 * placed it at local midnight made the KPI card disagree with the chart beneath
 * it by a whole day for any viewer far enough from UTC.
 */
function defineOverview(definition: {
  id: string
  table: string
  source: RollupResolution
  alignment: RangeAlignment
  summary: string
}): QueryOperation {
  const liveBranch = [
    'SELECT',
    '  sum(t.events) AS events,',
    "  sumIf(t.events, t.event_type = 'page_view') AS pageviews,",
    '  sum(t.billable_events) AS billable_events,',
    // Same filter and same reason as the timeseries live branch above: the
    // `OverviewTotals.visitors` contract sentence (ADR-0036) — the range's
    // visitors are the distinct anonymous ids with at least one page view in
    // it, the population `pageviews` already counts.
    "  uniqMergeIf(t.visitors, t.event_type = 'page_view') AS visitors",
    `FROM ${definition.table} AS t`,
    RANGE_FILTER,
    `  AND t.bucket_start >= ${cutoverBoundary('{tz:String}')}`,
  ].join('\n')

  const sql = [
    'SELECT',
    // `events` is the provider's pageview count and nothing else — an
    // aggregate-only export measures no other event class in its daily totals.
    // That is the one measure here a fully-imported range cannot claim as the
    // provider's own unmodified number, and D5's `provider_defined` is scoped
    // accordingly.
    '  sum(u.events) AS events,',
    '  sum(u.pageviews) AS pageviews,',
    '  sum(u.billable_events) AS billable_events,',
    '  sum(u.visitors) AS visitors',
    'FROM (',
    indent(liveBranch),
    '  UNION ALL',
    indent(
      [
        'SELECT',
        '  toUInt64(sum(i.pageviews)) AS events,',
        '  toUInt64(sum(i.pageviews)) AS pageviews,',
        // Zero, and it is a decision rather than a placeholder: provider import
        // data is not billable (ADR-0032 D10, D-101), there is no code path from
        // the import pipeline to the usage ledger, and a range total that added
        // imported rows into `billable_events` would make a customer's dashboard
        // disagree with their invoice.
        '  toUInt64(0) AS billable_events,',
        '  toUInt64(sum(i.visitors)) AS visitors',
        importedFilter('imported_metrics_1d', '{tz:String}'),
      ].join('\n'),
    ),
    ') AS u',
  ].join('\n')

  return defineOperation({
    id: definition.id,
    summary: definition.summary,
    requiresSiteScope: true,
    params: rangeParamsSchema({
      maxRangeMs: maxRangeFor[definition.source],
      alignment: definition.alignment,
      withTimezone: true,
      withLimit: false,
      withImport: 'full',
    }),
    sql,
    maxRows: 1,
    bind: (params: Record<string, unknown>) => ({
      site_id: params['site_id'] as string,
      from: toClickHouseInstant(params['from'] as string),
      to: toClickHouseInstant(params['to'] as string),
      tz: params['timezone'] as string,
      import_run_id: params['import_run_id'] as string,
      import_cutover: params['import_cutover'] as string,
    }),
  })
}

const overviewOperations: readonly QueryOperation[] = [
  defineOverview({
    id: 'analytics.overview_hour',
    summary:
      'Range totals — events, pageviews, billable events, unique visitors (metrics_15m plus the published import).',
    table: 'metrics_15m',
    source: '15m',
    alignment: 'quarter',
  }),
  defineOverview({
    id: 'analytics.overview_day',
    summary:
      'Range totals over UTC days — events, pageviews, billable events, visitors (metrics_1d plus the published import).',
    table: 'metrics_1d',
    source: '1d',
    alignment: 'day',
  }),
]

// ---------------------------------------------------------------------------
// Top-N reports (pages, sources, geography, devices, custom events, performance)
// ---------------------------------------------------------------------------

function defineReport(definition: {
  id: string
  table: string
  source: RollupResolution
  alignment: RangeAlignment
  dimensions: readonly string[]
  measures: readonly string[]
  orderBy: string
  /**
   * Whether this report has an imported counterpart the api merges in
   * (ADR-0032, D2b).
   *
   * When it does, the **live** side gains D4's other half — `bucket >= cutover` —
   * and nothing else: the imported rows arrive through their own operation and
   * are merged in the api, never unioned here. Without the filter a customer who
   * publishes with a cutover of `first live day + 1` (the one choice the review
   * step allows past the default) would see that day counted twice: once from the
   * provider and once from their own tracker. The chart already partitions;
   * a pages table that did not would disagree with it.
   *
   * `performance` is the one report with no imported counterpart, and it is
   * deliberately left alone: applying the partition there could only *hide* live
   * web vitals, with no imported rows to put in their place.
   */
  withImport: boolean
  summary: string
}): QueryOperation {
  const selectList = [...definition.dimensions, ...definition.measures]
  const sql = [
    'SELECT',
    selectList
      .map((column, index) => `  ${column}${index === selectList.length - 1 ? '' : ','}`)
      .join('\n'),
    `FROM ${definition.table} AS t`,
    RANGE_FILTER,
    ...(definition.withImport ? [`  AND t.bucket_start >= ${cutoverBoundary('{tz:String}')}`] : []),
    ...(definition.dimensions.includes('event_name')
      ? [`  AND t.event_name != '${DATAFAST_ALIAS_EVENT}'`]
      : []),
    `GROUP BY ${definition.dimensions.join(', ')}`,
    `ORDER BY ${definition.orderBy} DESC`,
    'LIMIT {limit:UInt32}',
  ].join('\n')

  return defineOperation({
    id: definition.id,
    summary: definition.summary,
    requiresSiteScope: true,
    params: rangeParamsSchema({
      maxRangeMs: maxRangeFor[definition.source],
      alignment: definition.alignment,
      // The zone reaches this statement only through the cutover boundary, which
      // has to be the same instant the chart and the totals opened their live
      // branch at — otherwise a table and the chart above it disagree about which
      // days are the provider's.
      withTimezone: definition.withImport,
      withLimit: true,
      withImport: definition.withImport ? 'cutover' : false,
    }),
    sql,
    maxRows: TOP_N_MAX,
    bind: (params: Record<string, unknown>) => ({
      site_id: params['site_id'] as string,
      from: toClickHouseInstant(params['from'] as string),
      to: toClickHouseInstant(params['to'] as string),
      limit: params['limit'] as number,
      // The cutover only: there is no imported table in this statement, so a run
      // id here would be a bound value the SQL never uses — which the definition
      // checker rejects, deliberately, as the shape a silently dropped filter
      // takes.
      ...(definition.withImport
        ? {
            tz: params['timezone'] as string,
            import_cutover: params['import_cutover'] as string,
          }
        : {}),
    }),
  })
}

interface ReportShape {
  readonly slug: string
  readonly hourTable: string
  readonly dayTable: string
  readonly dimensions: readonly string[]
  readonly measures: readonly string[]
  readonly orderBy: string
  /** True when an `analytics.imported_<slug>` operation exists to merge with. */
  readonly imported: boolean
  readonly summary: string
}

const REPORT_SHAPES: readonly ReportShape[] = [
  {
    slug: 'pages',
    imported: true,
    hourTable: 'pages_15m',
    dayTable: 'pages_1d',
    dimensions: ['page_path'],
    measures: ['sum(views) AS views', 'uniqMerge(visitors) AS visitors'],
    orderBy: 'views',
    summary: 'Top pages by views with unique visitors.',
  },
  {
    slug: 'sources',
    imported: true,
    hourTable: 'sources_15m',
    dayTable: 'sources_1d',
    dimensions: ['referrer_domain', 'utm_source', 'utm_medium', 'utm_campaign'],
    measures: ['sum(views) AS views', 'uniqMerge(visitors) AS visitors'],
    orderBy: 'views',
    summary: 'Top acquisition sources (referrer domain and UTM tuple) by views.',
  },
  {
    slug: 'geography',
    imported: true,
    hourTable: 'geography_15m',
    dayTable: 'geography_1d',
    dimensions: ['country', 'city'],
    measures: ['sum(views) AS views', 'uniqMerge(visitors) AS visitors'],
    orderBy: 'views',
    summary: 'Top countries and cities by views with unique visitors.',
  },
  {
    slug: 'devices',
    imported: true,
    hourTable: 'devices_15m',
    dayTable: 'devices_1d',
    dimensions: ['device_type', 'browser', 'os'],
    measures: ['sum(views) AS views', 'uniqMerge(visitors) AS visitors'],
    orderBy: 'views',
    summary: 'Top device/browser/OS combinations by views.',
  },
  {
    slug: 'custom_events',
    imported: true,
    hourTable: 'custom_events_15m',
    dayTable: 'custom_events_1d',
    dimensions: ['event_name', 'event_type'],
    measures: [
      'sum(events) AS events',
      'sum(billable_events) AS billable_events',
      'uniqMerge(visitors) AS visitors',
    ],
    orderBy: 'events',
    summary: 'Top custom events and conversions by count.',
  },
  {
    slug: 'performance',
    imported: false,
    hourTable: 'performance_15m',
    dayTable: 'performance_1d',
    dimensions: ['metric', 'device_type'],
    measures: [
      'sum(samples) AS samples',
      'sum(value_sum) AS value_sum',
      'quantilesTDigestMerge(0.5, 0.75, 0.9, 0.95, 0.99)(value_quantiles) AS percentiles',
      'sum(good_samples) AS good_samples',
      'sum(needs_improvement_samples) AS needs_improvement_samples',
      'sum(poor_samples) AS poor_samples',
    ],
    orderBy: 'samples',
    summary: 'Web-vital percentiles (merged t-digest), mean and rating distribution per metric.',
  },
]

const reportOperations: readonly QueryOperation[] = REPORT_SHAPES.flatMap((shape) => [
  defineReport({
    id: `analytics.${shape.slug}_hour`,
    table: shape.hourTable,
    source: '15m',
    alignment: 'quarter',
    dimensions: shape.dimensions,
    measures: shape.measures,
    orderBy: shape.orderBy,
    withImport: shape.imported,
    summary: `${shape.summary} Hour rollup.`,
  }),
  defineReport({
    id: `analytics.${shape.slug}_day`,
    table: shape.dayTable,
    source: '1d',
    alignment: 'day',
    dimensions: shape.dimensions,
    measures: shape.measures,
    orderBy: shape.orderBy,
    withImport: shape.imported,
    summary: `${shape.summary} UTC-day rollup.`,
  }),
])

// ---------------------------------------------------------------------------
// What a custom-events row may say beyond a count (ADR-0038, D5; ClickHouse
// migration 0021).
//
// A **second operation**, not a widening of `analytics.custom_events_*`, and the
// api joins its rows onto the report's by `(event_name, event_type)` — beside
// the definition-label join that route already does. Two reasons it is separate:
// the counts operation is read by surfaces these fields have no business on
// (the public dashboard mounts its own narrow set and simply cannot call an
// operation it does not name), and a decoration that fails should degrade the
// decoration rather than the numbers.
//
// It carries no timezone and no import parameter, deliberately: the cutover
// partitions *counts* between a provider's days and ours, and an imported day
// has no event instant, no path and no properties to partition. Imported rows
// merge in with the three fields null, which is the same answer history gets.
// ---------------------------------------------------------------------------

function defineCustomEventSamples(definition: {
  id: string
  table: string
  source: RollupResolution
  alignment: RangeAlignment
  summary: string
}): QueryOperation {
  return defineOperation({
    id: definition.id,
    summary: definition.summary,
    requiresSiteScope: true,
    params: rangeParamsSchema({
      maxRangeMs: maxRangeFor[definition.source],
      alignment: definition.alignment,
      withTimezone: false,
      withLimit: true,
      withImport: false,
    }),
    // Every aggregated column is qualified through `t`. Each one here aliases
    // to its own source column's name — the shape RANGE_FILTER's comment above
    // records as the ILLEGAL_AGGREGATION trap, where a later bare reference
    // resolves to the alias and nests one aggregate inside another. The
    // unqualified form does answer on ClickHouse 26.3 (the migration suite ran
    // it green before this was tightened), so this is the file's convention
    // applied rather than a defect repaired — and the convention exists because
    // the failure it prevents was found in CI, not in review.
    sql: [
      'SELECT',
      '  t.event_name AS event_name,',
      '  t.event_type AS event_type,',
      // Summed and returned so the cut is inspectable, but never served: it
      // exists so this statement's top-N is the *same* top-N the counts
      // operation takes, from the same numbers over the same filter.
      '  sum(t.events) AS events,',
      '  max(t.last_seen_at) AS last_seen_at,',
      // argMaxMerge over the range: the page and the properties of the newest
      // event by its own `occurred_at`, not by insertion order.
      '  argMaxMerge(t.sample_page_path) AS sample_page_path,',
      '  argMaxMerge(t.sample_properties) AS sample_properties',
      `FROM ${definition.table} AS t`,
      RANGE_FILTER,
      `  AND t.event_name != '${DATAFAST_ALIAS_EVENT}'`,
      'GROUP BY event_name, event_type',
      'ORDER BY events DESC',
      'LIMIT {limit:UInt32}',
    ].join('\n'),
    maxRows: TOP_N_MAX,
    bind: (params: Record<string, unknown>) => ({
      site_id: params['site_id'] as string,
      from: toClickHouseInstant(params['from'] as string),
      to: toClickHouseInstant(params['to'] as string),
      limit: params['limit'] as number,
    }),
  })
}

const customEventSampleOperations: readonly QueryOperation[] = [
  defineCustomEventSamples({
    id: 'analytics.custom_event_samples_hour',
    table: 'custom_event_samples_15m',
    source: '15m',
    alignment: 'quarter',
    summary: 'Last-seen instant, page and properties per custom event. Hour rollup.',
  }),
  defineCustomEventSamples({
    id: 'analytics.custom_event_samples_day',
    table: 'custom_event_samples_1d',
    source: '1d',
    alignment: 'day',
    summary: 'Last-seen instant, page and properties per custom event. UTC-day rollup.',
  }),
]

// ---------------------------------------------------------------------------
// Custom-event property breakdowns (ClickHouse migration 0030).
//
// For one event name: per property key, the top `limit` values by events with
// their unique visitors, and one `is_other` row per key that folds every value
// below the cut. The rollup itself is uncapped (a view cannot keep per-bucket
// rank state), so the cardinality cap is here, at read time:
//
//   - at most PROPERTY_BREAKDOWN_MAX_KEYS keys, the busiest first, which is the
//     contract's per-event property maximum, so it only bites on an event name
//     whose events disagree about their keys
//   - at most `limit` values per key, plus the `other` row
//
// The definition allowlist is the api's to decide (it reads Postgres). It
// arrives as `keys_json`, a JSON array of key names, and `all_keys` = 1 means
// "no definition restricts this event". A JSON string rather than an array
// parameter because the gateway binds scalars only. With `all_keys` = 0 and an
// empty list nothing is served, which is the honest answer for a definition
// that declares no property.
//
// `other.visitors` is a uniq over the folded values together, so a visitor who
// sent two of them counts once there, as everywhere else in the family.
// ---------------------------------------------------------------------------

const PROPERTY_BREAKDOWN_MAX_KEYS = 32
const PROPERTY_BREAKDOWN_MAX_VALUES = 50

function defineCustomEventProperties(definition: {
  id: string
  table: string
  source: RollupResolution
  alignment: RangeAlignment
  summary: string
}): QueryOperation {
  const keyFilter = [
    '  AND t.event_name = {event_name:String}',
    `  AND t.event_name != '${DATAFAST_ALIAS_EVENT}'`,
    "  AND ({all_keys:UInt8} = 1 OR has(JSONExtract({keys_json:String}, 'Array(String)'), t.property_key))",
  ]
  return defineOperation({
    id: definition.id,
    summary: definition.summary,
    requiresSiteScope: true,
    params: z
      .strictObject({
        site_id: z.uuid(),
        from: utcInstantSchema,
        to: utcInstantSchema,
        event_name: z.string().min(1).max(64),
        all_keys: z.boolean(),
        keys: z.array(z.string().min(1).max(64)).max(PROPERTY_BREAKDOWN_MAX_KEYS),
        limit: z.number().int().min(1).max(PROPERTY_BREAKDOWN_MAX_VALUES).default(10),
      })
      .superRefine((value, ctx) => {
        const fromMs = Date.parse(value.from)
        const toMs = Date.parse(value.to)
        if (fromMs >= toMs) {
          ctx.addIssue({ code: 'custom', message: 'range must be half-open with from < to' })
          return
        }
        if (toMs - fromMs > maxRangeFor[definition.source]) {
          ctx.addIssue({
            code: 'custom',
            message: `range span exceeds this operation's ${maxRangeFor[definition.source]}ms maximum`,
          })
        }
        if (
          !isAligned(definition.alignment, value.from) ||
          !isAligned(definition.alignment, value.to)
        ) {
          ctx.addIssue({
            code: 'custom',
            message: 'range bounds are not aligned to the rollup grain',
          })
        }
      }),
    // Every aggregate is aliased to a name no source column has, so a later
    // reference cannot resolve to the alias and nest one aggregate in another
    // (the ILLEGAL_AGGREGATION trap RANGE_FILTER's comment records).
    sql: [
      'SELECT',
      '  r.property_key AS property_key,',
      "  if(r.value_rank <= {limit:UInt32}, r.value, '') AS property_value,",
      '  toUInt8(r.value_rank > {limit:UInt32}) AS is_other,',
      '  sum(r.value_events) AS events,',
      '  uniqMerge(r.value_visitors) AS visitors',
      'FROM (',
      '  SELECT',
      '    t.property_key AS property_key,',
      '    t.property_value AS value,',
      '    sum(t.events) AS value_events,',
      '    uniqMergeState(t.visitors) AS value_visitors,',
      '    row_number() OVER (PARTITION BY t.property_key ORDER BY sum(t.events) DESC, t.property_value ASC) AS value_rank',
      `  FROM ${definition.table} AS t`,
      '  ' + RANGE_FILTER.split('\n').join('\n  '),
      ...keyFilter.map((line) => `  ${line}`),
      '    AND t.property_key IN (',
      '      SELECT k.property_key',
      `      FROM ${definition.table} AS k`,
      '      WHERE k.site_id = {site_id:UUID}',
      "        AND k.bucket_start >= toDateTime64({from:String}, 3, 'UTC')",
      "        AND k.bucket_start < toDateTime64({to:String}, 3, 'UTC')",
      '        AND k.event_name = {event_name:String}',
      "        AND ({all_keys:UInt8} = 1 OR has(JSONExtract({keys_json:String}, 'Array(String)'), k.property_key))",
      '      GROUP BY k.property_key',
      '      ORDER BY sum(k.events) DESC, k.property_key ASC',
      `      LIMIT ${PROPERTY_BREAKDOWN_MAX_KEYS}`,
      '    )',
      '  GROUP BY t.property_key, t.property_value',
      ') AS r',
      'GROUP BY property_key, property_value, is_other',
      'ORDER BY property_key ASC, is_other ASC, events DESC, property_value ASC',
    ].join('\n'),
    maxRows: PROPERTY_BREAKDOWN_MAX_KEYS * (PROPERTY_BREAKDOWN_MAX_VALUES + 1),
    bind: (params) => ({
      site_id: params.site_id,
      from: toClickHouseInstant(params.from),
      to: toClickHouseInstant(params.to),
      event_name: params.event_name,
      all_keys: params.all_keys ? 1 : 0,
      keys_json: JSON.stringify(params.keys),
      limit: params.limit,
    }),
  })
}

const customEventPropertyOperations: readonly QueryOperation[] = [
  defineCustomEventProperties({
    id: 'analytics.custom_event_properties_hour',
    table: 'custom_event_properties_15m',
    source: '15m',
    alignment: 'quarter',
    summary:
      'Top property values per key for one custom event, with an other row per key. 15m rollup.',
  }),
  defineCustomEventProperties({
    id: 'analytics.custom_event_properties_day',
    table: 'custom_event_properties_1d',
    source: '1d',
    alignment: 'day',
    summary:
      'Top property values per key for one custom event, with an other row per key. UTC-day rollup.',
  }),
]

// ---------------------------------------------------------------------------
// Imported-only breakdowns (ADR-0032, D2b).
//
// **Breakdowns do not union in SQL, and that is the decision, not an omission.**
// The live devices operation groups (device_type, browser, os) *jointly* while an
// aggregate-only export carries one of the three per file; the live geography
// operation groups (country, city) while the import has no city at all. A
// blank-padded UNION would therefore seat fabricated tuples — ('', 'Chrome', '')
// — beside real ones, in the same column, indistinguishable. So each report gets
// its own small operation here and the api merges the two lists, summing counts
// on equal keys and re-cutting the top N (see apps/api/src/analytics/service.ts).
//
// Every one of them projects the **live report's own column names**, because the
// merge is keyed on them and the response schema must not change: a caller
// cannot tell a merged page row from a live one, which is the point.
//
// The grouping is deliberately at the *response's* key rather than at the staged
// table's full sort key. `imported_pages_1d` carries (hostname, page) and the
// live pages report has no hostname dimension, so grouping by hostname here would
// make `LIMIT` cut a top-N of rows that the api then has to collapse anyway —
// and a path split across three hostnames could lose its place in the ranking to
// a path that is not. Summing to the response key first keeps the cut honest.
// The dropped dimensions (hostname, region, utm_content/term, link_url, path)
// stay in ClickHouse and travel out through the export, which is where they have
// a consumer.
// ---------------------------------------------------------------------------

function defineImportedReport(definition: {
  id: string
  table: string
  dimensions: readonly string[]
  measures: readonly string[]
  orderBy: string
  maxRows: number
  summary: string
}): QueryOperation {
  const selectList = [...definition.dimensions, ...definition.measures]
  const groupBy = definition.dimensions.map((column) => {
    const alias = / AS (\w+)$/.exec(column)?.[1]
    return alias ?? column
  })

  const sql = [
    'SELECT',
    selectList
      .map((column, index) => `  ${column}${index === selectList.length - 1 ? '' : ','}`)
      .join('\n'),
    importedFilter(definition.table, '{tz:String}'),
    `GROUP BY ${groupBy.join(', ')}`,
    // DataFast supplies only visitors per dimension, so every view count
    // ties at zero. Keep popular rows through the SQL cut before the API merge.
    `ORDER BY ${definition.orderBy} DESC, visitors DESC`,
    'LIMIT {limit:UInt32}',
  ].join('\n')

  return defineOperation({
    id: definition.id,
    summary: definition.summary,
    requiresSiteScope: true,
    params: rangeParamsSchema({
      // The api routes these beside an hour- or a day-rollup report, and a
      // day-aligned range is quarter-aligned too, so the looser boundary
      // accepts both — and it has to be the looser one, because the live report
      // beside it is routed a quarter-hour-snapped range (ADR-0079, step 3).
      maxRangeMs: MAX_SPAN_DAY_MS,
      alignment: 'quarter',
      // The same placement the live half of this report used. Two halves of one
      // merged list that disagreed about which days a range contains would be a
      // table whose rows come from different windows.
      withTimezone: true,
      withLimit: true,
      withImport: 'full',
    }),
    sql,
    maxRows: definition.maxRows,
    bind: (params: Record<string, unknown>) => ({
      site_id: params['site_id'] as string,
      from: toClickHouseInstant(params['from'] as string),
      to: toClickHouseInstant(params['to'] as string),
      tz: params['timezone'] as string,
      import_run_id: params['import_run_id'] as string,
      import_cutover: params['import_cutover'] as string,
      limit: params['limit'] as number,
    }),
  })
}

/** Views and unique visitors, in the live reports' own column names. `views` is
 * the provider's pageview count: it is what the live `views` measure counts. */
const IMPORTED_VIEW_MEASURES = [
  'toUInt64(sum(i.pageviews)) AS views',
  'toUInt64(sum(i.visitors)) AS visitors',
]

const importedReportOperations: readonly QueryOperation[] = [
  defineImportedReport({
    id: 'analytics.imported_pages',
    summary: 'Top imported pages by views, summed across the export’s hostnames.',
    table: 'imported_pages_1d',
    dimensions: ['i.page AS page_path'],
    measures: IMPORTED_VIEW_MEASURES,
    orderBy: 'views',
    maxRows: TOP_N_MAX,
  }),
  defineImportedReport({
    id: 'analytics.imported_sources',
    // `referrer`, not `source`: the live dimension is the referring domain, and
    // an empty referrer means direct traffic on both sides. Plausible's `source`
    // is its own resolved channel name ("Google", "Direct / None") and has no
    // live counterpart to be merged onto.
    summary: 'Top imported acquisition sources (referrer domain and UTM triple) by views.',
    table: 'imported_sources_1d',
    dimensions: [
      'i.referrer AS referrer_domain',
      'i.utm_source AS utm_source',
      'i.utm_medium AS utm_medium',
      'i.utm_campaign AS utm_campaign',
    ],
    measures: IMPORTED_VIEW_MEASURES,
    orderBy: 'views',
    maxRows: TOP_N_MAX,
  }),
  defineImportedReport({
    id: 'analytics.imported_geography',
    // Country only. The staged table has a region column and the live report has
    // none, and there is no city at all (D2) — so the api pads `city` with the
    // empty string, which is exactly what a live row with an unresolved city
    // already carries. No city is ever invented.
    summary: 'Top imported countries by views. The import has no city dimension.',
    table: 'imported_geography_1d',
    dimensions: ['i.country AS country'],
    measures: IMPORTED_VIEW_MEASURES,
    orderBy: 'views',
    maxRows: TOP_N_MAX,
  }),
  defineImportedReport({
    id: 'analytics.imported_devices',
    summary: 'Top imported device classes by views.',
    table: 'imported_devices_1d',
    dimensions: ['i.device AS device_type'],
    measures: IMPORTED_VIEW_MEASURES,
    orderBy: 'views',
    maxRows: TOP_N_MAX,
  }),
  defineImportedReport({
    id: 'analytics.imported_browsers',
    summary: 'Top imported browsers and versions by views.',
    table: 'imported_browsers_1d',
    dimensions: ['i.browser AS browser', 'i.browser_version AS browser_version'],
    measures: IMPORTED_VIEW_MEASURES,
    orderBy: 'views',
    maxRows: TOP_N_MAX,
  }),
  defineImportedReport({
    id: 'analytics.imported_os',
    summary: 'Top imported operating systems and versions by views.',
    table: 'imported_os_1d',
    dimensions: ['i.operating_system AS os', 'i.os_version AS os_version'],
    measures: IMPORTED_VIEW_MEASURES,
    orderBy: 'views',
    maxRows: TOP_N_MAX,
  }),
  defineImportedReport({
    id: 'analytics.imported_custom_events',
    summary: 'Top imported custom events by occurrence count.',
    table: 'imported_custom_events_1d',
    dimensions: ['i.name AS event_name'],
    measures: ['toUInt64(sum(i.events)) AS events', 'toUInt64(sum(i.visitors)) AS visitors'],
    orderBy: 'events',
    maxRows: TOP_N_MAX,
  }),
]

// ---------------------------------------------------------------------------
// Session metrics (docs snapshot 02 §10, §15; plan Milestone 8 items 6-7;
// docs snapshot 05, D-211). Two layers, read as separate operations so the
// finalized layer earns the long cache TTL and the provisional layer stays
// short:
//
//   * Finalized layer — reads a session_rollups_* swap table. Current truth is
//     argMax(col, generation) per (site, bucket_start); the reader never uses
//     FINAL (migration 0014). The API only routes a bucket here once it is
//     provably before the site's finalized_through, so its answer never changes
//     and it is cached long (cacheProfile 'finalized').
//   * Provisional layer — reads session_facts_versions directly. Current truth is
//     argMax(col, version) per (site, session_id) THEN retracted = 0 — the
//     argMax-then-filter contract migration 0013 mandates, never a pre-filter,
//     never FINAL. Short TTL: these buckets are still revisable.
//
// Every measure is additive across buckets and across the layer merge; bounce
// rate and the average durations are derived at read from these totals, never
// stored (§10). Aggregated columns are qualified through the subquery alias so a
// SELECT alias that reuses a column name cannot nest one aggregate in another
// (the ClickHouse ILLEGAL_AGGREGATION trap).
// ---------------------------------------------------------------------------

const SESSION_MEASURE_SELECT_FINALIZED = [
  '  sum(cur.sessions) AS sessions,',
  '  sum(cur.engaged_sessions) AS engaged_sessions,',
  '  sum(cur.bounced_sessions) AS bounced_sessions,',
  '  sum(cur.pageviews) AS pageviews,',
  '  sum(cur.total_session_duration_ms) AS total_session_duration_ms,',
  '  sum(cur.total_active_duration_ms) AS total_active_duration_ms',
].join('\n')

function defineSessionFinalized(definition: {
  id: string
  table: string
  bucketExpr: string
  source: RollupResolution
  alignment: RangeAlignment
  withTimezone: boolean
  maxRows: number
  summary: string
}): QueryOperation {
  const sql = [
    'SELECT',
    `  ${definition.bucketExpr} AS bucket,`,
    SESSION_MEASURE_SELECT_FINALIZED,
    'FROM (',
    '  SELECT',
    '    sr.bucket_start AS bucket_start,',
    '    argMax(sr.sessions, sr.generation) AS sessions,',
    '    argMax(sr.engaged_sessions, sr.generation) AS engaged_sessions,',
    '    argMax(sr.bounced_sessions, sr.generation) AS bounced_sessions,',
    '    argMax(sr.pageviews, sr.generation) AS pageviews,',
    '    argMax(sr.total_session_duration_ms, sr.generation) AS total_session_duration_ms,',
    '    argMax(sr.total_active_duration_ms, sr.generation) AS total_active_duration_ms',
    `  FROM ${definition.table} AS sr`,
    '  WHERE sr.site_id = {site_id:UUID}',
    "    AND sr.bucket_start >= toDateTime64({from:String}, 3, 'UTC')",
    "    AND sr.bucket_start <  toDateTime64({to:String}, 3, 'UTC')",
    '  GROUP BY sr.site_id, sr.bucket_start',
    ') AS cur',
    'GROUP BY bucket',
    'ORDER BY bucket',
  ].join('\n')

  return defineOperation({
    id: definition.id,
    summary: definition.summary,
    requiresSiteScope: true,
    cacheProfile: 'finalized',
    params: rangeParamsSchema({
      maxRangeMs: maxRangeFor[definition.source],
      alignment: definition.alignment,
      withTimezone: definition.withTimezone,
      withLimit: false,
    }),
    sql,
    maxRows: definition.maxRows,
    bind: (params: Record<string, unknown>) => ({
      site_id: params['site_id'] as string,
      from: toClickHouseInstant(params['from'] as string),
      to: toClickHouseInstant(params['to'] as string),
      ...(definition.withTimezone ? { tz: params['timezone'] as string } : {}),
    }),
  })
}

const SESSION_MEASURE_SELECT_PROVISIONAL = [
  '  count() AS sessions,',
  '  countIf(cur.engaged = 1) AS engaged_sessions,',
  '  countIf(cur.engaged = 0) AS bounced_sessions,',
  '  sum(cur.pageviews) AS pageviews,',
  '  sum(cur.session_duration_ms) AS total_session_duration_ms,',
  '  sum(cur.active_duration_ms) AS total_active_duration_ms',
].join('\n')

function defineSessionProvisional(definition: {
  id: string
  bucketExpr: string
  source: RollupResolution
  alignment: RangeAlignment
  withTimezone: boolean
  maxRows: number
  summary: string
}): QueryOperation {
  const sql = [
    'SELECT',
    `  ${definition.bucketExpr} AS bucket,`,
    SESSION_MEASURE_SELECT_PROVISIONAL,
    'FROM (',
    '  SELECT',
    '    argMax(sfv.session_start, sfv.version) AS session_start,',
    '    argMax(sfv.engaged, sfv.version) AS engaged,',
    '    argMax(sfv.pageviews, sfv.version) AS pageviews,',
    '    argMax(sfv.session_duration_ms, sfv.version) AS session_duration_ms,',
    '    argMax(sfv.active_duration_ms, sfv.version) AS active_duration_ms,',
    '    argMax(sfv.retracted, sfv.version) AS retracted',
    '  FROM session_facts_versions AS sfv',
    '  WHERE sfv.site_id = {site_id:UUID}',
    "    AND sfv.session_start >= toDateTime64({from:String}, 3, 'UTC')",
    "    AND sfv.session_start <  toDateTime64({to:String}, 3, 'UTC')",
    '  GROUP BY sfv.site_id, sfv.session_id',
    ') AS cur',
    'WHERE cur.retracted = 0 AND cur.pageviews > 0',
    'GROUP BY bucket',
    'ORDER BY bucket',
  ].join('\n')

  return defineOperation({
    id: definition.id,
    summary: definition.summary,
    requiresSiteScope: true,
    cacheProfile: 'default',
    params: rangeParamsSchema({
      maxRangeMs: maxRangeFor[definition.source],
      alignment: definition.alignment,
      withTimezone: definition.withTimezone,
      withLimit: false,
    }),
    sql,
    maxRows: definition.maxRows,
    bind: (params: Record<string, unknown>) => ({
      site_id: params['site_id'] as string,
      from: toClickHouseInstant(params['from'] as string),
      to: toClickHouseInstant(params['to'] as string),
      ...(definition.withTimezone ? { tz: params['timezone'] as string } : {}),
    }),
  })
}

const sessionOperations: readonly QueryOperation[] = [
  // Hour grain: local hours composed from the 15m layers, in any zone.
  defineSessionFinalized({
    id: 'analytics.sessions_finalized_hour',
    summary: 'Finalized session totals per timezone-local hour (session_rollups_15m).',
    table: 'session_rollups_15m',
    bucketExpr: bucketUtc('toStartOfHour(cur.bucket_start, {tz:String})'),
    source: '15m',
    alignment: 'quarter',
    withTimezone: true,
    maxRows: 2_000,
  }),
  defineSessionProvisional({
    id: 'analytics.sessions_provisional_hour',
    summary: 'Provisional session totals per timezone-local hour (session_facts_versions).',
    bucketExpr: bucketUtc('toStartOfHour(cur.session_start, {tz:String})'),
    source: '15m',
    alignment: 'quarter',
    withTimezone: true,
    maxRows: 2_000,
  }),
  // UTC day grain: read the 1d layers directly.
  defineSessionFinalized({
    id: 'analytics.sessions_finalized_day',
    summary: 'Finalized session totals per UTC day (session_rollups_1d).',
    table: 'session_rollups_1d',
    bucketExpr: 'cur.bucket_start',
    source: '1d',
    alignment: 'day',
    withTimezone: false,
    maxRows: 4_000,
  }),
  defineSessionProvisional({
    id: 'analytics.sessions_provisional_day',
    summary: 'Provisional session totals per UTC day (session_facts_versions).',
    bucketExpr: 'toStartOfDay(cur.session_start)',
    source: '1d',
    alignment: 'day',
    withTimezone: false,
    maxRows: 4_000,
  }),
  // Non-UTC day grain: compose local days from the 1h layers so DST 23/25h days
  // are correct, the same rule the additive day chart uses.
  defineSessionFinalized({
    id: 'analytics.sessions_finalized_day_local',
    summary: 'Finalized session totals per timezone-local day, composed from session_rollups_15m.',
    table: 'session_rollups_15m',
    bucketExpr: bucketUtc('toStartOfDay(cur.bucket_start, {tz:String})'),
    source: '15m',
    alignment: 'quarter',
    withTimezone: true,
    maxRows: 500,
  }),
  defineSessionProvisional({
    id: 'analytics.sessions_provisional_day_local',
    summary:
      'Provisional session totals per timezone-local day, composed from session_facts_versions.',
    bucketExpr: bucketUtc('toStartOfDay(cur.session_start, {tz:String})'),
    source: '15m',
    alignment: 'quarter',
    withTimezone: true,
    maxRows: 500,
  }),
]

// ---------------------------------------------------------------------------
// Entry, exit and bounce per page (ADR-0075, D-E1).
//
// Migration `0007_pages_hour_day.sql` states in its own header why the pages
// rollup excludes these: they are NOT ADDITIVE over an incremental view — a late
// second pageview has to undo a bounce the view already recorded — and it points
// at the finalizer as the thing that would make them possible. The finalizer
// shipped in M8. This is the read that was waiting for it.
//
// They come from the session facts and they cannot come from anywhere else.
// `session_rollups_15m`/`_1d` are keyed `(site_id, bucket_start)` with NO path
// dimension (migration 0014), and `pages_15m`/`_1d` are event-grain with no
// session in them. So this operation sits on the same provisional-over-facts
// layer the session totals sit on, and reads the fact table by the contract
// migration 0013 mandates:
//
//   **argMax over `version` per `(site_id, session_id)` FIRST, then filter
//   `retracted = 0`.** Filtering `retracted = 0` before the version selection
//   discards the tombstone and resurrects the stale version underneath it, which
//   is the exact bug the tombstone exists to prevent.
//
// One session contributes two rows — its entry path and its exit path — through
// a fixed two-element `arrayJoin`. A single-page session contributes both at the
// same path, which is correct: it entered there and it left there, and
// `uniqExact` still counts it as one session.
//
// **Bounce is derived, never stored twice** (0013's comment on `engaged`), and it
// is counted on the ENTRY row alone: a bounce is a property of where the visit
// began. Its denominator is therefore `entrances`, which is returned beside it so
// a ratio computed anywhere names the number it was divided by.
//
// A session with no pageview at all — a visit that fired only a custom event —
// carries the empty entry/exit path, and the empty path is dropped rather than
// returned as a row. It is not a page, and the pages report this decorates has no
// row for it either.
// ---------------------------------------------------------------------------

function definePageSessions(definition: {
  id: string
  source: RollupResolution
  alignment: RangeAlignment
  summary: string
  /**
   * Whether this variant restricts itself to the sessions a filter set selects
   * (ADR-0075, D-F1).
   *
   * The selected sessions are the population being counted, so the filtered
   * variant reads the shared `FILTERED_SESSIONS` fragment directly. It touches
   * `events_raw` only when the filter set has an event-scoped clause.
   */
  filtered?: boolean
}): QueryOperation {
  const filtered = definition.filtered === true
  const sql = [
    'SELECT',
    '  tupleElement(live.slot, 1) AS page_path,',
    '  countIf(tupleElement(live.slot, 2) = 1) AS entrances,',
    '  countIf(tupleElement(live.slot, 3) = 1) AS exits,',
    '  countIf(tupleElement(live.slot, 2) = 1 AND live.engaged = 0) AS bounces,',
    // Distinct sessions that entered OR exited at this path, which is what the
    // two arrayJoin rows of a single-page session must not double.
    '  uniqExact(live.session_id) AS sessions',
    'FROM (',
    '  SELECT',
    '    cur.session_id AS session_id,',
    '    cur.engaged AS engaged,',
    '    arrayJoin([',
    '      (cur.entry_page_path, toUInt8(1), toUInt8(0)),',
    '      (cur.exit_page_path, toUInt8(0), toUInt8(1))',
    '    ]) AS slot',
    ...(filtered
      ? [
          // The filter lands INSIDE the population: the fact rows are what is
          // being counted, so the selected sessions ARE the read.
          '  FROM (',
          indentSql(FILTERED_SESSIONS, '    '),
          '  ) AS cur',
        ]
      : [
          '  FROM (',
          '    SELECT',
          '      sfv.session_id AS session_id,',
          '      argMax(sfv.pageviews, sfv.version) AS pageviews,',
          '      argMax(sfv.entry_page_path, sfv.version) AS entry_page_path,',
          '      argMax(sfv.exit_page_path, sfv.version) AS exit_page_path,',
          '      argMax(sfv.engaged, sfv.version) AS engaged,',
          '      argMax(sfv.retracted, sfv.version) AS retracted',
          '    FROM session_facts_versions AS sfv',
          '    WHERE sfv.site_id = {site_id:UUID}',
          "      AND sfv.session_start >= toDateTime64({from:String}, 3, 'UTC')",
          "      AND sfv.session_start <  toDateTime64({to:String}, 3, 'UTC')",
          '    GROUP BY sfv.site_id, sfv.session_id',
          '  ) AS cur',
          '  WHERE cur.retracted = 0 AND cur.pageviews > 0',
        ]),
    ') AS live',
    "WHERE tupleElement(live.slot, 1) != ''",
    'GROUP BY page_path',
    // Ranked by the two measures together, because the api may cut the merged
    // list by either one and a list ordered by only one of them would arrive
    // already missing the top of the other.
    'ORDER BY entrances + exits DESC',
    'LIMIT {limit:UInt32}',
  ].join('\n')

  return defineOperation({
    id: definition.id,
    summary: definition.summary,
    requiresSiteScope: true,
    // The facts layer is revisable until the finalizer's watermark passes it, so
    // the short TTL — the same choice, for the same reason, as the provisional
    // session operations above.
    cacheProfile: 'default',
    // Only the filtered variant, and only for an event-scoped clause: the
    // shared fragment reads the events those clauses are matched against.
    allowRawEvents: filtered,
    params: filtered
      ? filteredParamsSchema({
          maxRangeMs: Math.min(maxRangeFor[definition.source], FILTERED_MAX_SPAN_MS),
          alignment: definition.alignment,
          withTimezone: false,
          withLimit: true,
        })
      : rangeParamsSchema({
          // Deliberately the pages REPORT's cap rather than a tighter one of its
          // own: this decorates that report, and a decoration that refuses a
          // range the report answers would render as missing data on a working
          // screen.
          maxRangeMs: maxRangeFor[definition.source],
          alignment: definition.alignment,
          // No cutover and no zone. An imported provider day has no session in
          // it — no entry, no exit, no bounce — so there is nothing on the
          // imported side of the partition for this to either include or
          // exclude. Binding the cutover would be a bound value the SQL never
          // uses, which the definition checker rejects.
          withTimezone: false,
          withLimit: true,
          withImport: false,
        }),
    sql,
    maxRows: TOP_N_MAX,
    bind: (params: Record<string, unknown>) => ({
      site_id: params['site_id'] as string,
      // The filtered statement names its window through the shared fragment's
      // own placeholders and has no `{from}` of its own.
      ...(filtered
        ? bindFilters(params['filters'] as readonly BoundFilter[], rangeOf(params), 'sessions')
        : { from: toClickHouseInstant(params['from'] as string) }),
      to: toClickHouseInstant(params['to'] as string),
      limit: params['limit'] as number,
    }),
  })
}

const pageSessionOperations: readonly QueryOperation[] = [
  definePageSessions({
    id: 'analytics.page_sessions_hour',
    source: '15m',
    alignment: 'quarter',
    summary:
      'Entrances, exits, bounces and sessions per page path from the session facts. Quarter-hour-aligned.',
  }),
  definePageSessions({
    id: 'analytics.page_sessions_day',
    source: '1d',
    alignment: 'day',
    summary:
      'Entrances, exits, bounces and sessions per page path from the session facts. UTC-day-aligned.',
  }),
]

// ---------------------------------------------------------------------------
// Funnels (docs snapshot 02 §15; plan Milestone 8 item 7, acceptance criterion 4).
//
// The one operation family that reads events_raw — §15 computes funnels over the
// event facts, not a rollup — and it earns that with a bounded query: strict site
// scope, a capped span (MAX_FUNNEL_RANGE_MS), a fixed step width, and a
// single-row result (the per-step unit counts, never per-unit rows). ClickHouse
// `windowFunnel` mirrors the pure `computeFunnel` reference in @openanalytics/
// domain: ordered steps within a window, one row per aggregation unit. The unit
// is the resolved identity (`visitor`) or that identity paired with the client
// session hint (`session`) — a constant GROUP BY per operation, never a parameter.
//
// The event's funnel key is the page path for a pageview and the event name
// otherwise, matched against the bound step keys. Steps beyond {step_count} are
// gated off by the `{step_count} >= k` conjunct, so a shorter funnel binds the
// unused step slots to a harmless empty string.
// ---------------------------------------------------------------------------

const FUNNEL_MAX_STEPS = 8
const FUNNEL_MAX_CONDITIONS = MAX_FUNNEL_STEP_CONDITIONS

/**
 * A property's value as text, as a step condition compares it: a JSON string
 * as itself, a number or boolean as its JSON text. `funnelPropertyText` in the
 * domain is the reference, and the property breakdown stores the same text.
 */
function funnelPropertyValue(keyPlaceholder: string): string {
  return (
    `if(JSONType(er.properties, ${keyPlaceholder}) = 'String', ` +
    `JSONExtractString(er.properties, ${keyPlaceholder}), ` +
    `JSONExtractRaw(er.properties, ${keyPlaceholder}))`
  )
}

/**
 * One fixed slot per step, gated by `{step_count} >= k`. The step kind is a
 * bound value, never SQL: `page` is a LIKE over pageview paths, `event` a name
 * plus up to three property conditions (an unused condition binds an empty
 * key and passes), and `key` is the original rule — the page path of a
 * pageview or the name of anything else, exactly. Every funnel stored before
 * step kinds existed binds `key` in every slot, so its statement differs only
 * in the identity map below.
 */
function funnelStepConditions(): string {
  const conditions: string[] = []
  for (let k = 1; k <= FUNNEL_MAX_STEPS; k += 1) {
    const tail = k === FUNNEL_MAX_STEPS ? '' : ','
    const where: string[] = []
    for (let j = 1; j <= FUNNEL_MAX_CONDITIONS; j += 1) {
      const key = `{step_${k}_where_${j}_key:String}`
      where.push(
        `(${key} = '' OR (JSONHas(er.properties, ${key}) AND ` +
          `${funnelPropertyValue(key)} = {step_${k}_where_${j}_value:String}))`,
      )
    }
    conditions.push(
      `      ({step_count:UInt8} >= ${k}) AND multiIf(\n` +
        `        {step_${k}_kind:String} = 'page', er.type = 'page_view' AND like(er.page_path, {step_${k}:String}),\n` +
        `        {step_${k}_kind:String} = 'event', er.type != 'page_view' AND er.name = {step_${k}:String} AND ${where.join(' AND ')},\n` +
        `        if(er.type = 'page_view', er.page_path, er.name) = {step_${k}:String})${tail}`,
    )
  }
  return conditions.join('\n')
}

/** Per-visitor unit counts, `countIf(units.level >= k) AS u_k`, for each slot. */
function funnelUnitCounts(): string {
  const counts: string[] = []
  for (let k = 1; k <= FUNNEL_MAX_STEPS; k += 1) {
    counts.push(`    countIf(units.level >= ${k}) AS u_${k},`)
  }
  return counts.join('\n')
}

/** The per-step outputs: units, buyers among them and those buyers' revenue. */
function funnelStepOutputs(): string {
  const outputs: string[] = []
  for (let k = 1; k <= FUNNEL_MAX_STEPS; k += 1) {
    outputs.push(`  sum(v.u_${k}) AS step_${k},`)
    outputs.push(`  countIf(v.vlevel >= ${k} AND v.orders > 0) AS buyers_${k},`)
    outputs.push(`  sumIf(v.revenue_minor, v.vlevel >= ${k}) AS revenue_${k},`)
  }
  return outputs.join('\n')
}

const FUNNEL_MAX_SPAN_MS = 92 * MS_PER_DAY
const FUNNEL_MAX_WINDOW_MS = 30 * MS_PER_DAY

const funnelParamsShape = {
  site_id: z.uuid(),
  from: utcInstantSchema,
  to: utcInstantSchema,
  // The domain schema, so a step the api accepted is a step this binds: the
  // two cannot disagree on what a JSON step object may say.
  steps: funnelStepsSchema,
  window_ms: z.number().int().min(1).max(FUNNEL_MAX_WINDOW_MS),
  // Absent is "no revenue", which is every caller that predates it.
  with_revenue: z.boolean().default(false),
}

function funnelSpan(value: { from: string; to: string }, ctx: z.core.$RefinementCtx): void {
  const fromMs = Date.parse(value.from)
  const toMs = Date.parse(value.to)
  if (fromMs >= toMs) {
    ctx.addIssue({ code: 'custom', message: 'range must be half-open with from < to' })
    return
  }
  if (toMs - fromMs > FUNNEL_MAX_SPAN_MS) {
    ctx.addIssue({
      code: 'custom',
      message: `funnel range span exceeds the ${FUNNEL_MAX_SPAN_MS}ms synchronous maximum`,
    })
  }
}

const funnelParamsSchema = z.strictObject(funnelParamsShape).superRefine(funnelSpan)

/** Built on first use: the filter schema is declared with the filtered family. */
function filteredFunnelParamsSchema() {
  return z
    .strictObject({ ...funnelParamsShape, filters: filtersParamSchema })
    .superRefine(funnelSpan)
}

/**
 * The anonymous id -> identify hash map, from the identify rows of the range.
 *
 * Include the previous day for cookieless identities paired earlier on the
 * first UTC day of the range. Stable anonymous ids already group across days
 * without identify(). In both modes, the latest pairing in this bounded
 * scan wins, as in `resolveFunnelUnits`.
 */
const FUNNEL_IDENTITY_MAP = [
  '  LEFT JOIN (',
  '    SELECT ix.anonymous_id AS anonymous_id, argMax(ix.user_id, ix.occurred_at) AS identified_as',
  '    FROM events_raw AS ix',
  '    WHERE ix.site_id = {site_id:UUID}',
  "      AND ix.occurred_at >= toDateTime64({from:String}, 3, 'UTC') - INTERVAL 1 DAY",
  "      AND ix.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
  "      AND ix.type = 'identify'",
  "      AND ix.user_id != ''",
  '    GROUP BY ix.anonymous_id',
  '  ) AS idm ON idm.anonymous_id = er.anonymous_id',
].join('\n')

/** The resolved identity — the key `revenue_attributions.visitor_id` carries. */
const FUNNEL_VISITOR_KEY = "if(idm.identified_as != '', idm.identified_as, er.anonymous_id)"

function defineFunnel(definition: {
  id: string
  unitExpr: string
  summary: string
  /**
   * Whether the funnel is computed over the events of the sessions a filter
   * set selects. A separate operation rather than a switch in the unfiltered
   * one, for the reason the whole filtered family is separate: a funnel with
   * no filter must issue the statement it always issued.
   *
   * An event with no session hint belongs to no session, so it is outside a
   * filtered funnel by construction — the same rule every filtered read has.
   */
  filtered?: boolean
}): QueryOperation {
  const filtered = definition.filtered === true
  const sql = [
    'SELECT',
    funnelStepOutputs(),
    // One currency per site by construction (the projection writes every fact
    // in the site's reporting currency); empty when no attributed charge was
    // found. Not gated on a buyer: a step whose only money is a renewal has
    // revenue and no buyer, and its amount still needs its currency.
    "  anyIf(v.currency, v.currency != '') AS currency",
    'FROM (',
    '  SELECT',
    '    units.vkey AS vkey,',
    '    max(units.level) AS vlevel,',
    funnelUnitCounts(),
    '    any(rev.revenue_minor) AS revenue_minor,',
    '    any(rev.orders) AS orders,',
    '    any(rev.currency) AS currency',
    '  FROM (',
    '    SELECT',
    `      ${definition.unitExpr} AS unit,`,
    `      any(${FUNNEL_VISITOR_KEY}) AS vkey,`,
    '      windowFunnel({window_ms:UInt64})(',
    // windowFunnel's timestamp argument accepts Date/DateTime and unsigned
    // integers; toUnixTimestamp64Milli returns Int64, so cast to UInt64 (the
    // value is always positive) to keep the millisecond window unit.
    '        toUInt64(toUnixTimestamp64Milli(er.occurred_at)),',
    funnelStepConditions(),
    '      ) AS level',
    '    FROM events_raw AS er',
    // Filtered: each event beside the canonical session that owns it and that
    // session's verdict (`ownedEventJoin`), not a hint looked up in a set.
    ...(filtered ? [ownedEventJoin('    ')] : []),
    FUNNEL_IDENTITY_MAP,
    '    WHERE er.site_id = {site_id:UUID}',
    "      AND er.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
    "      AND er.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
    "      AND er.type IN ('page_view', 'custom_event', 'conversion')",
    `      AND er.name != '${DATAFAST_ALIAS_EVENT}'`,
    ...(filtered ? ["      AND er.session_id != ''", '      AND own.selected = 1'] : []),
    '    GROUP BY unit',
    '  ) AS units',
    // Attributed, converted charges of the range per resolved identity — the
    // visitor-revenue read's own facts and eligibility rule. Gated by
    // `{with_revenue}` so a caller who may not see money never has it read:
    // the api binds it only for an owner whose credential carries
    // revenue:read, and every other caller gets zeros it then drops.
    //
    // `orders` counts CONVERSIONS — a new subscription or a one-off purchase —
    // by the same invoice join revenue by source uses, so a visitor whose only
    // charge in the range is a renewal or a plan change is not a buyer. Their
    // money is still revenue: `revenue_minor` keeps every charge.
    '  LEFT JOIN (',
    '    SELECT',
    '      att.visitor_id AS visitor_key,',
    '      sum(cur.reporting_gross_minor) AS revenue_minor,',
    `      countIf(${purchaseKindExpr('cur.object_kind')} IN ('new', 'one_off')) AS orders,`,
    '      any(cur.reporting_currency) AS currency',
    '    FROM (',
    VISITOR_REVENUE_FACTS,
    '    ) AS cur',
    '    INNER JOIN (',
    VISITOR_REVENUE_ATTRIBUTIONS,
    '    ) AS att ON att.object_id = cur.object_id',
    ...purchaseKindJoins('cur.object_id', 'cur.order_id').map((line) => `    ${line}`),
    VISITOR_REVENUE_ELIGIBLE,
    "      AND cur.conversion_source != 'unavailable'",
    '      AND {with_revenue:UInt8} = 1',
    // A filtered funnel is the funnel of the visits the filter selects, so its
    // money is theirs too: the charges whose last-touch visit is one of them
    // (see "Revenue under a filter" below). Without this a visitor's whole
    // range of payments would sit on a funnel their other visits were cut
    // out of.
    ...(filtered ? [`      AND cur.object_id IN (${LIVE_PAYMENTS})`] : []),
    '    GROUP BY att.visitor_id',
    '  ) AS rev ON rev.visitor_key = units.vkey',
    '  GROUP BY units.vkey',
    ') AS v',
  ].join('\n')

  return defineOperation({
    id: definition.id,
    summary: definition.summary,
    requiresSiteScope: true,
    allowRawEvents: true,
    admission: 'heavy',
    params: filtered ? filteredFunnelParamsSchema() : funnelParamsSchema,
    sql,
    maxRows: 1,
    bind: (params) => {
      const steps = params.steps
      const bound: Record<string, QueryParameterValue> = {
        site_id: params.site_id,
        from: toClickHouseInstant(params.from),
        to: toClickHouseInstant(params.to),
        window_ms: params.window_ms,
        step_count: steps.length,
        with_revenue: params.with_revenue ? 1 : 0,
        ...(filtered
          ? {
              ...bindFilters(
                (params as unknown as { filters: readonly BoundFilter[] }).filters,
                params,
                'events',
              ),
              // The payments' visits reach further back than the funnel's own
              // events, and the event-scoped clauses are matched over one
              // window. Widened only when money is read at all.
              ...revenueFilterWindow(params, {
                events: params.with_revenue,
                filters: (params as unknown as { filters: readonly BoundFilter[] }).filters,
              }),
            }
          : {}),
      }
      for (let k = 1; k <= FUNNEL_MAX_STEPS; k += 1) {
        const raw = steps[k - 1]
        const parsed = raw === undefined ? null : parseFunnelStep(raw)
        const step = parsed?.ok === true ? parsed.step : null
        bound[`step_${k}_kind`] = step?.kind ?? 'key'
        bound[`step_${k}`] =
          step === null
            ? ''
            : step.kind === 'key'
              ? step.key
              : step.kind === 'page'
                ? funnelPagePatternToLike(step.pattern)
                : step.name
        const where = step?.kind === 'event' ? step.where : []
        for (let j = 1; j <= FUNNEL_MAX_CONDITIONS; j += 1) {
          bound[`step_${k}_where_${j}_key`] = where[j - 1]?.key ?? ''
          bound[`step_${k}_where_${j}_value`] = where[j - 1]?.value ?? ''
        }
      }
      return bound
    },
  })
}

/**
 * Built on first use rather than at module load: the statement embeds the
 * visitor-revenue fragments, which are declared further down this file.
 */
function funnelOperations(): readonly QueryOperation[] {
  return [
    // The unit is the resolved identity: the identify hash an anonymous id was
    // paired with in the range, else the D-102 anonymous id (ADR-0036 D3). The
    // funnel rows themselves never carry a `user_id` (only identify rows do),
    // which is why the pairing is read from the identify rows by a join.
    defineFunnel({
      id: 'analytics.funnel_visitor',
      summary:
        'Ordered step funnel over events_raw, one unit per resolved visitor (identify hash, else anonymous id), with buyers and revenue per step.',
      unitExpr: FUNNEL_VISITOR_KEY,
    }),
    defineFunnel({
      id: 'analytics.funnel_session',
      summary:
        'Ordered step funnel over events_raw, one unit per (anonymous id, client session hint), with buyers and revenue per step.',
      unitExpr: '(er.anonymous_id, er.session_id)',
    }),
    defineFunnel({
      id: 'analytics.filtered_funnel_visitor',
      summary:
        'Ordered step funnel per resolved visitor over the events of sessions matching a filter set.',
      unitExpr: FUNNEL_VISITOR_KEY,
      filtered: true,
    }),
    defineFunnel({
      id: 'analytics.filtered_funnel_session',
      summary:
        'Ordered step funnel per (anonymous id, client session hint) over the events of sessions matching a filter set.',
      unitExpr: '(er.anonymous_id, er.session_id)',
      filtered: true,
    }),
  ]
}

// ---------------------------------------------------------------------------
// Recent visitors (ADR-0024).
//
// The second family that reads events_raw, and it earns the exception the same
// way the funnel does: a hard site filter, a span capped far below the funnel's,
// a row cap, and an aggregate that returns one row per visitor rather than one
// row per event. It exists because the realtime feed is deliberately ephemeral —
// it answers "what is happening", and this answers "what happened in the last
// couple of hours", which no rollup can, because every rollup has already
// aggregated the visitor away.
//
// Both operations key a row on the D-102 anonymous id, exactly as the funnel
// counts its units, so "one visitor" means the same thing on every surface that
// says it (ADR-0036 D3). The customer's identify() hash is not a competing row
// identity: it exists only on the identify event, so keying rows on the
// resolved-identity expression split one identified person into their anonymous
// row plus a phantom user_id row with zero pageviews and an empty trail.
// Instead the identify hash is FOLDED onto the anonymous group as an attribute
// (argMaxIf below) — the identify row carries both ids, so it lands in the
// person's own group and the fold is proven by the event itself.
//
// The data is provisional by nature: it reads the leading edge of ingest, where
// the sessionizer has not finalized and late events can still arrive. The API
// says so in the response metadata rather than pretending otherwise.
// ---------------------------------------------------------------------------

const RECENT_VISITORS_MAX_SPAN_MS = 24 * MS_PER_HOUR
const RECENT_VISITORS_MAX_ROWS = 200
const VISITOR_TRAIL_MAX_ROWS = 500

/** The row identity of every per-visitor read: the D-102 anonymous id
 * (ADR-0036 D3). Folding, where a surface needs it, is an argMaxIf over the
 * group — never a second row identity. */
const VISITOR_IDENTITY = 'er.anonymous_id'

const recentWindowSchema = z
  .strictObject({
    site_id: z.uuid(),
    from: utcInstantSchema,
    to: utcInstantSchema,
    limit: z.number().int().min(1).max(RECENT_VISITORS_MAX_ROWS).default(TOP_N_DEFAULT),
  })
  .superRefine((value, ctx) => {
    const fromMs = Date.parse(value.from)
    const toMs = Date.parse(value.to)
    if (fromMs >= toMs) {
      ctx.addIssue({ code: 'custom', message: 'range must be half-open with from < to' })
      return
    }
    if (toMs - fromMs > RECENT_VISITORS_MAX_SPAN_MS) {
      ctx.addIssue({
        code: 'custom',
        message: `recent-visitor range span exceeds the ${RECENT_VISITORS_MAX_SPAN_MS}ms maximum`,
      })
    }
  })

const recentVisitorsOperation = defineOperation({
  id: 'analytics.recent_visitors',
  summary: 'Visitors active in a short recent window, newest last-seen first.',
  requiresSiteScope: true,
  allowRawEvents: true,
  params: recentWindowSchema,
  sql: [
    'SELECT',
    `  ${VISITOR_IDENTITY} AS visitor,`,
    // argMaxIf rather than any() or a plain argMax(): the label a visitor is
    // shown under is the one from their most recent event *that carries it*,
    // deterministically, not whichever row the aggregate happened to read first.
    // These columns are empty whenever the label is simply unknown — a custom
    // event sent without page context, a GeoLite2 miss — and a plain argMax()
    // would let one such event blank an otherwise well-labelled visitor's row.
    // Each label is judged on its own, so a geo miss does not cost the browser.
    "  argMaxIf(er.country, er.occurred_at, er.country != '') AS country,",
    "  argMaxIf(er.device_type, er.occurred_at, er.device_type != '') AS device_type,",
    "  argMaxIf(er.browser, er.occurred_at, er.browser != '') AS browser,",
    "  argMaxIf(er.os, er.occurred_at, er.os != '') AS os,",
    // The identify() fold (ADR-0036 D3): the customer's hashed user id from the
    // group's most recent identify event, empty when the visitor never
    // identified. Not on the response contract — it is the join key the revenue
    // fields use server-side, and a pseudonym has no business on a row that
    // already has an identity.
    "  argMaxIf(er.user_id, er.occurred_at, er.user_id != '') AS user_id,",
    // How many DISTINCT users this id identified as in the window, the count
    // `visitor_search` and `visitor_identity` carry under the same name. The
    // fold above keeps the latest only, and on a shared browser the latest is
    // whoever signed in last: the api shows an email address on the row only
    // when this is exactly 1, so nobody's name labels what somebody else did.
    // Not on the response contract either.
    "  uniqExactIf(er.user_id, er.user_id != '') AS user_hashes,",
    "  max(er.origin = 'import') AS imported,",
    '  min(er.occurred_at) AS first_seen,',
    '  max(er.occurred_at) AS last_seen,',
    "  countIf(er.type = 'page_view') AS pageviews",
    'FROM events_raw AS er',
    'WHERE er.site_id = {site_id:UUID}',
    "  AND er.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
    "  AND er.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
    `  AND er.name != '${DATAFAST_ALIAS_EVENT}'`,
    'GROUP BY visitor',
    // An event with no resolvable identity is not a visitor to list.
    "HAVING visitor != ''",
    'ORDER BY last_seen DESC, visitor ASC',
    'LIMIT {limit:UInt32}',
  ].join('\n'),
  maxRows: RECENT_VISITORS_MAX_ROWS,
  // Uncacheable, and that is the point (ADR-0035, D7). Its window ends at `now`
  // rather than on a whole minute, so every request would mint a key that can
  // never be read again — the entry would not serve one hit and would evict a
  // key from the shared bounded LRU that could have. A live surface pays for its
  // own freshness; it does not get to spend the cache other reads depend on.
  cacheable: false,
  bind: (params) => ({
    site_id: params.site_id,
    from: toClickHouseInstant(params.from),
    to: toClickHouseInstant(params.to),
    limit: params.limit,
  }),
})

/**
 * One visitor's page views in the same window, newest first.
 *
 * Ordered descending and reversed by the caller rather than ascending, because
 * the row cap has to bite somewhere: cutting the *oldest* activity of a very
 * busy visitor keeps the part of the trail anyone is looking at, while an
 * ascending order with the same cap would drop the newest.
 *
 * Sessions are not grouped here. The session hint is returned per row and the
 * API groups on it, the same key `analytics.funnel_session` aggregates by, so
 * both surfaces mean the same thing by "a session".
 *
 * The match is by anonymous id **or** by a session the visitor shares with
 * another id on the same UTC date — see the WHERE clause. Without that second
 * branch a visitor whose IP moved mid-visit reads as somebody with no pageviews
 * at all, which is what the realtime board was reporting: live presence, an
 * empty trail, and no way to tell the two apart from a genuine ingest gap.
 */
const visitorTrailOperation = defineOperation({
  id: 'analytics.visitor_trail',
  summary: 'One visitor’s page views in a short recent window, newest first.',
  requiresSiteScope: true,
  allowRawEvents: true,
  params: z
    .strictObject({
      site_id: z.uuid(),
      from: utcInstantSchema,
      to: utcInstantSchema,
      visitor: z.string().min(1).max(128),
      limit: z.number().int().min(1).max(VISITOR_TRAIL_MAX_ROWS).default(VISITOR_TRAIL_MAX_ROWS),
    })
    .superRefine((value, ctx) => {
      const fromMs = Date.parse(value.from)
      const toMs = Date.parse(value.to)
      if (fromMs >= toMs) {
        ctx.addIssue({ code: 'custom', message: 'range must be half-open with from < to' })
        return
      }
      if (toMs - fromMs > RECENT_VISITORS_MAX_SPAN_MS) {
        ctx.addIssue({
          code: 'custom',
          message: `visitor-trail range span exceeds the ${RECENT_VISITORS_MAX_SPAN_MS}ms maximum`,
        })
      }
    }),
  sql: [
    'SELECT',
    '  er.session_id AS session_id,',
    '  er.event_id AS event_id,',
    '  er.occurred_at AS occurred_at,',
    '  er.page_path AS page_path,',
    '  er.page_title AS page_title,',
    '  er.referrer_domain AS referrer_domain',
    'FROM events_raw AS er',
    'WHERE er.site_id = {site_id:UUID}',
    "  AND er.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
    "  AND er.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
    "  AND er.type = 'page_view'",
    '  AND (',
    // The rotation branch (D-102, `packages/domain/src/session.ts`): the identity
    // is `HMAC(ip/ua-class, site, UTC-date, …)`, so one visitor's own pageview
    // can be filed under a *different* id than the one being asked about — an IP
    // that moved mid-visit. The shared client-session hint is the evidence that
    // it is the same person, the same evidence the sessionizer's identity bridge
    // acts on, so the trail has to read it the same way or the two surfaces
    // disagree about who one visitor is.
    //
    // Bounded exactly as the bridge is: a non-empty hint (an empty one would
    // pool every hintless server-side row into one pseudo-visitor) and the same
    // UTC date, so this never links across the daily rotation.
    //
    // `(session, date)` as one tuple rather than two independent `IN`s. Two sets
    // would admit their cross-product — a session from one date paired with
    // another date the visitor was seen on. Stable anonymous ids can span
    // multiple dates, so keep the pairs intact. This also costs one table
    // scan instead of two (measured on production: 20,370 rows read against
    // 30,555, 18 ms against 24 ms).
    `    ${VISITOR_IDENTITY} = {visitor:String}`,
    '    OR (',
    "      er.session_id != ''",
    '      AND (er.session_id, toDate(er.occurred_at)) IN (',
    '        SELECT session_id, toDate(occurred_at) FROM events_raw',
    '        WHERE site_id = {site_id:UUID}',
    `          AND name != '${DATAFAST_ALIAS_EVENT}'`,
    '          AND anonymous_id = {visitor:String}',
    "          AND occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
    "          AND occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
    "          AND session_id != ''",
    '      )',
    '    )',
    '  )',
    'ORDER BY occurred_at DESC, event_id DESC',
    'LIMIT {limit:UInt32}',
  ].join('\n'),
  maxRows: VISITOR_TRAIL_MAX_ROWS,
  // Uncacheable for the same reason its sibling above is (ADR-0035, D7): the
  // window ends at `now`, so a cached entry could never be read twice.
  cacheable: false,
  bind: (params) => ({
    site_id: params.site_id,
    from: toClickHouseInstant(params.from),
    to: toClickHouseInstant(params.to),
    visitor: params.visitor,
    limit: params.limit,
  }),
})

// ---------------------------------------------------------------------------
// Revenue on the visitor surfaces (ADR-0036 CP7).
//
// Two reads that join the attribution facts to the money facts so the api can
// put an attributed-revenue marker on a visitor row. Both are additive: no
// ingest, no attribution and no existing revenue operation changes. The data
// already exists — `revenue_attributions.visitor_id` is written with the
// resolved identity of the matched signal (the identify() hash for an
// identified buyer, the anonymous id otherwise), `occurred_at` mirrors the
// charge's own instant (the window filter), and `revenue_events` carries the
// amounts. So a visitor row's revenue is matched on EITHER of its two ids —
// the row's anonymous key or its folded user_id (ADR-0033 CP4's two-lookup
// merge, seen from the read side).
//
// Only converted, attributed charges count: refunds and disputes have no
// visitor row of their own, an unmatched charge has an empty visitor_id, an
// unpaid charge is never eligible for attribution, and an
// unconverted amount belongs in the summary's per-currency remainder — folded
// in as zero it would understate a real payment.
//
// Both are `cacheable: false` for the ADR-0035 D7 reason: their window ends at
// `now`, so a cached entry could never be read twice.
// ---------------------------------------------------------------------------

const VISITOR_REVENUE_MAX_ROWS = 200
const VISITOR_REVENUE_ENTRIES_MAX_ROWS = 100

/** Current-version money facts of the window — the argMax read, never FINAL. */
const VISITOR_REVENUE_FACTS = [
  '  SELECT',
  '    re.object_id AS object_id,',
  '    argMax(re.object_kind, re.version) AS object_kind,',
  "    toDateTime64(argMax(re.occurred_at, re.version), 3, 'UTC') AS occurred_at,",
  '    argMax(re.status, re.version) AS status,',
  // The second key of the purchase-kind join (a Stripe PaymentIntent, a Polar
  // order), which the funnel's buyer count reads.
  '    argMax(re.order_id, re.version) AS order_id,',
  '    argMax(re.currency, re.version) AS currency,',
  '    argMax(re.gross_minor, re.version) AS gross_minor,',
  '    argMax(re.reporting_currency, re.version) AS reporting_currency,',
  '    argMax(re.reporting_gross_minor, re.version) AS reporting_gross_minor,',
  '    argMax(re.conversion_source, re.version) AS conversion_source',
  '  FROM revenue_events AS re',
  '  WHERE re.site_id = {site_id:UUID}',
  "    AND re.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
  "    AND re.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
  '  GROUP BY re.site_id, re.provider, re.object_id',
].join('\n')

/** Current-version attribution rows of the same window. */
const VISITOR_REVENUE_ATTRIBUTIONS = [
  '  SELECT',
  '    ra.object_id AS object_id,',
  '    argMax(ra.visitor_id, ra.version) AS visitor_id,',
  '    argMax(ra.lt_session_id, ra.version) AS lt_session_id',
  '  FROM revenue_attributions AS ra',
  '  WHERE ra.site_id = {site_id:UUID}',
  "    AND ra.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
  "    AND ra.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
  '  GROUP BY ra.site_id, ra.provider, ra.object_id',
].join('\n')

// Apply status only to the latest version of each object. Refunds and
// disputes have their own lifecycle and keep the original sign rules.
const PAID_STATUSES_SQL = `('${PAID_CHARGE_STATUSES.join("', '")}')`
const PAID_CHARGE = `cur.status IN ${PAID_STATUSES_SQL}`
const REVENUE_MOVED = `if(cur.object_kind = 'charge', ${PAID_CHARGE}, cur.status NOT IN ('failed', 'canceled', 'cancelled'))`
const ELIGIBLE_CHARGE = ["WHERE cur.object_kind = 'charge'", `  AND ${PAID_CHARGE}`].join('\n')
const VISITOR_REVENUE_ELIGIBLE = ELIGIBLE_CHARGE + "\n  AND att.visitor_id != ''"

const visitorRevenueOperation = defineOperation({
  id: 'analytics.visitor_revenue',
  summary: 'Attributed, converted charge totals per visitor identity in a recent window.',
  requiresSiteScope: true,
  params: z
    .strictObject({
      site_id: z.uuid(),
      from: utcInstantSchema,
      to: utcInstantSchema,
    })
    .superRefine((value, ctx) => {
      const fromMs = Date.parse(value.from)
      const toMs = Date.parse(value.to)
      if (fromMs >= toMs) {
        ctx.addIssue({ code: 'custom', message: 'range must be half-open with from < to' })
        return
      }
      if (toMs - fromMs > RECENT_VISITORS_MAX_SPAN_MS) {
        ctx.addIssue({
          code: 'custom',
          message: `visitor-revenue range span exceeds the ${RECENT_VISITORS_MAX_SPAN_MS}ms maximum`,
        })
      }
    }),
  sql: [
    'SELECT',
    '  att.visitor_id AS visitor_key,',
    '  sum(cur.reporting_gross_minor) AS amount_minor,',
    // One value per site by construction: the projection materializes every
    // fact in the site's reporting currency.
    '  any(cur.reporting_currency) AS currency,',
    '  count() AS transaction_count',
    'FROM (',
    VISITOR_REVENUE_FACTS,
    ') AS cur',
    'INNER JOIN (',
    VISITOR_REVENUE_ATTRIBUTIONS,
    ') AS att ON att.object_id = cur.object_id',
    VISITOR_REVENUE_ELIGIBLE,
    // An unconverted charge has zeroed reporting amounts; folding those in
    // would show a real payment as worthless. It stays in the unconverted
    // remainder (analytics.revenue_unconverted), out of this marker entirely.
    "  AND cur.conversion_source != 'unavailable'",
    'GROUP BY att.visitor_id',
    'ORDER BY amount_minor DESC, visitor_key ASC',
    `LIMIT ${VISITOR_REVENUE_MAX_ROWS}`,
  ].join('\n'),
  maxRows: VISITOR_REVENUE_MAX_ROWS,
  cacheable: false,
  bind: (params) => ({
    site_id: params.site_id,
    from: toClickHouseInstant(params.from),
    to: toClickHouseInstant(params.to),
  }),
})

/**
 * One visitor's attributed charges in the window, oldest first — the entries
 * behind the trail endpoint's `revenue_events`.
 *
 * The visitor parameter is the row identity, the anonymous id (ADR-0036 D3).
 * The attribution row may instead be keyed on the identify() hash, so the
 * match widens through the linkage the data itself carries: any `user_id` an
 * identify event paired with this anonymous id inside the window. An identify
 * that happened only outside the window cannot widen the match — which is the
 * window rule applied to identity, not a gap.
 *
 * Unconverted charges ARE listed (a real payment renders honestly in its
 * original currency; the api's renderer nulls the reporting amount) — they are
 * excluded only from the summed marker, and the api derives that sum with the
 * same rule the list operation applies.
 */
const visitorRevenueEntriesOperation = defineOperation({
  id: 'analytics.visitor_revenue_entries',
  summary: "One visitor identity's attributed charges in a recent window, oldest first.",
  requiresSiteScope: true,
  allowRawEvents: true,
  params: z
    .strictObject({
      site_id: z.uuid(),
      from: utcInstantSchema,
      to: utcInstantSchema,
      visitor: z.string().min(1).max(128),
    })
    .superRefine((value, ctx) => {
      const fromMs = Date.parse(value.from)
      const toMs = Date.parse(value.to)
      if (fromMs >= toMs) {
        ctx.addIssue({ code: 'custom', message: 'range must be half-open with from < to' })
        return
      }
      if (toMs - fromMs > RECENT_VISITORS_MAX_SPAN_MS) {
        ctx.addIssue({
          code: 'custom',
          message: `visitor-revenue range span exceeds the ${RECENT_VISITORS_MAX_SPAN_MS}ms maximum`,
        })
      }
    }),
  sql: [
    'SELECT',
    '  cur.object_id AS object_id,',
    '  cur.occurred_at AS occurred_at,',
    '  cur.status AS status,',
    '  cur.currency AS currency,',
    '  cur.gross_minor AS gross_minor,',
    '  cur.reporting_currency AS reporting_currency,',
    '  cur.reporting_gross_minor AS reporting_gross_minor,',
    '  cur.conversion_source AS conversion_source,',
    '  att.lt_session_id AS session_id',
    'FROM (',
    VISITOR_REVENUE_FACTS,
    ') AS cur',
    'INNER JOIN (',
    VISITOR_REVENUE_ATTRIBUTIONS,
    ') AS att ON att.object_id = cur.object_id',
    VISITOR_REVENUE_ELIGIBLE,
    '  AND (att.visitor_id = {visitor:String}',
    '       OR att.visitor_id IN (',
    '         SELECT DISTINCT er.user_id FROM events_raw AS er',
    '         WHERE er.site_id = {site_id:UUID}',
    '           AND er.anonymous_id = {visitor:String}',
    "           AND er.user_id != ''",
    "           AND er.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
    "           AND er.occurred_at <  toDateTime64({to:String}, 3, 'UTC')))",
    'ORDER BY cur.occurred_at ASC, cur.object_id ASC',
    `LIMIT ${VISITOR_REVENUE_ENTRIES_MAX_ROWS}`,
  ].join('\n'),
  maxRows: VISITOR_REVENUE_ENTRIES_MAX_ROWS,
  cacheable: false,
  bind: (params) => ({
    site_id: params.site_id,
    from: toClickHouseInstant(params.from),
    to: toClickHouseInstant(params.to),
    visitor: params.visitor,
  }),
})

const recentVisitorOperations: readonly QueryOperation[] = [
  recentVisitorsOperation,
  visitorTrailOperation,
  visitorRevenueOperation,
  visitorRevenueEntriesOperation,
]

// ---------------------------------------------------------------------------
// Visitor search and profiles.
//
// The days-deep companion to the recent-visitor reads above. Same row identity
// (the D-102 anonymous id, ADR-0036 D3), same identify() fold, and the same
// exception for reading `events_raw`: a hard site filter, a 92-day cap on
// browse and filtered searches (targeted lookups can span all history),
// a row cap on every operation, and an aggregate or a bounded event list as the
// result.
//
// A profile is one anonymous id **plus the anonymous ids the same identify()
// hash was paired with in the range** — that is what identify() is for, and it
// is the unit the funnel's `scope=visitor` already counts. The pairing is read
// from the identify rows themselves (they carry both ids), so the link is
// proven by an event, never inferred. The set is capped, and the caller passes
// it back in as `visitors` so every profile read agrees on who "the visitor" is.
//
// The identify() hash never leaves the api as a field. It is bound in (as the
// search's `user_ids`, already hashed by the collector) and read out (as the
// join key the revenue reads need), exactly as the recent-visitor fold does.
//
// Built by a function, not at module load: the filtered variant of the search
// uses the filter slots defined further down this module.
// ---------------------------------------------------------------------------

/** Search scans a population. Profiles are bounded by the identity set. */
export const VISITOR_SEARCH_MAX_SPAN_MS = 92 * MS_PER_DAY
const VISITOR_SEARCH_MAX_ROWS = 100
/** Most anonymous ids one profile spans (the visitor plus identify() links). */
export const VISITOR_IDENTITY_MAX_IDS = 50
/** (id, hash) rows the identity read returns: an id may carry several hashes. */
const VISITOR_IDENTITY_MAX_ROWS = 100
const VISITOR_TIMELINE_MAX_ROWS = 1000
const VISITOR_PAYMENTS_MAX_ROWS = 200
const VISITOR_SUBSCRIPTIONS_MAX_ROWS = 50
/** Most revenue keys one lifetime-revenue read takes (a page's ids and hashes). */
const VISITOR_REVENUE_KEYS_MAX = 2 * VISITOR_SEARCH_MAX_ROWS

const VISITOR_SEARCH_KINDS = ['recent', 'identified', 'revenue'] as const

function profileSpan(value: { from: string; to: string }, ctx: z.core.$RefinementCtx): void {
  const fromMs = Date.parse(value.from)
  const toMs = Date.parse(value.to)
  if (fromMs >= toMs) {
    ctx.addIssue({ code: 'custom', message: 'range must be half-open with from < to' })
    return
  }
}

function searchSpan(value: { from: string; to: string }, ctx: z.core.$RefinementCtx): void {
  profileSpan(value, ctx)
  if (Date.parse(value.to) - Date.parse(value.from) > VISITOR_SEARCH_MAX_SPAN_MS) {
    ctx.addIssue({
      code: 'custom',
      message: `visitor search range span exceeds the ${VISITOR_SEARCH_MAX_SPAN_MS}ms maximum`,
    })
  }
}

const RAW_IN_RANGE = [
  `  AND er.name != '${DATAFAST_ALIAS_EVENT}'`,
  "  AND er.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
  "  AND er.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
].join('\n')

/**
 * The profile's rows: an event of one of the profile's anonymous ids, or of a
 * session one of them shares with another id on the same UTC date — the
 * visitor trail's rotation branch (an IP that moved mid-visit), widened from
 * one id to the profile's set and bounded the same way.
 */
const PROFILE_IDENTITY_PREDICATE = [
  '  AND (',
  '    er.anonymous_id IN {visitors:Array(String)}',
  '    OR (',
  "      er.session_id != ''",
  '      AND (er.session_id, toDate(er.occurred_at)) IN (',
  '        SELECT session_id, toDate(occurred_at) FROM events_raw',
  '        WHERE site_id = {site_id:UUID}',
  `          AND name != '${DATAFAST_ALIAS_EVENT}'`,
  '          AND anonymous_id IN {visitors:Array(String)}',
  "          AND occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
  "          AND occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
  "          AND session_id != ''",
  '      )',
  '    )',
  '  )',
].join('\n')

const profileSetSchema = z
  .strictObject({
    site_id: z.uuid(),
    from: utcInstantSchema,
    to: utcInstantSchema,
    visitors: z.array(z.string().min(1).max(128)).min(1).max(VISITOR_IDENTITY_MAX_IDS),
  })
  .superRefine(profileSpan)

const PROFILE_BUYER = "if(att.visitor_id='',cur.external_user_hash,att.visitor_id)"

/**
 * Use the same owner as the lifetime marker, including a buyer known only
 * by external user hash. A visitor seen in range may have paid before it.
 */
const REVENUE_VISITOR_KEYS = [
  `SELECT ${PROFILE_BUYER} AS buyer`,
  'FROM (',
  '  SELECT re.provider AS provider, re.object_id AS object_id,',
  '    argMax(re.external_user_hash, re.version) AS external_user_hash,',
  '    argMax(re.object_kind, re.version) AS object_kind,',
  '    argMax(re.status, re.version) AS status',
  '  FROM revenue_events AS re',
  "  WHERE re.site_id = {site_id:UUID} AND {kind:String} = 'revenue'",
  '  GROUP BY re.site_id, re.provider, re.object_id',
  ') AS cur',
  'LEFT JOIN (',
  '  SELECT ra.provider AS provider, ra.object_id AS object_id, argMax(ra.visitor_id, ra.version) AS visitor_id',
  '  FROM revenue_attributions AS ra',
  "  WHERE ra.site_id = {site_id:UUID} AND {kind:String} = 'revenue'",
  '  GROUP BY ra.site_id, ra.provider, ra.object_id',
  ') AS att ON att.provider = cur.provider AND att.object_id = cur.object_id',
  "WHERE cur.object_kind = 'charge'",
  `  AND ${PAID_CHARGE}`,
  "  AND buyer != ''",
].join('\n')

/**
 * A visitor's conversions: the site's own, never the tracker's payment-linking
 * signals (`oa:purchase`, `oa:checkout`), which are stored as conversions for
 * the attribution matcher and which everything that counts or lists
 * conversions leaves out by name (`LINKING_EVENT_NAMES`). They still count as
 * events.
 */
const VISITOR_CONVERSIONS_EXPR = `countIf(er.type = 'conversion' AND er.name NOT IN (${LINKING_EVENT_NAMES.map((name) => `'${name}'`).join(', ')}))`

/** The identify() hashes one visitor search may name (`EMAIL_SEARCH_MAX_USERS` in the api). */
export const VISITOR_SEARCH_USER_IDS_MAX = 50

function visitorSearchShape() {
  return {
    site_id: z.uuid(),
    from: utcInstantSchema,
    to: utcInstantSchema,
    kind: z.enum(VISITOR_SEARCH_KINDS).default('recent'),
    /** identify() hashes to match — already derived by the collector. Empty: no user filter. */
    // One for a user-id search; up to fifty for a search by email address,
    // which the api resolves to the hashes of the people who matched.
    user_ids: z.array(z.string().min(1).max(128)).max(VISITOR_SEARCH_USER_IDS_MAX).default([]),
    email_search: z.boolean().default(false),
    // Deprecated in 0.16. Pre-upgrade APIs still send this spelling.
    live_identity_only: z.boolean().default(false),
    /** An anonymous id, or the start of one (at least 6 characters). Empty: no id filter. */
    visitor_prefix: z.union([z.literal(''), z.string().min(6).max(128)]).default(''),
    /** Keyset: the previous page's last row. `to` and '' on the first page. */
    cursor_last_seen: utcInstantSchema.optional(),
    cursor_visitor: z.string().max(128).default(''),
    limit: z.number().int().min(1).max(VISITOR_SEARCH_MAX_ROWS).default(50),
  }
}

const VISITOR_SUMMARY_COLUMNS = [
  "  argMaxIf(er.country, er.occurred_at, er.country != '') AS country,",
  "  argMaxIf(er.device_type, er.occurred_at, er.device_type != '') AS device_type,",
  "  argMaxIf(er.browser, er.occurred_at, er.browser != '') AS browser,",
  "  argMaxIf(er.os, er.occurred_at, er.os != '') AS os,",
  "  max(er.origin = 'import') AS imported,",
  '  min(er.occurred_at) AS first_seen,',
  '  max(er.occurred_at) AS last_seen,',
  "  countIf(er.type = 'page_view') AS pageviews,",
  "  uniqExactIf(er.session_id, er.type = 'page_view' AND er.session_id != '') AS sessions,",
  "  countIf(er.type IN ('custom_event', 'conversion')) AS events,",
  `  ${VISITOR_CONVERSIONS_EXPR} AS conversions`,
]

function defineVisitorSearch(filtered: boolean): QueryOperation {
  // Session filters must never hide a second sign-in on a shared browser.
  // Only the activity is filtered. Resolve identity over the profile's range.
  const identityColumns = filtered
    ? ['  any(ids.latest) AS user_id,', '  any(ids.hashes) AS user_hashes,']
    : [
        "  argMaxIf(er.user_id, er.occurred_at, er.type = 'identify' AND er.user_id != '') AS user_id,",
        "  uniqExactIf(er.user_id, er.type = 'identify' AND er.user_id != '') AS user_hashes,",
      ]
  const candidates = (linked: boolean) =>
    [
      'SELECT',
      '  er.anonymous_id AS visitor,',
      ...(linked ? ['  any(er.browser_ids) AS browser_ids,'] : []),
      ...identityColumns,
      ...VISITOR_SUMMARY_COLUMNS,
      'FROM events_raw AS er',
      ...(filtered
        ? [
            ownedEventJoin(''),
            'LEFT JOIN (',
            '  SELECT anonymous_id, argMax(user_id, occurred_at) AS latest, uniqExact(user_id) AS hashes',
            '  FROM events_raw WHERE site_id = {site_id:UUID}',
            "    AND occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
            "    AND occurred_at < toDateTime64({to:String}, 3, 'UTC')",
            "    AND type = 'identify' AND user_id != ''",
            '  GROUP BY anonymous_id',
            ') AS ids ON ids.anonymous_id = er.anonymous_id',
          ]
        : []),
      'WHERE er.site_id = {site_id:UUID}',
      RAW_IN_RANGE,
      "  AND er.anonymous_id != ''",
      linked
        ? "  AND ({visitor_prefix:String} = '' OR arrayExists(id -> startsWith(id, {visitor_prefix:String}), er.browser_ids))"
        : "  AND ({visitor_prefix:String} = '' OR startsWith(er.anonymous_id, {visitor_prefix:String}))",
      '  AND (empty({user_ids:Array(String)}) OR er.anonymous_id IN (',
      '    SELECT ix.anonymous_id FROM events_raw AS ix',
      '    WHERE ix.site_id = {site_id:UUID}',
      "      AND ix.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
      "      AND ix.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
      "      AND ix.type = 'identify'",
      '      AND ix.user_id IN {user_ids:Array(String)}',
      '  ))',
      // Filtered: only the events of the sessions the filter set selects, so the
      // counts are the filtered sessions' — the rule every filtered read keeps.
      ...(filtered ? ["  AND er.session_id != ''", '  AND own.selected = 1'] : []),
      'GROUP BY visitor',
      "HAVING ({kind:String} != 'identified' OR user_id != '')",
      '  AND ({email_search:UInt8} = 0 OR (user_hashes = 1 AND user_id IN {user_ids:Array(String)}))',
      linked
        ? "  AND ({kind:String} != 'revenue' OR arrayExists(id -> id IN ("
        : "  AND ({kind:String} != 'revenue' OR visitor IN (",
      indentSql(REVENUE_VISITOR_KEYS, '    '),
      // Through its identify() user only when it signed in as one: a shared
      // id is not whoever signed in on it last, and is not paying as them.
      linked
        ? "  ), browser_ids) OR (user_id != '' AND user_hashes <= 1 AND user_id IN ("
        : "  ) OR (user_id != '' AND user_hashes <= 1 AND user_id IN (",
      indentSql(REVENUE_VISITOR_KEYS, '    '),
      '  )))',
      // Choose the most recently active matching browser before applying the
      // cursor. Otherwise older devices would reappear on subsequent pages.
      'ORDER BY last_seen DESC, visitor ASC',
      "LIMIT 1 BY if(user_hashes = 1, user_id, ''), if(user_hashes = 1, '', visitor)",
    ].join('\n')
  const sql = (linked: boolean) =>
    [
      'SELECT * FROM (',
      indentSql(candidates(linked), '  '),
      ') AS found',
      "WHERE (last_seen < toDateTime64({cursor_last_seen:String}, 3, 'UTC')",
      "    OR (last_seen = toDateTime64({cursor_last_seen:String}, 3, 'UTC')",
      '      AND visitor > {cursor_visitor:String}))',
      'ORDER BY last_seen DESC, visitor ASC',
      'LIMIT {limit:UInt32}',
    ].join('\n')

  const shape = visitorSearchShape()
  const params = filtered
    ? z.strictObject({ ...shape, filters: filtersParamSchema }).superRefine(searchSpan)
    : z.strictObject(shape).superRefine((value, ctx) => {
        // The dashboard can request the entire site partition only for a
        // targeted lookup. Keep ordinary browsing and session joins bounded.
        if (Date.parse(value.from) === 0 && (value.user_ids.length || value.visitor_prefix))
          profileSpan(value, ctx)
        else searchSpan(value, ctx)
      })

  return defineOperation({
    id: filtered ? 'analytics.visitor_search_filtered' : 'analytics.visitor_search',
    summary: filtered
      ? 'Visitors of the sessions a filter set selects, newest last-seen first, keyset-paged.'
      : 'Visitors in a range, newest last-seen first, by id prefix, identify() hash or kind; keyset-paged.',
    requiresSiteScope: true,
    allowRawEvents: true,
    admission: 'heavy',
    params,
    sql,
    maxRows: VISITOR_SEARCH_MAX_ROWS,
    // A page of people is not a figure two viewers share, and the range ends
    // at `now` (ADR-0035 D7, the recent reads' reason).
    cacheable: false,
    bind: (input) => {
      const p = input as z.infer<z.ZodObject<ReturnType<typeof visitorSearchShape>>>
      return {
        site_id: p.site_id,
        from: toClickHouseInstant(p.from),
        to: toClickHouseInstant(p.to),
        kind: p.kind,
        user_ids: toClickHouseStringArray(p.user_ids),
        email_search: Number(p.email_search || p.live_identity_only),
        visitor_prefix: p.visitor_prefix,
        cursor_last_seen: toClickHouseInstant(p.cursor_last_seen ?? p.to),
        cursor_visitor: p.cursor_visitor,
        limit: p.limit,
        ...(filtered
          ? bindFilters(
              (input as unknown as { filters: readonly BoundFilter[] }).filters,
              p,
              'events',
            )
          : {}),
      }
    },
  })
}

/**
 * The prefix of an identity context: `sha256(prefix + identify() hash)`, hex.
 * The api computes the same digest (`apps/api/src/analytics/visitor-profiles.ts`)
 * for the rows of a user-id search, so a profile opened from one can say which
 * user it was opened for without the hash ever leaving the api.
 */
export const IDENTITY_CONTEXT_PREFIX = 'oa-identity-context:'

/**
 * The profile's identity set: the anonymous ids paired, in the range, with an
 * identify() hash the asked-for id was paired with. One row per (id, hash);
 * an id that never identified returns nothing and the profile is that id alone.
 *
 * Every row also carries `user_hashes`: how many **distinct** hashes that id
 * signed in as in the range. More than one is a shared device, or cookieless
 * visitors behind one address — an id that is not one person. The api never
 * expands a profile through such an id (`visitor-profiles.ts`), so opening one
 * profile cannot pull in another account's activity or payments. With an
 * identity `context` (a user-id search result opened as that user), only that
 * user's hash is followed.
 */
const visitorIdentityOperation = defineOperation({
  id: 'analytics.visitor_identity',
  summary: 'The anonymous ids linked to one visitor through identify() in a range.',
  requiresSiteScope: true,
  allowRawEvents: true,
  admission: 'heavy',
  params: z
    .strictObject({
      site_id: z.uuid(),
      from: utcInstantSchema,
      to: utcInstantSchema,
      visitor: z.string().min(1).max(128),
      /** An identity context digest, or '' for none. */
      context: z.union([z.literal(''), z.string().regex(/^[0-9a-f]{64}$/)]).default(''),
    })
    .superRefine(profileSpan),
  // An all-time window over every (browser, user) on the site would retain
  // unrelated identities. Find the newest candidates first, always keeping
  // the requested id. Count *all* hashes on just these browsers so shared
  // devices are still detected, including when a context narrows the search.
  sql: [
    `WITH candidates AS (
       SELECT anonymous_id AS candidate FROM events_raw
       WHERE site_id = {site_id:UUID} AND type = 'identify' AND anonymous_id != ''
         AND occurred_at >= toDateTime64({from:String}, 3, 'UTC')
         AND occurred_at < toDateTime64({to:String}, 3, 'UTC')
         AND user_id IN (
           SELECT user_id FROM events_raw
           WHERE site_id = {site_id:UUID} AND type = 'identify'
             AND anonymous_id = {visitor:String} AND user_id != ''
             AND occurred_at >= toDateTime64({from:String}, 3, 'UTC')
             AND occurred_at < toDateTime64({to:String}, 3, 'UTC')
             AND ({context:String} = '' OR lower(hex(SHA256(concat('${IDENTITY_CONTEXT_PREFIX}', user_id)))) = {context:String})
           GROUP BY user_id ORDER BY max(occurred_at) DESC, user_id LIMIT ${VISITOR_IDENTITY_MAX_ROWS + 1}
         )
       GROUP BY anonymous_id
       ORDER BY (candidate = {visitor:String}) DESC, max(occurred_at) DESC, candidate ASC
       LIMIT ${VISITOR_IDENTITY_MAX_ROWS + 1}
     )`,
    'SELECT',
    '  p.visitor AS visitor,',
    '  p.user_id AS user_id,',
    '  p.last_identified AS last_identified,',
    '  p.imported AS imported,',
    '  p.user_hashes AS user_hashes',
    'FROM (',
    '  SELECT',
    '    g.visitor AS visitor,',
    '    g.user_id AS user_id,',
    '    g.last_identified AS last_identified,',
    '    g.imported AS imported,',
    '    count() OVER (PARTITION BY g.visitor) AS user_hashes,',
    '    max(g.own) OVER (PARTITION BY g.user_id) AS own',
    '  FROM (',
    '    SELECT',
    '      ix.anonymous_id AS visitor,',
    '      ix.user_id AS user_id,',
    '      max(ix.occurred_at) AS last_identified,',
    "      max(ix.origin = 'import') AS imported,",
    '      toUInt8(ix.anonymous_id = {visitor:String}',
    "        AND ({context:String} = ''",
    `          OR lower(hex(SHA256(concat('${IDENTITY_CONTEXT_PREFIX}', ix.user_id)))) = {context:String})) AS own`,
    '    FROM events_raw AS ix',
    '    WHERE ix.site_id = {site_id:UUID}',
    "      AND ix.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
    "      AND ix.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
    "      AND ix.type = 'identify'",
    "      AND ix.user_id != ''",
    '      AND ix.anonymous_id IN (SELECT candidate FROM candidates)',
    '    GROUP BY ix.anonymous_id, ix.user_id',
    '  ) AS g',
    ') AS p',
    'WHERE p.own = 1',
    // The asked-for id first, so the cap can never drop it; then the newest links.
    'ORDER BY (visitor = {visitor:String}) DESC, last_identified DESC, visitor ASC, user_id ASC',
    // One past the cap, so the gateway can say the set was cut.
    `LIMIT ${VISITOR_IDENTITY_MAX_ROWS + 1}`,
  ].join('\n'),
  maxRows: VISITOR_IDENTITY_MAX_ROWS,
  cacheable: false,
  bind: (params) => ({
    site_id: params.site_id,
    from: toClickHouseInstant(params.from),
    to: toClickHouseInstant(params.to),
    visitor: params.visitor,
    context: params.context,
  }),
})

/**
 * One batch for the page's account rows. Rank (browser, user) pairs exactly
 * as visitor_identity does: the requested browser first, then the newest
 * links. Count hashes before narrowing to the page, discard shared browsers
 * after the identity read's cap, then apply the profile's 50-id limit.
 *
 * Map each non-empty session hint and UTC date to its accounts once. This
 * mirrors PROFILE_IDENTITY_PREDICATE even when an id rotates mid-session,
 * without multiplying events when two linked ids share a hint. A blank hint
 * matches only the browser itself. Only actual linked ids become money keys.
 */
const visitorAccountsOperation = defineOperation({
  id: 'analytics.visitor_accounts',
  summary: 'Profile summaries for one page of unambiguous accounts.',
  requiresSiteScope: true,
  allowRawEvents: true,
  admission: 'heavy',
  params: z
    .strictObject({
      site_id: z.uuid(),
      from: utcInstantSchema,
      to: utcInstantSchema,
      user_ids: z.array(z.string().min(1).max(128)).min(1).max(VISITOR_SEARCH_MAX_ROWS),
      visitors: z.array(z.string().min(1).max(128)).min(1).max(VISITOR_SEARCH_MAX_ROWS),
    })
    .superRefine(profileSpan),
  sql: (linked) =>
    [
      'WITH pairs AS (',
      '  SELECT anonymous_id, user_id, max(occurred_at) AS last_identified,',
      '    count() OVER (PARTITION BY anonymous_id) AS hashes',
      '  FROM events_raw WHERE site_id = {site_id:UUID}',
      "    AND occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
      "    AND occurred_at < toDateTime64({to:String}, 3, 'UTC')",
      "    AND type = 'identify' AND user_id != '' AND anonymous_id != ''",
      '  GROUP BY anonymous_id, user_id',
      '), ranked AS (',
      '  SELECT user_id,',
      `    groupArraySorted(${VISITOR_IDENTITY_MAX_ROWS})((`,
      '      anonymous_id NOT IN {visitors:Array(String)} OR hashes != 1,',
      '      -toUnixTimestamp64Milli(last_identified), anonymous_id, hashes)) AS links',
      '  FROM pairs WHERE user_id IN {user_ids:Array(String)} GROUP BY user_id',
      '  HAVING countIf(anonymous_id IN {visitors:Array(String)} AND hashes = 1) = 1',
      '), members AS (',
      '  SELECT user_id, links[1].3 AS representative,',
      `    arrayJoin(arraySlice(arrayFilter(x -> x.4 = 1, links), 1, ${VISITOR_IDENTITY_MAX_IDS})).3 AS member_id`,
      '  FROM ranked',
      '), buckets AS (',
      '  SELECT m.representative AS representative, m.user_id AS account,',
      '    er.session_id AS hint, toDate(er.occurred_at) AS day,',
      "    if(er.session_id = '', er.anonymous_id, '') AS browser_key,",
      linked
        ? '    groupUniqArrayArray(er.browser_ids) AS member_ids'
        : '    groupUniqArray(er.anonymous_id) AS member_ids',
      '  FROM events_raw AS er',
      '  INNER JOIN members AS m ON m.member_id = er.anonymous_id',
      '  WHERE er.site_id = {site_id:UUID}',
      RAW_IN_RANGE,
      '  GROUP BY representative, account, hint, day, browser_key',
      ')',
      'SELECT b.representative AS visitor, b.account AS user_id,',
      '  groupUniqArrayArray(b.member_ids) AS visitors,',
      ...VISITOR_SUMMARY_COLUMNS,
      'FROM events_raw AS er',
      'INNER JOIN buckets AS b ON b.hint = er.session_id AND b.day = toDate(er.occurred_at)',
      "  AND b.browser_key = if(er.session_id = '', er.anonymous_id, '')",
      'WHERE er.site_id = {site_id:UUID}',
      RAW_IN_RANGE,
      'GROUP BY b.representative, b.account',
    ].join('\n'),
  maxRows: VISITOR_SEARCH_MAX_ROWS,
  cacheable: false,
  bind: (params) => ({
    site_id: params.site_id,
    from: toClickHouseInstant(params.from),
    to: toClickHouseInstant(params.to),
    user_ids: toClickHouseStringArray(params.user_ids),
    visitors: toClickHouseStringArray(params.visitors),
  }),
})

/**
 * One row about the whole identity set: when, how much, the latest labels and
 * the first touch. First touch is the set's first page view in the range — its
 * referrer, tags and page — which for a cookieless visitor is the first page
 * of the day their id lived, and the contract says so.
 */
const visitorProfileSummaryOperation = defineOperation({
  id: 'analytics.visitor_profile',
  summary: "One visitor's identity summary and first touch over a range.",
  requiresSiteScope: true,
  allowRawEvents: true,
  admission: 'heavy',
  params: profileSetSchema,
  sql: [
    'SELECT',
    '  count() AS rows,',
    VISITOR_SUMMARY_COLUMNS.join('\n') + ',',
    "  countIf(er.type = 'identify') AS identifies,",
    "  minIf(er.occurred_at, er.type = 'page_view') AS ft_at,",
    "  argMinIf(er.referrer_domain, er.occurred_at, er.type = 'page_view') AS ft_referrer_domain,",
    "  argMinIf(er.utm_source, er.occurred_at, er.type = 'page_view') AS ft_utm_source,",
    "  argMinIf(er.utm_medium, er.occurred_at, er.type = 'page_view') AS ft_utm_medium,",
    "  argMinIf(er.utm_campaign, er.occurred_at, er.type = 'page_view') AS ft_utm_campaign,",
    "  argMinIf(er.page_path, er.occurred_at, er.type = 'page_view') AS ft_page_path",
    'FROM events_raw AS er',
    'WHERE er.site_id = {site_id:UUID}',
    RAW_IN_RANGE,
    PROFILE_IDENTITY_PREDICATE,
  ].join('\n'),
  maxRows: 1,
  cacheable: false,
  bind: (params) => ({
    site_id: params.site_id,
    from: toClickHouseInstant(params.from),
    to: toClickHouseInstant(params.to),
    visitors: toClickHouseStringArray(params.visitors),
  }),
})

/**
 * The identity set's page views, events, conversions and identify() calls,
 * newest first, keyset-paged by the final two columns of the sort key. The
 * api groups the rows into sessions on the client hint.
 */
const visitorTimelineOperation = defineOperation({
  id: 'analytics.visitor_timeline',
  summary: "One visitor's page views and events over a range, newest first.",
  requiresSiteScope: true,
  allowRawEvents: true,
  admission: 'heavy',
  params: z
    .strictObject({
      ...profileSetSchema.shape,
      before_at: utcInstantSchema.optional(),
      before_id: z.guid().optional(),
    })
    .superRefine(profileSpan)
    .refine((p) => !!p.before_at === !!p.before_id),
  sql: [
    'SELECT',
    '  er.session_id AS session_id,',
    '  er.event_id AS event_id,',
    '  er.type AS type,',
    '  er.name AS name,',
    '  er.occurred_at AS occurred_at,',
    '  er.page_path AS page_path,',
    '  er.page_title AS page_title,',
    '  er.referrer_domain AS referrer_domain,',
    '  er.utm_source AS utm_source,',
    '  er.utm_medium AS utm_medium,',
    '  er.utm_campaign AS utm_campaign,',
    // Properties only where a name gives them meaning, and bounded: they were
    // sanitized at ingest; this only keeps one event from filling a response.
    "  if(er.type IN ('custom_event', 'conversion'), substring(er.properties, 1, 2048), '') AS properties",
    'FROM events_raw AS er',
    'WHERE er.site_id = {site_id:UUID}',
    RAW_IN_RANGE,
    "  AND er.type IN ('page_view', 'custom_event', 'conversion', 'identify')",
    PROFILE_IDENTITY_PREDICATE,
    "  AND (er.occurred_at, er.event_id) < (toDateTime64({before_at:String}, 3, 'UTC'), {before_id:UUID})",
    'ORDER BY er.occurred_at DESC, er.event_id DESC',
    // Read one extra row to distinguish the last page.
    `LIMIT ${VISITOR_TIMELINE_MAX_ROWS + 1}`,
  ].join('\n'),
  maxRows: VISITOR_TIMELINE_MAX_ROWS,
  cacheable: false,
  bind: (params) => ({
    site_id: params.site_id,
    from: toClickHouseInstant(params.from),
    to: toClickHouseInstant(params.to),
    visitors: toClickHouseStringArray(params.visitors),
    before_at: toClickHouseInstant(params.before_at ?? params.to),
    before_id: params.before_id ?? '00000000-0000-0000-0000-000000000000',
  }),
})

const revenueKeysSchema = z.strictObject({
  site_id: z.uuid(),
  /** Attribution keys: the profile's anonymous ids and identify() hashes. */
  keys: z.array(z.string().min(1).max(128)).min(1).max(VISITOR_REVENUE_KEYS_MAX),
})

// An exact customer id can establish ownership of a payment without a
// session in the attribution window. It cannot displace a matched journey.
const KEYED_IDS = `
      SELECT provider,object_id FROM revenue_attributions
      WHERE site_id={site_id:UUID} AND visitor_id IN {keys:Array(String)}
      UNION ALL
      SELECT provider,object_id FROM revenue_events
      WHERE site_id={site_id:UUID} AND external_user_hash IN {keys:Array(String)}`
const KEYED_ATTRIBUTIONS = `
  SELECT ra.provider AS provider, ra.object_id AS object_id,
    argMax(ra.visitor_id,ra.version) AS visitor_id,
    argMax(ra.lt_session_id,ra.version) AS lt_session_id
  FROM revenue_attributions AS ra
  WHERE ra.site_id={site_id:UUID} AND (ra.provider,ra.object_id) IN (${KEYED_IDS})
  GROUP BY ra.site_id,ra.provider,ra.object_id`

const KEYED_FACTS = [
  '  SELECT',
  '    re.provider AS provider, argMax(re.external_user_hash,re.version) AS external_user_hash,',
  '    re.object_id AS object_id,',
  '    argMax(re.object_kind, re.version) AS object_kind,',
  "    toDateTime64(argMax(re.occurred_at, re.version), 3, 'UTC') AS occurred_at,",
  '    argMax(re.status, re.version) AS status,',
  '    argMax(re.order_id, re.version) AS order_id,',
  '    argMax(re.currency, re.version) AS currency,',
  '    argMax(re.gross_minor, re.version) AS gross_minor,',
  '    argMax(re.reporting_currency, re.version) AS reporting_currency,',
  '    argMax(re.reporting_gross_minor, re.version) AS reporting_gross_minor,',
  '    argMax(re.conversion_source, re.version) AS conversion_source,',
  '    argMax(re.subscription_id, re.version) AS subscription_id,',
  '    argMax(re.product_name, re.version) AS product_name',
  '  FROM revenue_events AS re',
  '  WHERE re.site_id = {site_id:UUID}',
  `    AND (re.provider,re.object_id) IN (${KEYED_IDS})`,
  '  GROUP BY re.site_id, re.provider, re.object_id',
].join('\n')

/**
 * Attributed, converted charge totals per key over the site's history — the
 * lifetime marker on search rows. Same eligibility as the recent marker.
 */
const visitorLifetimeRevenueOperation = defineOperation({
  id: 'analytics.visitor_lifetime_revenue',
  summary: 'Attributed, converted charge totals per visitor identity key, all time.',
  requiresSiteScope: true,
  params: revenueKeysSchema,
  sql: [
    'SELECT',
    `  ${PROFILE_BUYER} AS visitor_key,`,
    '  sum(cur.reporting_gross_minor) AS amount_minor,',
    '  any(cur.reporting_currency) AS currency,',
    '  count() AS transaction_count',
    'FROM (',
    KEYED_FACTS,
    ') AS cur',
    'LEFT JOIN (',
    KEYED_ATTRIBUTIONS,
    ') AS att ON att.provider=cur.provider AND att.object_id = cur.object_id',
    ELIGIBLE_CHARGE,
    "  AND cur.conversion_source != 'unavailable'",
    `  AND ${PROFILE_BUYER} IN {keys:Array(String)}`,
    'GROUP BY visitor_key',
    'ORDER BY visitor_key ASC',
    `LIMIT ${VISITOR_REVENUE_KEYS_MAX}`,
  ].join('\n'),
  maxRows: VISITOR_REVENUE_KEYS_MAX,
  cacheable: false,
  bind: (params) => ({ site_id: params.site_id, keys: toClickHouseStringArray(params.keys) }),
})

/**
 * Every attributed charge of a key set, newest first — the profile's payments.
 * Unconverted charges are listed (the api keeps them out of the sum), as the
 * trail's revenue entries are.
 */
const visitorPaymentsOperation = defineOperation({
  id: 'analytics.visitor_payments',
  summary: "One visitor's attributed charges over the site's history, newest first.",
  requiresSiteScope: true,
  params: revenueKeysSchema,
  sql: [
    'SELECT',
    '  cur.object_id AS object_id,',
    '  cur.occurred_at AS occurred_at,',
    '  cur.status AS status,',
    '  cur.currency AS currency,',
    '  cur.gross_minor AS gross_minor,',
    '  cur.reporting_currency AS reporting_currency,',
    '  cur.reporting_gross_minor AS reporting_gross_minor,',
    '  cur.conversion_source AS conversion_source,',
    '  cur.subscription_id AS subscription_id,',
    '  cur.product_name AS product_name,',
    `  ${purchaseKindExpr('cur.object_kind')} AS purchase_kind,`,
    '  att.lt_session_id AS session_id',
    'FROM (',
    KEYED_FACTS,
    ') AS cur',
    'LEFT JOIN (',
    KEYED_ATTRIBUTIONS,
    ') AS att ON att.provider=cur.provider AND att.object_id = cur.object_id',
    ...purchaseKindJoins('cur.object_id', 'cur.order_id', 'site'),
    ELIGIBLE_CHARGE,
    `  AND ${PROFILE_BUYER} IN {keys:Array(String)}`,
    'ORDER BY cur.occurred_at DESC, cur.object_id DESC',
    // One past the cap, so the gateway can say the list was cut.
    `LIMIT ${VISITOR_PAYMENTS_MAX_ROWS + 1}`,
  ].join('\n'),
  maxRows: VISITOR_PAYMENTS_MAX_ROWS,
  cacheable: false,
  bind: (params) => ({ site_id: params.site_id, keys: toClickHouseStringArray(params.keys) }),
})

/**
 * The current state of the subscriptions a visitor's charges belong to: the
 * latest provider status, interval and MRR, from 0031's current facts.
 *
 * Keyed by the profile's identity keys, not by a list of subscription ids the
 * api lifted from a page of payments: the subscription set is every eligible
 * attributed charge's, however many payments there are.
 */
const KEYED_SUBSCRIPTION_IDS = [
  'SELECT DISTINCT cur.subscription_id',
  'FROM (',
  KEYED_FACTS,
  ') AS cur',
  'LEFT JOIN (',
  KEYED_ATTRIBUTIONS,
  ') AS att ON att.provider=cur.provider AND att.object_id = cur.object_id',
  ELIGIBLE_CHARGE,
  `  AND ${PROFILE_BUYER} IN {keys:Array(String)}`,
  "  AND cur.subscription_id != ''",
].join('\n')

const visitorSubscriptionsOperation = defineOperation({
  id: 'analytics.visitor_subscriptions',
  summary: "The current state of the subscriptions behind one visitor's charges.",
  requiresSiteScope: true,
  params: revenueKeysSchema,
  sql: [
    'SELECT',
    '  s.subscription_id AS subscription_id,',
    '  argMax(s.status, (s.occurred_at, s.seq)) AS status,',
    '  argMax(s.billing_interval, (s.occurred_at, s.seq)) AS billing_interval,',
    '  min(s.occurred_at) AS started_at,',
    '  max(s.occurred_at) AS updated_at,',
    '  sum(s.mrr_delta) AS mrr_minor,',
    "  anyIf(s.reporting_currency, s.reporting_currency != '') AS currency",
    'FROM (',
    '  SELECT',
    '    sl.subscription_id AS subscription_id,',
    '    sl.seq AS seq,',
    '    argMax(sl.occurred_at, sl.generation) AS occurred_at,',
    '    argMax(sl.status, sl.generation) AS status,',
    '    argMax(sl.billing_interval, sl.generation) AS billing_interval,',
    '    argMax(sl.reporting_mrr_delta_minor, sl.generation) AS mrr_delta,',
    '    argMax(sl.reporting_currency, sl.generation) AS reporting_currency,',
    '    max(sl.generation) AS generation',
    '  FROM subscription_lifecycle AS sl',
    '  WHERE sl.site_id = {site_id:UUID}',
    '    AND sl.subscription_id IN (',
    indentSql(KEYED_SUBSCRIPTION_IDS, '      '),
    '    )',
    '  GROUP BY sl.provider, sl.subscription_id, sl.seq',
    ') AS s',
    // 0031's head rule: only the facts of each subscription's newest generation.
    'INNER JOIN (',
    '  SELECT h.subscription_id AS subscription_id, max(h.generation) AS head_generation',
    '  FROM subscription_lifecycle AS h',
    '  WHERE h.site_id = {site_id:UUID}',
    '    AND h.subscription_id IN (',
    indentSql(KEYED_SUBSCRIPTION_IDS, '      '),
    '    )',
    '  GROUP BY h.provider, h.subscription_id',
    ') AS heads ON heads.subscription_id = s.subscription_id',
    'WHERE s.generation = heads.head_generation',
    'GROUP BY s.subscription_id',
    'ORDER BY updated_at DESC, subscription_id ASC',
    // One past the cap, so the gateway can say the list was cut.
    `LIMIT ${VISITOR_SUBSCRIPTIONS_MAX_ROWS + 1}`,
  ].join('\n'),
  maxRows: VISITOR_SUBSCRIPTIONS_MAX_ROWS,
  cacheable: false,
  bind: (params) => ({ site_id: params.site_id, keys: toClickHouseStringArray(params.keys) }),
})

function visitorProfileOperations(): readonly QueryOperation[] {
  return [
    defineVisitorSearch(false),
    defineVisitorSearch(true),
    visitorAccountsOperation,
    visitorIdentityOperation,
    visitorProfileSummaryOperation,
    visitorTimelineOperation,
    visitorLifetimeRevenueOperation,
    visitorPaymentsOperation,
    visitorSubscriptionsOperation,
  ]
}

// ---------------------------------------------------------------------------
// Revenue (ADR-0033, D7; ClickHouse 0016/0017/0018). Milestone 12 Checkpoint 5.
//
// Four families, and the split between them is the D-212 layering made visible:
//
//   * the two BUCKET families (timeseries, summary) read `revenue_15m`/`_1d` — a
//     versioned swap target, so every read is `argMax(col, generation)` per
//     (site, bucket) and then a sum across the range, never `FINAL`;
//   * the two OBJECT families (transactions, journey) read the FACTS
//     (`revenue_events`, `revenue_attributions`) — also versioned, so also
//     `argMax(col, version)` per object, never `FINAL`;
//   * one remainder operation reads the facts to answer a question the buckets
//     structurally cannot: how much money is in the range that could NOT be
//     converted, per original currency. 0018 explains why that total is not a
//     bucket column (it would need `currency` in the sort key, which breaks the
//     unit of replacement).
//
// None of them reads `events_raw`, so none needs `allowRawEvents`. Every one
// binds `site_id` and is site-scoped — the registry's standing boundary, and the
// only thing between an owner of one site and the revenue of another.
//
// Every aggregate is alias-qualified through the table alias (`rr.`, `re.`,
// `ra.`), because CI's ClickHouse resolves a bare name a SELECT alias shadows to
// the alias and throws ILLEGAL_AGGREGATION.
// ---------------------------------------------------------------------------

/**
 * The per-bucket measures, summed across a range.
 *
 * `cur.` rather than the rollup alias: these run over the argMax subquery's
 * result, which is the current generation of each bucket. Summing the table
 * directly would add every superseded generation of every bucket — the exact
 * mistake ReplacingMergeTree makes easy and the read rule exists to prevent.
 */
const REVENUE_MEASURE_SELECT = [
  '  sum(cur.charge_gross_minor) AS charge_gross_minor,',
  '  sum(cur.refund_minor) AS refund_minor,',
  '  sum(cur.dispute_withdrawn_minor) AS dispute_withdrawn_minor,',
  '  sum(cur.dispute_reinstated_minor) AS dispute_reinstated_minor,',
  '  sum(cur.fee_minor) AS fee_minor,',
  '  sum(cur.net_minor) AS net_minor,',
  '  sum(cur.charge_count) AS charge_count,',
  '  sum(cur.refund_count) AS refund_count,',
  '  sum(cur.dispute_count) AS dispute_count,',
  '  sum(cur.unconverted_count) AS unconverted_count',
].join('\n')

/** The current generation of every bucket in the range, as a subquery. */
function currentRevenueBuckets(table: string): string {
  return [
    'FROM (',
    '  SELECT',
    '    rr.bucket_start AS bucket_start,',
    '    argMax(rr.charge_gross_minor, rr.generation) AS charge_gross_minor,',
    '    argMax(rr.refund_minor, rr.generation) AS refund_minor,',
    '    argMax(rr.dispute_withdrawn_minor, rr.generation) AS dispute_withdrawn_minor,',
    '    argMax(rr.dispute_reinstated_minor, rr.generation) AS dispute_reinstated_minor,',
    '    argMax(rr.fee_minor, rr.generation) AS fee_minor,',
    '    argMax(rr.net_minor, rr.generation) AS net_minor,',
    '    argMax(rr.charge_count, rr.generation) AS charge_count,',
    '    argMax(rr.refund_count, rr.generation) AS refund_count,',
    '    argMax(rr.dispute_count, rr.generation) AS dispute_count,',
    '    argMax(rr.unconverted_count, rr.generation) AS unconverted_count',
    `  FROM ${table} AS rr`,
    '  WHERE rr.site_id = {site_id:UUID}',
    "    AND rr.bucket_start >= toDateTime64({from:String}, 3, 'UTC')",
    "    AND rr.bucket_start <  toDateTime64({to:String}, 3, 'UTC')",
    '  GROUP BY rr.site_id, rr.bucket_start',
    ') AS cur',
  ].join('\n')
}

function defineRevenueTimeseries(definition: {
  id: string
  summary: string
  table: string
  bucketExpr: string
  source: RollupResolution
  alignment: RangeAlignment
  withTimezone: boolean
  maxRows: number
}): QueryOperation {
  const sql = [
    'SELECT',
    `  ${definition.bucketExpr} AS bucket,`,
    REVENUE_MEASURE_SELECT,
    currentRevenueBuckets(definition.table),
    'GROUP BY bucket',
    'ORDER BY bucket',
  ].join('\n')

  return defineOperation({
    id: definition.id,
    summary: definition.summary,
    requiresSiteScope: true,
    params: rangeParamsSchema({
      maxRangeMs: maxRangeFor[definition.source],
      alignment: definition.alignment,
      withTimezone: definition.withTimezone,
      withLimit: false,
    }),
    sql,
    maxRows: definition.maxRows,
    bind: (params: Record<string, unknown>) => ({
      site_id: params['site_id'] as string,
      from: toClickHouseInstant(params['from'] as string),
      to: toClickHouseInstant(params['to'] as string),
      ...(definition.withTimezone ? { tz: params['timezone'] as string } : {}),
    }),
  })
}

function defineRevenueSummary(definition: {
  id: string
  summary: string
  table: string
  source: RollupResolution
  alignment: RangeAlignment
}): QueryOperation {
  const sql = ['SELECT', REVENUE_MEASURE_SELECT, currentRevenueBuckets(definition.table)].join('\n')

  return defineOperation({
    id: definition.id,
    summary: definition.summary,
    requiresSiteScope: true,
    params: rangeParamsSchema({
      maxRangeMs: maxRangeFor[definition.source],
      alignment: definition.alignment,
      // A total has no bucket to label, so no zone is bound. The zone still
      // decided the range endpoints; it just has nothing to do inside the query.
      withTimezone: false,
      withLimit: false,
    }),
    sql,
    maxRows: 1,
    bind: (params: Record<string, unknown>) => ({
      site_id: params['site_id'] as string,
      from: toClickHouseInstant(params['from'] as string),
      to: toClickHouseInstant(params['to'] as string),
    }),
  })
}

/**
 * The unconverted remainder, per ORIGINAL currency.
 *
 * The one revenue read that goes to the facts for a range total, and it exists
 * because the buckets cannot answer it: 0018 stores `unconverted_count` and no
 * per-currency amount, since a currency dimension would change the unit of
 * replacement from `(site, bucket)` to `(site, bucket, currency)` and a currency
 * that disappeared from a recomputed bucket could then never be replaced away.
 *
 * `conversion_source` is a column a *version* can change — an ECB backfill can
 * turn `unavailable` into `ecb` — so it is filtered AFTER the grouping, never
 * before. `occurred_at` is filtered before, because a money object's occurrence
 * does not move between versions and the pre-filter is what keeps the scan
 * inside the right monthly partitions.
 *
 * Amounts are magnitudes per kind, exactly as the facts store them, and the api
 * applies the D2d signs. Aggregating signed values here would mean teaching this
 * query the dispute lifecycle, which lives in one pure function in the worker
 * and should not have a second home in SQL.
 */
const REVENUE_UNCONVERTED_MAX_ROWS = 100

const revenueUnconvertedOperation = defineOperation({
  id: 'analytics.revenue_unconverted',
  summary: 'Unconverted revenue facts in a range, totalled per original currency.',
  requiresSiteScope: true,
  params: rangeParamsSchema({
    // The hour-rollup cap (400 days), not the day-rollup one (3,660). This scans
    // FACTS and groups by object, so its cost tracks a site's transaction count
    // rather than a bucket count -- a ten-year span would be a full-history scan
    // dressed up as a range query. 400 days also matches the deepest span any
    // other fact-touching read here is allowed, so the summary refuses the same
    // ranges its own timeseries does.
    maxRangeMs: MAX_SPAN_HOUR_MS,
    alignment: 'quarter',
    withTimezone: false,
    withLimit: false,
  }),
  sql: [
    'SELECT',
    '  cur.currency AS currency,',
    "  sumIf(cur.gross_minor, cur.object_kind = 'charge') AS charge_gross_minor,",
    "  sumIf(cur.gross_minor, cur.object_kind = 'refund') AS refund_minor,",
    "  sumIf(cur.gross_minor, cur.object_kind = 'dispute') AS dispute_minor,",
    '  count() AS transactions',
    'FROM (',
    '  SELECT',
    '    argMax(re.currency, re.version) AS currency,',
    '    argMax(re.object_kind, re.version) AS object_kind,',
    '    argMax(re.status, re.version) AS status,',
    '    argMax(re.gross_minor, re.version) AS gross_minor,',
    '    argMax(re.conversion_source, re.version) AS conversion_source',
    '  FROM revenue_events AS re',
    '  WHERE re.site_id = {site_id:UUID}',
    "    AND re.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
    "    AND re.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
    '  GROUP BY re.site_id, re.provider, re.object_id',
    ') AS cur',
    "WHERE cur.conversion_source = 'unavailable'",
    // The same eligibility rule the rollup applies: an object that moved no
    // money is not a remainder, it is nothing.
    `  AND ${REVENUE_MOVED}`,
    'GROUP BY cur.currency',
    'ORDER BY charge_gross_minor DESC, currency ASC',
    `LIMIT ${REVENUE_UNCONVERTED_MAX_ROWS}`,
  ].join('\n'),
  maxRows: REVENUE_UNCONVERTED_MAX_ROWS,
  bind: (params: Record<string, unknown>) => ({
    site_id: params['site_id'] as string,
    from: toClickHouseInstant(params['from'] as string),
    to: toClickHouseInstant(params['to'] as string),
  }),
})

/**
 * The transactions list: current facts, keyset-paginated, with the attribution
 * joined on.
 *
 * ## The keyset
 *
 * `(occurred_at, object_id)` descending, which is the same tie-break every
 * ordered read in this repository uses for the same reason: `occurred_at` alone
 * is not unique (a batch import lands many charges on one second) and an
 * ambiguous order makes a cursor skip or repeat rows silently.
 *
 * The cursor predicate is applied **before** the grouping, and both halves of it
 * are legal there: `occurred_at` does not move between versions of an object,
 * and `object_id` is part of the GROUP BY key. A cursor of the epoch and an
 * empty id is the first page, which is why the api never has to build two
 * queries.
 *
 * ## The join
 *
 * `LEFT JOIN` on the attribution's own argMax, because an unmatched transaction
 * is a first-class outcome (D6) — it appears in every total and in this list
 * with `confidence = 'none'`, it simply has no journey. An inner join would make
 * unmatched revenue invisible, which is precisely the failure the ADR spends a
 * paragraph refusing.
 *
 * ## The buyer's face: `visitor`
 *
 * The anonymous id the buyer had in the purchase's last-touch session, the same
 * id the visitor surfaces show (`VISITOR_IDENTITY`), for drawing the same
 * generated face. Cookieless ids rotate daily, though purchases on different
 * days can still share a last touch. Consented cookie ids can span sessions
 * and days. Never return the buyer's identify() hash here.
 *
 * - an `anonymous_day` or `anonymous_stable` attribution's key IS the anonymous id, from the
 *   conversion event itself, and is used as is (it is also the id the buyer
 *   carried at the moment of purchase, which is what the live views show).
 *   It can differ from the last-touch session's entry id when that session
 *   crosses UTC midnight: the event carries the new day's id, the session
 *   keeps the one it started with.
 * - every other matched charge reads `anonymous_id` off its `lt_session_id`'s
 *   current session fact (0013: the entry event's anonymous id)
 * - anything else — unmatched, no last touch yet, a retracted session — is the
 *   empty string, which the api renders as null.
 *
 * ## Page first
 *
 * The keyset order and the cap are applied to the transactions subquery
 * (`cur`), so attribution and sessions are read only for the ≤201 rows of this
 * page, never for the whole range: on a big site a month holds many thousand
 * charges and as many last-touch sessions. The page is named again inside the
 * two `IN` filters (same text, so ClickHouse builds the set once); the outer
 * ORDER BY and LIMIT stay because a join does not keep its left side's order.
 *
 * The session is found by its sort key, `(site_id, session_id)`, through an IN
 * over the page's attributed last touches, so the primary index prunes it. Its
 * `session_start` is bounded above only (never after the charge): a renewal's
 * last touch is the visit that started its subscription, which can be any
 * age. No per-row subquery, and no read of raw events. Retraction is applied
 * after the version pick, as 0013 requires.
 */
const REVENUE_TRANSACTIONS_MAX_ROWS = 201

/**
 * The page's keys alone, newest first under the keyset — the same rows `cur`
 * returns, for the `IN` filters that keep attribution and session reads to
 * this page.
 */
const TRANSACTION_ELIGIBLE = `(argMax(re.object_kind, re.version) != 'charge' OR argMax(re.status, re.version) IN ${PAID_STATUSES_SQL})`
const REVENUE_TRANSACTIONS_PAGE_KEYS = [
  'SELECT pg.object_id FROM (',
  ' SELECT',
  '  re.object_id AS object_id,',
  "  toDateTime64(argMax(re.occurred_at, re.version), 3, 'UTC') AS occurred_at",
  ' FROM revenue_events AS re',
  ' WHERE re.site_id = {site_id:UUID}',
  "  AND re.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
  "  AND re.occurred_at < toDateTime64({to:String}, 3, 'UTC')",
  "  AND (re.occurred_at < toDateTime64({cursor_occurred_at:String}, 3, 'UTC')",
  "   OR (re.occurred_at = toDateTime64({cursor_occurred_at:String}, 3, 'UTC')",
  '    AND re.object_id < {cursor_object_id:String}))',
  ' GROUP BY re.site_id, re.provider, re.object_id',
  ` HAVING ${TRANSACTION_ELIGIBLE}`,
  ' ORDER BY occurred_at DESC, object_id DESC',
  ' LIMIT {limit:UInt32}',
  ') AS pg',
].join('')

/** The transactions statement; `filtered` keeps the selected visits' payments. */
function revenueTransactionsSql(filtered: boolean): string {
  return [
    'SELECT',
    '  cur.object_id AS object_id,',
    '  cur.provider AS provider,',
    '  cur.object_kind AS object_kind,',
    '  cur.occurred_at AS occurred_at,',
    '  cur.status AS status,',
    '  cur.livemode AS livemode,',
    '  cur.currency AS currency,',
    '  cur.gross_minor AS gross_minor,',
    '  cur.fee_minor AS fee_minor,',
    '  cur.net_minor AS net_minor,',
    '  cur.reporting_currency AS reporting_currency,',
    '  cur.reporting_gross_minor AS reporting_gross_minor,',
    '  cur.reporting_net_minor AS reporting_net_minor,',
    '  cur.conversion_source AS conversion_source,',
    '  cur.conversion_rate AS conversion_rate,',
    '  cur.conversion_rate_date AS conversion_rate_date,',
    '  cur.parent_object_id AS parent_object_id,',
    '  cur.order_id AS order_id,',
    '  cur.product_name AS product_name,',
    '  att.matched_via AS matched_via,',
    '  att.confidence AS confidence,',
    '  att.identity_scope AS identity_scope,',
    // Perier gap 7: new / renewal / plan_change / one_off for a charge, '' for
    // a refund or dispute. See `SUBSCRIPTION_INVOICE_KIND_MAP`.
    `  ${purchaseKindExpr('cur.object_kind')} AS purchase_kind,`,
    // See "The buyer's face" above. The pseudonyms it is chosen from never
    // leave the statement as columns of their own.
    "  if(att.identity_scope IN ('anonymous_day', 'anonymous_stable') AND att.user_id = '', att.visitor_id, lts.anonymous_id) AS visitor",
    'FROM (',
    '  SELECT',
    '    re.object_id AS object_id,',
    '    re.provider AS provider,',
    '    argMax(re.object_kind, re.version) AS object_kind,',
    "    toDateTime64(argMax(re.occurred_at, re.version), 3, 'UTC') AS occurred_at,",
    '    argMax(re.status, re.version) AS status,',
    '    argMax(re.livemode, re.version) AS livemode,',
    '    argMax(re.currency, re.version) AS currency,',
    '    argMax(re.gross_minor, re.version) AS gross_minor,',
    '    argMax(re.fee_minor, re.version) AS fee_minor,',
    '    argMax(re.net_minor, re.version) AS net_minor,',
    '    argMax(re.reporting_currency, re.version) AS reporting_currency,',
    '    argMax(re.reporting_gross_minor, re.version) AS reporting_gross_minor,',
    '    argMax(re.reporting_net_minor, re.version) AS reporting_net_minor,',
    '    argMax(re.conversion_source, re.version) AS conversion_source,',
    '    argMax(re.conversion_rate, re.version) AS conversion_rate,',
    '    argMax(re.conversion_rate_date, re.version) AS conversion_rate_date,',
    '    argMax(re.parent_object_id, re.version) AS parent_object_id,',
    '    argMax(re.order_id, re.version) AS order_id,',
    '    argMax(re.product_name, re.version) AS product_name',
    '  FROM revenue_events AS re',
    '  WHERE re.site_id = {site_id:UUID}',
    "    AND re.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
    "    AND re.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
    "    AND (re.occurred_at < toDateTime64({cursor_occurred_at:String}, 3, 'UTC')",
    "         OR (re.occurred_at = toDateTime64({cursor_occurred_at:String}, 3, 'UTC')",
    '             AND re.object_id < {cursor_object_id:String}))',
    '  GROUP BY re.site_id, re.provider, re.object_id',
    `  HAVING ${TRANSACTION_ELIGIBLE}`,
    // Filtered: the objects whose payment's visit the filter selects. A refund
    // or a dispute is listed beside its charge, by the charge's visit.
    ...(filtered
      ? [
          `  AND if(object_kind = 'charge' OR parent_object_id = '', object_id, parent_object_id) IN (${revenueSelectedPaymentsSql()})`,
        ]
      : []),
    '  ORDER BY occurred_at DESC, object_id DESC',
    '  LIMIT {limit:UInt32}',
    ') AS cur',
    'LEFT JOIN (',
    '  SELECT',
    '    ra.object_id AS object_id,',
    '    argMax(ra.matched_via, ra.version) AS matched_via,',
    '    argMax(ra.confidence, ra.version) AS confidence,',
    '    argMax(ra.identity_scope, ra.version) AS identity_scope,',
    '    argMax(ra.visitor_id, ra.version) AS visitor_id,',
    '    argMax(ra.user_id, ra.version) AS user_id,',
    '    argMax(ra.lt_session_id, ra.version) AS lt_session_id',
    '  FROM revenue_attributions AS ra',
    '  WHERE ra.site_id = {site_id:UUID}',
    "    AND ra.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
    "    AND ra.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
    // Filtered, the page is not known before the selection is, so the range's
    // attributions are read whole: the range is capped at 92 days there.
    ...(filtered ? [] : [`    AND ra.object_id IN (${REVENUE_TRANSACTIONS_PAGE_KEYS})`]),
    '  GROUP BY ra.site_id, ra.provider, ra.object_id',
    ') AS att ON att.object_id = cur.object_id',
    'LEFT JOIN (',
    '  SELECT',
    '    sfv.session_id AS session_id,',
    '    argMax(sfv.anonymous_id, sfv.version) AS anonymous_id',
    '  FROM session_facts_versions AS sfv',
    '  WHERE sfv.site_id = {site_id:UUID}',
    // No lower bound on `session_start`: the visit is named by the page's
    // attributions and found by its sort key. A renewal's last touch is the
    // visit that started its subscription, months before the range, and a
    // 31-day floor here returned such a payment with no visitor.
    "    AND sfv.session_start < toDateTime64({to:String}, 3, 'UTC')",
    // A superset of the page's current last touches (every version's), which
    // is fine: the join below picks the one the current attribution names.
    '    AND sfv.session_id IN (',
    '      SELECT ra_lt.lt_session_id',
    '      FROM revenue_attributions AS ra_lt',
    '      WHERE ra_lt.site_id = {site_id:UUID}',
    "        AND ra_lt.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
    "        AND ra_lt.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
    "        AND ra_lt.lt_session_id != ''",
    ...(filtered ? [] : [`        AND ra_lt.object_id IN (${REVENUE_TRANSACTIONS_PAGE_KEYS})`]),
    '    )',
    '  GROUP BY sfv.site_id, sfv.session_id',
    '  HAVING argMax(sfv.retracted, sfv.version) = 0',
    ') AS lts ON lts.session_id = att.lt_session_id',
    ...purchaseKindJoins('cur.object_id', 'cur.order_id'),
    'ORDER BY cur.occurred_at DESC, cur.object_id DESC',
    'LIMIT {limit:UInt32}',
  ].join('\n')
}

const revenueTransactionsOperation = defineOperation({
  id: 'analytics.revenue_transactions',
  summary: 'Revenue transactions in a range, newest first, keyset-paginated with attribution.',
  requiresSiteScope: true,
  params: z
    .strictObject({
      site_id: z.uuid(),
      from: utcInstantSchema,
      to: utcInstantSchema,
      /** The cursor's `occurred_at`, or `to` on the first page. */
      cursor_occurred_at: utcInstantSchema,
      /** The cursor's object id, or the empty string on the first page. */
      cursor_object_id: z.string().max(255),
      limit: z.number().int().min(1).max(REVENUE_TRANSACTIONS_MAX_ROWS),
    })
    .superRefine((value, ctx) => {
      const fromMs = Date.parse(value.from)
      const toMs = Date.parse(value.to)
      if (fromMs >= toMs) {
        ctx.addIssue({ code: 'custom', message: 'range must be half-open with from < to' })
        return
      }
      if (toMs - fromMs > MAX_SPAN_DAY_MS) {
        ctx.addIssue({
          code: 'custom',
          message: `transactions range span exceeds the ${MAX_SPAN_DAY_MS}ms maximum`,
        })
      }
    }),
  sql: revenueTransactionsSql(false),
  maxRows: REVENUE_TRANSACTIONS_MAX_ROWS,
  bind: (params) => ({
    site_id: params.site_id,
    from: toClickHouseInstant(params.from),
    to: toClickHouseInstant(params.to),
    cursor_occurred_at: toClickHouseInstant(params.cursor_occurred_at),
    cursor_object_id: params.cursor_object_id,
    limit: params.limit,
  }),
})

/**
 * One charge's attribution row — the journey endpoint's spine.
 *
 * Keyed by object id rather than by a range, so it needs no span cap: a charge
 * has exactly one attribution row per version and `argMax` collapses them to
 * one. The site filter is still the first predicate, and it is the whole
 * authorization boundary at this layer — a caller who guessed another site's
 * charge id gets nothing rather than somebody else's buyer journey.
 */
/** The object ids one identities read may name: a transactions page, plus its lookahead row. */
export const REVENUE_TRANSACTION_IDENTITIES_MAX = 201

/**
 * Who paid, as the two hashes the fact carries, for a page of transactions.
 *
 * Its own read rather than two more columns on `analytics.revenue_transactions`
 * on purpose. That read is shared with `/v1/read`, where nobody may learn who a
 * buyer is, and a hash that is never selected cannot be passed on by mistake.
 * The api calls this one only for a dashboard owner on a site that turned
 * customer emails on, to join the buyer's address from Postgres; the hashes go
 * no further than that join.
 *
 * `external_user_hash` is the identify() derivation of the site's own id for
 * the customer, '' when the payment carried none. `customer_hash` is the
 * provider customer's pseudonym.
 *
 * Bounded by the page's own range, with the predicate the transactions read
 * puts on the same table. `revenue_events` is partitioned by the month of
 * `occurred_at` and ordered by object id within a site, so without the bound
 * a page of ids is looked up in every month the site has ever had; with it,
 * in the months the page is in. The same bound also means this read sees
 * exactly the versions the page was built from.
 */
const revenueTransactionIdentitiesOperation = defineOperation({
  id: 'analytics.revenue_transaction_identities',
  summary: 'The identify() and customer hashes of a page of transactions, for the email join.',
  requiresSiteScope: true,
  params: z
    .strictObject({
      site_id: z.uuid(),
      from: utcInstantSchema,
      to: utcInstantSchema,
      object_ids: z
        .array(z.string().min(1).max(255))
        .min(1)
        .max(REVENUE_TRANSACTION_IDENTITIES_MAX),
    })
    .superRefine((value, ctx) => {
      const fromMs = Date.parse(value.from)
      const toMs = Date.parse(value.to)
      if (fromMs >= toMs) {
        ctx.addIssue({ code: 'custom', message: 'range must be half-open with from < to' })
        return
      }
      if (toMs - fromMs > MAX_SPAN_DAY_MS) {
        ctx.addIssue({
          code: 'custom',
          message: `identities range span exceeds the ${MAX_SPAN_DAY_MS}ms maximum`,
        })
      }
    }),
  sql: [
    'SELECT',
    '  re.provider AS provider,',
    '  re.object_id AS object_id,',
    '  argMax(re.external_user_hash, re.version) AS external_user_hash,',
    '  argMax(re.customer_hash, re.version) AS customer_hash',
    'FROM revenue_events AS re',
    'WHERE re.site_id = {site_id:UUID}',
    "  AND re.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
    "  AND re.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
    '  AND re.object_id IN {object_ids:Array(String)}',
    'GROUP BY re.site_id, re.provider, re.object_id',
    'ORDER BY provider ASC, object_id ASC',
    `LIMIT ${REVENUE_TRANSACTION_IDENTITIES_MAX}`,
  ].join('\n'),
  maxRows: REVENUE_TRANSACTION_IDENTITIES_MAX,
  // Person-level, and read for one caller's page: nothing to share.
  cacheable: false,
  bind: (params) => ({
    site_id: params.site_id,
    from: toClickHouseInstant(params.from),
    to: toClickHouseInstant(params.to),
    object_ids: toClickHouseStringArray(params.object_ids),
  }),
})

const revenueTransactionJourneyOperation = defineOperation({
  id: 'analytics.revenue_transaction_journey',
  summary: "One charge's current attribution row, including its bounded journey snapshot.",
  requiresSiteScope: true,
  params: z.strictObject({
    site_id: z.uuid(),
    object_id: z.string().min(1).max(255),
  }),
  sql: [
    'SELECT',
    '  ra.object_id AS object_id,',
    '  ra.provider AS provider,',
    '  max(ra.version) AS version,',
    "  toDateTime64(argMax(ra.occurred_at, ra.version), 3, 'UTC') AS occurred_at,",
    '  argMax(ra.model_version, ra.version) AS model_version,',
    '  argMax(ra.window_days, ra.version) AS window_days,',
    '  argMax(ra.matched_via, ra.version) AS matched_via,',
    '  argMax(ra.confidence, ra.version) AS confidence,',
    '  argMax(ra.identity_scope, ra.version) AS identity_scope,',
    '  argMax(ra.ft_session_id, ra.version) AS ft_session_id,',
    "  toDateTime64(argMax(ra.ft_session_start, ra.version), 3, 'UTC') AS ft_session_start,",
    '  argMax(ra.ft_referrer_domain, ra.version) AS ft_referrer_domain,',
    '  argMax(ra.ft_utm_source, ra.version) AS ft_utm_source,',
    '  argMax(ra.ft_utm_medium, ra.version) AS ft_utm_medium,',
    '  argMax(ra.ft_utm_campaign, ra.version) AS ft_utm_campaign,',
    '  argMax(ra.ft_utm_content, ra.version) AS ft_utm_content,',
    '  argMax(ra.ft_utm_term, ra.version) AS ft_utm_term,',
    '  argMax(ra.ft_entry_page, ra.version) AS ft_entry_page,',
    '  argMax(ra.lt_session_id, ra.version) AS lt_session_id,',
    "  toDateTime64(argMax(ra.lt_session_start, ra.version), 3, 'UTC') AS lt_session_start,",
    '  argMax(ra.lt_referrer_domain, ra.version) AS lt_referrer_domain,',
    '  argMax(ra.lt_utm_source, ra.version) AS lt_utm_source,',
    '  argMax(ra.lt_utm_medium, ra.version) AS lt_utm_medium,',
    '  argMax(ra.lt_utm_campaign, ra.version) AS lt_utm_campaign,',
    '  argMax(ra.lt_utm_content, ra.version) AS lt_utm_content,',
    '  argMax(ra.lt_utm_term, ra.version) AS lt_utm_term,',
    '  argMax(ra.lt_entry_page, ra.version) AS lt_entry_page,',
    '  argMax(ra.touchpoint_count, ra.version) AS touchpoint_count,',
    '  argMax(ra.journey_truncated, ra.version) AS journey_truncated,',
    '  argMax(ra.journey, ra.version) AS journey',
    'FROM revenue_attributions AS ra',
    'WHERE ra.site_id = {site_id:UUID}',
    '  AND ra.object_id = {object_id:String}',
    'GROUP BY ra.site_id, ra.provider, ra.object_id',
  ].join('\n'),
  maxRows: 4,
  bind: (params) => ({ site_id: params.site_id, object_id: params.object_id }),
})

/**
 * The money objects of one order: the charge itself plus everything pointing at
 * it.
 *
 * The journey is "the session touchpoints AND the money events of the order", so
 * a refund of the charge being inspected has to appear beside its charge. The
 * link is `parent_object_id`, which CP2's normalizer sets on every refund and
 * dispute precisely so this read exists — D2d put the refund's *money* in its own
 * bucket and explicitly kept the *link* for the journey.
 *
 * `parent_object_id` is filtered after the grouping: it is a value column a
 * version could in principle change, and the whole read is a handful of rows.
 *
 * ## The time bound, and why it is the request's range rather than the charge's
 *
 * Without one this scans every monthly partition the site has ever had, on every
 * journey a customer opens: the sort key leads on `site_id` and `object_id`, so
 * a bare `WHERE object_id = ...` reads the whole site. The bound is
 * `[from, to)`, taken from the range the caller is already viewing and widened
 * by the api on both sides.
 *
 * That is sound rather than convenient. The caller reached this endpoint from
 * the transactions list, so the charge's occurrence is inside the viewed range
 * by construction, and the api's one-day floor allowance absorbs the boundary
 * snapping the resolver applies. Refunds and disputes only ever FOLLOW their
 * charge, so nothing relevant can sit below the floor -- and the api extends the
 * ceiling to now before binding, so a refund issued after the viewed range still
 * appears. A charge id from outside the window returns nothing, which the route
 * surfaces as a 404: the honest answer to "show me a transaction that is not in
 * this range".
 */
const revenueOrderObjectsOperation = defineOperation({
  id: 'analytics.revenue_order_objects',
  summary: 'One charge and the refunds and disputes that point at it, oldest first.',
  requiresSiteScope: true,
  params: z
    .strictObject({
      site_id: z.uuid(),
      object_id: z.string().min(1).max(255),
      from: utcInstantSchema,
      to: utcInstantSchema,
    })
    .superRefine((value, ctx) => {
      const fromMs = Date.parse(value.from)
      const toMs = Date.parse(value.to)
      if (fromMs >= toMs) {
        ctx.addIssue({ code: 'custom', message: 'range must be half-open with from < to' })
        return
      }
      if (toMs - fromMs > MAX_SPAN_HOUR_MS) {
        ctx.addIssue({
          code: 'custom',
          message: `journey object range span exceeds the ${MAX_SPAN_HOUR_MS}ms maximum`,
        })
      }
    }),
  sql: [
    'SELECT',
    '  cur.object_id AS object_id,',
    '  cur.object_kind AS object_kind,',
    '  cur.occurred_at AS occurred_at,',
    '  cur.status AS status,',
    '  cur.currency AS currency,',
    '  cur.gross_minor AS gross_minor,',
    '  cur.reporting_currency AS reporting_currency,',
    '  cur.reporting_gross_minor AS reporting_gross_minor,',
    '  cur.conversion_source AS conversion_source',
    'FROM (',
    '  SELECT',
    '    re.object_id AS object_id,',
    '    argMax(re.object_kind, re.version) AS object_kind,',
    "    toDateTime64(argMax(re.occurred_at, re.version), 3, 'UTC') AS occurred_at,",
    '    argMax(re.status, re.version) AS status,',
    '    argMax(re.currency, re.version) AS currency,',
    '    argMax(re.gross_minor, re.version) AS gross_minor,',
    '    argMax(re.reporting_currency, re.version) AS reporting_currency,',
    '    argMax(re.reporting_gross_minor, re.version) AS reporting_gross_minor,',
    '    argMax(re.conversion_source, re.version) AS conversion_source,',
    '    argMax(re.parent_object_id, re.version) AS parent_object_id',
    '  FROM revenue_events AS re',
    '  WHERE re.site_id = {site_id:UUID}',
    "    AND re.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
    "    AND re.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
    '  GROUP BY re.site_id, re.provider, re.object_id',
    ') AS cur',
    'WHERE cur.object_id = {object_id:String} OR cur.parent_object_id = {object_id:String}',
    'ORDER BY cur.occurred_at ASC, cur.object_id ASC',
    'LIMIT 100',
  ].join('\n'),
  maxRows: 100,
  bind: (params) => ({
    site_id: params.site_id,
    object_id: params.object_id,
    from: toClickHouseInstant(params.from),
    to: toClickHouseInstant(params.to),
  }),
})

const revenueOperations: readonly QueryOperation[] = [
  defineRevenueTimeseries({
    id: 'analytics.revenue_timeseries_hour',
    summary: 'Revenue totals per timezone-local hour (revenue_15m).',
    table: 'revenue_15m',
    bucketExpr: bucketUtc('toStartOfHour(cur.bucket_start, {tz:String})'),
    source: '15m',
    alignment: 'quarter',
    withTimezone: true,
    maxRows: 2_000,
  }),
  defineRevenueTimeseries({
    id: 'analytics.revenue_timeseries_day',
    summary: 'Revenue totals per UTC day (revenue_1d).',
    table: 'revenue_1d',
    bucketExpr: 'cur.bucket_start',
    source: '1d',
    alignment: 'day',
    withTimezone: false,
    maxRows: 4_000,
  }),
  // A non-UTC local day is composed from the atom rollup, exactly as the session
  // and additive families do, so a DST 23/25-hour day is correct rather than
  // shifted. Without it a non-UTC day chart would either be refused or answered
  // with UTC-day buckets wearing local labels.
  defineRevenueTimeseries({
    id: 'analytics.revenue_timeseries_day_local',
    summary: 'Revenue totals per timezone-local day, composed from revenue_15m.',
    table: 'revenue_15m',
    bucketExpr: bucketUtc('toStartOfDay(cur.bucket_start, {tz:String})'),
    source: '15m',
    alignment: 'quarter',
    withTimezone: true,
    maxRows: 500,
  }),
  defineRevenueSummary({
    id: 'analytics.revenue_summary_hour',
    summary: 'Revenue totals over a range, read from revenue_15m.',
    table: 'revenue_15m',
    source: '15m',
    alignment: 'quarter',
  }),
  defineRevenueSummary({
    id: 'analytics.revenue_summary_day',
    summary: 'Revenue totals over a range, read from revenue_1d.',
    table: 'revenue_1d',
    source: '1d',
    alignment: 'day',
  }),
  revenueUnconvertedOperation,
  revenueTransactionsOperation,
  revenueTransactionIdentitiesOperation,
  revenueTransactionJourneyOperation,
  revenueOrderObjectsOperation,
]

// ---------------------------------------------------------------------------
// Revenue by source, campaign and entry page, and the custom events that came
// before a purchase (Perier fork).
//
// Both families read the money FACTS and the attribution rows through the same
// argMax-per-object rule the transactions list uses, never `FINAL`, and both
// return aggregates only: a dimension value or an event name with counts, never
// an object id, a visitor id or a customer.
//
// ## Revenue by dimension (gap 3)
//
// One operation per (touch, dimension), because the touch and the dimension are
// column choices and a column is never a bound parameter here. A charge whose
// attribution row is missing or unmatched lands in ONE row whose value is NULL,
// ordered first so the row cap can never cut it: unattributed revenue is a
// first-class outcome (ADR-0033 D6) and a breakdown that silently dropped it
// would add up to less than the summary above it.
//
// `revenue_minor` sums the reporting-currency gross of CONVERTED charges only,
// of every purchase kind: renewals and plan changes included, so the column
// adds up to the summary's charge gross, and `recurring_revenue_minor` is the
// part of it that renewals and plan changes brought. `orders` and `buyers`
// count conversions only, a new subscription or a one-off purchase, by gap 7's
// purchase-kind join: a renewal is not a source converting a visitor again.
// `unconverted_orders` qualifies `revenue_minor`, so it counts every charge
// kind with no usable rate, renewals included; such a charge is never folded
// in as zero.
//
// ## Visitors per dimension value (the denominator)
//
// Read from the session facts, not from the sources rollup, and the reason is a
// property of the rollup rather than a preference: `sources_*` counts every
// page view under the referrer that page view carried, and an internal
// navigation's self-referral is stored as the empty string -- so the rollup's
// "direct" row is nearly every visitor the site had, and a conversion rate
// against it would be meaningless. The session fact stores the ENTRY source of
// each session, which is exactly what an attribution touchpoint is (migration
// 0017 part A), so numerator and denominator count the same kind of thing. The
// entry page has no rollup at all. Bound to the values the revenue read
// returned, so the work is proportional to the rows shown, and capped at 92
// days like every other fact-grain read.
//
// ## Events before purchase (gap 4)
//
// For each buyer (an attributed visitor with a new-subscription or one-off
// charge in the range), the custom events their identity fired in the
// `window_ms` before their FIRST such charge in the range. Renewals and plan
// changes are not purchases here (gap 7's purchase-kind join), and a payer
// whose only charges in the range were those is neither a buyer nor part of
// the non-buyer baseline.
//
// Reads `events_raw`, so it opts in to `allowRawEvents` and earns it the way
// the funnel does: site-scoped, range capped at 92 days, window capped at 30
// days, custom events only (`name != ''`), one row per event name.
//
// The identity widening is the visitor-revenue rule run in the other direction:
// an attribution keyed on an identify() hash also owns the anonymous ids that
// hash was paired with inside the scanned window, so a `paywall_viewed` fired
// before sign-in still counts for the buyer who signed in and paid.
//
// The baseline counts visitors who are NOT buyers and fired the event inside
// the range itself. Its denominator (`visitors_total - payers_total`) comes from
// the population operation and is approximate: `metrics_15m` stores `uniq`
// state, and an identified visitor's pre-identify anonymous id is a separate
// visitor there exactly as it is everywhere else in the dashboard.
// ---------------------------------------------------------------------------

/** Longest range the fact-grain revenue breakdown reads. Same cap as the remainder. */
const REVENUE_ATTRIBUTION_MAX_SPAN_MS = MAX_SPAN_HOUR_MS
/** Longest range a session-fact or events_raw read here may scan. */
const REVENUE_FACT_SCAN_MAX_SPAN_MS = 92 * MS_PER_DAY
/** Bounds on the look-back window before a purchase. */
const EVENTS_BEFORE_PURCHASE_MIN_WINDOW_MS = 60_000
const EVENTS_BEFORE_PURCHASE_MAX_WINDOW_MS = 30 * MS_PER_DAY
const EVENTS_BEFORE_PURCHASE_MAX_ROWS = 200
/** Most dimension values one visitors read may name. */
const ATTRIBUTION_VISITOR_VALUES_MAX = TOP_N_MAX

export const REVENUE_ATTRIBUTION_TOUCHES = ['first', 'last'] as const
export type RevenueAttributionTouch = (typeof REVENUE_ATTRIBUTION_TOUCHES)[number]

/**
 * The dimensions a charge can be grouped by: the attribution column suffix and
 * the session-fact column that carries the same value for a session entry.
 */
export const REVENUE_ATTRIBUTION_DIMENSIONS = [
  { slug: 'referrer_domain', attribution: 'referrer_domain', session: 'referrer_domain' },
  { slug: 'utm_source', attribution: 'utm_source', session: 'utm_source' },
  { slug: 'utm_medium', attribution: 'utm_medium', session: 'utm_medium' },
  { slug: 'utm_campaign', attribution: 'utm_campaign', session: 'utm_campaign' },
  { slug: 'entry_page', attribution: 'entry_page', session: 'entry_page_path' },
] as const
export type RevenueAttributionDimension = (typeof REVENUE_ATTRIBUTION_DIMENSIONS)[number]['slug']

/**
 * A string list as a ClickHouse array-literal parameter. Dimension values are
 * visitor-supplied text (a campaign name, a path), so every character the
 * literal or the parameter's escaped text form gives meaning to is escaped.
 */
function toClickHouseStringArray(values: readonly string[]): string {
  const escape = (value: string): string =>
    value
      .replace(/\\/g, '\\\\')
      .replace(/'/g, "\\'")
      .replace(/\t/g, '\\t')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
  return `[${values.map((value) => `'${escape(value)}'`).join(',')}]`
}

function halfOpenSpan(
  value: { from: string; to: string },
  ctx: z.core.$RefinementCtx,
  maxMs: number,
  label: string,
): void {
  const fromMs = Date.parse(value.from)
  const toMs = Date.parse(value.to)
  if (fromMs >= toMs) {
    ctx.addIssue({ code: 'custom', message: 'range must be half-open with from < to' })
    return
  }
  if (toMs - fromMs > maxMs) {
    ctx.addIssue({ code: 'custom', message: `${label} range span exceeds the ${maxMs}ms maximum` })
  }
  for (const key of ['from', 'to'] as const) {
    if (!isUtcQuarterAligned(value[key])) {
      ctx.addIssue({ code: 'custom', path: [key], message: `${key} must be quarter-hour-aligned` })
    }
  }
}

/**
 * Current facts of the range, one row per object, each charge labelled with
 * its purchase kind (new, renewal, plan_change, one_off) by gap 7's invoice
 * join (`SUBSCRIPTION_INVOICE_KIND_MAP` via `purchaseKindJoins`, declared with
 * the subscription block below; function declarations, so usable at load time).
 *
 * `is_conversion` is the rule the conversion counts here share: a new
 * subscription or a one-off purchase is a conversion, a renewal or a plan
 * change is not (Kacper, 13 Nov: renewals are labelled at read time and
 * conversion counts exclude them). Money is not filtered by it.
 */
const ATTRIBUTION_CHARGE_FACTS = [
  '  SELECT',
  '    facts.object_id AS object_id,',
  '    facts.object_kind AS object_kind,',
  '    facts.occurred_at AS occurred_at,',
  '    facts.status AS status,',
  '    facts.reporting_gross_minor AS reporting_gross_minor,',
  '    facts.conversion_source AS conversion_source,',
  `    ${purchaseKindExpr('facts.object_kind')} AS purchase_kind,`,
  "    toUInt8(purchase_kind IN ('new', 'one_off')) AS is_conversion",
  '  FROM (',
  '    SELECT',
  '      re.object_id AS object_id,',
  '      argMax(re.object_kind, re.version) AS object_kind,',
  "      toDateTime64(argMax(re.occurred_at, re.version), 3, 'UTC') AS occurred_at,",
  '      argMax(re.status, re.version) AS status,',
  '      argMax(re.order_id, re.version) AS order_id,',
  '      argMax(re.reporting_gross_minor, re.version) AS reporting_gross_minor,',
  '      argMax(re.conversion_source, re.version) AS conversion_source',
  '    FROM revenue_events AS re',
  '    WHERE re.site_id = {site_id:UUID}',
  "      AND re.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
  "      AND re.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
  '    GROUP BY re.site_id, re.provider, re.object_id',
  '  ) AS facts',
  ...purchaseKindJoins('facts.object_id', 'facts.order_id').map((line) => `  ${line}`),
].join('\n')

const ATTRIBUTION_CHARGE_ELIGIBLE = ["cur.object_kind = 'charge'", PAID_CHARGE]

function defineRevenueAttribution(definition: {
  touch: RevenueAttributionTouch
  dimension: (typeof REVENUE_ATTRIBUTION_DIMENSIONS)[number]
  /** The charges of the visits a filter set selects (the last-touch rule). */
  filtered?: boolean
}): QueryOperation {
  const prefix = definition.touch === 'first' ? 'ft_' : 'lt_'
  const column = `${prefix}${definition.dimension.attribution}`
  const filtered = definition.filtered === true
  return defineOperation({
    id: `analytics.${filtered ? 'filtered_' : ''}revenue_attribution_${definition.touch}_${definition.dimension.slug}`,
    summary: filtered
      ? `Converted charge revenue, orders and buyers per ${definition.touch}-touch ${definition.dimension.slug}, for the visits matching a filter set.`
      : `Converted charge revenue, orders and buyers per ${definition.touch}-touch ${definition.dimension.slug}.`,
    requiresSiteScope: true,
    allowRawEvents: filtered,
    params: z
      .strictObject({
        site_id: z.uuid(),
        from: utcInstantSchema,
        to: utcInstantSchema,
        limit: z.number().int().min(1).max(TOP_N_MAX).default(TOP_N_DEFAULT),
        // A caller that already has the values it wants money for (the Search
        // Console landing pages: Google's paths) names them, and reads those
        // rows whatever their rank. A top-N read joined afterwards reports a
        // value outside the top N as having earned nothing. The unattributed
        // row is not a value and is left out of a named read.
        values: z.array(z.string().max(2048)).min(1).max(ATTRIBUTION_VISITOR_VALUES_MAX).optional(),
        ...(filtered ? { filters: filtersParamSchema } : {}),
      })
      .superRefine((value, ctx) =>
        halfOpenSpan(
          value,
          ctx,
          filtered ? FILTERED_MAX_SPAN_MS : REVENUE_ATTRIBUTION_MAX_SPAN_MS,
          'revenue attribution',
        ),
      ),
    sql: [
      'SELECT',
      "  if(att.visitor_id = '', NULL, att.dim_value) AS value,",
      // Revenue keeps every eligible charge, renewals and plan changes
      // included, so the column adds up to the summary's charge gross;
      // `recurring_revenue_minor` says how much of it was renewals and plan
      // changes. Orders and buyers count conversions only (new + one-off).
      "  sumIf(cur.reporting_gross_minor, cur.conversion_source != 'unavailable') AS revenue_minor,",
      "  sumIf(cur.reporting_gross_minor, cur.conversion_source != 'unavailable' AND cur.is_conversion = 0) AS recurring_revenue_minor,",
      '  countIf(cur.is_conversion = 1) AS orders,',
      "  countIf(cur.conversion_source = 'unavailable') AS unconverted_orders,",
      "  uniqExactIf(att.visitor_id, att.visitor_id != '' AND cur.is_conversion = 1) AS buyers",
      'FROM (',
      ATTRIBUTION_CHARGE_FACTS,
      ') AS cur',
      'LEFT JOIN (',
      '  SELECT',
      '    ra.object_id AS object_id,',
      '    argMax(ra.visitor_id, ra.version) AS visitor_id,',
      `    argMax(ra.${column}, ra.version) AS dim_value`,
      '  FROM revenue_attributions AS ra',
      '  WHERE ra.site_id = {site_id:UUID}',
      "    AND ra.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
      "    AND ra.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
      '  GROUP BY ra.site_id, ra.provider, ra.object_id',
      ') AS att ON att.object_id = cur.object_id',
      `WHERE ${ATTRIBUTION_CHARGE_ELIGIBLE.join('\n  AND ')}`,
      ...(filtered ? [`  AND cur.object_id IN (${revenueSelectedPaymentsSql()})`] : []),
      "  AND ({use_values:UInt8} = 0 OR (att.visitor_id != '' AND att.dim_value IN {values:Array(String)}))",
      'GROUP BY value',
      'ORDER BY isNull(value) DESC, revenue_minor DESC, orders DESC, value ASC',
      'LIMIT {limit:UInt32}',
    ].join('\n'),
    maxRows: TOP_N_MAX,
    bind: (params) => ({
      site_id: params.site_id,
      from: toClickHouseInstant(params.from),
      to: toClickHouseInstant(params.to),
      limit: params.limit,
      use_values: params.values === undefined ? 0 : 1,
      values: toClickHouseStringArray(params.values ?? []),
      ...(filtered ? bindRevenueFilters(params, false) : {}),
    }),
  })
}

function defineRevenueAttributionVisitors(
  dimension: (typeof REVENUE_ATTRIBUTION_DIMENSIONS)[number],
): QueryOperation {
  return defineOperation({
    id: `analytics.revenue_attribution_visitors_${dimension.slug}`,
    summary: `Unique visitors whose session entered with each named ${dimension.slug}, from the session facts.`,
    requiresSiteScope: true,
    cacheProfile: 'default',
    params: z
      .strictObject({
        site_id: z.uuid(),
        from: utcInstantSchema,
        to: utcInstantSchema,
        values: z.array(z.string().max(2048)).min(1).max(ATTRIBUTION_VISITOR_VALUES_MAX),
      })
      .superRefine((value, ctx) =>
        halfOpenSpan(value, ctx, REVENUE_FACT_SCAN_MAX_SPAN_MS, 'attribution visitors'),
      ),
    sql: [
      'SELECT',
      '  cur.dim_value AS value,',
      '  uniqExact(cur.visitor_id) AS visitors',
      'FROM (',
      '  SELECT',
      `    argMax(sfv.${dimension.session}, sfv.version) AS dim_value,`,
      '    argMax(sfv.visitor_id, sfv.version) AS visitor_id,',
      '    argMax(sfv.retracted, sfv.version) AS retracted',
      '  FROM session_facts_versions AS sfv',
      '  WHERE sfv.site_id = {site_id:UUID}',
      "    AND sfv.session_start >= toDateTime64({from:String}, 3, 'UTC')",
      "    AND sfv.session_start <  toDateTime64({to:String}, 3, 'UTC')",
      '  GROUP BY sfv.site_id, sfv.session_id',
      ') AS cur',
      'WHERE cur.retracted = 0',
      '  AND cur.dim_value IN {values:Array(String)}',
      'GROUP BY value',
      `LIMIT ${ATTRIBUTION_VISITOR_VALUES_MAX}`,
    ].join('\n'),
    maxRows: ATTRIBUTION_VISITOR_VALUES_MAX,
    bind: (params) => ({
      site_id: params.site_id,
      from: toClickHouseInstant(params.from),
      to: toClickHouseInstant(params.to),
      values: toClickHouseStringArray(params.values),
    }),
  })
}

/**
 * Payers of the range: every attributed identity with an eligible charge, the
 * instant of its first CONVERSION (new subscription or one-off), and whether it
 * had one. A payer whose only charges were renewals or plan changes has
 * `converted = 0`: not a buyer for the events-before-purchase read, and not a
 * non-buyer either, since they did pay.
 */
function purchaseBuyersSql(filtered: boolean): string {
  return [
    '  SELECT',
    '    att.visitor_id AS buyer,',
    '    minIf(cur.occurred_at, cur.is_conversion = 1) AS purchased_at,',
    '    max(cur.is_conversion) AS converted',
    '  FROM (',
    ATTRIBUTION_CHARGE_FACTS.replace(/^/gm, '  '),
    '  ) AS cur',
    '  INNER JOIN (',
    '    SELECT',
    '      ra.object_id AS object_id,',
    '      argMax(ra.visitor_id, ra.version) AS visitor_id',
    '    FROM revenue_attributions AS ra',
    '    WHERE ra.site_id = {site_id:UUID}',
    "      AND ra.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
    "      AND ra.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
    '    GROUP BY ra.site_id, ra.provider, ra.object_id',
    '  ) AS att ON att.object_id = cur.object_id',
    `  WHERE ${ATTRIBUTION_CHARGE_ELIGIBLE.join('\n    AND ')}`,
    "    AND att.visitor_id != ''",
    ...(filtered ? [`    AND cur.object_id IN (${LIVE_PAYMENTS})`] : []),
    '  GROUP BY att.visitor_id',
  ].join('\n')
}

const purchaseRangeParams = z
  .strictObject({
    site_id: z.uuid(),
    from: utcInstantSchema,
    to: utcInstantSchema,
  })
  .superRefine((value, ctx) =>
    halfOpenSpan(value, ctx, REVENUE_FACT_SCAN_MAX_SPAN_MS, 'events before purchase'),
  )

/**
 * The two denominators of the events-before-purchase read: distinct buyers in
 * the range, and visitors the site had in it (the overview's own `uniq`).
 */
function defineRevenuePurchasePopulation(filtered: boolean): QueryOperation {
  return defineOperation({
    id: `analytics.${filtered ? 'filtered_' : ''}revenue_purchase_population`,
    summary:
      'Distinct attributed buyers (new or one-off), all payers, total visitors and the visitors who did not pay, in a range.',
    requiresSiteScope: true,
    allowRawEvents: filtered,
    params: filtered ? filteredPurchaseRangeParams() : purchaseRangeParams,
    sql: [
      'SELECT',
      '  (SELECT countIf(pb.converted = 1) FROM (',
      purchaseBuyersSql(filtered),
      '  ) AS pb) AS buyers_total,',
      '  (SELECT count() FROM (',
      purchaseBuyersSql(filtered),
      '  )) AS payers_total,',
      // Filtered, the visitors are the selected visits' own: the session facts'
      // resolved identity, exact, in place of the rollup's `uniq` estimate.
      ...(filtered
        ? [
            '  (SELECT uniqExact(fs.visitor_id) FROM (',
            indentSql(filteredSessionsSql(false, ['visitor_id']), '    '),
            '  ) AS fs) AS visitors_total,',
            // The non-buyer baseline, counted: the selected visits' visitors
            // who are not payers. Not `visitors_total - payers_total`: a payer
            // of the range need not be a visitor of it.
            '  (SELECT uniqExact(nb.visitor_id) FROM (',
            indentSql(filteredSessionsSql(false, ['visitor_id']), '    '),
            '  ) AS nb WHERE nb.visitor_id NOT IN (SELECT npb.buyer FROM (',
            purchaseBuyersSql(filtered),
            '  ) AS npb)) AS non_buyers_total',
          ]
        : [
            '  (SELECT uniqMerge(t.visitors) FROM metrics_15m AS t',
            '   WHERE t.site_id = {site_id:UUID}',
            "     AND t.bucket_start >= toDateTime64({from:String}, 3, 'UTC')",
            "     AND t.bucket_start <  toDateTime64({to:String}, 3, 'UTC')) AS visitors_total,",
            // The same baseline unfiltered, from the session facts: the
            // visitors of the range's visits who are not payers. Latest
            // version first, retraction after (0013), streamed in table order.
            '  (SELECT uniqExact(nb.visitor_id) FROM (',
            '    SELECT sfv.visitor_id AS visitor_id, sfv.retracted AS retracted',
            '    FROM session_facts_versions AS sfv',
            '    WHERE sfv.site_id = {site_id:UUID}',
            "      AND sfv.session_start >= toDateTime64({from:String}, 3, 'UTC')",
            "      AND sfv.session_start <  toDateTime64({to:String}, 3, 'UTC')",
            '    ORDER BY sfv.site_id, sfv.session_id, sfv.version DESC',
            '    LIMIT 1 BY sfv.site_id, sfv.session_id',
            '  ) AS nb WHERE nb.retracted = 0 AND nb.visitor_id NOT IN (SELECT npb.buyer FROM (',
            purchaseBuyersSql(filtered),
            '  ) AS npb)) AS non_buyers_total',
          ]),
    ].join('\n'),
    maxRows: 1,
    bind: (params) => ({
      site_id: params.site_id,
      from: toClickHouseInstant(params.from),
      to: toClickHouseInstant(params.to),
      ...(filtered ? bindRevenueFilters(params, 'sessions') : {}),
    }),
  })
}

const revenuePurchasePopulationOperation = defineRevenuePurchasePopulation(false)

function eventsBeforePurchaseSql(filtered: boolean): string {
  const buyers = purchaseBuyersSql(filtered)
  return [
    'SELECT',
    '  ev.event_name AS event_name,',
    '  ev.event_type AS event_type,',
    '  uniqExactIf(ev.visitor_key, ev.before_purchase = 1) AS buyers,',
    '  countIf(ev.before_purchase = 1) AS events,',
    '  uniqExactIf(ev.visitor_key, ev.is_buyer = 0 AND ev.in_range = 1) AS non_buyer_visitors',
    'FROM (',
    '  SELECT',
    '    keyed.event_name AS event_name,',
    '    keyed.event_type AS event_type,',
    '    keyed.visitor_key AS visitor_key,',
    "    toUInt8(b.buyer != '') AS is_buyer,",
    // Filtered, the baseline is the non-buyers of the selected visits: an
    // event counts for it only when its own visit is one of them.
    filtered
      ? "    toUInt8(keyed.in_selected = 1 AND keyed.occurred_at >= toDateTime64({from:String}, 3, 'UTC')) AS in_range,"
      : "    toUInt8(keyed.occurred_at >= toDateTime64({from:String}, 3, 'UTC')) AS in_range,",
    "    toUInt8(b.buyer != '' AND b.converted = 1",
    '      AND keyed.occurred_at < b.purchased_at',
    '      AND keyed.occurred_at >= subtractMilliseconds(b.purchased_at, {window_ms:Int64})) AS before_purchase',
    '  FROM (',
    '    SELECT',
    '      er.name AS event_name,',
    '      er.type AS event_type,',
    '      er.occurred_at AS occurred_at,',
    // Whether the event's own canonical session is one the filter selected.
    // An event with no owner (no hint, or before the selection's window, which
    // only an out-of-range event can be) is in none.
    ...(filtered
      ? ["      toUInt8(er.session_id != '' AND own.selected = 1) AS in_selected,"]
      : []),
    "      if(er.user_id != '', er.user_id, if(link.user_id != '', link.user_id, er.anonymous_id)) AS visitor_key",
    '    FROM events_raw AS er',
    ...(filtered ? [ownedEventJoin('    ', false)] : []),
    '    LEFT JOIN (',
    '      SELECT l.anonymous_id AS anonymous_id, any(l.user_id) AS user_id',
    '      FROM events_raw AS l',
    '      WHERE l.site_id = {site_id:UUID}',
    "        AND l.occurred_at >= toDateTime64({scan_from:String}, 3, 'UTC')",
    "        AND l.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
    "        AND l.user_id != ''",
    "        AND l.anonymous_id != ''",
    '        AND l.user_id IN (SELECT pb.buyer FROM (',
    buyers.replace(/^/gm, '        '),
    '        ) AS pb)',
    '      GROUP BY l.anonymous_id',
    '    ) AS link ON link.anonymous_id = er.anonymous_id',
    '    WHERE er.site_id = {site_id:UUID}',
    "      AND er.occurred_at >= toDateTime64({scan_from:String}, 3, 'UTC')",
    "      AND er.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
    "      AND er.name != ''",
    `      AND er.name != '${DATAFAST_ALIAS_EVENT}'`,
    // The tracker's own linking events are not something the visitor did
    // before buying: `oa:purchase` is the success page, and it would lead the
    // list on every site by construction.
    `      AND er.name NOT IN (${LINKING_EVENT_NAMES.map((name) => `'${name}'`).join(', ')})`,
    '  ) AS keyed',
    '  LEFT JOIN (',
    buyers.replace(/^/gm, '  '),
    '  ) AS b ON b.buyer = keyed.visitor_key',
    ') AS ev',
    'GROUP BY ev.event_name, ev.event_type',
    'HAVING buyers > 0 OR non_buyer_visitors > 0',
    'ORDER BY buyers DESC, non_buyer_visitors DESC, event_name ASC, event_type ASC',
    'LIMIT {limit:UInt32}',
  ].join('\n')
}

function defineRevenueEventsBeforePurchase(filtered: boolean): QueryOperation {
  return defineOperation({
    id: `analytics.${filtered ? 'filtered_' : ''}revenue_events_before_purchase`,
    summary:
      'Per custom event: buyers who fired it in a bounded window before their first charge, and non-buyers who fired it in the range.',
    requiresSiteScope: true,
    allowRawEvents: true,
    params: z
      .strictObject({
        site_id: z.uuid(),
        from: utcInstantSchema,
        to: utcInstantSchema,
        window_ms: z
          .number()
          .int()
          .min(EVENTS_BEFORE_PURCHASE_MIN_WINDOW_MS)
          .max(EVENTS_BEFORE_PURCHASE_MAX_WINDOW_MS),
        limit: z.number().int().min(1).max(EVENTS_BEFORE_PURCHASE_MAX_ROWS).default(50),
        ...(filtered ? { filters: filtersParamSchema } : {}),
      })
      .superRefine((value, ctx) =>
        halfOpenSpan(value, ctx, REVENUE_FACT_SCAN_MAX_SPAN_MS, 'events before purchase'),
      ),
    sql: eventsBeforePurchaseSql(filtered),
    maxRows: EVENTS_BEFORE_PURCHASE_MAX_ROWS,
    bind: (params) => ({
      site_id: params.site_id,
      from: toClickHouseInstant(params.from),
      to: toClickHouseInstant(params.to),
      // The scan reaches back one window below the range, because a buyer whose
      // first charge is at the range's floor still has a whole window before it.
      scan_from: toClickHouseInstant(
        new Date(Date.parse(params.from) - params.window_ms).toISOString(),
      ),
      window_ms: params.window_ms,
      limit: params.limit,
      ...(filtered ? bindRevenueFilters(params, 'events') : {}),
    }),
  })
}

const revenueEventsBeforePurchaseOperation = defineRevenueEventsBeforePurchase(false)

// ---------------------------------------------------------------------------
// Revenue by segment: which visitors convert, and what they are worth.
//
// A segment is (entry referrer domain, country, device type). Two operations,
// both aggregates only -- a segment key with counts, never a visitor, an
// order or a customer:
//
//   * `analytics.revenue_segment_totals` -- one row: the site's visitors,
//     attributed buyers, orders and revenue over the range, the buyers left
//     out because their last visit is not one of the range, and how many
//     segments exist and how many fall under the shown threshold.
//   * `analytics.revenue_segments` -- the shown segments, ranked by smoothed
//     value per visitor toward the site's value per visitor (bound by the
//     api from the totals read), so the limit cuts the right rows.
//
// Visitors per segment come from the session facts, exactly as the
// attribution visitors read counts them (see "Visitors per dimension value"
// above): uniqExact of `visitor_id` over current, unretracted sessions that
// STARTED in the range, grouped by the session's entry referrer, country and
// device. A visitor whose sessions entered two ways counts in both segments,
// which is why the site total is its own uniqExact (the `()` grouping set)
// rather than a sum.
//
// Buyers, orders and revenue come from the charge facts and their current
// attribution row, last touch: the segment of a purchase is the referrer the
// attribution's last touch names and the country and device of that same
// session (`lt_session_id`, read by sort key inside the range).
//
// A purchase counts only when its last-touch session is a visit of the range:
// the attribution says it started at or after `from`, and the session fact is
// there and not retracted. Otherwise the buyer is not one of the visitors the
// rate divides by, and counting them would push every rate up by buyers who
// came from outside the population. Those buyers are counted instead, once
// each, in `buyers_last_visit_before_range` (their last visit started before
// the range) and `buyers_last_visit_missing` (it is retracted or was never
// recorded), and a buyer with any counted purchase is in `buyers` only, so
// the three add up to every attributed buyer of the range.
//
// Conversions only: a new subscription or a one-off purchase (gap 7's
// purchase-kind join). Renewals and plan changes are neither orders nor
// revenue here, unlike the by-source breakdown, so that average order value
// is revenue over the orders that produced it and value per visitor is what a
// visit turned into, not what a subscription renewed into later. Revenue is
// the reporting-currency gross of converted charges; an order with no usable
// rate is counted in `unconverted_orders` and never folded in as zero.
// Unattributed charges have no segment and are not counted at all.
//
// One pass per source: the visitors, per segment and site-wide, come from one
// read of the session facts by `GROUPING SETS ((src, ctry, dev), ())`, and the
// purchases the same way, so each operation reads the session facts twice
// (the visitors, and the last-touch sessions by id) rather than once per
// figure.
//
// Range capped at 92 days, the session-fact scan cap every read here shares.
// ---------------------------------------------------------------------------

/** Most segments one ranked read returns. */
const REVENUE_SEGMENTS_MAX_ROWS = TOP_N_MAX

/** Current, unretracted sessions that started in the range, with their segment. */
/**
 * The range's sessions for the segment grid, current version.
 *
 * `ORDER BY ... version DESC LIMIT 1 BY`, not `argMax(col, version) GROUP BY`
 * (0013 names both spellings of "current version"). The fact table is sorted
 * by `(site_id, session_id)`, so the ordered form streams it and holds almost
 * nothing, where five `argMax` states per session were held for the length of
 * the query: about half the memory on a busy site's month, for identical
 * rows. The retraction test stays where the read contract puts it, on the
 * selected version, in the statement that reads this.
 */
const SEGMENT_SESSIONS = [
  '      SELECT',
  '        sfv.referrer_domain AS src,',
  '        sfv.country AS ctry,',
  '        sfv.device_type AS dev,',
  '        sfv.visitor_id AS visitor_id,',
  '        sfv.retracted AS retracted',
  '      FROM session_facts_versions AS sfv',
  '      WHERE sfv.site_id = {site_id:UUID}',
  "        AND sfv.session_start >= toDateTime64({from:String}, 3, 'UTC')",
  "        AND sfv.session_start <  toDateTime64({to:String}, 3, 'UTC')",
  '      ORDER BY sfv.site_id, sfv.session_id, sfv.version DESC',
  '      LIMIT 1 BY sfv.site_id, sfv.session_id',
].join('\n')

/**
 * Attributed conversions of the range, one row per charge, with their segment
 * and whether they count: `counted` when the last-touch session is a visit of
 * the range, `before_range` when it started before it. Neither is a last
 * touch that is retracted or missing.
 */
function segmentPurchasesSql(filtered: boolean): string {
  return [
    '      SELECT',
    '        att.visitor_id AS visitor_id,',
    '        att.src AS src,',
    '        lts.ctry AS ctry,',
    '        lts.dev AS dev,',
    '        cur.reporting_gross_minor AS reporting_gross_minor,',
    '        cur.conversion_source AS conversion_source,',
    '        toUInt8(att.lt_in_range = 1 AND lts.found = 1) AS counted,',
    '        toUInt8(att.lt_in_range = 0) AS before_range',
    '      FROM (',
    ATTRIBUTION_CHARGE_FACTS.replace(/^/gm, '      '),
    '      ) AS cur',
    '      INNER JOIN (',
    '        SELECT',
    '          ra.object_id AS object_id,',
    '          argMax(ra.visitor_id, ra.version) AS visitor_id,',
    '          argMax(ra.lt_referrer_domain, ra.version) AS src,',
    '          argMax(ra.lt_session_id, ra.version) AS lt_session_id,',
    "          toUInt8(argMax(ra.lt_session_start, ra.version) >= toDateTime64({from:String}, 3, 'UTC')) AS lt_in_range",
    '        FROM revenue_attributions AS ra',
    '        WHERE ra.site_id = {site_id:UUID}',
    "          AND ra.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
    "          AND ra.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
    '        GROUP BY ra.site_id, ra.provider, ra.object_id',
    '      ) AS att ON att.object_id = cur.object_id',
    // A last touch of the range started inside it, so the session lookup needs
    // no lookback; `found` is 0 on the rows the LEFT JOIN did not match.
    '      LEFT JOIN (',
    '        SELECT',
    '          sfv.session_id AS session_id,',
    '          argMax(sfv.country, sfv.version) AS ctry,',
    '          argMax(sfv.device_type, sfv.version) AS dev,',
    '          toUInt8(1) AS found',
    '        FROM session_facts_versions AS sfv',
    '        WHERE sfv.site_id = {site_id:UUID}',
    "          AND sfv.session_start >= toDateTime64({from:String}, 3, 'UTC')",
    "          AND sfv.session_start <  toDateTime64({to:String}, 3, 'UTC')",
    '          AND sfv.session_id IN (',
    '            SELECT ra_lt.lt_session_id',
    '            FROM revenue_attributions AS ra_lt',
    '            WHERE ra_lt.site_id = {site_id:UUID}',
    "              AND ra_lt.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
    "              AND ra_lt.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
    "              AND ra_lt.lt_session_id != ''",
    '          )',
    '        GROUP BY sfv.site_id, sfv.session_id',
    '        HAVING argMax(sfv.retracted, sfv.version) = 0',
    '      ) AS lts ON lts.session_id = att.lt_session_id',
    `      WHERE ${ATTRIBUTION_CHARGE_ELIGIBLE.join('\n        AND ')}`,
    '        AND cur.is_conversion = 1',
    "        AND att.visitor_id != ''",
    ...(filtered ? [`        AND cur.object_id IN (${revenueSelectedPaymentsSql()})`] : []),
  ].join('\n')
}

/** A row of `SEGMENT_COUNTS` that is a segment with something in it, not the site row. */
const SEGMENT_ROW = '(seg.site_row = 0 AND (seg.visitors > 0 OR seg.orders > 0))'

/**
 * Every segment of the range with its counts, plus one row for the whole site
 * (`site_row = 1`, empty key). The session side and the purchase side each
 * aggregate once over `GROUPING SETS ((src, ctry, dev), ())` -- the segment
 * rows and the site row from the same pass -- and are unioned and summed per
 * key, so a segment with visitors and no buyer and one with a buyer and no
 * visitor in the range both appear. `grouping(...)` tells the site row from
 * the segment whose key is all empty (Direct, unknown country and device),
 * which a key comparison could not. A key that only excluded purchases
 * produced has nothing in it; the readers below skip it.
 */
function segmentCountsSql(filtered: boolean): string {
  return [
    '  SELECT',
    '    u.site_row AS site_row,',
    '    u.src AS source,',
    '    u.ctry AS country,',
    '    u.dev AS device,',
    '    sum(u.visitors) AS visitors,',
    '    sum(u.buyers) AS buyers,',
    '    sum(u.orders) AS orders,',
    '    sum(u.revenue_minor) AS revenue_minor,',
    '    sum(u.unconverted_orders) AS unconverted_orders,',
    '    sum(u.buyers_before_range) AS buyers_before_range,',
    '    sum(u.buyers_missing) AS buyers_missing',
    '  FROM (',
    '    SELECT',
    '      toUInt8(grouping(src, ctry, dev) != 0) AS site_row,',
    '      toString(s.src) AS src,',
    '      toString(s.ctry) AS ctry,',
    '      toString(s.dev) AS dev,',
    '      toUInt64(uniqExact(s.visitor_id)) AS visitors,',
    '      toUInt64(0) AS buyers,',
    '      toUInt64(0) AS orders,',
    '      toInt64(0) AS revenue_minor,',
    '      toUInt64(0) AS unconverted_orders,',
    '      toUInt64(0) AS buyers_before_range,',
    '      toUInt64(0) AS buyers_missing',
    '    FROM (',
    SEGMENT_VISITS,
    '    ) AS s',
    '    WHERE s.retracted = 0',
    '    GROUP BY GROUPING SETS ((src, ctry, dev), ())',
    '    UNION ALL',
    '    SELECT',
    '      toUInt8(grouping(src, ctry, dev) != 0) AS site_row,',
    '      toString(p.src) AS src,',
    '      toString(p.ctry) AS ctry,',
    '      toString(p.dev) AS dev,',
    '      toUInt64(0) AS visitors,',
    '      toUInt64(uniqExactIf(p.visitor_id, p.counted = 1)) AS buyers,',
    '      toUInt64(countIf(p.counted = 1)) AS orders,',
    "      toInt64(sumIf(p.reporting_gross_minor, p.counted = 1 AND p.conversion_source != 'unavailable')) AS revenue_minor,",
    "      toUInt64(countIf(p.counted = 1 AND p.conversion_source = 'unavailable')) AS unconverted_orders,",
    // Once per buyer: a buyer with any counted purchase is a buyer, one with an
    // earlier last visit and none counted is "before the range", and the rest
    // had a last touch that is retracted or missing.
    '      toUInt64(uniqExactIf(p.visitor_id, p.counted = 1 OR p.before_range = 1) - uniqExactIf(p.visitor_id, p.counted = 1)) AS buyers_before_range,',
    '      toUInt64(uniqExact(p.visitor_id) - uniqExactIf(p.visitor_id, p.counted = 1 OR p.before_range = 1)) AS buyers_missing',
    '    FROM (',
    segmentPurchasesSql(filtered),
    '    ) AS p',
    '    GROUP BY GROUPING SETS ((src, ctry, dev), ())',
    '  ) AS u',
    '  GROUP BY site_row, source, country, device',
  ].join('\n')
}

const SEGMENT_COUNTS = segmentCountsSql(false)

const revenueSegmentRangeParams = {
  site_id: z.uuid(),
  from: utcInstantSchema,
  to: utcInstantSchema,
}

function defineRevenueSegmentTotals(filtered: boolean): QueryOperation {
  return defineOperation({
    id: `analytics.${filtered ? 'filtered_' : ''}revenue_segment_totals`,
    summary:
      'Site visitors, attributed buyers, orders and revenue in a range, the buyers left out, and how many referrer x country x device segments it has and hides.',
    requiresSiteScope: true,
    cacheProfile: 'default',
    allowRawEvents: filtered,
    params: z
      .strictObject({
        ...revenueSegmentRangeParams,
        ...(filtered ? { filters: filtersParamSchema } : {}),
      })
      .superRefine((value, ctx) =>
        halfOpenSpan(value, ctx, REVENUE_FACT_SCAN_MAX_SPAN_MS, 'revenue segments'),
      ),
    sql: [
      'SELECT',
      '  toUInt64(sumIf(seg.visitors, seg.site_row = 1)) AS visitors,',
      '  toUInt64(sumIf(seg.buyers, seg.site_row = 1)) AS buyers,',
      '  toUInt64(sumIf(seg.orders, seg.site_row = 1)) AS orders,',
      '  toInt64(sumIf(seg.revenue_minor, seg.site_row = 1)) AS revenue_minor,',
      '  toUInt64(sumIf(seg.unconverted_orders, seg.site_row = 1)) AS unconverted_orders,',
      '  toUInt64(sumIf(seg.buyers_before_range, seg.site_row = 1)) AS buyers_last_visit_before_range,',
      '  toUInt64(sumIf(seg.buyers_missing, seg.site_row = 1)) AS buyers_last_visit_missing,',
      `  toUInt64(countIf(${SEGMENT_ROW})) AS segments,`,
      `  toUInt64(countIf(${SEGMENT_ROW} AND seg.visitors < ${REVENUE_SEGMENT_MIN_VISITORS})) AS hidden_segments`,
      'FROM (',
      filtered ? segmentCountsSql(true) : SEGMENT_COUNTS,
      ') AS seg',
    ].join('\n'),
    maxRows: 1,
    bind: (params) => ({
      site_id: params.site_id,
      from: toClickHouseInstant(params.from),
      to: toClickHouseInstant(params.to),
      ...(filtered ? bindRevenueFilters(params, 'sessions') : {}),
    }),
  })
}

const revenueSegmentTotalsOperation = defineRevenueSegmentTotals(false)

function defineRevenueSegments(filtered: boolean): QueryOperation {
  return defineOperation({
    id: `analytics.${filtered ? 'filtered_' : ''}revenue_segments`,
    summary:
      'Referrer x country x device segments with visitors, attributed buyers, orders and revenue, ranked by smoothed value per visitor.',
    requiresSiteScope: true,
    cacheProfile: 'default',
    allowRawEvents: filtered,
    params: z
      .strictObject({
        ...revenueSegmentRangeParams,
        /** The site's value per visitor in the range, which the ranking smooths toward. */
        prior_value_minor: z.number().finite().min(0),
        limit: z.number().int().min(1).max(REVENUE_SEGMENTS_MAX_ROWS),
        ...(filtered ? { filters: filtersParamSchema } : {}),
      })
      .superRefine((value, ctx) =>
        halfOpenSpan(value, ctx, REVENUE_FACT_SCAN_MAX_SPAN_MS, 'revenue segments'),
      ),
    sql: [
      'SELECT',
      '  seg.source AS source,',
      '  seg.country AS country,',
      '  seg.device AS device,',
      '  seg.visitors AS visitors,',
      '  seg.buyers AS buyers,',
      '  seg.orders AS orders,',
      '  seg.revenue_minor AS revenue_minor,',
      '  seg.unconverted_orders AS unconverted_orders',
      'FROM (',
      filtered ? segmentCountsSql(true) : SEGMENT_COUNTS,
      `  HAVING visitors >= ${REVENUE_SEGMENT_MIN_VISITORS} AND site_row = 0`,
      ') AS seg',
      // The api's own ranking (`rankRevenueSegments`), so the limit keeps the
      // rows the api would have put first. Ties: bigger segment, then the key.
      `ORDER BY (revenue_minor + ${REVENUE_SEGMENT_PRIOR_K} * {prior_value_minor:Float64}) / (visitors + ${REVENUE_SEGMENT_PRIOR_K}) DESC,`,
      '  visitors DESC, source ASC, country ASC, device ASC',
      'LIMIT {limit:UInt32}',
    ].join('\n'),
    maxRows: REVENUE_SEGMENTS_MAX_ROWS,
    bind: (params) => ({
      site_id: params.site_id,
      from: toClickHouseInstant(params.from),
      to: toClickHouseInstant(params.to),
      prior_value_minor: params.prior_value_minor,
      limit: params.limit,
      ...(filtered ? bindRevenueFilters(params, 'sessions') : {}),
    }),
  })
}

const revenueSegmentsOperation = defineRevenueSegments(false)

const revenueAttributionOperations: readonly QueryOperation[] = [
  ...REVENUE_ATTRIBUTION_TOUCHES.flatMap((touch) =>
    REVENUE_ATTRIBUTION_DIMENSIONS.map((dimension) =>
      defineRevenueAttribution({ touch, dimension }),
    ),
  ),
  ...REVENUE_ATTRIBUTION_DIMENSIONS.map((dimension) => defineRevenueAttributionVisitors(dimension)),
  revenuePurchasePopulationOperation,
  revenueEventsBeforePurchaseOperation,
  revenueSegmentTotalsOperation,
  revenueSegmentsOperation,
]

// ---------------------------------------------------------------------------
// Subscription lifecycle and purchase kinds (Perier fork;
// ClickHouse 0031).
//
// Three reads, kept in this block so neighbouring gaps can rebase around it:
//
//   * `subscription_lifecycle_totals` — MRR, active and trialing counts at the
//     start and end of a range, and the movements inside it (new, expansion,
//     contraction, churn; trials started/converted/expired; cancellations).
//   * `subscription_timeseries_day` — the same movements per site-local day,
//     which the api runs forward from the totals' `*_start` columns.
//   * `revenue_purchase_kinds` — the range's charges split new / renewal /
//     plan_change / one_off by the invoice join.
//
// MRR is a running sum from a subscription's first fact, so the lifecycle
// reads scan every CURRENT fact of the site, not a range. That is bounded by
// construction: a handful of facts per subscription the site has ever had,
// never `events_raw`, never a fact table of money. The read rule is 0031's:
// per subscription, only the rows of its highest generation, deduplicated per
// position by `argMax`.
//
// The purchase-kind join is `SUBSCRIPTION_INVOICE_KIND_MAP` below, exported so
// any other read that counts conversions (gap 3's revenue by source) can
// exclude renewals with the same join instead of a second definition of it.
// ---------------------------------------------------------------------------

/** The current lifecycle facts of one site, as `f`. */
const CURRENT_LIFECYCLE_FACTS = [
  'FROM (',
  '  SELECT',
  '    sl.provider AS provider,',
  '    sl.subscription_id AS subscription_id,',
  '    sl.seq AS seq,',
  '    max(sl.generation) AS generation,',
  '    argMax(sl.kind, sl.generation) AS kind,',
  '    argMax(sl.occurred_at, sl.generation) AS occurred_at,',
  '    argMax(sl.reporting_mrr_delta_minor, sl.generation) AS mrr_delta,',
  '    argMax(sl.active_delta, sl.generation) AS active_delta,',
  '    argMax(sl.trial_delta, sl.generation) AS trial_delta,',
  '    argMax(sl.conversion_source, sl.generation) AS conversion_source,',
  // Read only by lifetime value, which joins subscriptions to customers.
  '    argMax(sl.customer_hash, sl.generation) AS customer_hash',
  '  FROM subscription_lifecycle AS sl',
  '  WHERE sl.site_id = {site_id:UUID}',
  '  GROUP BY sl.provider, sl.subscription_id, sl.seq',
  ') AS f',
  'INNER JOIN (',
  '  SELECT',
  '    h.provider AS provider,',
  '    h.subscription_id AS subscription_id,',
  '    max(h.generation) AS head_generation',
  '  FROM subscription_lifecycle AS h',
  '  WHERE h.site_id = {site_id:UUID}',
  '  GROUP BY h.provider, h.subscription_id',
  ') AS heads ON heads.provider = f.provider AND heads.subscription_id = f.subscription_id',
  'WHERE f.generation = heads.head_generation',
].join('\n')

const LC_FROM = "toDateTime64({from:String}, 3, 'UTC')"
const LC_TO = "toDateTime64({to:String}, 3, 'UTC')"
const LC_IN_RANGE = `f.occurred_at >= ${LC_FROM} AND f.occurred_at < ${LC_TO}`

/** The movements of a set of facts, as SELECT items over `f`. `cond` narrows
 * them (a range, or nothing). */
function lifecycleMovements(cond: string): string[] {
  const and = cond === '' ? '' : `${cond} AND `
  return [
    `  sumIf(f.mrr_delta, ${and}f.kind = 'started') AS new_mrr_minor,`,
    `  sumIf(f.mrr_delta, ${and}f.kind = 'plan_changed' AND f.mrr_delta > 0) AS expansion_mrr_minor,`,
    `  -sumIf(f.mrr_delta, ${and}f.kind = 'plan_changed' AND f.mrr_delta < 0) AS contraction_mrr_minor,`,
    `  -sumIf(f.mrr_delta, ${and}f.kind = 'ended') AS churned_mrr_minor,`,
    `  countIf(${and}f.kind = 'started') AS new_subscriptions,`,
    `  countIf(${and}f.kind = 'ended') AS churned_subscriptions,`,
    `  countIf(${and}f.kind = 'trial_started') AS trials_started,`,
    `  countIf(${and}f.kind = 'trial_converted') AS trials_converted,`,
    `  countIf(${and}f.kind = 'trial_expired') AS trials_expired,`,
    `  countIf(${and}f.kind = 'cancel_scheduled') AS cancels_scheduled,`,
    `  countIf(${and}f.kind = 'cancel_undone') AS cancels_undone`,
  ]
}

const subscriptionLifecycleTotalsOperation = defineOperation({
  id: 'analytics.subscription_lifecycle_totals',
  summary:
    'Subscription MRR, active and trialing counts at both ends of a range, and the movements in it.',
  requiresSiteScope: true,
  params: rangeParamsSchema({
    maxRangeMs: MAX_SPAN_DAY_MS,
    alignment: 'minute',
    withTimezone: false,
    withLimit: false,
  }),
  sql: [
    'SELECT',
    `  sumIf(f.mrr_delta, f.occurred_at < ${LC_FROM}) AS mrr_start_minor,`,
    `  sumIf(f.mrr_delta, f.occurred_at < ${LC_TO}) AS mrr_end_minor,`,
    `  sumIf(f.active_delta, f.occurred_at < ${LC_FROM}) AS active_start,`,
    `  sumIf(f.active_delta, f.occurred_at < ${LC_TO}) AS active_end,`,
    `  sumIf(f.trial_delta, f.occurred_at < ${LC_FROM}) AS trialing_start,`,
    `  sumIf(f.trial_delta, f.occurred_at < ${LC_TO}) AS trialing_end,`,
    "  uniqExactIf(tuple(f.provider, f.subscription_id), f.conversion_source = 'unavailable') AS unconverted_subscriptions,",
    ...lifecycleMovements(LC_IN_RANGE),
    CURRENT_LIFECYCLE_FACTS,
  ].join('\n'),
  maxRows: 1,
  bind: (params: Record<string, unknown>) => ({
    site_id: params['site_id'] as string,
    from: toClickHouseInstant(params['from'] as string),
    to: toClickHouseInstant(params['to'] as string),
  }),
})

/** One row per site-local day of the range that has a movement. */
const SUBSCRIPTION_TIMESERIES_MAX_ROWS = CONFIG.MAX_SPAN_DAY_DAYS + 1

/**
 * Movements per site-local day. The running MRR and active count the chart
 * draws are the api's: it starts them from `subscription_lifecycle_totals`'
 * `*_start` columns for the same range and adds these deltas day by day, so
 * this statement can stay inside the range and the bucket keeps the registry's
 * one local-day form.
 */
const subscriptionTimeseriesDayOperation = defineOperation({
  id: 'analytics.subscription_timeseries_day',
  summary: 'Subscription MRR movements per site-local day.',
  requiresSiteScope: true,
  params: rangeParamsSchema({
    maxRangeMs: MAX_SPAN_DAY_MS,
    alignment: 'minute',
    withTimezone: true,
    withLimit: false,
  }),
  sql: [
    'SELECT',
    "  toDateTime64(toStartOfDay(f.occurred_at, {tz:String}), 3, 'UTC') AS bucket,",
    '  sum(f.mrr_delta) AS net_mrr_minor,',
    '  sum(f.active_delta) AS active_delta,',
    '  sum(f.trial_delta) AS trial_delta,',
    ...lifecycleMovements(''),
    CURRENT_LIFECYCLE_FACTS,
    `  AND ${LC_IN_RANGE}`,
    'GROUP BY bucket',
    'ORDER BY bucket',
  ].join('\n'),
  maxRows: SUBSCRIPTION_TIMESERIES_MAX_ROWS,
  bind: (params: Record<string, unknown>) => ({
    site_id: params['site_id'] as string,
    from: toClickHouseInstant(params['from'] as string),
    to: toClickHouseInstant(params['to'] as string),
    tz: params['timezone'] as string,
  }),
})

/**
 * Charge/PaymentIntent id → purchase kind, from the current generation of
 * every invoice paid within a week of the range (an invoice is paid within
 * seconds of its charge, so the margin is generous and keeps the scan to the
 * range's neighbourhood). Invoices whose billing reason is still unknown are
 * left out, so their charge reads as a one-off until `invoice.paid` lands.
 *
 * Use as `LEFT JOIN (SUBSCRIPTION_INVOICE_KIND_MAP) AS x ON x.join_key = <id>`
 * and treat `x.purchase_kind = ''` as "no invoice". Binds `site_id`, `from`,
 * `to`.
 */
export const SUBSCRIPTION_INVOICE_KIND_MAP = subscriptionInvoiceKindMapSql()

/** A function rather than only the constant above, because the transactions
 * operation earlier in this module is built at load time, before this block's
 * constants are initialized. Declarations are hoisted, constants are not. */
function subscriptionInvoiceKindMapSql(window: 'range' | 'site' = 'range'): string {
  // `site`: every invoice of the site, for a read whose charges are not
  // bounded by a range (lifetime value). The table is one row per invoice.
  const bounds =
    window === 'range'
      ? [
          "      AND si.occurred_at >= toDateTime64({from:String}, 3, 'UTC') - INTERVAL 7 DAY",
          "      AND si.occurred_at <  toDateTime64({to:String}, 3, 'UTC') + INTERVAL 7 DAY",
        ]
      : []
  return [
    'SELECT',
    '  k.join_key AS join_key,',
    '  argMax(k.purchase_kind, k.generation) AS purchase_kind',
    'FROM (',
    '  SELECT',
    "    arrayJoin(arrayFilter(x -> x != '', [inv.order_id, inv.charge_id])) AS join_key,",
    '    inv.purchase_kind AS purchase_kind,',
    '    inv.generation AS generation',
    '  FROM (',
    '    SELECT',
    '      argMax(si.order_id, si.generation) AS order_id,',
    '      argMax(si.charge_id, si.generation) AS charge_id,',
    '      argMax(si.purchase_kind, si.generation) AS purchase_kind,',
    '      max(si.generation) AS generation',
    '    FROM subscription_invoices AS si',
    '    WHERE si.site_id = {site_id:UUID}',
    ...bounds,
    '    GROUP BY si.provider, si.invoice_id',
    '  ) AS inv',
    "  WHERE inv.purchase_kind != ''",
    ') AS k',
    'GROUP BY k.join_key',
  ].join('\n')
}

/** A charge's purchase kind from the two joins: by charge id, then by
 * PaymentIntent, else a one-off. Refunds and disputes get ''. */
function purchaseKindExpr(kindAlias: string): string {
  return [
    `if(${kindAlias} != 'charge', '',`,
    "  if(pk_charge.purchase_kind != '', pk_charge.purchase_kind,",
    "    if(pk_order.purchase_kind != '', pk_order.purchase_kind, 'one_off')))",
  ].join(' ')
}

function purchaseKindJoins(
  objectIdExpr: string,
  orderIdExpr: string,
  window: 'range' | 'site' = 'range',
): string[] {
  return [
    `LEFT JOIN (${subscriptionInvoiceKindMapSql(window)}) AS pk_charge ON pk_charge.join_key = ${objectIdExpr}`,
    `LEFT JOIN (${subscriptionInvoiceKindMapSql(window)}) AS pk_order ON pk_order.join_key = ${orderIdExpr}`,
  ]
}

const revenuePurchaseKindsOperation = defineOperation({
  id: 'analytics.revenue_purchase_kinds',
  summary:
    'Charges in a range split into new, renewal, plan change and one-off by the invoice join.',
  requiresSiteScope: true,
  params: rangeParamsSchema({
    // A fact scan, like `revenue_unconverted`, so the hour-rollup cap.
    maxRangeMs: MAX_SPAN_HOUR_MS,
    alignment: 'minute',
    withTimezone: false,
    withLimit: false,
  }),
  sql: [
    'SELECT',
    '  kinds.purchase_kind AS purchase_kind,',
    '  count() AS charges,',
    '  sum(kinds.reporting_gross_minor) AS reporting_gross_minor,',
    "  countIf(kinds.conversion_source = 'unavailable') AS unconverted_count",
    'FROM (',
    '  SELECT',
    `    ${purchaseKindExpr('cur.object_kind')} AS purchase_kind,`,
    '    cur.reporting_gross_minor AS reporting_gross_minor,',
    '    cur.conversion_source AS conversion_source',
    '  FROM (',
    '    SELECT',
    '      re.object_id AS object_id,',
    '      argMax(re.object_kind, re.version) AS object_kind,',
    '      argMax(re.status, re.version) AS status,',
    '      argMax(re.order_id, re.version) AS order_id,',
    '      argMax(re.reporting_gross_minor, re.version) AS reporting_gross_minor,',
    '      argMax(re.conversion_source, re.version) AS conversion_source',
    '    FROM revenue_events AS re',
    '    WHERE re.site_id = {site_id:UUID}',
    `      AND re.occurred_at >= ${LC_FROM}`,
    `      AND re.occurred_at < ${LC_TO}`,
    '    GROUP BY re.site_id, re.provider, re.object_id',
    '  ) AS cur',
    ...purchaseKindJoins('cur.object_id', 'cur.order_id').map((line) => `  ${line}`),
    "  WHERE cur.object_kind = 'charge'",
    `    AND ${PAID_CHARGE}`,
    ') AS kinds',
    'GROUP BY kinds.purchase_kind',
    'ORDER BY kinds.purchase_kind',
  ].join('\n'),
  maxRows: 8,
  bind: (params: Record<string, unknown>) => ({
    site_id: params['site_id'] as string,
    from: toClickHouseInstant(params['from'] as string),
    to: toClickHouseInstant(params['to'] as string),
  }),
})

const subscriptionOperations: readonly QueryOperation[] = [
  subscriptionLifecycleTotalsOperation,
  subscriptionTimeseriesDayOperation,
  revenuePurchaseKindsOperation,
]

// ---------------------------------------------------------------------------
// The recurring part of each revenue bucket: how much of a bucket's charge
// gross was renewals and plan changes, so a chart can split a day's revenue
// into new and recurring.
//
// The rollups cannot answer it: `revenue_15m` / `revenue_1d` are keyed by
// (site, bucket) with no purchase kind, and a charge's kind comes from an
// invoice that can land after the bucket was computed. So this reads the money
// facts with the invoice join, exactly as revenue by source does, and its
// recurring rule is that read's own `is_conversion = 0`: a charge that is
// neither a new subscription nor a one-off purchase (renewal, plan change, or
// a trial's start order, which is worth nothing). The two therefore agree to
// the minor unit. Only converted, money-moving charges count: the same charges
// the rollup's `charge_gross_minor` adds up, so recurring never exceeds it.
//
// Buckets mirror the timeseries reads (UTC day, local day, local hour) and
// only buckets with a recurring charge are returned; the api fills the rest
// with zero. A fact scan, so the hour-rollup cap: a longer range gets no split.
// The filtered twin is not here: `filtered_revenue_timeseries_*` already reads
// the facts, so it carries `recurring_gross_minor` itself.
// ---------------------------------------------------------------------------

/** The charges that count as recurring revenue; `cur` is `ATTRIBUTION_CHARGE_FACTS`. */
const RECURRING_CHARGE_ELIGIBLE = [
  ...ATTRIBUTION_CHARGE_ELIGIBLE,
  "cur.conversion_source != 'unavailable'",
  'cur.is_conversion = 0',
]

function defineRevenueRecurring(definition: {
  id: string
  summary: string
  bucketExpr: string
  alignment: RangeAlignment
  withTimezone: boolean
  maxRows: number
}): QueryOperation {
  return defineOperation({
    id: definition.id,
    summary: definition.summary,
    requiresSiteScope: true,
    params: rangeParamsSchema({
      maxRangeMs: MAX_SPAN_HOUR_MS,
      alignment: definition.alignment,
      withTimezone: definition.withTimezone,
      withLimit: false,
    }),
    sql: [
      'SELECT',
      `  ${definition.bucketExpr} AS bucket,`,
      '  sum(cur.reporting_gross_minor) AS recurring_gross_minor',
      'FROM (',
      ATTRIBUTION_CHARGE_FACTS,
      ') AS cur',
      `WHERE ${RECURRING_CHARGE_ELIGIBLE.join('\n  AND ')}`,
      'GROUP BY bucket',
      'ORDER BY bucket',
    ].join('\n'),
    maxRows: definition.maxRows,
    bind: (params: Record<string, unknown>) => ({
      site_id: params['site_id'] as string,
      from: toClickHouseInstant(params['from'] as string),
      to: toClickHouseInstant(params['to'] as string),
      ...(definition.withTimezone ? { tz: params['timezone'] as string } : {}),
    }),
  })
}

/** One per revenue timeseries read, at the same grain and in the same zone. */
const revenueRecurringOperations: readonly QueryOperation[] = [
  defineRevenueRecurring({
    id: 'analytics.revenue_recurring_hour',
    summary: 'Renewal and plan-change charge gross per timezone-local hour.',
    bucketExpr: bucketUtc('toStartOfHour(cur.occurred_at, {tz:String})'),
    alignment: 'quarter',
    withTimezone: true,
    maxRows: 2_300,
  }),
  defineRevenueRecurring({
    id: 'analytics.revenue_recurring_day',
    summary: 'Renewal and plan-change charge gross per UTC day.',
    bucketExpr: bucketUtc('toStartOfDay(cur.occurred_at)'),
    alignment: 'day',
    withTimezone: false,
    maxRows: 500,
  }),
  defineRevenueRecurring({
    id: 'analytics.revenue_recurring_day_local',
    summary: 'Renewal and plan-change charge gross per timezone-local day.',
    bucketExpr: bucketUtc('toStartOfDay(cur.occurred_at, {tz:String})'),
    alignment: 'quarter',
    withTimezone: true,
    maxRows: 500,
  }),
]

// ---------------------------------------------------------------------------
// Customer lifetime value (Perier fork).
//
// Five families of read over one customer table built at read time:
//
//   * `lifetime_value_summary` — the customers whose first payment falls in
//     the range, their revenue to date, its median, orders, lifetimes,
//     subscribers and MRR, and what was left out.
//   * `lifetime_value_acquisition_<dimension>` — the same sums per value of
//     the first touch of the charge that acquired each customer, plus the
//     site row (`GROUPING SETS`).
//   * `lifetime_value_acquisition_touch_tuples` — per first-touch (referrer,
//     utm source, utm medium), which the api folds into channels with the
//     Sources card's classifier: a channel is a TypeScript rule, never SQL.
//   * `lifetime_value_cohorts` — revenue per first-payment month and month
//     since, money in the month it moved.
//
// ## The customer
//
// A customer is a `revenue_events.customer_hash`, the site-scoped pseudonym of
// the provider's customer id (0016), for Stripe and Polar alike. A charge with
// none (a guest checkout) belongs to no customer: it is counted in
// `payments_without_customer` and left out, never made a customer of its own,
// which would inflate the count and halve every average.
//
// Refunds and disputes are the customer's through their parent charge: a
// Stripe refund names its charge and no customer. Each money object is read
// at its current version (argMax per object, never FINAL), grouped with its
// charge, and the group's customer is the charge's, else whichever object of
// the group names one.
//
// ## Revenue to date
//
// The sign rule of the revenue rollups (D2d, `rollup-plan.ts`), per customer
// rather than per bucket: + an eligible charge's reporting gross, − a
// refund's, − a dispute's unless it was won or is an early-fraud warning.
// Failed and canceled objects move nothing. An object with no usable rate
// moves nothing either and is counted in `unconverted_payments`. Fees are not
// subtracted: lifetime value is what customers paid, as the revenue summary's
// gross is. Everything up to `as_of` and nothing after.
//
// Every customer's whole history is scanned, not the range's: a first payment
// is only first against everything before it, and revenue to date runs to
// `as_of`. That is the subscription reads' own bound -- the site's money
// facts, never `events_raw` -- and the ranges' cap is on the customers chosen,
// not on the scan.
//
// ## First payment, and history the install does not have
//
// A customer's first payment is their earliest eligible charge. When that
// charge is labelled a renewal or a plan change (gap 7's invoice join, here
// over every invoice of the site), the customer was paying before the earliest
// payment the install holds, so their real first purchase is unknown: they are
// counted in `customers_before_history` and in no cohort or average. A charge
// with no invoice reads as a one-off and counts. A trial's start (purchase
// kind `trial`, the zero-value order written before anyone pays) is no payment
// at all: not a first payment, an order, a paying month or a guest payment, so
// a trial started in March and converted in April is an April customer.
//
// ## Subscriptions
//
// From `subscription_lifecycle`'s current facts (0031's read rule), joined by
// the same pseudonym: a subscriber has at least one subscription that started
// paying before `as_of`; it is active if its active count at `as_of` is above
// zero, churned otherwise. MRR is the sum of its subscriptions' MRR at `as_of`.
//
// ## Lifetime
//
// In days from the first payment to: `as_of` for an active subscriber (still
// running), the later of the churn and the last payment for a churned one,
// the last payment for everybody else.
//
// ## Acquisition
//
// The attribution row (0017) of the customer's first charge, its FIRST touch.
// Country and device are that touch's session's, found by id among sessions
// started up to `LTV_FIRST_TOUCH_LOOKBACK_DAYS` before the range; a session
// that is retracted, or older than that, reads as unknown (''). A customer
// whose first charge is unattributed is in the NULL row.
// ---------------------------------------------------------------------------

const LTV_FROM = "toDateTime64({from:String}, 3, 'UTC')"
const LTV_TO = "toDateTime64({to:String}, 3, 'UTC')"
const LTV_AS_OF = "toDateTime64({as_of:String}, 3, 'UTC')"
/** Longest first-purchase range: the day-rollup span, so "all time" fits. */
const LTV_MAX_SPAN_MS = LIFETIME_VALUE_MAX_SPAN_DAYS * MS_PER_DAY
/** Attribution's window is 30 days; three times that, for a first touch's session. */
const LTV_FIRST_TOUCH_LOOKBACK_DAYS = 92
/** Most rows one acquisition read returns, after the site and unattributed rows. */
const LTV_ACQUISITION_MAX_ROWS = TOP_N_MAX + 2
/** Most touch tuples the channel fold reads. */
const LTV_TOUCH_TUPLES_MAX = 5_000
const LTV_COHORT_MAX_ROWS =
  (LIFETIME_VALUE_COHORT_MAX_MONTHS + 1) * (LIFETIME_VALUE_COHORT_MAX_MONTHS + 1)

/**
 * Every customer of the site, one row each, with `included` set for those
 * whose first payment is in the range and is not a renewal or plan change.
 * One more row, `customer = ''`, carries the guest payments of the range.
 * With `withMoves`, each customer also carries every money movement as
 * (instant, signed amount, is a paid charge), for the cohort read.
 */
function ltvCustomersSql(options: { withMoves: boolean; filtered?: boolean }): string {
  const moves = options.withMoves
  const filtered = options.filtered === true
  // Unfiltered, a customer of the range is included unless their history
  // starts before the install's. Filtered, their first payment must also
  // belong to a visit the filter selects; one with no visit to check is
  // `left_out`, counted and in no average.
  const inRange = `customer != '' AND first_paid_at >= ${LTV_FROM} AND first_paid_at < ${LTV_TO}`
  const acquired = `${inRange} AND first_kind NOT IN ('renewal', 'plan_change')`
  return [
    'SELECT',
    '  k.payer AS customer,',
    '  minIf(k.paid_at, k.paid = 1) AS first_paid_at,',
    '  maxIf(k.paid_at, k.paid = 1) AS last_paid_at,',
    '  countIf(k.paid = 1) AS paid_orders,',
    '  sum(k.net_minor) AS ltv_minor,',
    '  sum(k.unconverted) AS unconverted,',
    // Ties on the instant go to the lower id, so the answer cannot change
    // between two identical reads.
    '  argMinIf(k.purchase_kind, (k.paid_at, k.payment_id), k.paid = 1) AS first_kind,',
    '  argMinIf(k.provider, (k.paid_at, k.payment_id), k.paid = 1) AS first_provider,',
    '  argMinIf(k.payment_id, (k.paid_at, k.payment_id), k.paid = 1) AS first_payment_id,',
    `  countIf(k.paid = 1 AND k.paid_at >= ${LTV_FROM} AND k.paid_at < ${LTV_TO}) AS range_payments,`,
    `  sumIf(k.net_minor, k.paid = 1 AND k.paid_at >= ${LTV_FROM} AND k.paid_at < ${LTV_TO}) AS range_revenue_minor,`,
    ...(moves ? ['  arrayFlatten(groupArray(k.moves)) AS moves,'] : []),
    ...(filtered
      ? [
          `  toUInt8(${acquired} AND first_payment_id IN (${revenueSelectedPaymentsSql()})) AS included,`,
          `  toUInt8(${acquired} AND first_payment_id NOT IN (${revenueCheckablePaymentsSql()})) AS left_out,`,
        ]
      : [
          "  toUInt8(customer != '' AND first_paid_at >= " +
            `${LTV_FROM} AND first_paid_at < ${LTV_TO} AND first_kind NOT IN ('renewal', 'plan_change')) AS included,`,
        ]),
    "  toUInt8(customer != '' AND first_paid_at >= " +
      `${LTV_FROM} AND first_paid_at < ${LTV_TO} AND first_kind IN ('renewal', 'plan_change')) AS before_history`,
    'FROM (',
    '  SELECT',
    '    p.provider AS provider,',
    '    p.payment_id AS payment_id,',
    '    p.payer AS payer,',
    // A trial's start is the zero-value order a provider writes before anyone
    // has paid: it is no payment, so no first payment, order or acquisition.
    // The trial's own conversion is the customer's first payment.
    "    toUInt8(p.paid = 1 AND purchase_kind != 'trial') AS paid,",
    '    p.paid_at AS paid_at,',
    '    p.net_minor AS net_minor,',
    "    if(purchase_kind = 'trial', 0, p.unconverted) AS unconverted,",
    ...(moves
      ? [
          "    if(purchase_kind = 'trial', arrayMap(m -> tuple(m.1, m.2, toUInt8(0)), p.moves), p.moves) AS moves,",
        ]
      : []),
    `    ${purchaseKindExpr("if(p.paid = 1, 'charge', '')")} AS purchase_kind`,
    '  FROM (',
    '    SELECT',
    '      o.provider AS provider,',
    // A refund or dispute joins its charge; one that names no charge is its
    // own payment, so two customers' orphan refunds are never pooled.
    "      if(o.object_kind = 'charge' OR o.parent_object_id = '', o.object_id, o.parent_object_id) AS payment_id,",
    "      if(maxIf(o.customer_ref, o.object_kind = 'charge') != '',",
    "        maxIf(o.customer_ref, o.object_kind = 'charge'), max(o.customer_ref)) AS payer,",
    "      toUInt8(countIf(o.object_kind = 'charge' AND o.moved = 1) > 0) AS paid,",
    "      minIf(o.occurred_at, o.object_kind = 'charge') AS paid_at,",
    "      anyIf(o.order_ref, o.object_kind = 'charge') AS order_id,",
    ...(moves
      ? [
          "      groupArray(tuple(o.occurred_at, o.amount, toUInt8(o.object_kind = 'charge' AND o.moved = 1))) AS moves,",
        ]
      : []),
    '      sum(o.amount) AS net_minor,',
    "      countIf(o.moved = 1 AND o.conversion_source = 'unavailable') AS unconverted",
    '    FROM (',
    '      SELECT',
    '        cur.provider AS provider,',
    '        cur.object_id AS object_id,',
    '        cur.object_kind AS object_kind,',
    '        cur.occurred_at AS occurred_at,',
    '        cur.conversion_source AS conversion_source,',
    '        cur.customer_ref AS customer_ref,',
    '        cur.parent_object_id AS parent_object_id,',
    '        cur.order_ref AS order_ref,',
    `        toUInt8(${REVENUE_MOVED}) AS moved,`,
    // The D2d sign rule, per object. A won dispute was withdrawn and
    // reinstated, an early-fraud warning moved nothing.
    '        toInt64(multiIf(',
    "          moved = 0 OR cur.conversion_source = 'unavailable', 0,",
    "          cur.object_kind = 'charge', cur.gross,",
    "          cur.object_kind = 'refund', -cur.gross,",
    "          cur.object_kind = 'dispute',",
    "            if(cur.status = 'won' OR startsWith(cur.status, 'warning_'), 0, -cur.gross),",
    '          0)) AS amount',
    '      FROM (',
    '        SELECT',
    '          re.provider AS provider,',
    '          re.object_id AS object_id,',
    '          argMax(re.object_kind, re.version) AS object_kind,',
    "          toDateTime64(argMax(re.occurred_at, re.version), 3, 'UTC') AS occurred_at,",
    '          argMax(re.status, re.version) AS status,',
    '          argMax(re.reporting_gross_minor, re.version) AS gross,',
    '          argMax(re.conversion_source, re.version) AS conversion_source,',
    '          argMax(re.customer_hash, re.version) AS customer_ref,',
    '          argMax(re.parent_object_id, re.version) AS parent_object_id,',
    '          argMax(re.order_id, re.version) AS order_ref',
    '        FROM revenue_events AS re',
    '        WHERE re.site_id = {site_id:UUID}',
    `          AND re.occurred_at < ${LTV_AS_OF}`,
    '        GROUP BY re.site_id, re.provider, re.object_id',
    '      ) AS cur',
    '    ) AS o',
    '    GROUP BY o.provider, payment_id',
    '  ) AS p',
    ...purchaseKindJoins('p.payment_id', 'p.order_id', 'site').map((line) => `  ${line}`),
    ') AS k',
    'GROUP BY k.payer',
    `HAVING customer = '' OR (paid_orders > 0 AND first_paid_at >= ${LTV_FROM} AND first_paid_at < ${LTV_TO})`,
  ].join('\n')
}

/**
 * Per customer: subscriber, active at `as_of`, churn instant and MRR at
 * `as_of`, over the current lifecycle facts. Only customers who are
 * subscribers have a row; a LEFT JOIN reads the rest as zeros.
 */
const LTV_SUBSCRIBERS = [
  'SELECT',
  '  subs.customer AS customer,',
  '  toUInt8(1) AS subscriber,',
  '  toUInt8(sum(subs.active) > 0) AS active_now,',
  '  sum(subs.mrr) AS mrr_minor,',
  '  max(subs.ended_at) AS churned_at',
  'FROM (',
  '  SELECT',
  '    any(f.customer_hash) AS customer,',
  `    sumIf(f.mrr_delta, f.occurred_at < ${LTV_AS_OF}) AS mrr,`,
  `    sumIf(f.active_delta, f.occurred_at < ${LTV_AS_OF}) AS active,`,
  `    countIf(f.kind = 'started' AND f.occurred_at < ${LTV_AS_OF}) AS started,`,
  `    maxIf(f.occurred_at, f.kind = 'ended' AND f.occurred_at < ${LTV_AS_OF}) AS ended_at`,
  ...CURRENT_LIFECYCLE_FACTS.split('\n').map((line) => `  ${line}`),
  '  GROUP BY f.provider, f.subscription_id',
  '  HAVING started > 0',
  ') AS subs',
  "WHERE subs.customer != ''",
  'GROUP BY subs.customer',
].join('\n')

/**
 * The customers of the range (`included`) with their subscriptions and their
 * lifetime in days, as `c`. Binds `site_id`, `from`, `to`, `as_of`.
 */
function ltvCohortCustomers(options: { withMoves: boolean; filtered?: boolean }): string {
  return [
    'SELECT',
    '  cust.customer AS customer,',
    '  cust.first_paid_at AS first_paid_at,',
    '  cust.paid_orders AS orders,',
    '  cust.ltv_minor AS ltv_minor,',
    '  cust.unconverted AS unconverted,',
    '  cust.first_provider AS first_provider,',
    '  cust.first_payment_id AS first_payment_id,',
    '  cust.included AS included,',
    '  cust.before_history AS before_history,',
    ...(options.filtered === true ? ['  cust.left_out AS left_out,'] : []),
    '  cust.range_payments AS range_payments,',
    '  cust.range_revenue_minor AS range_revenue_minor,',
    ...(options.withMoves ? ['  cust.moves AS moves,'] : []),
    '  sub.subscriber AS subscriber,',
    '  sub.active_now AS active_now,',
    '  sub.mrr_minor AS mrr_minor,',
    '  (toUnixTimestamp64Milli(multiIf(',
    `    sub.subscriber = 1 AND sub.active_now = 1, ${LTV_AS_OF},`,
    "    sub.subscriber = 1, greatest(toDateTime64(sub.churned_at, 3, 'UTC'), cust.last_paid_at),",
    '    cust.last_paid_at)) - toUnixTimestamp64Milli(cust.first_paid_at)) / 86400000 AS lifetime_days',
    'FROM (',
    ltvCustomersSql(options),
    ') AS cust',
    'LEFT JOIN (',
    LTV_SUBSCRIBERS,
    ') AS sub ON sub.customer = cust.customer',
  ].join('\n')
}

/** The sums every acquisition row carries, over `c`. */
const LTV_ROW_SUMS = [
  '  toUInt64(count()) AS customers,',
  '  toInt64(sum(c.ltv_minor)) AS revenue_minor,',
  '  toUInt64(sum(c.orders)) AS orders,',
  '  toFloat64(sum(c.lifetime_days)) AS lifetime_days_total,',
  '  toUInt64(countIf(c.subscriber = 1)) AS subscribers,',
  '  toUInt64(countIf(c.subscriber = 1 AND c.active_now = 1)) AS active_subscribers,',
  '  toUInt64(countIf(c.subscriber = 1 AND c.active_now = 0)) AS churned_subscribers,',
  '  toInt64(sum(c.mrr_minor)) AS mrr_minor,',
  '  toUInt64(sum(c.unconverted)) AS unconverted_payments',
]

const lifetimeValueRangeParams = z
  .strictObject({
    site_id: z.uuid(),
    from: utcInstantSchema,
    to: utcInstantSchema,
    as_of: utcInstantSchema,
  })
  .superRefine((value, ctx) => {
    halfOpenSpan(value, ctx, LTV_MAX_SPAN_MS, 'lifetime value')
    if (!isUtcQuarterAligned(value.as_of)) {
      ctx.addIssue({
        code: 'custom',
        path: ['as_of'],
        message: 'as_of must be quarter-hour-aligned',
      })
    }
  })

const bindLifetimeValueRange = (params: {
  site_id: string
  from: string
  to: string
  as_of: string
}): Record<string, QueryParameterValue> => ({
  site_id: params.site_id,
  from: toClickHouseInstant(params.from),
  to: toClickHouseInstant(params.to),
  as_of: toClickHouseInstant(params.as_of),
})

function defineLifetimeValueSummary(filtered: boolean): QueryOperation {
  return defineOperation({
    id: `analytics.${filtered ? 'filtered_' : ''}lifetime_value_summary`,
    summary:
      'Customers whose first payment is in a range: revenue to date, median, orders, lifetime, subscribers, MRR, and what was left out.',
    requiresSiteScope: true,
    allowRawEvents: filtered,
    ...(filtered ? { admission: 'heavy' as const } : {}),
    params: filtered ? filteredLifetimeValueParams({}) : lifetimeValueRangeParams,
    sql: [
      'SELECT',
      '  toUInt64(countIf(c.included = 1)) AS customers,',
      '  toInt64(sumIf(c.ltv_minor, c.included = 1)) AS revenue_minor,',
      // Linear interpolation between the middle two, so an even count's median
      // is their mean rather than either one. NULL with no customer.
      '  if(customers = 0, NULL,',
      '    quantileExactInclusiveIf(0.5)(toFloat64(c.ltv_minor), c.included = 1)) AS median_ltv_minor,',
      '  toUInt64(sumIf(c.orders, c.included = 1)) AS orders,',
      '  toUInt64(countIf(c.included = 1 AND c.orders > 1)) AS repeat_customers,',
      '  toFloat64(sumIf(c.lifetime_days, c.included = 1)) AS lifetime_days_total,',
      '  toUInt64(countIf(c.included = 1 AND c.subscriber = 1)) AS subscribers,',
      '  toUInt64(countIf(c.included = 1 AND c.subscriber = 1 AND c.active_now = 1)) AS active_subscribers,',
      '  toUInt64(countIf(c.included = 1 AND c.subscriber = 1 AND c.active_now = 0)) AS churned_subscribers,',
      '  toInt64(sumIf(c.mrr_minor, c.included = 1)) AS mrr_minor,',
      '  toUInt64(sumIf(c.unconverted, c.included = 1)) AS unconverted_payments,',
      '  toUInt64(countIf(c.before_history = 1)) AS customers_before_history,',
      "  toUInt64(sumIf(c.range_payments, c.customer = '')) AS payments_without_customer,",
      "  toInt64(sumIf(c.range_revenue_minor, c.customer = '')) AS revenue_without_customer_minor",
      // Customers whose first payment has no visit to check: in no figure above.
      ...(filtered ? ['  , toUInt64(countIf(c.left_out = 1)) AS customers_left_out'] : []),
      'FROM (',
      ltvCohortCustomers({ withMoves: false, filtered }),
      ') AS c',
    ].join('\n'),
    maxRows: 1,
    bind: (params) => ({
      ...bindLifetimeValueRange(params),
      ...(filtered ? bindRevenueFilters(params, false) : {}),
    }),
  })
}

const lifetimeValueSummaryOperation = defineLifetimeValueSummary(false)

const LTV_FIRST_TOUCH_ATTRIBUTION = (columns: readonly string[]): string =>
  [
    '  SELECT',
    '    ra.provider AS provider,',
    '    ra.object_id AS object_id,',
    '    argMax(ra.visitor_id, ra.version) AS visitor_id,',
    ...columns.map((column, index) => {
      const comma = index === columns.length - 1 ? '' : ','
      return `    argMax(ra.${column}, ra.version) AS ${column}${comma}`
    }),
    '  FROM revenue_attributions AS ra',
    '  WHERE ra.site_id = {site_id:UUID}',
    `    AND ra.occurred_at >= ${LTV_FROM}`,
    `    AND ra.occurred_at < ${LTV_TO}`,
    '  GROUP BY ra.site_id, ra.provider, ra.object_id',
  ].join('\n')

/** The acquisition dimensions read straight off the attribution row. */
const LTV_TOUCH_DIMENSIONS = [
  { slug: 'referrer_domain', column: 'ft_referrer_domain' },
  { slug: 'utm_source', column: 'ft_utm_source' },
  { slug: 'utm_medium', column: 'ft_utm_medium' },
  { slug: 'utm_campaign', column: 'ft_utm_campaign' },
  { slug: 'entry_page', column: 'ft_entry_page' },
] as const

/** The two read off the first-touch session. */
const LTV_SESSION_DIMENSIONS = [
  { slug: 'country', column: 'country' },
  { slug: 'device', column: 'device_type' },
] as const

const lifetimeValueAcquisitionParams = z
  .strictObject({
    site_id: z.uuid(),
    from: utcInstantSchema,
    to: utcInstantSchema,
    as_of: utcInstantSchema,
    limit: z.number().int().min(1).max(TOP_N_MAX).default(TOP_N_DEFAULT),
  })
  .superRefine((value, ctx) => {
    halfOpenSpan(value, ctx, LTV_MAX_SPAN_MS, 'lifetime value')
    if (!isUtcQuarterAligned(value.as_of)) {
      ctx.addIssue({
        code: 'custom',
        path: ['as_of'],
        message: 'as_of must be quarter-hour-aligned',
      })
    }
  })

/**
 * The site row first, the unattributed row second, so the limit can cut
 * neither; then the values by revenue to date. `limit` counts value rows, the
 * two above it come free.
 */
function defineLifetimeValueAcquisition(definition: {
  slug: string
  valueExpr: string
  joins: readonly string[]
  attributionColumns: readonly string[]
  /** Only the customers whose first payment's visit a filter set selects. */
  filtered?: boolean
}): QueryOperation {
  const filtered = definition.filtered === true
  return defineOperation({
    id: `analytics.${filtered ? 'filtered_' : ''}lifetime_value_acquisition_${definition.slug}`,
    summary: `Customers whose first payment is in a range, and their revenue to date, per first-touch ${definition.slug}.`,
    requiresSiteScope: true,
    allowRawEvents: filtered,
    ...(filtered ? { admission: 'heavy' as const } : {}),
    params: filtered
      ? filteredLifetimeValueParams({
          limit: z.number().int().min(1).max(TOP_N_MAX).default(TOP_N_DEFAULT),
        })
      : lifetimeValueAcquisitionParams,
    sql: [
      'SELECT',
      '  toUInt8(grouping(value) != 0) AS site_row,',
      '  value,',
      ...LTV_ROW_SUMS,
      'FROM (',
      '  SELECT',
      `    if(att.visitor_id = '', NULL, ${definition.valueExpr}) AS value,`,
      '    c.ltv_minor AS ltv_minor,',
      '    c.orders AS orders,',
      '    c.lifetime_days AS lifetime_days,',
      '    c.subscriber AS subscriber,',
      '    c.active_now AS active_now,',
      '    c.mrr_minor AS mrr_minor,',
      '    c.unconverted AS unconverted',
      '  FROM (',
      ltvCohortCustomers({ withMoves: false, filtered }),
      '  ) AS c',
      '  LEFT JOIN (',
      LTV_FIRST_TOUCH_ATTRIBUTION(definition.attributionColumns),
      '  ) AS att ON att.provider = c.first_provider AND att.object_id = c.first_payment_id',
      ...definition.joins,
      '  WHERE c.included = 1',
      ') AS c',
      'GROUP BY GROUPING SETS ((value), ())',
      'ORDER BY site_row DESC, isNull(value) DESC, revenue_minor DESC, customers DESC, value ASC',
      'LIMIT {limit:UInt32} + 2',
    ].join('\n'),
    maxRows: LTV_ACQUISITION_MAX_ROWS,
    bind: (params) => ({
      ...bindLifetimeValueRange(params),
      limit: (params as { limit: number }).limit,
      ...(filtered ? bindRevenueFilters(params, false) : {}),
    }),
  })
}

/** The first-touch session's country or device, '' when retracted or unseen. */
function ltvFirstTouchSessionJoin(column: string): string[] {
  return [
    '  LEFT JOIN (',
    '    SELECT',
    '      sfv.session_id AS session_id,',
    `      argMax(sfv.${column}, sfv.version) AS dim_value`,
    '    FROM session_facts_versions AS sfv',
    '    WHERE sfv.site_id = {site_id:UUID}',
    `      AND sfv.session_start >= ${LTV_FROM} - INTERVAL ${LTV_FIRST_TOUCH_LOOKBACK_DAYS} DAY`,
    `      AND sfv.session_start < ${LTV_TO}`,
    '      AND sfv.session_id IN (',
    '        SELECT ra_ft.ft_session_id',
    '        FROM revenue_attributions AS ra_ft',
    '        WHERE ra_ft.site_id = {site_id:UUID}',
    `          AND ra_ft.occurred_at >= ${LTV_FROM}`,
    `          AND ra_ft.occurred_at < ${LTV_TO}`,
    "          AND ra_ft.ft_session_id != ''",
    '      )',
    '    GROUP BY sfv.site_id, sfv.session_id',
    '    HAVING argMax(sfv.retracted, sfv.version) = 0',
    '  ) AS fts ON fts.session_id = att.ft_session_id',
  ]
}

function defineLifetimeValueTouchTuples(filtered: boolean): QueryOperation {
  return defineOperation({
    id: `analytics.${filtered ? 'filtered_' : ''}lifetime_value_acquisition_touch_tuples`,
    summary:
      'Customers whose first payment is in a range, and their revenue to date, per first-touch referrer x utm source x utm medium.',
    requiresSiteScope: true,
    allowRawEvents: filtered,
    ...(filtered ? { admission: 'heavy' as const } : {}),
    params: filtered
      ? filteredLifetimeValueParams({
          limit: z.number().int().min(1).max(TOP_N_MAX).default(TOP_N_DEFAULT),
        })
      : lifetimeValueAcquisitionParams,
    sql: [
      'SELECT',
      '  toUInt8(grouping(attributed, referrer_domain, utm_source, utm_medium) != 0) AS site_row,',
      '  attributed,',
      '  referrer_domain,',
      '  utm_source,',
      '  utm_medium,',
      ...LTV_ROW_SUMS,
      'FROM (',
      '  SELECT',
      "    toUInt8(att.visitor_id != '') AS attributed,",
      "    if(attributed = 1, att.ft_referrer_domain, '') AS referrer_domain,",
      "    if(attributed = 1, att.ft_utm_source, '') AS utm_source,",
      "    if(attributed = 1, att.ft_utm_medium, '') AS utm_medium,",
      '    c.ltv_minor AS ltv_minor,',
      '    c.orders AS orders,',
      '    c.lifetime_days AS lifetime_days,',
      '    c.subscriber AS subscriber,',
      '    c.active_now AS active_now,',
      '    c.mrr_minor AS mrr_minor,',
      '    c.unconverted AS unconverted',
      '  FROM (',
      ltvCohortCustomers({ withMoves: false, filtered }),
      '  ) AS c',
      '  LEFT JOIN (',
      LTV_FIRST_TOUCH_ATTRIBUTION(['ft_referrer_domain', 'ft_utm_source', 'ft_utm_medium']),
      '  ) AS att ON att.provider = c.first_provider AND att.object_id = c.first_payment_id',
      '  WHERE c.included = 1',
      ') AS c',
      'GROUP BY GROUPING SETS ((attributed, referrer_domain, utm_source, utm_medium), ())',
      'ORDER BY site_row DESC, attributed ASC, revenue_minor DESC, customers DESC,',
      '  referrer_domain ASC, utm_source ASC, utm_medium ASC',
      // The channel fold needs every tuple; the cap is a bound, and the api
      // reports a cut answer as truncated.
      `LIMIT ${LTV_TOUCH_TUPLES_MAX}`,
    ].join('\n'),
    maxRows: LTV_TOUCH_TUPLES_MAX,
    bind: (params) => ({
      ...bindLifetimeValueRange(params),
      ...(filtered ? bindRevenueFilters(params, false) : {}),
    }),
  })
}

const lifetimeValueTouchTuplesOperation = defineLifetimeValueTouchTuples(false)

function defineLifetimeValueCohorts(filtered: boolean): QueryOperation {
  return defineOperation({
    id: `analytics.${filtered ? 'filtered_' : ''}lifetime_value_cohorts`,
    summary:
      'Revenue per first-payment month and month since, in the site timezone, with the paying customers of each month.',
    requiresSiteScope: true,
    allowRawEvents: filtered,
    ...(filtered ? { admission: 'heavy' as const } : {}),
    params: z
      .strictObject({
        site_id: z.uuid(),
        from: utcInstantSchema,
        to: utcInstantSchema,
        as_of: utcInstantSchema,
        timezone: timezoneSchema,
        ...(filtered ? { filters: filtersParamSchema } : {}),
      })
      .superRefine((value, ctx) => {
        // A month is at most 31 days, plus a day of zone offset at either end.
        halfOpenSpan(
          value,
          ctx,
          filtered
            ? FILTERED_MAX_SPAN_MS
            : (LIFETIME_VALUE_COHORT_MAX_MONTHS * 31 + 2) * MS_PER_DAY,
          'lifetime value cohorts',
        )
        if (!isUtcQuarterAligned(value.as_of)) {
          ctx.addIssue({
            code: 'custom',
            path: ['as_of'],
            message: 'as_of must be quarter-hour-aligned',
          })
        }
      }),
    sql: [
      'SELECT',
      "  formatDateTime(toStartOfMonth(c.first_paid_at, {tz:String}), '%Y-%m') AS cohort,",
      '  dateDiff(',
      "    'month',",
      '    toStartOfMonth(c.first_paid_at, {tz:String}),',
      '    toStartOfMonth(mv.1, {tz:String})',
      '  ) AS month_offset,',
      '  toInt64(sum(mv.2)) AS revenue_minor,',
      '  toUInt64(uniqExactIf(c.customer, mv.3 = 1)) AS paying_customers',
      'FROM (',
      ltvCohortCustomers({ withMoves: true, filtered }),
      ') AS c',
      'ARRAY JOIN c.moves AS mv',
      'WHERE c.included = 1',
      'GROUP BY cohort, month_offset',
      `HAVING month_offset >= 0 AND month_offset <= ${LIFETIME_VALUE_COHORT_MAX_MONTHS}`,
      'ORDER BY cohort ASC, month_offset ASC',
    ].join('\n'),
    maxRows: LTV_COHORT_MAX_ROWS,
    bind: (params) => ({
      ...bindLifetimeValueRange(params),
      tz: params.timezone,
      ...(filtered ? bindRevenueFilters(params, false) : {}),
    }),
  })
}

const lifetimeValueCohortsOperation = defineLifetimeValueCohorts(false)

/** The seven per-dimension acquisition reads, or their filtered twins. */
function lifetimeValueAcquisitionOperations(filtered: boolean): readonly QueryOperation[] {
  return [
    ...LTV_TOUCH_DIMENSIONS.map((dimension) =>
      defineLifetimeValueAcquisition({
        slug: dimension.slug,
        valueExpr: `att.${dimension.column}`,
        joins: [],
        attributionColumns: [dimension.column],
        filtered,
      }),
    ),
    ...LTV_SESSION_DIMENSIONS.map((dimension) =>
      defineLifetimeValueAcquisition({
        slug: dimension.slug,
        valueExpr: 'fts.dim_value',
        joins: ltvFirstTouchSessionJoin(dimension.column),
        attributionColumns: ['ft_session_id'],
        filtered,
      }),
    ),
  ]
}

/**
 * The parameters of a filtered lifetime-value read: the unfiltered ones, a
 * filter set, and the filtered family's span in place of the day rollup's —
 * the customers are chosen by a visit, and visits are read from the facts.
 */
function filteredLifetimeValueParams<T extends z.ZodRawShape>(extra: T) {
  return z
    .strictObject({
      site_id: z.uuid(),
      from: utcInstantSchema,
      to: utcInstantSchema,
      as_of: utcInstantSchema,
      filters: filtersParamSchema,
      ...extra,
    })
    .superRefine((value, ctx) => {
      const range = value as unknown as { from: string; to: string; as_of: string }
      halfOpenSpan(range, ctx, FILTERED_MAX_SPAN_MS, 'filtered lifetime value')
      if (!isUtcQuarterAligned(range.as_of)) {
        ctx.addIssue({
          code: 'custom',
          path: ['as_of'],
          message: 'as_of must be quarter-hour-aligned',
        })
      }
    })
}

/** Built on first use: the filter schema is declared with the filtered family. */
function filteredPurchaseRangeParams() {
  return z
    .strictObject({
      site_id: z.uuid(),
      from: utcInstantSchema,
      to: utcInstantSchema,
      filters: filtersParamSchema,
    })
    .superRefine((value, ctx) =>
      halfOpenSpan(value, ctx, REVENUE_FACT_SCAN_MAX_SPAN_MS, 'events before purchase'),
    )
}

const lifetimeValueOperations: readonly QueryOperation[] = [
  lifetimeValueSummaryOperation,
  ...lifetimeValueAcquisitionOperations(false),
  lifetimeValueTouchTuplesOperation,
  lifetimeValueCohortsOperation,
]

// ---------------------------------------------------------------------------
// Site cards — the whole account's list figures in one read (ADR-0080).
//
// The first operations in this registry that bind `{site_ids:Array(UUID)}`
// instead of `{site_id:UUID}`, and the invariant they widen is worth stating
// precisely, because "every operation binds site_id" was the sentence that made
// a cross-site read impossible:
//
//   every analytics operation binds `{site_id:UUID}` **or**
//   `{site_ids:Array(UUID)}`; the api passes only ids the caller is a member of,
//   so the gateway still never reads a site nobody bound.
//
// The boundary is unchanged — it is still the api that decides which sites a
// request may see, and still impossible here to read a site that was not named.
// What changes is arity, and the reason it changes is that `GET /v1/sites` is
// one screen: the alternative was N × `analytics.overview_day` plus N ×
// `analytics.timeseries_week_utc` per dashboard load, which is the frontend's
// N+1 moved one hop down rather than removed.
//
// Both read the UTC-day rollups only. That is a deliberate departure from
// ADR-0079 D5 ("every window is cut on the site's own zone"), written down in
// ADR-0080 D3: `toStartOfWeek` takes one constant timezone per statement, so a
// single query cannot cut each site's weeks on that site's own clock, and the
// 15m path that could is capped at MAX_SPAN_HOUR_DAYS (400 days) — far short of
// "all time". The card is an unlabelled, axis-less line, so the week boundary's
// zone is not a thing its reader can see; the all-time totals have no zone to be
// wrong about at all.
// ---------------------------------------------------------------------------

/**
 * Ceiling on how many sites one call may name.
 *
 * Not a tuning knob for the api's own cap (`SITES_CARD_MAX_SITES`) but the
 * structural one under it: `maxRows` is derived from it, so a request naming
 * more sites than this would come back capped by row truncation — a silently
 * short answer — rather than refused. Prod's largest account has 4 sites
 * (measured 2026-09-12), so this is headroom, not a limit anyone meets.
 */
const SITES_CARD_MAX_SITE_IDS = 100

/** Sparkline width, in whole ISO weeks — the span bound on the week branch. */
const SITES_CARD_MAX_WEEKS = 40

/** Rows one site can contribute: one per week in the window, plus its total. */
const SITES_CARD_ROWS_PER_SITE = SITES_CARD_MAX_WEEKS + 1

/**
 * `['<uuid>','<uuid>']` — the text form ClickHouse parses an `Array(UUID)`
 * parameter from.
 *
 * Still a bound parameter, not interpolation: this string is the *value* of
 * `param_site_ids`, never part of the statement, and ClickHouse parses it
 * server-side against the declared `Array(UUID)` type. The quoting is safe
 * because every element has already been through `z.uuid()`, which admits hex
 * digits and hyphens and nothing else — there is no element that could carry a
 * quote to close.
 */
function toClickHouseUuidArray(ids: readonly string[]): string {
  return `[${ids.map((id) => `'${id}'`).join(',')}]`
}

/** UTC Monday midnight — the ISO week boundary `toStartOfWeek(x, 1)` produces. */
function isUtcMondayAligned(instant: string): boolean {
  return isUtcDayAligned(instant) && new Date(instant).getUTCDay() === 1
}

const siteCardsParamsSchema = z
  .strictObject({
    site_ids: z
      .array(z.uuid())
      .min(1)
      .max(SITES_CARD_MAX_SITE_IDS)
      // De-duplicated rather than de-duplicating: a repeated id is a caller bug
      // (a membership list built twice), and answering it would return one
      // site's rows twice under a key the api then has to reconcile.
      .refine((ids) => new Set(ids).size === ids.length, {
        message: 'site_ids must not repeat an id',
      }),
    from: utcInstantSchema,
    to: utcInstantSchema,
  })
  .superRefine((value, ctx) => {
    const fromMs = Date.parse(value.from)
    const toMs = Date.parse(value.to)
    if (fromMs >= toMs) {
      ctx.addIssue({ code: 'custom', message: 'range must be half-open with from < to' })
      return
    }
    // Monday-aligned, not merely day-aligned. The week branch groups with
    // `toStartOfWeek(…, 1)`, so an endpoint mid-week would produce a first or
    // last bucket holding a fraction of a week beside six whole ones — a
    // sparkline point that is short for a reason no reader can see. Refusing
    // the range is the only way to keep every plotted point the same width.
    if (!isUtcMondayAligned(value.from) || !isUtcMondayAligned(value.to)) {
      ctx.addIssue({
        code: 'custom',
        message: 'range endpoints must be UTC Monday midnights (ISO week boundaries)',
      })
    }
    if (toMs - fromMs > SITES_CARD_MAX_WEEKS * 7 * MS_PER_DAY) {
      ctx.addIssue({
        code: 'custom',
        message: `range span exceeds this operation's ${SITES_CARD_MAX_WEEKS}-week maximum`,
      })
    }
  })

/**
 * Per-site all-time totals and the trailing weekly series, in one statement.
 *
 * Two branches of a `UNION ALL` with *different* filters, which is the whole
 * point of unioning them rather than deriving one from the other:
 *
 *   * the total branch has **no lower bound** — "all time" read literally, the
 *     same span `analytics.overview_day` covers when the dashboard anchors its
 *     widest interval at `created_at`;
 *   * the week branch is bounded to `[from, to)`, the trailing 40 ISO weeks.
 *
 * And a total is emphatically **not** the sum of the weeks. `visitors` is a
 * `uniqMerge` of the stored states (ADR-0036: filtered to the page-view
 * population, so `visitors <= pageviews` holds on every row), and a person who
 * visited in two different weeks is one visitor in the total and one in each of
 * those two weeks. Summing the weekly numbers would over-count them; the
 * migration suite pins exactly that case against a live ClickHouse.
 *
 * `is_total` rather than a nullable `week`: the branches of a `UNION ALL` have
 * to agree on column types, and a discriminator the api reads is clearer at both
 * ends than widening the week column to `Nullable` so one branch can put a
 * `NULL` in it.
 */
const sitesAllTimeOperation = defineOperation({
  id: 'analytics.sites_all_time',
  summary:
    'All-time pageviews and unique visitors per site, plus the trailing ISO-week series (metrics_1d, UTC).',
  requiresSiteScope: true,
  params: siteCardsParamsSchema.safeExtend({
    histories: z
      .array(z.strictObject({ site_id: z.uuid(), run: z.uuid(), cutover: utcInstantSchema }))
      .max(SITES_CARD_MAX_SITE_IDS)
      .optional(),
  }),
  sql: [
    'SELECT',
    '  t.site_id AS site_id,',
    '  toUInt8(0) AS is_total,',
    "  toDateTime64(toStartOfWeek(t.bucket_start, 1), 3, 'UTC') AS week,",
    "  sumIf(t.events, t.event_type = 'page_view') AS pageviews,",
    "  uniqMergeIf(t.visitors, t.event_type = 'page_view') AS visitors",
    'FROM metrics_1d AS t',
    'WHERE t.site_id IN {site_ids:Array(UUID)}',
    "  AND t.bucket_start >= toDateTime64({from:String}, 3, 'UTC')",
    "  AND t.bucket_start < toDateTime64({to:String}, 3, 'UTC')",
    'GROUP BY t.site_id, week',
    'UNION ALL',
    'SELECT',
    '  t.site_id AS site_id,',
    '  toUInt8(1) AS is_total,',
    // A constant the api never reads, present only so both branches project the
    // same column type. The discriminator is what says this row has no week.
    "  toDateTime64(0, 3, 'UTC') AS week,",
    "  sumIf(t.events, t.event_type = 'page_view') AS pageviews,",
    "  uniqMergeIf(t.visitors, t.event_type = 'page_view') AS visitors",
    'FROM metrics_1d AS t',
    'WHERE t.site_id IN {site_ids:Array(UUID)}',
    "  AND t.bucket_start < toDateTime64({to:String}, 3, 'UTC')",
    'GROUP BY t.site_id',
  ].join('\n'),
  maxRows: SITES_CARD_MAX_SITE_IDS * SITES_CARD_ROWS_PER_SITE,
  // The api caches this one, keyed by the caller's membership set and held for
  // minutes rather than the gateway cache's seconds (ADR-0080 D5). Caching it
  // here as well would put two TTLs on one answer, the shorter of which decides
  // nothing.
  cacheable: false,
  bind: (params) => {
    // Align both arrays with the authorized sites. A missing generation
    // means live data from the epoch and no imported branch for this site.
    const bySite = new Map(params.histories?.map((h) => [h.site_id, h]))
    const ordered = params.site_ids.map((id) => bySite.get(id))
    // Bind constant sets for ClickHouse partition pruning. The per-site
    // predicate still checks the precise millisecond boundary.
    const split = ordered.flatMap((h) => (h && Date.parse(h.cutover) % MS_PER_DAY !== 0 ? [h] : []))
    return {
      site_ids: toClickHouseUuidArray(params.site_ids),
      from: toClickHouseInstant(params.from),
      to: toClickHouseInstant(params.to),
      ...(bySite.size && {
        // Only a non-midnight UTC cutover needs one partial day of 15m states.
        history_split_sites: toClickHouseUuidArray(split.map((h) => h.site_id)),
        history_split_days: toClickHouseStringArray([
          ...new Set(split.map((h) => h.cutover.slice(0, 10))),
        ]),
        history_runs: toClickHouseUuidArray(
          ordered.map((h) => h?.run ?? '00000000-0000-0000-0000-000000000000'),
        ),
        history_cutovers: JSON.stringify(ordered.map((h) => (h ? Date.parse(h.cutover) : 0))),
      }),
    }
  },
})

/**
 * All-time net revenue per site, in each site's own reporting currency.
 *
 * `revenue_1d` is a `ReplacingMergeTree(generation)`, so every read takes the
 * current generation of each bucket with `argMax(…, generation)` before summing
 * — never `FINAL`, and never a bare `sum` over the table, which would add every
 * superseded generation of every recomputed bucket (the D-212 read rule).
 *
 * There is no `currency` column and there must not be one: the worker converts
 * into the site's reporting currency when it writes the rollup (ADR-0033 D2c),
 * so the label belongs to `sites.reporting_currency` and the api attaches it.
 * The api also calls this only for sites that actually have a revenue credential
 * row — a site with no provider connected is not a zero, it is a different
 * answer, and ADR-0080 D4 keeps the two apart above this query.
 */
const sitesAllTimeRevenueOperation = defineOperation({
  id: 'analytics.sites_all_time_revenue',
  summary: 'All-time net revenue per site, in the site reporting currency (revenue_1d).',
  requiresSiteScope: true,
  params: siteCardsParamsSchema,
  sql: [
    'SELECT',
    '  cur.site_id AS site_id,',
    '  sum(cur.net_minor) AS net_minor',
    'FROM (',
    '  SELECT',
    '    rr.site_id AS site_id,',
    '    argMax(rr.net_minor, rr.generation) AS net_minor',
    '  FROM revenue_1d AS rr',
    '  WHERE rr.site_id IN {site_ids:Array(UUID)}',
    "    AND rr.bucket_start < toDateTime64({to:String}, 3, 'UTC')",
    '  GROUP BY rr.site_id, rr.bucket_start',
    ') AS cur',
    'GROUP BY cur.site_id',
  ].join('\n'),
  maxRows: SITES_CARD_MAX_SITE_IDS,
  cacheable: false,
  // `from` is validated and deliberately not bound: this half is all-time only,
  // and `defineOperation` rejects a bound value the statement ignores. Sharing
  // the schema is what keeps one window definition for both halves of the card.
  bind: (params) => ({
    site_ids: toClickHouseUuidArray(params.site_ids),
    to: toClickHouseInstant(params.to),
  }),
})

const siteCardOperations: readonly QueryOperation[] = [
  sitesAllTimeOperation,
  sitesAllTimeRevenueOperation,
]

// ---------------------------------------------------------------------------
// Freshness watermark (docs snapshot 02 §18: analytics responses carry
// freshness). The latest occurred_at bucket a site has rolled up, read from the
// finest rollup, plus a bucket count so "no data" is distinguishable from
// "stale". Cheap: site_id is the ORDER BY prefix, and only bucket_start is read.
// ---------------------------------------------------------------------------

const freshnessOperation = defineOperation({
  id: 'analytics.freshness',
  summary: 'Latest rolled-up occurred_at watermark and bucket count for a site.',
  requiresSiteScope: true,
  params: z.strictObject({ site_id: z.uuid() }),
  sql: [
    'SELECT',
    '  max(bucket_start) AS watermark,',
    '  count() AS buckets',
    'FROM metrics_1m',
    'WHERE site_id = {site_id:UUID}',
  ].join('\n'),
  maxRows: 1,
  cacheable: false,
  bind: (params) => ({ site_id: params.site_id }),
})

// ---------------------------------------------------------------------------
// Health (Milestone 1). Kept: it is the liveness of the gateway → private
// ClickHouse hop with the read-only credential, reads no table, and takes no
// parameters. `analytics.site_range_probe` is retired — the real rollup
// operations above exercise the same contract it stood in for (site-scoped,
// typed half-open range, bound-parameter-only) against actual tables, so the
// echo operation no longer proves anything the registry does not.
// ---------------------------------------------------------------------------

export const clickhouseRoundtripOperation = defineOperation({
  id: 'health.clickhouse_roundtrip',
  summary: 'Round-trips a constant through private ClickHouse using the read-only user.',
  requiresSiteScope: false,
  params: z.strictObject({}),
  sql: 'SELECT 1 AS ok',
  maxRows: 1,
  cacheable: false,
  bind: () => ({}),
})

// ---------------------------------------------------------------------------
// Filtered reads (ADR-0075, D-F1 … D-F5).
//
// The third family that reads `events_raw`, and it earns the exception the way
// the funnel and the recent-visitor family earn theirs, which is the only way it
// may be earned here: a hard site filter, a span capped far below the rollup
// reports', a row cap, and an aggregate that returns a bounded breakdown rather
// than rows of events.
//
// ## Why a filtered read cannot use a rollup at all
//
// Every rollup has already aggregated away the thing a filter selects on.
// `pages_15m` is `(site, bucket, page_path)`; there is no session in it and no
// referrer either. `sources_15m` carries a referrer but has no page. A filtered
// pages report is "the pages viewed by sessions that came from X", and no
// pre-aggregated table has both halves. So a filter is answered from the facts —
// and D-F4 is what keeps that cost off everybody else: these operations are
// ADDITIONAL, the unfiltered ones are untouched, and a dashboard with no chips
// issues byte-identically the same queries it issued before this family existed.
//
// ## The predicate
//
// No SQL reaches the gateway from the api and no dimension name is ever spliced.
// The statement carries a fixed set of SLOTS and a clause is bound into one —
// see "The predicate: bound slots" below, which is also where the event-scoped
// dimensions (`page`, `hostname`, `event`) are explained.
//
// The values arrive as one JSON string per slot and are read back with
// `JSONExtract(…, 'Array(String)')`. A JSON string rather than a ClickHouse
// `Array(String)` parameter because the HTTP reader stringifies every bound
// value, and hand-rolling ClickHouse's array literal escaping for a city called
// `N'Djamena` is a bug waiting to be written. `JSON.stringify` already has that
// rule and both ends already agree on it.
//
// ## The join, and the trap it steps around
//
// `session_facts_versions.session_id` is the sessionizer's own hash of
// (site, earliest event id) — migration 0013 — and it is NOT what `events_raw`
// carries. The raw table's `session_id` is the site-scoped HMAC of the client
// hint, which the fact table stores as `session_hint`. Joining on the
// same-named column returns nothing at all, silently, which is the worst
// possible failure for a filter: an empty report reads as "no traffic from that
// source" rather than as a bug.
//
// So the join is `(er.site_id, er.session_id) IN (SELECT site_id, session_hint …)`.
//
// **`anonymous_id` is deliberately NOT part of the key**, and this is a
// departure worth stating. The fact's `anonymous_id` is the ENTRY event's, and
// the D-102 identity bridge exists precisely because one visit can span two
// anonymous ids — a UTC-midnight rotation, a VPN hop, a mobile carrier's CGNAT.
// Every event after the rotation carries the second id, so a key that included
// the anonymous id would drop the tail of every bridged session from every
// filtered report, on mobile traffic above all. The hint alone is safe as an
// identity: it is minted randomly per browser tab and hashed per site, so two
// visitors cannot carry the same one — the sessionizer's own header says so, and
// it is the reason the bridge requires a shared hint in the first place.
//
// The residual imprecision is the other direction and is stated rather than
// hidden: one hint can outlive one session (a tab left open across a 30-minute
// gap produces two canonical sessions under one hint), so when only one of them
// matches the filter the other's events are counted too. It is bounded by the
// range filter and by the 24-hour session cap, and it is smaller than the error
// that including `anonymous_id` would have caused.
//
// ## The session window
//
// A session that began before `from` can own events inside the range, so the
// subquery scans `[from - session cap, to)` rather than `[from, to)`. The cap is
// ADR-0018's 24 hours, which makes the widening exact rather than generous: a
// session containing an event at `t` cannot have started before `t - 24h`.
//
// ## Events with no session hint
//
// The collector writes `session_id: null` when the client sent none — a
// server-side SDK call, a widget write, any non-tracker producer. Such an event
// belongs to no canonical session, so no session attribute can select it, and it
// is outside every filtered read BY CONSTRUCTION rather than by omission. That
// is the honest reading of D-F1: a filter selects sessions, and an event with no
// session is in none of them. It is stated in the ADR and in the frontend note
// so a filtered total that sits below the unfiltered one is read as the rule it
// is.
//
// ## What is imported is not here
//
// A staged provider day carries no session, so there is nothing on the imported
// side of the cutover for a session-scoped filter to include or exclude. A
// filtered read is live-only by construction, binds no cutover and no run id,
// and the api marks the response's `data_sources` accordingly.
// ---------------------------------------------------------------------------

/**
 * Longest span a filtered read may scan.
 *
 * The funnel's cap, deliberately reused rather than invented: it is the bound
 * this cluster has actually been operated at for a raw, site-scoped, aggregate
 * read, and it is far below the rollup reports' 400-day and 3660-day ceilings,
 * which is what D-F5 asks for. A longer filtered range is refused by name in the
 * api before a query is issued.
 */
const FILTERED_MAX_SPAN_MS = 92 * MS_PER_DAY

/** ADR-0018's session cap: how far before `from` a session could have begun. */
const SESSION_CAP_MS = 24 * MS_PER_HOUR

/** Bounded like the funnel: one row per key, and a hard ceiling on the keys. */
const FILTERED_TOP_N_MAX = 500

// ---------------------------------------------------------------------------
// The predicate: bound slots, not spliced clauses.
//
// A filter set is up to `MAX_FILTER_CLAUSES` clauses over seventeen dimensions
// and four operators, and the statement has to stay a module-load constant. So
// it carries a fixed number of SLOTS, and a clause is bound INTO a slot — its
// dimension, its operator and its values are all values:
//
//     AND ({s1_on:UInt8} = 0 OR <match of slot 1> != {s1_neg:UInt8})
//
// where the matched column is chosen by `multiIf({s1_dim:String} = 'country',
// cur.country, …)`. ClickHouse substitutes a query parameter as a literal
// before it plans, so the `multiIf` folds to the one column the slot names and
// an unused slot folds to `true`: the per-row cost is the clauses a request
// actually sent, not the slots the statement has.
//
// The dimension NAME is therefore data too, compared against literals this
// file wrote. Nothing a caller sends is ever part of the statement text.
//
// ## Matching
//
// `is` is `has(values, x)`: exact, case-sensitive. `contains` is
// `multiSearchAnyCaseInsensitiveUTF8(x, values)`: a substring search, not a
// LIKE, so there is no pattern syntax for a `%` or an `_` in a value to mean
// anything and nothing to escape. A negative operator is the same match
// compared against `{neg} = 1`.
//
// ## Event-scoped clauses
//
// `page`, `hostname` and `event` are not one value per session, so they cannot
// be a comparison on the fact row. They get their own slots, and a slot is a
// set membership rather than a comparison: `eventSlotConjuncts` says how.
// ---------------------------------------------------------------------------

const SESSION_SLOT_COUNT = MAX_FILTER_CLAUSES
const EVENT_SLOT_COUNT = MAX_EVENT_FILTER_CLAUSES

/** `ref \x1f utm_source \x1f utm_medium`, the domain's `sourceTupleKey`. */
function sourceTupleExpr(alias: string): string {
  return (
    `concat(toString(${alias}.referrer_domain), char(31), ` +
    `toString(${alias}.utm_source), char(31), toString(${alias}.utm_medium))`
  )
}

function slotMatch(slot: string, value: string): string {
  const values = `JSONExtract({${slot}_vals:String}, 'Array(String)')`
  return (
    `if({${slot}_sub:UInt8} = 1, ` +
    `multiSearchAnyCaseInsensitiveUTF8(${value}, ${values}), ` +
    `has(${values}, ${value}))`
  )
}

/** One conjunct per session slot, against the fact row aliased `alias`. */
function sessionSlotConjuncts(alias: string, indent: string): string {
  const lines: string[] = []
  for (let k = 1; k <= SESSION_SLOT_COUNT; k += 1) {
    const slot = `s${k}`
    const branches = [
      ...Object.entries(SESSION_FILTER_COLUMNS).map(
        ([dimension, column]) =>
          `{${slot}_dim:String} = '${dimension}', toString(${alias}.${column})`,
      ),
      `{${slot}_dim:String} = '${SOURCE_TUPLE_DIMENSION}', ${sourceTupleExpr(alias)}`,
      "''",
    ]
    lines.push(
      `${indent}AND ({${slot}_on:UInt8} = 0 OR ` +
        `${slotMatch(slot, `multiIf(${branches.join(', ')})`)} != {${slot}_neg:UInt8})`,
    )
  }
  return lines.join('\n')
}

/**
 * The key an event is joined to its session on: `sipHash128` of the hint.
 *
 * A hint is 64 characters, and the joins that resolve ownership hold one entry
 * per (session, hint) in memory for the length of the read, in a hash table an
 * ASOF join cannot spill to disk. Keyed on the string, that table was most of
 * what a filtered read cost. The key is sixteen bytes instead, the way
 * `visitorKeyExpr` and `visitor_first_seen` already key a visitor.
 *
 * Two hints of one site with the same 128-bit hash would be read as one hint.
 * Both sides of every join here are one site's, so that takes a collision
 * among one site's hints in one window: about n² / 2¹²⁹ for n hints, which at
 * a hundred million hints is one in 10²². It is not a case the statements
 * handle, and it is not one that will be observed.
 */
function hintKeyExpr(hint: string): string {
  return `sipHash128(${hint})`
}

/**
 * A canonical session id, hashed the same way and for the same reason: the set
 * of sessions an event clause selects is held in memory three times (the
 * join's right side, the grouping, and the `IN` set itself), and the id is as
 * long as a hint. The same collision argument holds, among one site's
 * sessions.
 */
function sessionKeyExpr(sessionId: string): string {
  return `sipHash128(${sessionId})`
}

/** The slots' bits in the mask a matching event carries: slot K is bit K - 1. */
function eventSlotBits(kind: 'positive' | 'negative'): string {
  const terms: string[] = []
  for (let k = 1; k <= EVENT_SLOT_COUNT; k += 1) {
    const polarity = kind === 'positive' ? `(1 - {e${k}_neg:UInt8})` : `{e${k}_neg:UInt8}`
    terms.push(`{e${k}_on:UInt8} * ${polarity} * ${String(2 ** (k - 1))}`)
  }
  return `toUInt8(${terms.join(' + ')})`
}

/**
 * The event-scoped clauses, as one conjunct against the fact row aliased
 * `alias`.
 *
 * `page`, `hostname` and `event` are facts about something that happened
 * INSIDE a session, so a clause is existential: a session passes a positive
 * one (`is`, `contains`) when it owns a matching event in the window, and a
 * negative one (`is_not`, `not_contains`) when it owns none — "viewed at least
 * once" and "never viewed".
 *
 * ## Whose event it is
 *
 * A hint is not a session. The tracker's heartbeats keep the client hint alive
 * for as long as the page stays visible, while the sessionizer splits on thirty
 * minutes without meaningful activity (and at the session cap): a tab left
 * open and come back to is two canonical sessions under one hint, three if it
 * happens twice. So "which session does this event belong to" is answered by
 * the hint AND the time: of the sessions that carried the event's hint, the
 * one with the latest `session_start` at or before the event. That is an ASOF
 * join, and it is the one definition both halves of a filtered read use: which
 * sessions a clause selects (here), and which events are a selected session's
 * (`ownedEventJoin`). Matched by hint alone, a page viewed on the second visit
 * of a tab selected the first visit too, and "never viewed" excluded both.
 *
 * The upper bound is deliberately the NEXT session's start and not this
 * session's `session_end`: a fact is recomputed on the finalizer's schedule,
 * and an event that arrived since belongs to the session still running, as it
 * always has. For a hint only one session carried, every event under the hint
 * is that session's.
 *
 * It is per SESSION rather than per tab: a session with two tabs carries two
 * hints, and the owner of an event under either is that session. A session
 * with no hint at all owns no event, so it passes a negative clause and fails
 * a positive one.
 *
 * ## One pass for every clause
 *
 * There are `EVENT_SLOT_COUNT` slots and there is one scan. An event is tested
 * against every slot at once and carries the result as a bit mask (slot K is
 * bit K - 1); the events that match no slot are dropped; the rest are resolved
 * to their owners in ONE join; and a session's mask is the OR of its events'.
 * With `positive` the bits of the slots bound to `is` / `contains` and
 * `negative` the bits of those bound to `is_not` / `not_contains`, a session
 * passes when its mask has every positive bit and no negative one.
 *
 * A session that owns no matching event has no row at all and a mask of zero,
 * so what the subquery returns depends on whether any clause is positive:
 *
 *   - some are: the sessions that PASS. A session outside the set fails.
 *   - none is: the sessions that own a matching event, every one of which
 *     fails. A session outside the set passes.
 *
 * `!= toUInt8(positive = 0)` after the `IN` is that switch. With no event
 * clause at all both masks are zero, the scans are constant-false (the gate
 * below) and open neither table, the set is empty, and every session passes.
 *
 * It was one scan and one join PER SLOT, each join's right side every session
 * of the window, and an ASOF join's right side is a hash table that cannot go
 * to disk. Measured on 2.3M events and 550k sessions under the `oa_read`
 * profile (two threads, 600 MB): one page clause on the overview was refused
 * with MEMORY_LIMIT_EXCEEDED, and so was any read with two. Now the cost does
 * not grow with the number of clauses.
 *
 * ## The right side holds only the hints that matter
 *
 * The owners are the latest live version of every session that began in
 * `[ev_from - session cap, ev_to)`, one row per (session, hint) — and only for
 * the hints a matching event was sent under (`any_hit`). That is exact, not an
 * approximation: the join looks an event up among the sessions carrying ITS
 * hint, and every session carrying a kept hint is kept, selected or not. A
 * clause that matches nothing builds an empty table instead of the window's.
 *
 * ## Sorted, not hashed
 *
 * The subquery asks for `join_algorithm = 'full_sorting_merge'`, for itself
 * alone: a `SETTINGS` clause inside a subquery does not reach the statement
 * around it. Both sides here are three narrow columns, so sorting them is
 * cheap, a sort can go to disk where a hash table cannot, and nothing of the
 * join outlives it. A hash table built for an `IN` subquery is held until the
 * statement ends, on top of everything the statement does afterwards: measured
 * on the same data, a clause that matches every event took 590 MiB on the
 * overview hashed (refused) and 390 MiB sorted, and an ordinary page clause
 * 166 MiB against 137 MiB, in the same time.
 *
 * It is deliberately NOT asked for by `ownedEventJoin`, whose left side is
 * `events_raw` with every column the report reads: sorting that is the most
 * expensive thing a filtered read could do (measured: 144 MiB became 515 MiB).
 *
 * The scan reads `[from - session cap, to + session cap)`: a session counted
 * in the range can have begun a day before it and can run a day past it, and
 * the page that qualifies it may be on either side.
 */
function eventSlotConjuncts(alias: string, indent: string): string {
  const matches: string[] = []
  const anyOn: string[] = []
  for (let k = 1; k <= EVENT_SLOT_COUNT; k += 1) {
    const slot = `e${k}`
    const key = `{${slot}_pk:String}`
    const property =
      `(${key} = '' OR (JSONHas(fe.properties, ${key}) AND ` +
      `if(JSONType(fe.properties, ${key}) = 'String', ` +
      `JSONExtractString(fe.properties, ${key}), ` +
      `JSONExtractRaw(fe.properties, ${key})) = {${slot}_pv:String}))`
    anyOn.push(`{${slot}_on:UInt8} = 1`)
    matches.push(
      // The slot's own gate first: a parameter is a literal by the time the
      // statement is planned, so an unused slot folds to 0 and costs nothing
      // per row.
      `${indent}      ${String(2 ** (k - 1))} * toUInt8({${slot}_on:UInt8} = 1 AND multiIf(`,
      `${indent}        {${slot}_dim:String} = 'datacenter', fe.datacenter_source != '' AND (has(JSONExtract({${slot}_vals:String}, 'Array(String)'), 'marked') OR has(JSONExtract({${slot}_vals:String}, 'Array(String)'), fe.datacenter_source)),`,
      `${indent}        {${slot}_dim:String} = 'page', fe.type = 'page_view' AND ${slotMatch(slot, 'fe.page_path')} = 1,`,
      `${indent}        {${slot}_dim:String} = 'hostname', fe.type = 'page_view' AND ${slotMatch(slot, 'lower(domain(fe.page_url))')} = 1,`,
      `${indent}        fe.type IN ('custom_event', 'conversion') AND ${slotMatch(slot, 'fe.name')} = 1 AND ${property}))${k < EVENT_SLOT_COUNT ? ' +' : ''}`,
    )
  }
  // In both scans' own WHERE: with no event clause neither table is opened,
  // which is what keeps a session-attribute filter from paying for a pass it
  // does not need.
  const gate = `(${anyOn.join(' OR ')})`
  const positive = eventSlotBits('positive')
  const negative = eventSlotBits('negative')
  return [
    `${indent}AND (${sessionKeyExpr(`${alias}.session_id`)} IN (`,
    `${indent}  WITH any_hit AS (`,
    `${indent}    SELECT`,
    `${indent}      ${hintKeyExpr('fe.session_id')} AS hint_key,`,
    `${indent}      fe.occurred_at AS occurred_at,`,
    `${indent}      toUInt8(`,
    ...matches,
    `${indent}      ) AS mask`,
    `${indent}    FROM events_raw AS fe`,
    `${indent}    WHERE fe.site_id = {site_id:UUID}`,
    `${indent}      AND ${gate}`,
    `${indent}      AND fe.name != '${DATAFAST_ALIAS_EVENT}'`,
    `${indent}      AND fe.occurred_at >= toDateTime64({ev_from:String}, 3, 'UTC')`,
    `${indent}      AND fe.occurred_at <  toDateTime64({ev_to:String}, 3, 'UTC')`,
    `${indent}      AND fe.session_id != ''`,
    `${indent}      AND mask != 0`,
    `${indent}  )`,
    `${indent}  SELECT ow.session_key`,
    `${indent}  FROM any_hit AS me`,
    `${indent}  ASOF INNER JOIN (`,
    `${indent}    SELECT h.session_key AS session_key, h.session_start AS session_start, h.hint_key AS hint_key`,
    `${indent}    FROM (`,
    `${indent}      SELECT`,
    `${indent}        ${sessionKeyExpr('c.session_id')} AS session_key,`,
    `${indent}        c.session_start AS session_start,`,
    `${indent}        ${hintKeyExpr('arrayJoin(c.session_hints)')} AS hint_key`,
    `${indent}      FROM (`,
    `${indent}        SELECT f.session_id AS session_id, f.session_start AS session_start,`,
    `${indent}          f.session_hints AS session_hints, f.retracted AS retracted`,
    `${indent}        FROM session_facts_versions AS f`,
    `${indent}        WHERE f.site_id = {site_id:UUID}`,
    `${indent}          AND ${gate}`,
    `${indent}          AND f.session_start >= subtractHours(toDateTime64({ev_from:String}, 3, 'UTC'), ${String(SESSION_CAP_MS / MS_PER_HOUR)})`,
    `${indent}          AND f.session_start <  toDateTime64({ev_to:String}, 3, 'UTC')`,
    `${indent}        ORDER BY f.site_id, f.session_id, f.version DESC`,
    `${indent}        LIMIT 1 BY f.site_id, f.session_id`,
    `${indent}      ) AS c`,
    `${indent}      WHERE c.retracted = 0`,
    `${indent}    ) AS h`,
    `${indent}    WHERE h.hint_key IN (SELECT ah.hint_key FROM any_hit AS ah)`,
    `${indent}  ) AS ow ON ow.hint_key = me.hint_key AND ow.session_start <= me.occurred_at`,
    `${indent}  GROUP BY ow.session_key`,
    `${indent}  HAVING ${positive} = 0`,
    `${indent}    OR (bitAnd(groupBitOr(me.mask), ${positive}) = ${positive}`,
    `${indent}      AND bitAnd(groupBitOr(me.mask), ${negative}) = 0)`,
    // This subquery's join only; see "Sorted, not hashed" above.
    `${indent}  SETTINGS join_algorithm = 'full_sorting_merge'`,
    `${indent}) != toUInt8(${positive} = 0))`,
  ].join('\n')
}

// ---------------------------------------------------------------------------
// Visitor type: new, returning, unknown.
//
// The definition is the domain's (`visitor-type.ts`): over `[from, to)` a
// visitor is RETURNING when any stable identity they carried in the window had
// a session before `from`, NEW when they can be recognised and none did, and
// UNKNOWN when their identity rotates daily (a cookieless anonymous id) and
// cannot say.
//
// ## One classification, by visitor
//
// A type belongs to a VISITOR -- `visitor_id`, the resolved identity every
// visitor count here uses -- and never to a session. There is one rule: a
// visitor is returning when any visit in the window carries an identity seen
// before the range. Only live sessions with a pageview in their latest version
// qualify as visits for either classification. The `visitor_type` filter
// reads the set of the window's returning visitors
// (`returningVisitorsSql`), and the split's card computes the same thing in
// its own grouping (`VISITOR_KIND`). So a card row and the list its click
// opens are the same visitors and the same sessions.
//
// It was not always so. The card typed a visitor by the strongest of their
// sessions while the filter typed each session by itself, and an account that
// signed in on a known cookie and again on a new browser was a returning
// visitor with two sessions on the card and one session behind the click.
//
// The classification is made over the whole window and takes no notice of the
// other clauses of a filter set. A visitor does not stop being a returning
// visitor because the session that proves it was in another country.
//
// ## Where "before the range" is read
//
// Not from a range of session facts, which cannot know what came earlier, but
// from `visitor_first_seen` (migration 0035): one row per (identity, session),
// last version wins, tombstones dropped after. An identity was seen before the
// range when one of its current rows starts before `from`.
//
// ## Sets, not joins
//
// Each step asks one bit and is an `IN` over a set of 128-bit hashes:
//
//   1. the identities the window's sessions carry
//   2. of those, the ones with a session before the range
//   3. the visitors of the window's sessions that carry one of (2)
//
// That keeps the fact scan the ordered, streaming `LIMIT 1 BY` it is
// everywhere else, and every set is bounded by the window's visitors, never
// by the site's history.
//
// What it costs, measured rather than hoped (1.2M sessions in a 92-day window,
// a record of 4.2M rows): step 2 names `visitor_first_seen`'s sort key, but
// the key is a hash and hashes are spread evenly, so any window with more
// identities than the table has granules touches all of them. It is a scan of
// three narrow columns of the site's rows, about 0.2 s there, whatever the
// range. The memory is the sets: about 110 bytes a member for (1), because
// that one is also what the key is searched with, and 400 MB for the whole
// statement at 92 days. Which is why these reads have their own admission
// class (`admissionClass`): a few at a time, not as many as the door allows.
//
// ## Either identity
//
// A session carries up to two stable identities, a cookie visitor id and an
// identify() hash, and its visitor is returning when EITHER is in the set:
// the cookie visitor who signs up today was here before, and so was the known
// user on a new browser. A daily anonymous id is never offered to the set at
// all, so it cannot match by accident. The hop is one: through the identities
// a visitor's own sessions carry.
// ---------------------------------------------------------------------------

/** The stable identities of the fact row aliased `alias`, as an array. */
function stableIdentitiesExpr(alias: string): string {
  return (
    `arrayConcat(` +
    `if(startsWith(${alias}.anonymous_id, '${STABLE_VISITOR_PREFIX}'), [${alias}.anonymous_id], emptyArrayString()), ` +
    `if(${alias}.user_id != '', [${alias}.user_id], emptyArrayString()))`
  )
}

/**
 * Who made the session aliased `alias`: a 128-bit hash of `visitor_id`.
 *
 * Hashed on the row it is read from, so the identity itself never travels
 * through the version sort or sits in a set or a grouping.
 */
function visitorKeyExpr(alias: string): string {
  return `sipHash128(${alias}.visitor_id)`
}

/**
 * Where a visitor-type classification looks.
 *
 * - `windowFrom`: a placeholder for the start of the sessions being
 *   classified. The window always ends at `{to:String}`.
 * - `rangeFrom`: a placeholder for the instant "before the range" means. Not
 *   always `windowFrom`: an events read scans sessions from a session cap
 *   before the range it reports, and a visitor whose first session is in that
 *   cap was seen before the range.
 * - `gate`: a `{…:UInt8} = 1` conjunct repeated in every scan, so a statement
 *   that carries the lookup and was not asked for it opens no table.
 */
export interface VisitorTypeWindow {
  readonly windowFrom: string
  readonly rangeFrom: string
  readonly gate?: string
}

/** The window every filtered statement classifies over, bound by `bindFilters`. */
export const FILTERED_VISITOR_TYPE_WINDOW: VisitorTypeWindow = {
  windowFrom: '{session_from:String}',
  rangeFrom: '{vt_from:String}',
  gate: '{vt_on:UInt8} = 1',
}

/** The same window for a statement that reports the type itself, asked or not. */
const UNGATED_FILTERED_WINDOW: VisitorTypeWindow = {
  windowFrom: FILTERED_VISITOR_TYPE_WINDOW.windowFrom,
  rangeFrom: FILTERED_VISITOR_TYPE_WINDOW.rangeFrom,
}

/** The identities the window's sessions carry, hashed: step 1 of the section above. */
function windowIdentitiesSql(window: VisitorTypeWindow): string {
  const gate = window.gate === undefined ? [] : [`AND ${window.gate}`]
  return [
    `SELECT sipHash128(arrayJoin(${stableIdentitiesExpr('fsw')}))`,
    'FROM session_facts_versions AS fsw',
    'WHERE fsw.site_id = {site_id:UUID}',
    ...gate.map((line) => `  ${line}`),
    `  AND fsw.session_start >= toDateTime64(${window.windowFrom}, 3, 'UTC')`,
    "  AND fsw.session_start <  toDateTime64({to:String}, 3, 'UTC')",
  ].join('\n')
}

/**
 * The identities seen before the range, among those the window's sessions
 * carry: steps 1 and 2 of the section above.
 *
 * The window scan takes every stored version of a window session, superseded
 * and retracted ones included. That only offers the lookup more identities to
 * find nothing for; which sessions count is decided by the caller.
 *
 * ## Two branches, one answer
 *
 * The read contract of migration 0035 is 0013's: the latest row of each
 * (identity, session) first, `retracted` and the start tested after. Done
 * literally that is a version sort over every session the window's visitors
 * ever had, and its `LIMIT 1 BY` remembers every pair it passes -- on 1.2M
 * sessions of a 92-day window it was most of the statement.
 *
 * It is only needed where a retraction exists. Rows of one (identity,
 * session) pair differ in nothing but version and `retracted`: the start is a
 * function of the session id. So for an identity with NO retracted row at
 * all, every row is live at its latest version, and "has a live row before
 * the range" is a plain filter with no sort and nothing remembered. So:
 *
 *   - identities with no retracted row take the filter
 *   - identities with one (`fsz`: a tombstone, or a session that changed
 *     owner) take the contract literally. They are few: a retraction is
 *     written when a session id dies, not when a session is updated
 *
 * `tests/migration/visitor-first-seen.test.ts` reads both ways and compares.
 */
function seenBeforeRangeSql(window: VisitorTypeWindow): string {
  const gate = window.gate === undefined ? [] : [`AND ${window.gate}`]
  const inWindow = ['AND IDENTITY IN (', indentSql(windowIdentitiesSql(window), '  '), ')']
  // The site's identities that have a retracted row somewhere. Neither this
  // nor the second branch is cut to the window, on a measurement: the set of
  // a window's identities is the most expensive thing this lookup builds
  // (about 110 bytes a member, because it is also what the sort key is
  // searched with), building it twice was a quarter of the statement's
  // memory, and this reads one byte-wide column and keeps the few rows that
  // match. An identity outside the window that the second branch then
  // returns is in nobody's session, so it changes no answer.
  const retracted = [
    'SELECT fsz.identity_hash',
    'FROM visitor_first_seen AS fsz',
    'WHERE fsz.site_id = {site_id:UUID}',
    ...gate.map((line) => `  ${line}`),
    '  AND fsz.retracted = 1',
  ]
  return [
    'SELECT fsx.identity_hash AS identity_hash',
    'FROM visitor_first_seen AS fsx',
    'WHERE fsx.site_id = {site_id:UUID}',
    ...gate.map((line) => `  ${line}`),
    ...inWindow.map((line) => `  ${line.replace('IDENTITY', 'fsx.identity_hash')}`),
    '  AND fsx.retracted = 0',
    `  AND fsx.session_start < toDateTime64(${window.rangeFrom}, 3, 'UTC')`,
    '  AND fsx.identity_hash NOT IN (',
    ...retracted.map((line) => `    ${line}`),
    '  )',
    'UNION ALL',
    'SELECT fsc.identity_hash AS identity_hash',
    'FROM (',
    '  SELECT',
    '    fsy.identity_hash AS identity_hash,',
    '    fsy.session_start AS session_start,',
    '    fsy.retracted AS retracted',
    '  FROM visitor_first_seen AS fsy',
    '  WHERE fsy.site_id = {site_id:UUID}',
    ...gate.map((line) => `    ${line}`),
    '    AND fsy.identity_hash IN (',
    ...retracted.map((line) => `      ${line}`),
    '    )',
    '  ORDER BY fsy.site_id, fsy.identity_hash, fsy.session_id, fsy.version DESC',
    '  LIMIT 1 BY fsy.site_id, fsy.identity_hash, fsy.session_id',
    ') AS fsc',
    'WHERE fsc.retracted = 0',
    `  AND fsc.session_start < toDateTime64(${window.rangeFrom}, 3, 'UTC')`,
  ].join('\n')
}

/**
 * Whether the fact row aliased `alias` carries an identity seen before the
 * range: 1 or 0. What ONE session says about its visitor, and the only place
 * that is spelled. A visitor is returning when any visit of theirs in
 * the window says 1 (`returningVisitorsSql`, and the split's own grouping).
 */
function sessionSeenBeforeExpr(alias: string, window: VisitorTypeWindow, indent: string): string {
  return [
    `${indent}toUInt8(arrayExists(identity -> sipHash128(identity) IN (`,
    indentSql(seenBeforeRangeSql(window), `${indent}  `),
    `${indent}), ${stableIdentitiesExpr(alias)}))`,
  ].join('\n')
}

/** Whether the fact row's visitor can be recognised from one day to the next: 1 or 0. */
function recognisedExpr(alias: string): string {
  return `toUInt8(${alias}.user_id != '' OR startsWith(${alias}.anonymous_id, '${STABLE_VISITOR_PREFIX}'))`
}

/**
 * THE classification: the window's returning visitors, as a set of visitor
 * keys (`visitorKeyExpr`). Step 3 of the section above.
 *
 * A visitor is in it when a visit of theirs in the window
 * carries an identity seen before the range. Every other visitor of the
 * window is new or unknown, and which of the two is a property of the visitor
 * id itself (`visitorTypeExpr`).
 *
 * Deliberately blind to every filter but the window: see the section above.
 */
function returningVisitorsSql(window: VisitorTypeWindow): string {
  const gate = window.gate === undefined ? [] : [`AND ${window.gate}`]
  return [
    'SELECT fsv.visitor',
    'FROM (',
    '  SELECT',
    `    ${visitorKeyExpr('fsr')} AS visitor,`,
    `${sessionSeenBeforeExpr('fsr', window, '    ')} AS seen_before,`,
    '    fsr.pageviews AS pageviews,',
    '    fsr.retracted AS retracted',
    '  FROM session_facts_versions AS fsr',
    '  WHERE fsr.site_id = {site_id:UUID}',
    ...gate.map((line) => `    ${line}`),
    `    AND fsr.session_start >= toDateTime64(${window.windowFrom}, 3, 'UTC')`,
    "    AND fsr.session_start <  toDateTime64({to:String}, 3, 'UTC')",
    '  ORDER BY fsr.site_id, fsr.session_id, fsr.version DESC',
    '  LIMIT 1 BY fsr.site_id, fsr.session_id',
    ') AS fsv',
    'WHERE fsv.retracted = 0',
    '  AND fsv.pageviews > 0',
    '  AND fsv.seen_before = 1',
  ].join('\n')
}

/**
 * The visitor type of the fact row aliased `alias`: one of `VISITOR_TYPES`.
 *
 * The type of the row's VISITOR, read from the one classification. A visitor
 * outside the returning set is new when they can be recognised and unknown
 * when they cannot, and that is the same for every session of a visitor id:
 * an identified visitor's id is their user hash, and an anonymous visitor's id
 * is the anonymous id, cookie or daily, of every session they have.
 *
 * Evaluated on the row it is read from, like a filter slot's verdict, so it
 * rides the `LIMIT 1 BY` and the latest version's answer is the one that
 * survives.
 */
export function visitorTypeExpr(alias: string, window: VisitorTypeWindow, indent: string): string {
  return [
    `${indent}multiIf(`,
    `${indent}  ${visitorKeyExpr(alias)} IN (`,
    indentSql(returningVisitorsSql(window), `${indent}    `),
    `${indent}  ), 'returning',`,
    `${indent}  ${recognisedExpr(alias)} = 1, 'new',`,
    `${indent}  'unknown')`,
  ].join('\n')
}

/**
 * The `visitor_type` filter's own slot: one conjunct for a session selection.
 *
 * Not one of the session slots, because it is not a column: its value is the
 * expression above. And one slot is enough however the clauses were written —
 * a type is one of three names, so `is` and `is_not` clauses reduce to one
 * allowed list (`visitorTypeSelection`) before they are bound. The window's
 * gate sits inside every scan of the lookup, so a filter set that does not
 * name the dimension opens neither `visitor_first_seen` nor a second pass over
 * the facts.
 *
 * ## Using it from another selection
 *
 * Any statement that selects sessions from `session_facts_versions` with the
 * filter slots can take this one too. `bindFilters` already binds what it
 * reads -- `{vt_on}`, `{vt_vals}` and `{vt_from}`, the last being the start of
 * the range -- for every caller, whether or not the set names a visitor type.
 * A selection needs two things:
 *
 *   1. this conjunct beside `sessionSlotConjuncts` and `eventSlotConjuncts`,
 *      on the same fact alias -- or `sessionFilterConjuncts`, which is the
 *      three together and is what `filteredSessionsSql` uses, so a selection
 *      built on it can never miss a slot added later
 *   2. a `window` saying which sessions are classified: `windowFrom` is the
 *      placeholder the selection's own session scan starts at. The default is
 *      `{session_from:String}`. A selection that scans from somewhere else --
 *      a revenue read's payment visits open at its own reach, a month before
 *      the range -- passes that placeholder, with
 *      `FILTERED_VISITOR_TYPE_WINDOW`'s `rangeFrom` and `gate` unchanged:
 *
 *        sessionFilterConjuncts('sfv', '      ', {
 *          ...FILTERED_VISITOR_TYPE_WINDOW,
 *          windowFrom: '{rv_from:String}',
 *        })
 *
 *      A selection whose sessions have no lower bound at all (a payment's
 *      last touch, which may be a year old) must also say what a session
 *      before the window is: `revenueVisitorTypeConjunct` is that case.
 *
 * The meaning carries over unchanged: the visitor of a selected session is
 * returning when an identity they carried in that window had a session before
 * the range's `from`. A selection that leaves the slot out does not fail; it
 * silently ignores `visitor_type`, which is the bug this paragraph exists to
 * prevent. `tests/unit/query-gateway-visitor-types.test.ts` walks every
 * operation taking `filters` and fails on one whose statement lacks the slot.
 */
export function visitorTypeSlotConjunct(
  alias: string,
  indent: string,
  window: VisitorTypeWindow = FILTERED_VISITOR_TYPE_WINDOW,
): string {
  return [
    `${indent}AND ({vt_on:UInt8} = 0 OR has(JSONExtract({vt_vals:String}, 'Array(String)'),`,
    visitorTypeExpr(alias, window, `${indent}  `),
    `${indent}))`,
  ].join('\n')
}

/**
 * Every filter slot of a session selection: the session clauses, the visitor
 * type, and the event-scoped clauses, as conjuncts on the fact row `alias`.
 *
 * The one thing to call from a statement that builds its own selection. See
 * `visitorTypeSlotConjunct` for `window`.
 */
export function sessionFilterConjuncts(
  alias: string,
  indent: string,
  window: VisitorTypeWindow = FILTERED_VISITOR_TYPE_WINDOW,
): string {
  return [
    sessionSlotConjuncts(alias, indent),
    visitorTypeSlotConjunct(alias, indent, window),
    eventSlotConjuncts(alias, indent),
  ].join('\n')
}

/** The session measures a read that counts SESSIONS takes from the fact row. */
const SESSION_MEASURE_COLUMNS: readonly string[] = [
  'session_start',
  'engaged',
  'pageviews',
  'session_duration_ms',
  'active_duration_ms',
  'entry_page_path',
  'exit_page_path',
]

function indentSql(sql: string, indent: string): string {
  return sql
    .split('\n')
    .map((line) => `${indent}${line}`)
    .join('\n')
}

/**
 * The sessions a filter set selects, one row per canonical session.
 *
 * The latest version per `(site_id, session_id)` is taken FIRST and
 * `retracted = 0` only afterwards, which is migration 0013's read contract and
 * not a style choice: filtering `retracted = 0` before the version selection
 * discards the tombstone and resurrects the stale version underneath it, so a
 * retracted session would be counted — the exact bug the tombstone exists to
 * prevent.
 *
 * ## `LIMIT 1 BY`, not `argMax`
 *
 * 0013 names two spellings of that selection and calls them equivalent:
 * `argMax(col, version) GROUP BY site_id, session_id`, and
 * `ORDER BY site_id, session_id, version DESC LIMIT 1 BY site_id, session_id`.
 * This family uses the second, because the two are not equivalent in cost. The
 * fact table is already sorted by `(site_id, session_id)`, so the ordered form
 * streams it and holds almost nothing, while the grouped form builds a hash
 * table with an aggregate state per session for the length of the query.
 * Measured on 800,000 sessions over 90 days, selecting the hints of one
 * country: 425 MB and 570 ms grouped, 47 MB and 96 ms ordered. On a small
 * self-hosted box the first is the difference between an answer and an
 * out-of-memory refusal, and it was the whole memory cost of a filtered read.
 *
 * It is not `FINAL`, which 0013 forbids: the version is chosen by this
 * statement's own ORDER BY, whether or not any merge has run.
 *
 * ## The verdict is computed before the selection
 *
 * Every slot, session and event alike, is evaluated on every stored version
 * (`pass`) and the latest version's verdict survives the `LIMIT 1 BY`. That is
 * the same rule — the current version's values and hints decide — and it means
 * the thirteen filterable columns never travel past the row they were read
 * from.
 *
 * Every filtered read is built on this one fragment, so there is one place the
 * rule lives. A read that counts EVENTS takes only the hints (`measures`
 * false), and a read that counts SESSIONS takes the measures as well.
 */
function filteredSessionsSql(
  measures: boolean,
  columns: readonly string[] = [],
  options: {
    /**
     * Also yield, for the split: who made each session (`visitor`,
     * `visitorKeyExpr`), whether it carries an identity seen before the range
     * (`seen_before`) and whether its visitor can be recognised at all
     * (`recognised`).
     */
    visitorType?: boolean
    /**
     * Yield every live session of the window with its verdict as `selected`
     * (0 or 1), instead of only the selected ones. The split needs the
     * sessions a filter left out too, to say whether a visitor's first visit
     * is among the ones it kept.
     */
    keepUnselected?: boolean
  } = {},
): string {
  const extra = [...(measures ? SESSION_MEASURE_COLUMNS : []), ...columns]
  const visitorType =
    options.visitorType === true
      ? [
          `    ${visitorKeyExpr('sfv')} AS visitor,`,
          // Ungated: the split reports the type whether or not the filter set
          // names one.
          `${sessionSeenBeforeExpr('sfv', UNGATED_FILTERED_WINDOW, '    ')} AS seen_before,`,
          `    ${recognisedExpr('sfv')} AS recognised,`,
        ]
      : []
  return [
    'SELECT',
    '  cur.site_id AS site_id,',
    '  cur.session_id AS session_id,',
    ...extra.map((column) => `  cur.${column} AS ${column},`),
    ...(options.visitorType === true
      ? [
          '  cur.visitor AS visitor,',
          '  cur.seen_before AS seen_before,',
          '  cur.recognised AS recognised,',
        ]
      : []),
    ...(options.keepUnselected === true ? ['  cur.pass AS selected,'] : []),
    '  cur.session_hints AS session_hints',
    'FROM (',
    '  SELECT',
    '    sfv.site_id AS site_id,',
    '    sfv.session_id AS session_id,',
    // **Every** hint the session carried, not just its entry's (migration
    // 0023). The sessionizer partitions by resolved identity rather than by
    // hint, so two tabs of one anonymous visitor are one session with two
    // hints — and on a production fortnight the entry hint alone found 82% of
    // the page views while 99% of them had a session under the same
    // anonymous id.
    '    sfv.session_hints AS session_hints,',
    ...extra.map((column) => `    sfv.${column} AS ${column},`),
    ...visitorType,
    '    toUInt8(',
    '      1 = 1',
    sessionFilterConjuncts('sfv', '      '),
    '    ) AS pass,',
    '    sfv.retracted AS retracted',
    '  FROM session_facts_versions AS sfv',
    '  WHERE sfv.site_id = {site_id:UUID}',
    "    AND sfv.session_start >= toDateTime64({session_from:String}, 3, 'UTC')",
    "    AND sfv.session_start <  toDateTime64({to:String}, 3, 'UTC')",
    '  ORDER BY sfv.site_id, sfv.session_id, sfv.version DESC',
    '  LIMIT 1 BY sfv.site_id, sfv.session_id',
    ') AS cur',
    'WHERE cur.retracted = 0',
    // Event ownership still needs event-only sessions, including server goals.
    ...(measures ? ['  AND cur.pageviews > 0'] : []),
    ...(options.keepUnselected === true ? [] : ['  AND cur.pass = 1']),
  ].join('\n')
}

/** The selected sessions with their measures, for the reads that count sessions. */
const FILTERED_SESSIONS = filteredSessionsSql(true)

/**
 * Whose event is it: the join that puts, beside every row of `events_raw AS
 * er`, the canonical session that owns it and whether the filter set selected
 * that session (`own.selected`).
 *
 * `session_facts_versions.session_id` is the sessionizer's own hash of
 * (site, earliest event id) and is NOT what `events_raw` carries: the raw
 * table's `session_id` is the site-scoped HMAC of the client hint. So an event
 * is tied to a session through the hints the session carried, and, because one
 * hint can sit under several canonical sessions (`eventSlotConjuncts` says how),
 * through the time as well: the owner is the session carrying the event's hint
 * with the latest `session_start` at or before the event. A plain
 * `(site, hint) IN (the selected sessions' hints)` counted, for a selected
 * session, the events of every other session that shared its hint.
 *
 * The right side is therefore every live session of the window with its
 * verdict, not only the selected ones: the owner has to be found before it can
 * be asked whether it was selected, or an unselected session's events would
 * fall to the selected one before it. One evaluation of the selection, as
 * before.
 *
 * ## What the right side holds
 *
 * An ASOF join's right side is a hash table in memory that cannot spill, so
 * what goes into it is the cost of every filtered read. Three things keep it
 * small, and none of them changes an answer:
 *
 *   - the key is `hintKeyExpr`, sixteen bytes instead of the 64-character
 *     hint;
 *   - the site is not part of the key: both sides are already one site's by
 *     their own WHERE;
 *   - a hint that no SELECTED session carried is dropped (`any_selected`).
 *     Whoever owns an event under such a hint was not selected, so the event
 *     is out either way. A hint a selected session shares with unselected ones
 *     keeps all of them: the owner is still found among every session that
 *     carried it. So a narrow filter builds a table of what it selected and
 *     not of the window.
 *
 * `ASOF INNER`: an event whose hint no session carries has no owner and is in
 * no session, which is the honest answer rather than an omission — a
 * server-side write with no hint, or a visit the finalizer has not written yet.
 * `ASOF LEFT` (`inner` false) keeps those rows with `own.selected = 0`, for a
 * statement that classifies every event rather than selecting some; an event
 * whose hint was dropped is one of those rows, with the same 0 its unselected
 * owner would have given it.
 *
 * Goes directly after `FROM events_raw AS er` (and after an `ARRAY JOIN` on
 * it); the caller adds `own.selected = 1` to its WHERE.
 */
function ownedEventJoin(indent: string, inner = true): string {
  return [
    `${indent}ASOF ${inner ? 'INNER' : 'LEFT'} JOIN (`,
    `${indent}  SELECT`,
    `${indent}    contested.hint_key AS hint_key,`,
    `${indent}    contested.session_start AS session_start,`,
    `${indent}    contested.selected AS selected`,
    `${indent}  FROM (`,
    `${indent}    SELECT`,
    `${indent}      carried.hint_key AS hint_key,`,
    `${indent}      carried.session_start AS session_start,`,
    `${indent}      carried.selected AS selected,`,
    `${indent}      max(carried.selected) OVER (PARTITION BY carried.hint_key) AS any_selected`,
    `${indent}    FROM (`,
    `${indent}      SELECT`,
    `${indent}        sel.session_start AS session_start,`,
    `${indent}        sel.selected AS selected,`,
    `${indent}        ${hintKeyExpr("arrayJoin(arrayFilter(hint -> hint != '', sel.session_hints))")} AS hint_key`,
    `${indent}      FROM (`,
    indentSql(
      filteredSessionsSql(false, ['session_start'], { keepUnselected: true }),
      `${indent}        `,
    ),
    `${indent}      ) AS sel`,
    `${indent}    ) AS carried`,
    `${indent}  ) AS contested`,
    `${indent}  WHERE contested.any_selected = 1`,
    `${indent}) AS own`,
    `${indent}  ON own.hint_key = ${hintKeyExpr('er.session_id')}`,
    `${indent}  AND own.session_start <= er.occurred_at`,
  ].join('\n')
}

/** The events-side FROM and WHERE every filtered read shares. */
function filteredEventFilter(population: 'all' | 'page_views' | 'named'): string {
  return [
    'FROM events_raw AS er',
    ownedEventJoin(''),
    'WHERE er.site_id = {site_id:UUID}',
    "  AND er.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
    "  AND er.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
    // Every breakdown here mirrors its rollup's own population exactly
    // (migrations 0007-0010 read `WHERE type = 'page_view'`, 0011 reads
    // `WHERE name != ''`), so a filtered row and an unfiltered row of the same
    // report are the same measure.
    ...(population === 'page_views' ? ["  AND er.type = 'page_view'"] : []),
    ...(population === 'named' ? [`  AND er.name NOT IN ('', '${DATAFAST_ALIAS_EVENT}')`] : []),
    "  AND er.session_id != ''",
    '  AND own.selected = 1',
  ].join('\n')
}

/**
 * The unique-visitor expression, spelled exactly as every rollup spells it.
 *
 * `uniqState(if(user_id != '', user_id, anonymous_id))` is what migrations
 * 0006-0010 store, so this is the same population counted the same way — the
 * point being that switching a filter on must not also switch the definition of
 * a visitor.
 */
const FILTERED_VISITOR_EXPR = "if(er.user_id != '', er.user_id, er.anonymous_id)"

/**
 * A filter set as the gateway takes it: already parsed, normalized and — for a
 * channel clause — resolved to source tuples by the api.
 *
 * The schema repeats the domain's caps rather than trusting the api to have
 * applied them, because this is the last place a clause is looked at before it
 * is bound.
 */
const filtersParamSchema = z
  .array(
    z.strictObject({
      dimension: z.enum(RESOLVED_FILTER_DIMENSIONS as [string, ...string[]]),
      operator: z.enum(FILTER_OPERATORS),
      values: z.array(z.string()).max(MAX_SOURCE_TUPLES),
      where: z
        .strictObject({
          key: propertyKeySchema,
          value: z.string().max(MAX_FILTER_PROPERTY_VALUE_LENGTH),
        })
        .optional(),
    }),
  )
  // D-F4, asserted structurally: an EMPTY filter set may not reach this
  // family at all. The unfiltered read is a different, cheaper operation on
  // a rollup, and a caller that sent no chips must never be routed here —
  // so the operation refuses rather than trusting the router.
  .min(1, 'a filtered operation requires at least one filter; use the rollup read')
  .max(MAX_FILTER_CLAUSES)
  .superRefine((filters, ctx) => {
    let eventClauses = 0
    filters.forEach((filter, index) => {
      const event = isEventFilterDimension(filter.dimension)
      if (event) eventClauses += 1
      if (filter.where !== undefined && filter.dimension !== 'event') {
        ctx.addIssue({ code: 'custom', path: [index, 'where'], message: 'only event takes where' })
      }
      // Selection is output: a clause may not compare against a property no
      // read returns (`linkingHintPredicateRefusal`). The api refuses these by
      // name; repeated here because this is where the clause meets the rows.
      if (filter.where !== undefined) {
        const refusal = linkingHintPredicateRefusal(filter.where.key, filter.where.value)
        if (refusal !== null) {
          ctx.addIssue({ code: 'custom', path: [index, 'where'], message: refusal })
        }
      }
      if (filter.dimension === SOURCE_TUPLE_DIMENSION) {
        // The one clause that may be empty: a channel no session of the range
        // belongs to. `is` over nothing selects nothing, `is_not` everything.
        if (isSubstringOperator(filter.operator)) {
          ctx.addIssue({
            code: 'custom',
            path: [index, 'operator'],
            message: 'source_tuple takes is and is_not only',
          })
        }
        return
      }
      if (filter.values.length === 0 || filter.values.length > MAX_FILTER_VALUES) {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'values'],
          message: `a filter takes between 1 and ${MAX_FILTER_VALUES} values`,
        })
      }
      if (
        filter.dimension === 'datacenter' &&
        (isSubstringOperator(filter.operator) ||
          filter.values.some(
            (value) => value !== 'marked' && !DATACENTER_SOURCES.some((source) => source === value),
          ))
      ) {
        ctx.addIssue({
          code: 'custom',
          path: [index],
          message: 'datacenter takes is or is_not with marked or a known source',
        })
      }
      if (filter.dimension === 'visitor_type') {
        if (isSubstringOperator(filter.operator)) {
          ctx.addIssue({
            code: 'custom',
            path: [index, 'operator'],
            message: 'visitor_type takes is and is_not only',
          })
        }
        if (!filter.values.every(isVisitorType)) {
          ctx.addIssue({
            code: 'custom',
            path: [index, 'values'],
            message: `visitor_type is one of ${VISITOR_TYPES.join(', ')}`,
          })
        }
      }
      if (filter.values.some((value) => value.length > MAX_FILTER_VALUE_LENGTH)) {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'values'],
          message: `a filter value is at most ${MAX_FILTER_VALUE_LENGTH} characters`,
        })
      }
      if (filter.values.includes('') && (event || isSubstringOperator(filter.operator))) {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'values'],
          message: 'an empty value is only an exact match on a session attribute',
        })
      }
    })
    if (eventClauses > MAX_EVENT_FILTER_CLAUSES) {
      ctx.addIssue({
        code: 'custom',
        message: `at most ${MAX_EVENT_FILTER_CLAUSES} event-scoped filters`,
      })
    }
  })

type BoundFilter = z.infer<typeof filtersParamSchema>[number]

/** The parameters every filtered operation takes, beyond its own extras. */
function filteredParamsSchema(options: {
  maxRangeMs: number
  alignment: RangeAlignment
  withTimezone: boolean
  withLimit: boolean
}) {
  const shape: Record<string, z.ZodTypeAny> = {
    site_id: z.uuid(),
    from: utcInstantSchema,
    to: utcInstantSchema,
    filters: filtersParamSchema,
  }
  if (options.withTimezone) shape['timezone'] = timezoneSchema
  if (options.withLimit) {
    shape['limit'] = z.number().int().min(1).max(FILTERED_TOP_N_MAX).default(TOP_N_DEFAULT)
  }

  return z
    .strictObject(shape)
    .superRefine((value: Record<string, unknown>, ctx: z.RefinementCtx) => {
      const from = value['from'] as string
      const to = value['to'] as string
      const fromMs = Date.parse(from)
      const toMs = Date.parse(to)

      if (fromMs >= toMs) {
        ctx.addIssue({ code: 'custom', message: 'range must be half-open with from < to' })
        return
      }
      if (toMs - fromMs > options.maxRangeMs) {
        ctx.addIssue({
          code: 'custom',
          message: `filtered range span exceeds this operation's ${options.maxRangeMs}ms maximum`,
        })
      }
      if (!isAligned(options.alignment, from) || !isAligned(options.alignment, to)) {
        ctx.addIssue({
          code: 'custom',
          message: `range endpoints must align to a UTC ${ALIGNMENT_LABEL[options.alignment]} boundary`,
        })
      }
    })
}

function rangeOf(params: Record<string, unknown>): { from: string; to: string } {
  return { from: params['from'] as string, to: params['to'] as string }
}

function shiftInstant(instant: string, deltaMs: number): string {
  return toClickHouseInstant(new Date(Date.parse(instant) + deltaMs).toISOString())
}

/**
 * Binds a filter set into the statement's slots, with the session window.
 *
 * `population` is what the read counts. A read that counts EVENTS in
 * `[from, to)` needs every session that could own one of them, so its session
 * window opens a session cap before `from` — ADR-0018's 24 hours, which makes
 * the widening exact rather than generous. A read that counts SESSIONS counts
 * the ones that began in `[from, to)`, as the unfiltered session reads do.
 *
 * Every slot is bound on every call, used or not: the definition checker
 * rejects an unbound placeholder and a bound-but-unused parameter with equal
 * loudness, and a statement whose shape depended on the request would not be a
 * module-load constant.
 */
function bindFilters(
  filters: readonly BoundFilter[],
  range: { from: string; to: string },
  population: 'events' | 'sessions',
): Record<string, QueryParameterValue> {
  const sessionFrom =
    population === 'events'
      ? shiftInstant(range.from, -SESSION_CAP_MS)
      : toClickHouseInstant(range.from)
  const session = filters.filter(
    (filter) => !isEventFilterDimension(filter.dimension) && filter.dimension !== 'visitor_type',
  )
  const event = filters.filter((filter) => isEventFilterDimension(filter.dimension))
  const visitorTypes = visitorTypeSelection(filters)

  const bound: Record<string, QueryParameterValue> = {
    session_from: sessionFrom,
    ev_from: sessionFrom,
    ev_to: shiftInstant(range.to, SESSION_CAP_MS),
    // The visitor-type slot. A type is relative to the RANGE, never to the
    // session window: an events read scans sessions from a session cap before
    // `from`, and a visitor whose first session is in that cap was seen before
    // the range.
    vt_on: visitorTypes === null ? 0 : 1,
    vt_vals: JSON.stringify(visitorTypes ?? []),
    vt_from: toClickHouseInstant(range.from),
  }
  for (let k = 1; k <= SESSION_SLOT_COUNT; k += 1) {
    const filter = session[k - 1]
    bound[`s${k}_on`] = filter === undefined ? 0 : 1
    bound[`s${k}_dim`] = filter?.dimension ?? ''
    bound[`s${k}_sub`] = filter !== undefined && isSubstringOperator(filter.operator) ? 1 : 0
    bound[`s${k}_neg`] = filter !== undefined && isNegativeOperator(filter.operator) ? 1 : 0
    bound[`s${k}_vals`] = JSON.stringify(filter?.values ?? [])
  }
  for (let k = 1; k <= EVENT_SLOT_COUNT; k += 1) {
    const filter = event[k - 1]
    bound[`e${k}_on`] = filter === undefined ? 0 : 1
    bound[`e${k}_dim`] = filter?.dimension ?? ''
    bound[`e${k}_sub`] = filter !== undefined && isSubstringOperator(filter.operator) ? 1 : 0
    bound[`e${k}_neg`] = filter !== undefined && isNegativeOperator(filter.operator) ? 1 : 0
    bound[`e${k}_vals`] = JSON.stringify(filter?.values ?? [])
    bound[`e${k}_pk`] = filter?.where?.key ?? ''
    bound[`e${k}_pv`] = filter?.where?.value ?? ''
  }
  return bound
}

function defineFilteredReport(definition: {
  id: string
  source: RollupResolution
  alignment: RangeAlignment
  /** `expression AS name`, in the unfiltered report's own column names. */
  dimensions: readonly { expr: string; name: string }[]
  measures: readonly string[]
  population: 'page_views' | 'named'
  orderBy: string
  summary: string
}): QueryOperation {
  const selectList = [
    ...definition.dimensions.map((column) => `${column.expr} AS ${column.name}`),
    ...definition.measures,
  ]
  const sql = [
    'SELECT',
    selectList.map((column) => `  ${column}`).join(',\n'),
    filteredEventFilter(definition.population),
    `GROUP BY ${definition.dimensions.map((column) => column.name).join(', ')}`,
    `ORDER BY ${definition.orderBy} DESC`,
    'LIMIT {limit:UInt32}',
  ].join('\n')

  return defineOperation({
    id: definition.id,
    summary: definition.summary,
    requiresSiteScope: true,
    allowRawEvents: true,
    params: filteredParamsSchema({
      maxRangeMs: Math.min(maxRangeFor[definition.source], FILTERED_MAX_SPAN_MS),
      alignment: definition.alignment,
      withTimezone: false,
      withLimit: true,
    }),
    sql,
    maxRows: FILTERED_TOP_N_MAX,
    bind: (params: Record<string, unknown>) => ({
      site_id: params['site_id'] as string,
      from: toClickHouseInstant(params['from'] as string),
      to: toClickHouseInstant(params['to'] as string),
      limit: params['limit'] as number,
      ...bindFilters(params['filters'] as readonly BoundFilter[], rangeOf(params), 'events'),
    }),
  })
}

const VIEWS_AND_VISITORS: readonly string[] = [
  'count() AS views',
  `uniqExact(${FILTERED_VISITOR_EXPR}) AS visitors`,
]

function rawColumns(columns: readonly string[]): readonly { expr: string; name: string }[] {
  return columns.map((column) => ({ expr: `er.${column}`, name: column }))
}

const FILTERED_REPORT_SHAPES: readonly {
  slug: string
  dimensions: readonly { expr: string; name: string }[]
  measures: readonly string[]
  population: 'page_views' | 'named'
  orderBy: string
  summary: string
}[] = [
  {
    slug: 'pages',
    dimensions: rawColumns(['page_path']),
    measures: VIEWS_AND_VISITORS,
    population: 'page_views',
    orderBy: 'views',
    summary: 'Top pages',
  },
  {
    slug: 'sources',
    dimensions: rawColumns(['referrer_domain', 'utm_source', 'utm_medium', 'utm_campaign']),
    measures: VIEWS_AND_VISITORS,
    population: 'page_views',
    orderBy: 'views',
    summary: 'Top acquisition sources',
  },
  {
    slug: 'geography',
    dimensions: rawColumns(['country', 'city']),
    measures: VIEWS_AND_VISITORS,
    population: 'page_views',
    orderBy: 'views',
    summary: 'Top countries and cities',
  },
  {
    slug: 'devices',
    dimensions: rawColumns(['device_type', 'browser', 'os']),
    measures: VIEWS_AND_VISITORS,
    population: 'page_views',
    orderBy: 'views',
    summary: 'Top device/browser/OS combinations',
  },
  // Migration 0011's own population and measures (`WHERE name != ''`), so a
  // filtered custom-events row is the unfiltered row's measure over fewer
  // sessions. It names events generically: whatever produced the event — the
  // tracker, a no-code rule, a server-side call — it is a row here by its name.
  {
    slug: 'custom_events',
    dimensions: [
      { expr: 'er.name', name: 'event_name' },
      { expr: 'er.type', name: 'event_type' },
    ],
    measures: [
      'count() AS events',
      'countIf(er.billable = 1) AS billable_events',
      `uniqExact(${FILTERED_VISITOR_EXPR}) AS visitors`,
    ],
    population: 'named',
    orderBy: 'events',
    summary: 'Top custom events and conversions',
  },
]

const filteredReportOperations: readonly QueryOperation[] = FILTERED_REPORT_SHAPES.flatMap(
  (shape) => [
    defineFilteredReport({
      id: `analytics.filtered_${shape.slug}_hour`,
      source: '15m',
      alignment: 'quarter',
      dimensions: shape.dimensions,
      measures: shape.measures,
      population: shape.population,
      orderBy: shape.orderBy,
      summary: `${shape.summary} for sessions matching a filter set. Quarter-hour-aligned.`,
    }),
    defineFilteredReport({
      id: `analytics.filtered_${shape.slug}_day`,
      source: '1d',
      alignment: 'day',
      dimensions: shape.dimensions,
      measures: shape.measures,
      population: shape.population,
      orderBy: shape.orderBy,
      summary: `${shape.summary} for sessions matching a filter set. UTC-day-aligned.`,
    }),
  ],
)

function defineFilteredOverview(definition: {
  id: string
  source: RollupResolution
  alignment: RangeAlignment
  summary: string
}): QueryOperation {
  const sql = [
    'SELECT',
    '  count() AS events,',
    "  countIf(er.type = 'page_view') AS pageviews,",
    '  countIf(er.billable = 1) AS billable_events,',
    // The `OverviewTotals.visitors` contract sentence (ADR-0036): the range's
    // visitors are the distinct identities with at least one page view in it,
    // the population `pageviews` counts. Same rule as the rollup's
    // `uniqMergeIf(t.visitors, t.event_type = 'page_view')`.
    `  uniqExactIf(${FILTERED_VISITOR_EXPR}, er.type = 'page_view') AS visitors`,
    filteredEventFilter('all'),
  ].join('\n')

  return defineOperation({
    id: definition.id,
    summary: definition.summary,
    requiresSiteScope: true,
    allowRawEvents: true,
    params: filteredParamsSchema({
      maxRangeMs: Math.min(maxRangeFor[definition.source], FILTERED_MAX_SPAN_MS),
      alignment: definition.alignment,
      withTimezone: false,
      withLimit: false,
    }),
    sql,
    maxRows: 1,
    bind: (params: Record<string, unknown>) => ({
      site_id: params['site_id'] as string,
      from: toClickHouseInstant(params['from'] as string),
      to: toClickHouseInstant(params['to'] as string),
      ...bindFilters(params['filters'] as readonly BoundFilter[], rangeOf(params), 'events'),
    }),
  })
}

function defineFilteredTimeseries(definition: {
  id: string
  source: RollupResolution
  bucketExpr: string
  alignment: RangeAlignment
  withTimezone: boolean
  maxRows: number
  summary: string
}): QueryOperation {
  const sql = [
    'SELECT',
    `  ${definition.bucketExpr} AS bucket,`,
    '  count() AS events,',
    "  countIf(er.type = 'page_view') AS pageviews,",
    `  uniqExactIf(${FILTERED_VISITOR_EXPR}, er.type = 'page_view') AS visitors`,
    filteredEventFilter('all'),
    'GROUP BY bucket',
    'ORDER BY bucket',
  ].join('\n')

  return defineOperation({
    id: definition.id,
    summary: definition.summary,
    requiresSiteScope: true,
    allowRawEvents: true,
    params: filteredParamsSchema({
      maxRangeMs: Math.min(maxRangeFor[definition.source], FILTERED_MAX_SPAN_MS),
      alignment: definition.alignment,
      withTimezone: definition.withTimezone,
      withLimit: false,
    }),
    sql,
    maxRows: definition.maxRows,
    bind: (params: Record<string, unknown>) => ({
      site_id: params['site_id'] as string,
      from: toClickHouseInstant(params['from'] as string),
      to: toClickHouseInstant(params['to'] as string),
      ...(definition.withTimezone ? { tz: params['timezone'] as string } : {}),
      ...bindFilters(params['filters'] as readonly BoundFilter[], rangeOf(params), 'events'),
    }),
  })
}

/**
 * The filtered chart, one operation per grain, named to mirror the unfiltered
 * family exactly so the api's grain decision is the same decision on both paths.
 *
 * Read straight off `occurred_at` rather than off a stored bucket, so the
 * timezone-local grouping is done once here instead of being composed from hour
 * buckets — which also means the UTC-day variants exist only to keep the naming
 * parallel, and are byte-identical in shape to the local ones with `'UTC'`
 * bound in place of the zone.
 */
const filteredTimeseriesOperations: readonly QueryOperation[] = [
  defineFilteredTimeseries({
    id: 'analytics.filtered_timeseries_minute',
    source: '1m',
    bucketExpr: bucketUtc('toStartOfMinute(er.occurred_at, {tz:String})'),
    alignment: 'minute',
    withTimezone: true,
    maxRows: 3_000,
    summary: 'Filtered events, pageviews and visitors per timezone-local minute.',
  }),
  defineFilteredTimeseries({
    id: 'analytics.filtered_timeseries_hour',
    source: '15m',
    bucketExpr: bucketUtc('toStartOfHour(er.occurred_at, {tz:String})'),
    alignment: 'quarter',
    withTimezone: true,
    maxRows: 1_000,
    summary: 'Filtered events, pageviews and visitors per timezone-local hour.',
  }),
  defineFilteredTimeseries({
    id: 'analytics.filtered_timeseries_day',
    source: '15m',
    bucketExpr: bucketUtc('toStartOfDay(er.occurred_at, {tz:String})'),
    alignment: 'quarter',
    withTimezone: true,
    maxRows: 500,
    summary: 'Filtered events, pageviews and visitors per timezone-local day.',
  }),
  defineFilteredTimeseries({
    id: 'analytics.filtered_timeseries_day_utc',
    source: '1d',
    bucketExpr: bucketUtc('toStartOfDay(er.occurred_at)'),
    alignment: 'day',
    withTimezone: false,
    maxRows: 500,
    summary: 'Filtered events, pageviews and visitors per UTC day.',
  }),
  defineFilteredTimeseries({
    id: 'analytics.filtered_timeseries_week',
    source: '15m',
    bucketExpr: bucketUtc('toDateTime(toStartOfWeek(er.occurred_at, 1, {tz:String}), {tz:String})'),
    alignment: 'quarter',
    withTimezone: true,
    maxRows: 600,
    summary: 'Filtered events, pageviews and visitors per timezone-local ISO week.',
  }),
  defineFilteredTimeseries({
    id: 'analytics.filtered_timeseries_week_utc',
    source: '1d',
    bucketExpr: "toDateTime64(toStartOfWeek(er.occurred_at, 1), 3, 'UTC')",
    alignment: 'day',
    withTimezone: false,
    maxRows: 600,
    summary: 'Filtered events, pageviews and visitors per ISO week in UTC.',
  }),
]

const filteredOverviewOperations: readonly QueryOperation[] = [
  defineFilteredOverview({
    id: 'analytics.filtered_overview_hour',
    source: '15m',
    alignment: 'quarter',
    summary:
      'Filtered range totals — events, pageviews, billable events, visitors. Quarter-hour-aligned.',
  }),
  defineFilteredOverview({
    id: 'analytics.filtered_overview_day',
    source: '1d',
    alignment: 'day',
    summary: 'Filtered range totals. UTC-day-aligned.',
  }),
]

/**
 * The filtered twin of the entry/exit decoration.
 *
 * It exists so a filtered pages screen is coherent rather than half-filtered:
 * without it the `views` column would answer "for the filtered sessions" while
 * the `entrances` beside it answered "for all of them", on one row, with nothing
 * to tell them apart. Two numbers in one table that quietly mean different
 * things is the failure mode this whole family is built to avoid.
 */
const filteredPageSessionOperations: readonly QueryOperation[] = [
  definePageSessions({
    id: 'analytics.filtered_page_sessions_hour',
    source: '15m',
    alignment: 'quarter',
    filtered: true,
    summary:
      'Entrances, exits, bounces and sessions per page path for sessions matching a filter set. Quarter-hour-aligned.',
  }),
  definePageSessions({
    id: 'analytics.filtered_page_sessions_day',
    source: '1d',
    alignment: 'day',
    filtered: true,
    summary:
      'Entrances, exits, bounces and sessions per page path for sessions matching a filter set. UTC-day-aligned.',
  }),
]

/**
 * Session totals for the sessions a filter set selects.
 *
 * The unfiltered read is two layers — finalized rollups and provisional facts —
 * because a rollup is cheap and the facts are revisable. A filter cannot use
 * the rollup (`session_rollups_*` are keyed `(site, bucket)` and carry no
 * dimension at all), so the filtered read is ONE layer over the facts for the
 * whole range, finalized sessions and provisional ones alike. The measures are
 * the provisional layer's own, so the two reads of one range agree on what a
 * bounce is.
 */
function defineFilteredSessions(definition: {
  id: string
  bucketExpr: string
  source: RollupResolution
  alignment: RangeAlignment
  withTimezone: boolean
  maxRows: number
  summary: string
}): QueryOperation {
  const sql = [
    'SELECT',
    `  ${definition.bucketExpr} AS bucket,`,
    SESSION_MEASURE_SELECT_PROVISIONAL,
    'FROM (',
    indentSql(FILTERED_SESSIONS, '  '),
    ') AS cur',
    'GROUP BY bucket',
    'ORDER BY bucket',
  ].join('\n')

  return defineOperation({
    id: definition.id,
    summary: definition.summary,
    requiresSiteScope: true,
    allowRawEvents: true,
    params: filteredParamsSchema({
      maxRangeMs: Math.min(maxRangeFor[definition.source], FILTERED_MAX_SPAN_MS),
      alignment: definition.alignment,
      withTimezone: definition.withTimezone,
      withLimit: false,
    }),
    sql,
    maxRows: definition.maxRows,
    bind: (params: Record<string, unknown>) => ({
      site_id: params['site_id'] as string,
      to: toClickHouseInstant(params['to'] as string),
      ...(definition.withTimezone ? { tz: params['timezone'] as string } : {}),
      ...bindFilters(params['filters'] as readonly BoundFilter[], rangeOf(params), 'sessions'),
    }),
  })
}

/** Named to mirror `analytics.sessions_provisional_*`, one per grain. */
const filteredSessionOperations: readonly QueryOperation[] = [
  defineFilteredSessions({
    id: 'analytics.filtered_sessions_hour',
    summary: 'Session totals per timezone-local hour for sessions matching a filter set.',
    bucketExpr: bucketUtc('toStartOfHour(cur.session_start, {tz:String})'),
    source: '15m',
    alignment: 'quarter',
    withTimezone: true,
    maxRows: 2_300,
  }),
  defineFilteredSessions({
    id: 'analytics.filtered_sessions_day',
    summary: 'Session totals per UTC day for sessions matching a filter set.',
    bucketExpr: 'toStartOfDay(cur.session_start)',
    source: '1d',
    alignment: 'day',
    withTimezone: false,
    maxRows: 500,
  }),
  defineFilteredSessions({
    id: 'analytics.filtered_sessions_day_local',
    summary: 'Session totals per timezone-local day for sessions matching a filter set.',
    bucketExpr: bucketUtc('toStartOfDay(cur.session_start, {tz:String})'),
    source: '15m',
    alignment: 'quarter',
    withTimezone: true,
    maxRows: 500,
  }),
]

// ---------------------------------------------------------------------------
// The new / returning split of a range.
//
// One row: per visitor type, the visitors of that type with a selected session
// that began in the range, and what those sessions amounted to. Read from the
// session facts — the latest version per session, `retracted = 0` afterwards,
// as every fact read here does.
//
// ## A visitor is typed once
//
// The measures are grouped by visitor, and a visitor's type is decided there,
// over every visit in the window (`VISITOR_KIND`), including those outside
// the selection. As in `returningVisitorsSql`, event-only sessions cannot
// establish a visitor's type. So `new + returning + unknown` is the number of
// distinct visitors with a selected session starting in the range, each
// counted once -- and it is the same number, of the same people, that the
// `visitor_type` filter selects when a row is clicked.
//
// ## Sessions, and the first visit
//
// `*_sessions` are the selected sessions made by visitors of that type.
//
// `first_visits` is how many of them are a visitor's first session EVER. A
// new visitor has exactly one, and it began in the range by the definition of
// new, so with no filter it is `new_visitors`. With one it is not: a filter
// can keep a new visitor's second session and drop their first, and then that
// visitor has no first visit among the selected sessions. So the grouping
// reads every visit of the window, selected or not, and asks of each
// new visitor whether the earliest of them was selected.
//
// ## Bounds
//
// A fact scan, so it takes the filtered family's span cap whether or not a
// filter is set, and it is refused by name past it.
// ---------------------------------------------------------------------------

/**
 * A visitor's type from their sessions, as a rank: 2 returning, 1 new,
 * 0 unknown. THE classification again, and the same one: a visitor is
 * returning when any visit of theirs in the window carries an identity
 * seen before the range.
 *
 * `returningVisitorsSql` answers that as a set, with a pass over the window of
 * its own, because a filtered statement tests one session at a time. The split
 * does not need the set: it already reads every visit of the window,
 * selected or not, and groups them by visitor, so the same question is this
 * `max` over the same per-session bit (`sessionSeenBeforeExpr`) -- one pass
 * over the facts fewer, on the heaviest statement of the family.
 *
 * Two spellings of one rule can drift, so they are held together from outside:
 * `tests/migration/visitor-first-seen.test.ts` reads every card row and the
 * list behind it, under every filter it knows, and requires the same visitors
 * and the same sessions.
 */
const VISITOR_KIND = 'multiIf(max(cur.seen_before) = 1, 2, max(cur.recognised) = 1, 1, 0)'

function visitorTypeMeasures(): string {
  const ranks: Record<(typeof VISITOR_TYPES)[number], number> = { unknown: 0, new: 1, returning: 2 }
  return [
    ...VISITOR_TYPES.flatMap((type) => [
      `  countIf(v.kind = ${ranks[type]} AND v.sessions > 0) AS ${type}_visitors`,
      `  sumIf(v.sessions, v.kind = ${ranks[type]}) AS ${type}_sessions`,
      `  sumIf(v.engaged_sessions, v.kind = ${ranks[type]}) AS ${type}_engaged_sessions`,
      `  sumIf(v.pageviews, v.kind = ${ranks[type]}) AS ${type}_pageviews`,
    ]),
    `  countIf(v.kind = ${ranks.new} AND v.first_selected = 1) AS first_visits`,
  ].join(',\n')
}

/**
 * The split over `sessions`: a subquery yielding one row per live session of
 * the window with `visitor`, `seen_before`, `recognised`, `engaged`,
 * `pageviews`, `session_start` and `selected`.
 */
function visitorTypesSql(sessions: string): string {
  return [
    'SELECT',
    visitorTypeMeasures(),
    'FROM (',
    '  SELECT',
    '    cur.visitor AS visitor,',
    `    ${VISITOR_KIND} AS kind,`,
    '    countIf(cur.selected = 1) AS sessions,',
    '    countIf(cur.selected = 1 AND cur.engaged = 1) AS engaged_sessions,',
    '    sumIf(cur.pageviews, cur.selected = 1) AS pageviews,',
    // Whether the visitor's earliest session of the window was selected:
    // the earliest SELECTED start is the earliest start. Two minimums rather
    // than an `argMin` over (start, session id), which carried a 32-character
    // id per session through the grouping and was a quarter of the
    // statement's memory. Two sessions of one visitor starting in the same
    // millisecond count as one first visit when either was selected.
    '    toUInt8(countIf(cur.selected = 1) > 0',
    '      AND minIf(cur.session_start, cur.selected = 1) = min(cur.session_start)) AS first_selected',
    '  FROM (',
    indentSql(sessions, '    '),
    '  ) AS cur',
    '  WHERE cur.pageviews > 0',
    '  GROUP BY visitor',
    ') AS v',
  ].join('\n')
}

/** Every live session that began in the range, typed. No filter: all selected. */
const TYPED_SESSIONS = [
  'SELECT',
  '  latest.visitor AS visitor,',
  '  latest.engaged AS engaged,',
  '  latest.pageviews AS pageviews,',
  '  latest.session_start AS session_start,',
  '  latest.seen_before AS seen_before,',
  '  latest.recognised AS recognised,',
  '  1 AS selected',
  'FROM (',
  '  SELECT',
  `    ${visitorKeyExpr('sfv')} AS visitor,`,
  '    sfv.session_start AS session_start,',
  '    sfv.engaged AS engaged,',
  '    sfv.pageviews AS pageviews,',
  `${sessionSeenBeforeExpr('sfv', { windowFrom: '{from:String}', rangeFrom: '{from:String}' }, '    ')} AS seen_before,`,
  `    ${recognisedExpr('sfv')} AS recognised,`,
  '    sfv.retracted AS retracted',
  '  FROM session_facts_versions AS sfv',
  '  WHERE sfv.site_id = {site_id:UUID}',
  "    AND sfv.session_start >= toDateTime64({from:String}, 3, 'UTC')",
  "    AND sfv.session_start <  toDateTime64({to:String}, 3, 'UTC')",
  '  ORDER BY sfv.site_id, sfv.session_id, sfv.version DESC',
  '  LIMIT 1 BY sfv.site_id, sfv.session_id',
  ') AS latest',
  'WHERE latest.retracted = 0',
].join('\n')

const visitorTypesOperation = defineOperation({
  id: 'analytics.visitor_types',
  summary:
    'New, returning and unknown visitors of a range, with their sessions (session facts + visitor_first_seen).',
  requiresSiteScope: true,
  admission: 'visitor_lookup',
  params: rangeParamsSchema({
    maxRangeMs: FILTERED_MAX_SPAN_MS,
    alignment: 'quarter',
    withTimezone: false,
    withLimit: false,
  }),
  sql: visitorTypesSql(TYPED_SESSIONS),
  maxRows: 1,
  bind: (params: Record<string, unknown>) => ({
    site_id: params['site_id'] as string,
    from: toClickHouseInstant(params['from'] as string),
    to: toClickHouseInstant(params['to'] as string),
  }),
})

const filteredVisitorTypesOperation = defineOperation({
  id: 'analytics.filtered_visitor_types',
  summary:
    'New, returning and unknown visitors among the sessions a filter set selects, with their sessions.',
  requiresSiteScope: true,
  allowRawEvents: true,
  admission: 'visitor_lookup',
  params: filteredParamsSchema({
    maxRangeMs: FILTERED_MAX_SPAN_MS,
    alignment: 'quarter',
    withTimezone: false,
    withLimit: false,
  }),
  sql: visitorTypesSql(
    filteredSessionsSql(false, ['engaged', 'pageviews', 'session_start'], {
      visitorType: true,
      keepUnselected: true,
    }),
  ),
  maxRows: 1,
  bind: (params: Record<string, unknown>) => ({
    site_id: params['site_id'] as string,
    to: toClickHouseInstant(params['to'] as string),
    ...bindFilters(params['filters'] as readonly BoundFilter[], rangeOf(params), 'sessions'),
  }),
})

const visitorTypeOperations: readonly QueryOperation[] = [
  visitorTypesOperation,
  filteredVisitorTypesOperation,
]

/**
 * One custom event's property breakdown for the sessions a filter set selects.
 *
 * The rollup read's shape, rebuilt over `events_raw` because the property
 * rollup has no session in it. The extraction is migration 0030's view, clause
 * for clause — the same keys dropped (`oa_*`, `order_id`), the same scalar
 * types kept, the same 100-character cut — so a filtered value and an
 * unfiltered one are spelled alike and the api's reader cannot tell which
 * statement answered.
 */
function defineFilteredCustomEventProperties(definition: {
  id: string
  source: RollupResolution
  alignment: RangeAlignment
  summary: string
}): QueryOperation {
  const sql = [
    'SELECT',
    '  r.property_key AS property_key,',
    "  if(r.value_rank <= {limit:UInt32}, r.value, '') AS property_value,",
    '  toUInt8(r.value_rank > {limit:UInt32}) AS is_other,',
    '  sum(r.value_events) AS events,',
    '  uniqExactMerge(r.value_visitors) AS visitors',
    'FROM (',
    '  SELECT',
    '    g.property_key AS property_key,',
    '    g.value AS value,',
    '    g.value_events AS value_events,',
    '    g.value_visitors AS value_visitors,',
    '    row_number() OVER (PARTITION BY g.property_key ORDER BY g.value_events DESC, g.value ASC) AS value_rank,',
    '    sum(g.value_events) OVER (PARTITION BY g.property_key) AS key_events',
    '  FROM (',
    '    SELECT',
    '      tupleElement(kv, 1) AS property_key,',
    "      substringUTF8(if(JSONType(er.properties, tupleElement(kv, 1)) = 'String',",
    '        JSONExtractString(er.properties, tupleElement(kv, 1)), tupleElement(kv, 2)), 1, 100) AS value,',
    '      count() AS value_events,',
    `      uniqExactState(${FILTERED_VISITOR_EXPR}) AS value_visitors`,
    '    ' +
      filteredEventFilter('named')
        .split('\n')
        .join('\n    ')
        .replace(
          'FROM events_raw AS er',
          'FROM events_raw AS er\n    ARRAY JOIN JSONExtractKeysAndValuesRaw(er.properties) AS kv',
        ),
    '      AND er.name = {event_name:String}',
    "      AND NOT startsWith(lower(tupleElement(kv, 1)), 'oa_')",
    "      AND lower(tupleElement(kv, 1)) != 'order_id'",
    "      AND JSONType(er.properties, tupleElement(kv, 1)) IN ('String', 'Int64', 'UInt64', 'Double', 'Bool')",
    "      AND ({all_keys:UInt8} = 1 OR has(JSONExtract({keys_json:String}, 'Array(String)'), tupleElement(kv, 1)))",
    '    GROUP BY property_key, value',
    '  ) AS g',
    ') AS r',
    'GROUP BY property_key, property_value, is_other',
    'ORDER BY max(r.key_events) DESC, property_key ASC, is_other ASC, events DESC, property_value ASC',
    // The rollup read keeps the top keys with an inner LIMIT. Here the keys
    // are already ordered by their own totals, so the outer row cap IS the
    // key cap: it cuts whole trailing keys' rows, busiest key first.
    `LIMIT ${PROPERTY_BREAKDOWN_MAX_KEYS * (PROPERTY_BREAKDOWN_MAX_VALUES + 1)}`,
  ].join('\n')

  return defineOperation({
    id: definition.id,
    summary: definition.summary,
    requiresSiteScope: true,
    allowRawEvents: true,
    params: z
      .strictObject({
        site_id: z.uuid(),
        from: utcInstantSchema,
        to: utcInstantSchema,
        event_name: z.string().min(1).max(64),
        all_keys: z.boolean(),
        keys: z.array(z.string().min(1).max(64)).max(PROPERTY_BREAKDOWN_MAX_KEYS),
        limit: z.number().int().min(1).max(PROPERTY_BREAKDOWN_MAX_VALUES).default(10),
        filters: filtersParamSchema,
      })
      .superRefine((value, ctx) => {
        halfOpenSpan(
          value,
          ctx,
          Math.min(maxRangeFor[definition.source], FILTERED_MAX_SPAN_MS),
          'filtered custom event properties',
        )
        if (
          !isAligned(definition.alignment, value.from) ||
          !isAligned(definition.alignment, value.to)
        ) {
          ctx.addIssue({
            code: 'custom',
            message: 'range bounds are not aligned to the rollup grain',
          })
        }
      }),
    sql,
    maxRows: PROPERTY_BREAKDOWN_MAX_KEYS * (PROPERTY_BREAKDOWN_MAX_VALUES + 1),
    bind: (params) => ({
      site_id: params.site_id,
      from: toClickHouseInstant(params.from),
      to: toClickHouseInstant(params.to),
      event_name: params.event_name,
      all_keys: params.all_keys ? 1 : 0,
      keys_json: JSON.stringify(params.keys),
      limit: params.limit,
      ...bindFilters(params.filters, params, 'events'),
    }),
  })
}

const filteredCustomEventPropertyOperations: readonly QueryOperation[] = [
  defineFilteredCustomEventProperties({
    id: 'analytics.filtered_custom_event_properties_hour',
    source: '15m',
    alignment: 'quarter',
    summary:
      'Top property values per key for one custom event, for sessions matching a filter set. Quarter-hour-aligned.',
  }),
  defineFilteredCustomEventProperties({
    id: 'analytics.filtered_custom_event_properties_day',
    source: '1d',
    alignment: 'day',
    summary:
      'Top property values per key for one custom event, for sessions matching a filter set. UTC-day-aligned.',
  }),
]

/**
 * The distinct entry `(referrer, utm_source, utm_medium)` tuples of a range's
 * sessions — what a channel filter is resolved over.
 *
 * A channel is computed by `classifyChannel` and stored nowhere, so the api
 * reads the tuples, classifies them with the one function the Sources card
 * uses, and binds the ones that matched as a `source_tuple` clause. The payment
 * variant includes overlapping live visits and the imported credit sources.
 * It asks for one row more than the cap on purpose:
 * the api refuses a channel filter over a range with more tuples than that,
 * and it can only know by seeing the extra row.
 */
function defineSourceTuples(
  id: 'analytics.session_source_tuples' | 'analytics.payment_source_tuples',
): QueryOperation {
  return defineOperation({
    id,
    summary:
      'Distinct entry referrer / utm_source / utm_medium tuples of the sessions in a range, by sessions.',
    requiresSiteScope: true,
    params: z
      .strictObject({
        site_id: z.uuid(),
        from: utcInstantSchema,
        to: utcInstantSchema,
      })
      .superRefine((value, ctx) => {
        // The filtered family's span plus how far before it a selected session
        // can begin, because this is asked for the window those reads select
        // sessions in. No alignment rule: it
        // reads session starts, not buckets, and a minute-grain chart asks too.
        const fromMs = Date.parse(value.from)
        const toMs = Date.parse(value.to)
        if (fromMs >= toMs) {
          ctx.addIssue({ code: 'custom', message: 'range must be half-open with from < to' })
          // A revenue read resolves channels over the visits its payments can
          // name, which reach further back than a session cap.
        } else if (toMs - fromMs > FILTERED_MAX_SPAN_MS + REVENUE_FILTER_REACH_MS) {
          ctx.addIssue({ code: 'custom', message: 'source tuples range span exceeds the maximum' })
        }
      }),
    sql: [
      'SELECT',
      '  cur.referrer_domain AS referrer_domain,',
      '  cur.utm_source AS utm_source,',
      '  cur.utm_medium AS utm_medium,',
      // Keep event-only sources available to channel filters for goals.
      '  countIf(cur.pageviews > 0) AS sessions',
      'FROM (',
      // The latest version per session in table order, then the retraction —
      // the ordered spelling of 0013's read contract, for the reason
      // `filteredSessionsSql` measures.
      '  SELECT',
      '    sfv.referrer_domain AS referrer_domain,',
      '    sfv.utm_source AS utm_source,',
      '    sfv.utm_medium AS utm_medium,',
      '    sfv.pageviews AS pageviews,',
      '    sfv.retracted AS retracted',
      id === 'analytics.payment_source_tuples'
        ? '  FROM __PAYMENT_VISITS__ AS sfv'
        : '  FROM session_facts_versions AS sfv',
      '  WHERE sfv.site_id = {site_id:UUID}',
      "    AND sfv.session_start >= toDateTime64({from:String}, 3, 'UTC')",
      "    AND sfv.session_start <  toDateTime64({to:String}, 3, 'UTC')",
      '  ORDER BY sfv.site_id, sfv.session_id, sfv.version DESC',
      '  LIMIT 1 BY sfv.site_id, sfv.session_id',
      ') AS cur',
      'WHERE cur.retracted = 0',
      'GROUP BY referrer_domain, utm_source, utm_medium',
      'ORDER BY sessions DESC, referrer_domain ASC, utm_source ASC, utm_medium ASC',
      `LIMIT ${MAX_SOURCE_TUPLES + 1}`,
    ].join('\n'),
    maxRows: MAX_SOURCE_TUPLES + 1,
    bind: (params) => ({
      site_id: params.site_id,
      from: toClickHouseInstant(params.from),
      to: toClickHouseInstant(params.to),
    }),
  })
}

// ---------------------------------------------------------------------------
// Revenue under a filter.
//
// A filter selects visits, and a revenue read under one answers for the money
// of those visits. The rule every statement below shares:
//
//   **A payment belongs to the visit it is attributed to at LAST touch** —
//   `revenue_attributions.lt_session_id`, the last visit at or before the
//   charge. It is the visit that bought, the one the transactions list draws
//   its visitor from and the segments read already groups by, and it is the
//   only touch for which "the report shows what the selected visits did" is
//   true of money: a charge is something its last visit did.
//
// Everything else follows from that one sentence:
//
//   * a **refund or a dispute follows its charge** (`parent_object_id`), in
//     its own period, as in the rollup: a filtered net is the selected
//     visits' charges less what was later taken back from them,
//   * a payment with **no visit to check** is left out and COUNTED, never
//     guessed into either side: an unattributed charge, one whose attribution
//     has no last touch (an identity-only match), and one whose visit was
//     retracted. `analytics.revenue_filter_left_out` is that count, and a
//     second one beside it: see "The reach" below,
//   * **lifetime value** selects customers by the visit of their FIRST
//     payment; their later payments are still theirs.
//
// ## A payment's visit is found by id, however old it is
//
// A last touch is NOT bounded by the attribution window. A subscription's
// renewals inherit the visit that started the subscription, so a charge of
// this month can name a visit from last year, and a refund names the visit of
// a charge from any time. So nothing here assumes where a visit lies relative
// to the range:
//
//   1. the range's money objects name their charges (`REVENUE_PAYMENT_KEY`),
//   2. those charges' CURRENT attributions are read by object id,
//   3. the visits those attributions name are read by session id.
//
// Steps 2 and 3 are lookups on each table's sort key, so the work follows the
// range's payments and not the calendar. That is what makes a filtered total
// additive: an August renewal of a June visit is in August's total, in each of
// August's days, and in a range that starts in July, because whether it is
// selected no longer depends on where the range starts.
//
// ## The reach, which is now only the event-scoped clauses'
//
// A session-attribute clause (country, device, source, entry page) is a
// comparison on the visit's own fact row, so it is checkable for a visit of
// any age. An EVENT-scoped clause (page, hostname, event) is answered by
// scanning the events of a window, and that window is bounded: it opens 31
// days before the range. A visit that began before it has its events outside
// the scan, so such a clause can be neither confirmed nor ruled out for it.
// A CHANNEL clause has the same bound for a different reason: the api turns
// it into the source tuples it enumerated over that window, and an older
// visit's tuple may simply not be among them.
//
// Under a filter set with an event-scoped or channel clause, a payment whose visit began
// before the reach is therefore left out, and counted APART from the payments
// with no visit at all: it is attributed, it has a live visit, and it is
// beyond what this read can check. `analytics.revenue_filter_left_out` returns
// both counts. Under session-attribute clauses alone there is no reach and
// the second count does not apply.
//
// ## The cost
//
// Only the visits that are some payment's last touch are evaluated: the fact
// rows are found by their sort key, `(site_id, session_id)`, through an IN
// over the range's attributions. An event-scoped clause still scans the events
// of the reach, which is why every statement here is capped at the filtered
// family's 92 days of money movements and opts in to `allowRawEvents` the way
// that family does.
//
// The selection is spelled as ONE subquery text used inside `IN (...)`
// everywhere, so a statement that needs it in three places builds it once.
// ---------------------------------------------------------------------------

/**
 * How far before a range the events of a payment's visit are scanned, and so
 * how old a visit may be and still be checked against an EVENT-scoped clause.
 * Also how far before the range a charge may lie and still be selectable by
 * the statements that read charges of the reach (events before a purchase).
 */
const REVENUE_FILTER_REACH_MS = 31 * MS_PER_DAY

/**
 * The charges the reach's money objects answer for: each object's own id, or
 * the charge it reverses. Every version's, which is a superset of the current
 * ones and all this is used for: bounding the attribution lookup below to the
 * charges that could matter, by id.
 */
const REVENUE_RANGE_PAYMENT_KEYS = [
  "SELECT if(re_k.object_kind = 'charge' OR re_k.parent_object_id = '', re_k.object_id, re_k.parent_object_id)",
  'FROM revenue_events AS re_k',
  'WHERE re_k.site_id = {site_id:UUID}',
  "  AND re_k.occurred_at >= toDateTime64({rv_from:String}, 3, 'UTC')",
  "  AND re_k.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
].join('\n')

/**
 * Which payments a selection keeps:
 *
 * - `selected`: the visit passes the filter set, and is inside the reach when
 *   the set has an event-scoped clause.
 * - `checkable`: the payment has a live visit at all, of any age.
 * - `reachable`: it has one that began inside the reach.
 */
type RevenuePaymentSelection = 'selected' | 'checkable' | 'reachable'

/**
 * Where a payment's visit is classified new or returning: the lookup's window
 * opens at the reach, as the visit scan's events do (`visitorTypeSlotConjunct`
 * shows the spelling), and "before the range" is still the range's own start.
 */
const REVENUE_VISITOR_TYPE_WINDOW: VisitorTypeWindow = {
  ...FILTERED_VISITOR_TYPE_WINDOW,
  windowFrom: '{rv_from:String}',
}

/**
 * The `visitor_type` slot of a payment's visit.
 *
 * A last touch has no lower bound (a renewal names the visit that started
 * its subscription, of any age), and the lookup's window does: a visitor
 * whose only visit is a year old has no session in it, so the lookup alone
 * would call them new. A visit that began before the range answers for
 * itself instead: whoever made it was seen before the range, by that very
 * visit, so its visitor is returning when they can be recognised at all and
 * unknown when they cannot. That is the lookup's own answer wherever the two
 * overlap (a visit of the reach is in the first-seen record with its start),
 * without depending on the record having been filled. A visit inside the
 * range takes the lookup, exactly as a traffic read's session does.
 */
function revenueVisitorTypeConjunct(alias: string, indent: string): string {
  return [
    `${indent}AND ({vt_on:UInt8} = 0 OR has(JSONExtract({vt_vals:String}, 'Array(String)'),`,
    `${indent}  if(${alias}.session_start < toDateTime64({vt_from:String}, 3, 'UTC'),`,
    `${indent}    if(${recognisedExpr(alias)} = 1, 'returning', 'unknown'),`,
    visitorTypeExpr(alias, REVENUE_VISITOR_TYPE_WINDOW, `${indent}    `),
    `${indent}  )`,
    `${indent}))`,
  ].join('\n')
}

/**
 * The visits that are the last touch of a payment of the reach, current
 * version, not retracted, found by session id with no bound on when they
 * began.
 */
function revenueVisitSessionsSql(mode: RevenuePaymentSelection): string {
  const inReach = "cur.session_start >= toDateTime64({rv_from:String}, 3, 'UTC')"
  return [
    'SELECT cur.session_id',
    'FROM (',
    '  SELECT',
    '    sfv.session_id AS session_id,',
    '    sfv.session_start AS session_start,',
    ...(mode === 'selected'
      ? [
          '    toUInt8(',
          '      1 = 1',
          sessionSlotConjuncts('sfv', '      '),
          revenueVisitorTypeConjunct('sfv', '      '),
          eventSlotConjuncts('sfv', '      '),
          '    ) AS pass,',
        ]
      : []),
    '    sfv.retracted AS retracted',
    // Only this visit supplies the payment's source. Nested lookups for event
    // ownership and returning visitors always use the original session.
    mode === 'selected'
      ? '  FROM __PAYMENT_VISITS__ AS sfv'
      : '  FROM session_facts_versions AS sfv',
    '  WHERE sfv.site_id = {site_id:UUID}',
    // No lower bound on `session_start`: the visit is named, not searched for.
    "    AND sfv.session_start <  toDateTime64({to:String}, 3, 'UTC')",
    // A superset of the current last touches (every version's), which is
    // fine: the outer IN names the one the current attribution holds.
    '    AND sfv.session_id IN (',
    '      SELECT ra_rv.lt_session_id',
    '      FROM revenue_attributions AS ra_rv',
    '      WHERE ra_rv.site_id = {site_id:UUID}',
    "        AND ra_rv.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
    "        AND ra_rv.lt_session_id != ''",
    '        AND ra_rv.object_id IN (',
    indentSql(REVENUE_RANGE_PAYMENT_KEYS, '          '),
    '        )',
    '    )',
    // The latest version first, the retraction after: 0013's read contract.
    '  ORDER BY sfv.site_id, sfv.session_id, sfv.version DESC',
    '  LIMIT 1 BY sfv.site_id, sfv.session_id',
    ') AS cur',
    'WHERE cur.retracted = 0',
    ...(mode === 'selected'
      ? [
          '  AND cur.pass = 1',
          // An event-scoped clause was evaluated against the events of the
          // reach only, so its verdict on an older visit means nothing.
          `  AND ({ev_any:UInt8} = 0 OR ${inReach})`,
        ]
      : []),
    ...(mode === 'reachable' ? [`  AND ${inReach}`] : []),
  ].join('\n')
}

function revenuePaymentsSql(mode: RevenuePaymentSelection): string {
  return [
    'SELECT fa.object_id',
    'FROM (',
    '  SELECT',
    '    ra.object_id AS object_id,',
    '    argMax(ra.visitor_id, ra.version) AS visitor_id,',
    '    argMax(ra.lt_session_id, ra.version) AS lt_session_id',
    '  FROM revenue_attributions AS ra',
    '  WHERE ra.site_id = {site_id:UUID}',
    // By id, not by when the charge occurred: a refund of the range answers
    // for a charge of any age.
    "    AND ra.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
    '    AND ra.object_id IN (',
    indentSql(REVENUE_RANGE_PAYMENT_KEYS, '      '),
    '    )',
    '  GROUP BY ra.site_id, ra.provider, ra.object_id',
    ') AS fa',
    "WHERE fa.visitor_id != ''",
    '  AND fa.lt_session_id IN (',
    indentSql(revenueVisitSessionsSql(mode), '    '),
    '  )',
  ].join('\n')
}

/** The charge ids whose last-touch visit the filter set selects. */
export function revenueSelectedPaymentsSql(): string {
  return revenuePaymentsSql('selected')
}

/** The charge ids that have a visit to check at all, whatever the filter. */
function revenueCheckablePaymentsSql(): string {
  return revenuePaymentsSql('checkable')
}

/** The charge a money object answers for: itself, or the charge it reverses. */
const REVENUE_PAYMENT_KEY =
  "if(cur.object_kind = 'charge' OR cur.parent_object_id = '', cur.object_id, cur.parent_object_id)"

/** The window parameters of the selection, beside the slots themselves. */
function revenueFilterWindow(
  range: { from: string; to: string },
  options: { events: boolean; filters: readonly BoundFilter[] },
): Record<string, QueryParameterValue> {
  const reach = shiftInstant(range.from, -REVENUE_FILTER_REACH_MS)
  return {
    rv_from: reach,
    // The event-scoped clauses are matched over one window per statement, so
    // it opens where the reach does.
    ...(options.events ? { ev_from: reach } : {}),
    // Whether any clause has a reach at all: an event-scoped one, or a
    // channel, which arrives here as the source tuples the api enumerated
    // over the same window and so says nothing about an older visit.
    ev_any: options.filters.some(
      (filter) =>
        isEventFilterDimension(filter.dimension) || filter.dimension === SOURCE_TUPLE_DIMENSION,
    )
      ? 1
      : 0,
  }
}

/**
 * Binds a filter set for a revenue statement.
 *
 * `sessions` says whether the statement ALSO reads the selected sessions
 * themselves — a visitor denominator (`'sessions'`: the visits that began in
 * the range) or their events (`'events'`: a session cap earlier, as the
 * traffic reads) — and so binds `{session_from}`.
 */
function bindRevenueFilters(
  params: { from: string; to: string },
  sessions: false | 'sessions' | 'events',
): Record<string, QueryParameterValue> {
  const range = { from: params.from, to: params.to }
  const filters = (params as { filters?: readonly BoundFilter[] }).filters ?? []
  const bound = bindFilters(filters, range, sessions === 'events' ? 'events' : 'sessions')
  if (sessions === false) delete bound['session_from']
  return { ...bound, ...revenueFilterWindow(range, { events: true, filters }) }
}

/** The current money facts of the range, as `cur`, for the reads below. */
const FILTERED_REVENUE_FACTS = [
  '  SELECT',
  '    re.object_id AS object_id,',
  '    argMax(re.object_kind, re.version) AS object_kind,',
  "    toDateTime64(argMax(re.occurred_at, re.version), 3, 'UTC') AS occurred_at,",
  '    argMax(re.status, re.version) AS status,',
  '    argMax(re.currency, re.version) AS currency,',
  '    argMax(re.gross_minor, re.version) AS gross_minor,',
  '    argMax(re.reporting_gross_minor, re.version) AS gross,',
  '    argMax(re.reporting_net_minor, re.version) AS net,',
  '    argMax(re.conversion_source, re.version) AS conversion_source,',
  '    argMax(re.parent_object_id, re.version) AS parent_object_id,',
  // For the purchase-kind join of the filtered timeseries' recurring part.
  '    argMax(re.order_id, re.version) AS order_id',
  '  FROM revenue_events AS re',
  '  WHERE re.site_id = {site_id:UUID}',
  "    AND re.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
  "    AND re.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
  '  GROUP BY re.site_id, re.provider, re.object_id',
].join('\n')

/**
 * The rollup's measures, computed from the facts of the selected visits.
 *
 * A filter cannot use `revenue_15m` / `revenue_1d`: a bucket is
 * `(site, bucket_start)` and has no visit in it. So this is the rollup's own
 * arithmetic — `apps/worker/src/revenue/rollup-plan.ts`, the D2d sign rule —
 * over the facts, and the integration suite holds the two to each other by
 * running that function over the same seed:
 *
 *   * an object that moved no money contributes nothing and is not counted,
 *   * an unconverted object is counted in `unconverted_count` and nowhere else,
 *   * a refund and a held dispute take their gross, fee and net back,
 *   * a won dispute moves both dispute columns and neither fee nor net,
 *   * an early-fraud warning is a dispute with no money.
 *
 * `o.effect` is the dispute's: 1 withdrawn, 2 reinstated, 0 none.
 *
 * A bucketed read also carries `recurring_gross_minor`, the part of the
 * bucket's charge gross renewals and plan changes brought, by the same
 * invoice join and rule as `revenue_recurring_*` (and revenue by source's
 * `recurring_revenue_minor`). A range total has no use for it and skips the
 * join.
 */
function filteredRevenueMeasuresSql(bucketExpr: string | null): string {
  const back = "(o.kind = 'refund' OR (o.kind = 'dispute' AND o.effect = 1))"
  const bucketed = bucketExpr !== null
  return [
    'SELECT',
    ...(bucketed ? [`  ${bucketExpr} AS bucket,`] : []),
    "  sumIf(o.gross, o.conv = 1 AND o.kind = 'charge') AS charge_gross_minor,",
    "  sumIf(o.gross, o.conv = 1 AND o.kind = 'refund') AS refund_minor,",
    "  sumIf(o.gross, o.conv = 1 AND o.kind = 'dispute' AND o.effect != 0) AS dispute_withdrawn_minor,",
    "  sumIf(o.gross, o.conv = 1 AND o.kind = 'dispute' AND o.effect = 2) AS dispute_reinstated_minor,",
    `  sumIf(o.gross - o.net, o.conv = 1 AND o.kind = 'charge') - sumIf(o.gross - o.net, o.conv = 1 AND ${back}) AS fee_minor,`,
    `  sumIf(o.net, o.conv = 1 AND o.kind = 'charge') - sumIf(o.net, o.conv = 1 AND ${back}) AS net_minor,`,
    "  countIf(o.conv = 1 AND o.kind = 'charge') AS charge_count,",
    "  countIf(o.conv = 1 AND o.kind = 'refund') AS refund_count,",
    "  countIf(o.conv = 1 AND o.kind = 'dispute') AS dispute_count,",
    ...(bucketed
      ? [
          "  sumIf(o.gross, o.conv = 1 AND o.kind = 'charge' AND o.recurring = 1) AS recurring_gross_minor,",
        ]
      : []),
    '  countIf(o.conv = 0) AS unconverted_count',
    'FROM (',
    '  SELECT',
    '    cur.occurred_at AS occurred_at,',
    '    cur.object_kind AS kind,',
    '    toInt64(cur.gross) AS gross,',
    '    toInt64(cur.net) AS net,',
    "    toUInt8(cur.conversion_source != 'unavailable') AS conv,",
    // Not a new subscription or a one-off: revenue by source's `is_conversion = 0`.
    ...(bucketed
      ? [
          `    toUInt8(${purchaseKindExpr('cur.object_kind')} NOT IN ('new', 'one_off')) AS recurring,`,
        ]
      : []),
    "    toUInt8(multiIf(cur.object_kind != 'dispute', 0, cur.status = 'won', 2, startsWith(cur.status, 'warning_'), 0, 1)) AS effect",
    '  FROM (',
    FILTERED_REVENUE_FACTS.replace(/^/gm, '  '),
    '  ) AS cur',
    ...(bucketed
      ? purchaseKindJoins('cur.object_id', 'cur.order_id').map((line) => `  ${line}`)
      : []),
    `  WHERE ${REVENUE_MOVED}`,
    `    AND ${REVENUE_PAYMENT_KEY} IN (`,
    indentSql(revenueSelectedPaymentsSql(), '      '),
    '    )',
    ') AS o',
    ...(bucketed ? ['GROUP BY bucket', 'ORDER BY bucket'] : []),
  ].join('\n')
}

function defineFilteredRevenueMeasures(definition: {
  id: string
  summary: string
  bucketExpr: string | null
  source: RollupResolution
  alignment: RangeAlignment
  withTimezone: boolean
  maxRows: number
}): QueryOperation {
  return defineOperation({
    id: definition.id,
    summary: definition.summary,
    requiresSiteScope: true,
    allowRawEvents: true,
    params: filteredParamsSchema({
      maxRangeMs: Math.min(maxRangeFor[definition.source], FILTERED_MAX_SPAN_MS),
      alignment: definition.alignment,
      withTimezone: definition.withTimezone,
      withLimit: false,
    }),
    sql: filteredRevenueMeasuresSql(definition.bucketExpr),
    maxRows: definition.maxRows,
    bind: (params: Record<string, unknown>) => ({
      site_id: params['site_id'] as string,
      from: toClickHouseInstant(params['from'] as string),
      to: toClickHouseInstant(params['to'] as string),
      ...(definition.withTimezone ? { tz: params['timezone'] as string } : {}),
      ...bindRevenueFilters(params as { from: string; to: string }, false),
    }),
  })
}

/** Named to mirror the rollup reads, so the grain decision is made once. */
const filteredRevenueMeasureOperations: readonly QueryOperation[] = [
  defineFilteredRevenueMeasures({
    id: 'analytics.filtered_revenue_timeseries_hour',
    summary: 'Revenue totals per timezone-local hour for the visits matching a filter set.',
    bucketExpr: bucketUtc('toStartOfHour(o.occurred_at, {tz:String})'),
    source: '15m',
    alignment: 'quarter',
    withTimezone: true,
    maxRows: 2_300,
  }),
  defineFilteredRevenueMeasures({
    id: 'analytics.filtered_revenue_timeseries_day',
    summary: 'Revenue totals per UTC day for the visits matching a filter set.',
    bucketExpr: bucketUtc('toStartOfDay(o.occurred_at)'),
    source: '1d',
    alignment: 'day',
    withTimezone: false,
    maxRows: 500,
  }),
  defineFilteredRevenueMeasures({
    id: 'analytics.filtered_revenue_timeseries_day_local',
    summary: 'Revenue totals per timezone-local day for the visits matching a filter set.',
    bucketExpr: bucketUtc('toStartOfDay(o.occurred_at, {tz:String})'),
    source: '15m',
    alignment: 'quarter',
    withTimezone: true,
    maxRows: 500,
  }),
  defineFilteredRevenueMeasures({
    id: 'analytics.filtered_revenue_summary_hour',
    summary:
      'Revenue totals over a range for the visits matching a filter set. Quarter-hour-aligned.',
    bucketExpr: null,
    source: '15m',
    alignment: 'quarter',
    withTimezone: false,
    maxRows: 1,
  }),
  defineFilteredRevenueMeasures({
    id: 'analytics.filtered_revenue_summary_day',
    summary: 'Revenue totals over a range for the visits matching a filter set. UTC-day-aligned.',
    bucketExpr: null,
    source: '1d',
    alignment: 'day',
    withTimezone: false,
    maxRows: 1,
  }),
]

const filteredRevenueRangeShape = {
  site_id: z.uuid(),
  from: utcInstantSchema,
  to: utcInstantSchema,
}

/**
 * What a filtered revenue read cannot check against a visit, in two kinds.
 *
 * - `payments` / `adjustments`: the range's charges that moved money, and the
 *   refunds and disputes of such a charge, with **no visit to check**: the
 *   charge is unattributed, its attribution has no last touch, or its visit
 *   was retracted. Left out of every filtered read.
 * - `payments_outside_reach` / `adjustments_outside_reach`: attributed, with
 *   a live visit, but the visit began before the reach. Left out only of a
 *   read whose filter set has an event-scoped clause; the api decides which
 *   the read was.
 *
 * It takes no filter: whether a payment HAS a visit, and how old the visit
 * is, does not depend on what the filter asks of it, so one cached answer
 * serves every chip row of a range. The range is taken exactly as given, with
 * no alignment: this counts the objects of the read it annotates, and a range
 * widened to the quarter hours around it counted payments the read never
 * looked at. Reads the money facts, the attributions and the session facts by
 * id — never `events_raw`.
 */
const revenueFilterLeftOutOperation = defineOperation({
  id: 'analytics.revenue_filter_left_out',
  summary:
    'Charges, and refunds and disputes, of a range that a filtered revenue read cannot check against a visit: with no visit, and with one beyond the lookup reach.',
  requiresSiteScope: true,
  params: z
    .strictObject(filteredRevenueRangeShape)
    // Not `halfOpenSpan`: that also requires quarter-hour alignment, which is
    // what made the api widen the range before asking. An hour past the cap,
    // because a range the api snapped outward is still a range it accepted.
    .superRefine((value, ctx) => {
      const spanMs = Date.parse(value.to) - Date.parse(value.from)
      if (!(spanMs > 0)) {
        ctx.addIssue({ code: 'custom', message: 'range must be half-open with from < to' })
      } else if (spanMs > FILTERED_MAX_SPAN_MS + MS_PER_HOUR) {
        ctx.addIssue({
          code: 'custom',
          message: `filtered revenue range span exceeds the ${FILTERED_MAX_SPAN_MS + MS_PER_HOUR}ms maximum`,
        })
      }
    }),
  sql: [
    'SELECT',
    "  countIf(o.kind = 'charge' AND o.checkable = 0) AS payments,",
    "  countIf(o.kind != 'charge' AND o.checkable = 0) AS adjustments,",
    "  countIf(o.kind = 'charge' AND o.checkable = 1 AND o.reachable = 0) AS payments_outside_reach,",
    "  countIf(o.kind != 'charge' AND o.checkable = 1 AND o.reachable = 0) AS adjustments_outside_reach",
    'FROM (',
    '  SELECT',
    '    cur.object_kind AS kind,',
    `    toUInt8(${REVENUE_PAYMENT_KEY} IN (`,
    indentSql(revenueCheckablePaymentsSql(), '      '),
    '    )) AS checkable,',
    `    toUInt8(${REVENUE_PAYMENT_KEY} IN (`,
    indentSql(revenuePaymentsSql('reachable'), '      '),
    '    )) AS reachable',
    '  FROM (',
    indentSql(FILTERED_REVENUE_FACTS, '  '),
    '  ) AS cur',
    `  WHERE ${REVENUE_MOVED}`,
    ') AS o',
  ].join('\n'),
  maxRows: 1,
  bind: (params) => ({
    site_id: params.site_id,
    from: toClickHouseInstant(params.from),
    to: toClickHouseInstant(params.to),
    rv_from: shiftInstant(params.from, -REVENUE_FILTER_REACH_MS),
  }),
})

/** The unconverted remainder of the selected visits, per original currency. */
const filteredRevenueUnconvertedOperation = defineOperation({
  id: 'analytics.filtered_revenue_unconverted',
  summary:
    'Unconverted revenue facts of the visits matching a filter set, totalled per original currency.',
  requiresSiteScope: true,
  allowRawEvents: true,
  params: z
    .strictObject({ ...filteredRevenueRangeShape, filters: filtersParamSchema })
    .superRefine((value, ctx) =>
      halfOpenSpan(value, ctx, FILTERED_MAX_SPAN_MS, 'filtered revenue'),
    ),
  sql: [
    'SELECT',
    '  cur.currency AS currency,',
    "  sumIf(cur.gross_minor, cur.object_kind = 'charge') AS charge_gross_minor,",
    "  sumIf(cur.gross_minor, cur.object_kind = 'refund') AS refund_minor,",
    "  sumIf(cur.gross_minor, cur.object_kind = 'dispute') AS dispute_minor,",
    '  count() AS transactions',
    'FROM (',
    FILTERED_REVENUE_FACTS,
    ') AS cur',
    "WHERE cur.conversion_source = 'unavailable'",
    `  AND ${REVENUE_MOVED}`,
    `  AND ${REVENUE_PAYMENT_KEY} IN (`,
    indentSql(revenueSelectedPaymentsSql(), '    '),
    '  )',
    'GROUP BY cur.currency',
    'ORDER BY charge_gross_minor DESC, currency ASC',
    `LIMIT ${REVENUE_UNCONVERTED_MAX_ROWS}`,
  ].join('\n'),
  maxRows: REVENUE_UNCONVERTED_MAX_ROWS,
  bind: (params) => ({
    site_id: params.site_id,
    from: toClickHouseInstant(params.from),
    to: toClickHouseInstant(params.to),
    ...bindRevenueFilters(params, false),
  }),
})

/**
 * The transactions list of the selected visits, keyset-paginated as the
 * unfiltered one is. The range is the filtered family's 92 days, not the day
 * rollup's: the selection is made before the page, so the page-first
 * shortcut of the unfiltered statement is not available.
 */
const filteredRevenueTransactionsOperation = defineOperation({
  id: 'analytics.filtered_revenue_transactions',
  summary:
    'Revenue transactions of the visits matching a filter set, newest first, keyset-paginated with attribution.',
  requiresSiteScope: true,
  allowRawEvents: true,
  params: z
    .strictObject({
      ...filteredRevenueRangeShape,
      cursor_occurred_at: utcInstantSchema,
      cursor_object_id: z.string().max(255),
      limit: z.number().int().min(1).max(REVENUE_TRANSACTIONS_MAX_ROWS),
      filters: filtersParamSchema,
    })
    .superRefine((value, ctx) => {
      const fromMs = Date.parse(value.from)
      const toMs = Date.parse(value.to)
      if (fromMs >= toMs) {
        ctx.addIssue({ code: 'custom', message: 'range must be half-open with from < to' })
        return
      }
      if (toMs - fromMs > FILTERED_MAX_SPAN_MS) {
        ctx.addIssue({
          code: 'custom',
          message: `filtered transactions range span exceeds the ${FILTERED_MAX_SPAN_MS}ms maximum`,
        })
      }
    }),
  sql: revenueTransactionsSql(true),
  maxRows: REVENUE_TRANSACTIONS_MAX_ROWS,
  bind: (params) => ({
    site_id: params.site_id,
    from: toClickHouseInstant(params.from),
    to: toClickHouseInstant(params.to),
    cursor_occurred_at: toClickHouseInstant(params.cursor_occurred_at),
    cursor_object_id: params.cursor_object_id,
    limit: params.limit,
    ...bindRevenueFilters(params, false),
  }),
})

/**
 * Visitors per dimension value among the selected visits: the denominator of
 * a filtered revenue-by-source row, so a rate divides the buyers of the
 * selected visits by the visitors of the selected visits.
 */
function defineFilteredRevenueAttributionVisitors(
  dimension: (typeof REVENUE_ATTRIBUTION_DIMENSIONS)[number],
): QueryOperation {
  return defineOperation({
    id: `analytics.filtered_revenue_attribution_visitors_${dimension.slug}`,
    summary: `Unique visitors whose session entered with each named ${dimension.slug}, among the sessions matching a filter set.`,
    requiresSiteScope: true,
    allowRawEvents: true,
    params: z
      .strictObject({
        ...filteredRevenueRangeShape,
        values: z.array(z.string().max(2048)).min(1).max(ATTRIBUTION_VISITOR_VALUES_MAX),
        filters: filtersParamSchema,
      })
      .superRefine((value, ctx) =>
        halfOpenSpan(value, ctx, FILTERED_MAX_SPAN_MS, 'attribution visitors'),
      ),
    sql: [
      'SELECT',
      `  toString(fs.${dimension.session}) AS value,`,
      '  uniqExact(fs.visitor_id) AS visitors',
      'FROM (',
      indentSql(filteredSessionsSql(false, [dimension.session, 'visitor_id']), '  '),
      ') AS fs',
      `WHERE toString(fs.${dimension.session}) IN {values:Array(String)}`,
      'GROUP BY value',
      `LIMIT ${ATTRIBUTION_VISITOR_VALUES_MAX}`,
    ].join('\n'),
    maxRows: ATTRIBUTION_VISITOR_VALUES_MAX,
    bind: (params) => {
      const bound = bindFilters(params.filters, params, 'sessions')
      return {
        site_id: params.site_id,
        to: toClickHouseInstant(params.to),
        values: toClickHouseStringArray(params.values),
        ...bound,
      }
    },
  })
}

/** The segment's visitors, from the sessions a filter set selects. */
function filteredSegmentSessionsSql(): string {
  return [
    '      SELECT',
    '        fs.referrer_domain AS src,',
    '        fs.country AS ctry,',
    '        fs.device_type AS dev,',
    '        fs.visitor_id AS visitor_id,',
    '        toUInt8(0) AS retracted',
    '      FROM (',
    indentSql(
      filteredSessionsSql(false, ['referrer_domain', 'country', 'device_type', 'visitor_id']),
      '        ',
    ),
    '      ) AS fs',
  ].join('\n')
}

const filteredRevenueOperations: readonly QueryOperation[] = [
  ...filteredRevenueMeasureOperations,
  revenueFilterLeftOutOperation,
  filteredRevenueUnconvertedOperation,
  filteredRevenueTransactionsOperation,
  ...REVENUE_ATTRIBUTION_TOUCHES.flatMap((touch) =>
    REVENUE_ATTRIBUTION_DIMENSIONS.map((dimension) =>
      defineRevenueAttribution({ touch, dimension, filtered: true }),
    ),
  ),
  ...REVENUE_ATTRIBUTION_DIMENSIONS.map((dimension) =>
    defineFilteredRevenueAttributionVisitors(dimension),
  ),
  defineRevenuePurchasePopulation(true),
  defineRevenueEventsBeforePurchase(true),
  defineRevenueSegmentTotals(true),
  defineRevenueSegments(true),
  defineLifetimeValueSummary(true),
  ...lifetimeValueAcquisitionOperations(true),
  defineLifetimeValueTouchTuples(true),
  defineLifetimeValueCohorts(true),
]

// ---------------------------------------------------------------------------
// Referring pages (the Sources card's referrer-path drill-down).
//
// The fourth family that reads `events_raw`, because nothing else carries the
// column: `referrer_path` is stored on the raw event only — the sources rollups
// group by host, and the session fact keeps the entry host but not its path. So
// it earns the exception the way the filtered family does: a hard site filter,
// a hard host list (at most `REFERRER_PATHS_MAX_HOSTS` hosts), the filtered
// family's 92-day cap, page views only, and a row cap of `limit` paths per
// host via `LIMIT n BY`.
//
// The query string, the fragment and any matrix parameter (`;jsessionid=…`)
// are cut and the path is truncated **in the statement**, so the grouping is on
// what is shown: two links to one page with different query strings are one
// row, and a value that was stored with a token in its query never leaves
// ClickHouse. `(?s)` matters: RE2's `.` stops at a newline by default, and a
// path with a `\n` after its `?` would otherwise not match at all and keep its
// whole query string. The api cuts again on the way out and also redacts token-
// and email-shaped path segments (`referrerPathForDisplay`), which a regex here
// cannot do the way `redactSensitiveText` does; it merges the rows that become
// identical, so a per-host cap here can come back as fewer rows there. The `;`
// is written `\x3B` (a ClickHouse string escape, so RE2 sees `;`) because no
// statement here may contain a literal `;` (`defineOperation`). The
// bare origin (`/`) and the empty path are dropped, because a list of them says
// nothing the host row did not — most hosts send only their origin, and for
// those this read returns no rows at all.
// ---------------------------------------------------------------------------

const REFERRER_PATH_EXPR = `substringUTF8(replaceRegexpOne(er.referrer_path, '(?s)[?#\\x3B].*', ''), 1, ${MAX_REFERRER_PATH_LENGTH})`

function referrerPathsParamsSchema(filtered: boolean) {
  const shape = {
    site_id: z.uuid(),
    from: utcInstantSchema,
    to: utcInstantSchema,
    referrer_domains: z
      .array(z.string().min(1).max(MAX_FILTER_VALUE_LENGTH))
      .min(1)
      .max(REFERRER_PATHS_MAX_HOSTS),
    limit: z.number().int().min(1).max(REFERRER_PATHS_MAX_PER_HOST).default(10),
    ...(filtered ? { filters: filtersParamSchema } : {}),
  }
  return z.strictObject(shape).superRefine((value, ctx) => {
    halfOpenSpan(value, ctx, FILTERED_MAX_SPAN_MS, 'referrer paths')
  })
}

/**
 * Visitors are `uniqExact`, as in every other read of `events_raw` here (the
 * filtered reports, entry and exit pages): the rollups store `uniqState`
 * because a state has to merge across buckets, and a raw read has no state to
 * merge, so it counts exactly over a range the 92-day cap keeps small.
 */
function defineReferrerPaths(filtered: boolean): QueryOperation {
  const source = filtered
    ? filteredEventFilter('page_views')
    : [
        'FROM events_raw AS er',
        'WHERE er.site_id = {site_id:UUID}',
        "  AND er.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
        "  AND er.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
        "  AND er.type = 'page_view'",
      ].join('\n')
  const sql = [
    'SELECT',
    '  er.referrer_domain AS referrer_domain,',
    `  ${REFERRER_PATH_EXPR} AS ref_path,`,
    '  count() AS views,',
    `  uniqExact(${FILTERED_VISITOR_EXPR}) AS visitors`,
    source,
    '  AND er.referrer_domain IN {referrer_domains:Array(String)}',
    "  AND ref_path NOT IN ('', '/')",
    'GROUP BY referrer_domain, ref_path',
    'ORDER BY referrer_domain ASC, visitors DESC, views DESC, ref_path ASC',
    'LIMIT {limit:UInt32} BY referrer_domain',
  ].join('\n')

  return defineOperation({
    id: filtered ? 'analytics.filtered_referrer_paths' : 'analytics.referrer_paths',
    summary: filtered
      ? 'Top referring pages per referrer host for sessions matching a filter set, query string and fragment removed.'
      : 'Top referring pages per referrer host, query string and fragment removed.',
    requiresSiteScope: true,
    allowRawEvents: true,
    params: referrerPathsParamsSchema(filtered),
    sql,
    maxRows: REFERRER_PATHS_MAX_HOSTS * REFERRER_PATHS_MAX_PER_HOST,
    bind: (params) => ({
      site_id: params.site_id,
      from: toClickHouseInstant(params.from),
      to: toClickHouseInstant(params.to),
      referrer_domains: toClickHouseStringArray(params.referrer_domains),
      limit: params.limit,
      ...(filtered
        ? bindFilters((params as { filters: readonly BoundFilter[] }).filters, params, 'events')
        : {}),
    }),
  })
}

const referrerPathOperations: readonly QueryOperation[] = [
  defineReferrerPaths(false),
  defineReferrerPaths(true),
]

// ---------------------------------------------------------------------------
// Outbound links: where visitors went when they left by a link.
//
// The tracker records a click on a link to another site as the reserved custom
// event `oa:outbound_link`, and the collector stores exactly two properties on
// it: `host` (the canonical destination host) and `url` (host and path,
// redacted, at most 100 characters — `packages/domain/src/outbound.ts`). So the
// unfiltered read needs no table of its own: it is the custom-event property
// rollup (ClickHouse migration 0030), which already keeps `(event name, key,
// value)` with counts and a visitor state, at the same 15-minute and UTC-day
// grains every other report reads.
//
//   - `host` empty: one row per destination host, from the `host` key.
//   - `host` named: one row per URL under it, from the `url` key, matched as
//     the host itself (a bare origin) or the host followed by `/`. Matching
//     on the stored URL rather than joining on the host is what keeps this a
//     rollup read: the rollup has no row that carries both keys.
//
// Visitors merge the stored `uniq` states, so a visitor who clicked two links
// to one host is one visitor on the host row, as in every rollup report.
//
// A filtered read cannot use the rollup — a filter selects sessions and the
// rollup has none — so it reads the raw events through the filtered family's
// session selection (`filteredEventFilter`, `bindFilters`), 92-day cap and
// `uniqExact`, which is what every other card under a filter chip already
// does. It is a read that counts EVENTS, so its session window opens a session
// cap before `from`. Every filter dimension applies, session attributes and
// event-scoped clauses (page, hostname, event) alike, `oa:` events included:
// `event is oa:outbound_link` selects the sessions that left by a link. The
// event name is bound rather than spliced, like every other value here.
// ---------------------------------------------------------------------------

function outboundLinksParamsSchema(options: {
  filtered: boolean
  maxRangeMs: number
  alignment: RangeAlignment
}) {
  const shape = {
    site_id: z.uuid(),
    from: utcInstantSchema,
    to: utcInstantSchema,
    host: z.string().max(MAX_FILTER_VALUE_LENGTH).default(''),
    limit: z.number().int().min(1).max(OUTBOUND_LINKS_MAX_ROWS).default(10),
    // The filtered family's own schema: every dimension, operator and
    // event-scoped clause the other breakdowns take, with the same caps.
    ...(options.filtered ? { filters: filtersParamSchema } : {}),
  }
  return z.strictObject(shape).superRefine((value, ctx) => {
    halfOpenSpan(value, ctx, options.maxRangeMs, 'outbound links')
    if (!isAligned(options.alignment, value.from) || !isAligned(options.alignment, value.to)) {
      ctx.addIssue({
        code: 'custom',
        message: `range endpoints must align to a UTC ${ALIGNMENT_LABEL[options.alignment]} boundary`,
      })
    }
  })
}

const OUTBOUND_ORDER = [
  'GROUP BY destination',
  'ORDER BY visitors DESC, clicks DESC, destination ASC',
  'LIMIT {limit:UInt32}',
]

function defineOutboundLinks(definition: {
  id: string
  table: string
  source: RollupResolution
  alignment: RangeAlignment
  summary: string
}): QueryOperation {
  return defineOperation({
    id: definition.id,
    summary: definition.summary,
    requiresSiteScope: true,
    params: outboundLinksParamsSchema({
      filtered: false,
      maxRangeMs: maxRangeFor[definition.source],
      alignment: definition.alignment,
    }),
    sql: [
      'SELECT',
      '  t.property_value AS destination,',
      '  sum(t.events) AS clicks,',
      '  uniqMerge(t.visitors) AS visitors',
      `FROM ${definition.table} AS t`,
      RANGE_FILTER,
      '  AND t.event_name = {event_name:String}',
      "  AND t.property_key = if({host:String} = '', 'host', 'url')",
      "  AND ({host:String} = ''",
      '    OR t.property_value = {host:String}',
      "    OR startsWith(t.property_value, concat({host:String}, '/')))",
      ...OUTBOUND_ORDER,
    ].join('\n'),
    maxRows: OUTBOUND_LINKS_MAX_ROWS,
    bind: (params) => ({
      site_id: params.site_id,
      from: toClickHouseInstant(params.from),
      to: toClickHouseInstant(params.to),
      event_name: OUTBOUND_LINK_EVENT,
      host: params.host,
      limit: params.limit,
    }),
  })
}

const OUTBOUND_HOST_EXPR = "JSONExtractString(er.properties, 'host')"

const filteredOutboundLinksOperation = defineOperation({
  id: 'analytics.filtered_outbound_links',
  summary:
    'Outbound-link destinations (hosts, or the URLs under one host) for sessions matching a filter set.',
  requiresSiteScope: true,
  allowRawEvents: true,
  params: outboundLinksParamsSchema({
    filtered: true,
    maxRangeMs: FILTERED_MAX_SPAN_MS,
    alignment: 'quarter',
  }),
  sql: [
    'SELECT',
    `  if({host:String} = '', ${OUTBOUND_HOST_EXPR}, JSONExtractString(er.properties, 'url')) AS destination,`,
    '  count() AS clicks,',
    `  uniqExact(${FILTERED_VISITOR_EXPR}) AS visitors`,
    filteredEventFilter('named'),
    '  AND er.name = {event_name:String}',
    `  AND ({host:String} = '' OR ${OUTBOUND_HOST_EXPR} = {host:String})`,
    "  AND destination != ''",
    ...OUTBOUND_ORDER,
  ].join('\n'),
  maxRows: OUTBOUND_LINKS_MAX_ROWS,
  bind: (params) => ({
    site_id: params.site_id,
    from: toClickHouseInstant(params.from),
    to: toClickHouseInstant(params.to),
    event_name: OUTBOUND_LINK_EVENT,
    host: params.host,
    limit: params.limit,
    ...bindFilters((params as { filters: readonly BoundFilter[] }).filters, params, 'events'),
  }),
})

const outboundLinkOperations: readonly QueryOperation[] = [
  defineOutboundLinks({
    id: 'analytics.outbound_links_hour',
    table: 'custom_event_properties_15m',
    source: '15m',
    alignment: 'quarter',
    summary:
      'Outbound-link destinations (hosts, or the URLs under one host) with clicks and visitors. 15m rollup.',
  }),
  defineOutboundLinks({
    id: 'analytics.outbound_links_day',
    table: 'custom_event_properties_1d',
    source: '1d',
    alignment: 'day',
    summary:
      'Outbound-link destinations (hosts, or the URLs under one host) with clicks and visitors. UTC-day rollup.',
  }),
  filteredOutboundLinksOperation,
]

// ---------------------------------------------------------------------------
// Google Search Console (ClickHouse 0032).
//
// Reads of `search_console_rows`, the rows the worker read from Google's
// Search Analytics API. Not a rollup of `events_raw` and not a fact of ours:
// Google's own numbers, by Pacific day, for the property the site's
// connection names.
//
// Two rules every read here keeps, both 0032's:
//
//   * the property is bound, not optional. The api passes the connection's
//     current property, so rows of a property the site no longer reads (a
//     switch, a disconnect) are never returned;
//   * per (dataset, day), only the rows of the highest generation count. A
//     day re-read with fewer rows than before must not leave the missing ones
//     counted, merged or not, so the generation filter is a subquery and
//     never `FINAL`. A re-read with NO rows counts too: the worker writes a
//     generation marker for every read, and the highest generation is taken
//     over the markers and the rows together (`searchConsoleCurrentRows`).
//
// Position is Google's average per row. Summed across rows (days, or the URLs
// of one page) it is weighted by impressions: `position_weight` is the sum of
// position x impressions, and the api divides.
// ---------------------------------------------------------------------------

/** The longest day range one read takes: Google keeps sixteen months. */
const SEARCH_CONSOLE_MAX_SPAN_DAYS = 550
const SEARCH_CONSOLE_DAY = /^\d{4}-\d{2}-\d{2}$/
/** The datasets a top-N read can name, and the column that is its key. */
const SEARCH_CONSOLE_REPORTS = [
  { slug: 'query', dataset: 'query', key: 'r.query' },
  { slug: 'page', dataset: 'page', key: 'r.page' },
  { slug: 'country', dataset: 'country', key: 'r.country' },
  { slug: 'device', dataset: 'device', key: 'r.device' },
] as const

function searchConsoleRangeShape<T extends z.ZodRawShape>(extra: T) {
  return z
    .strictObject({
      site_id: z.uuid(),
      property: z.string().min(1).max(2048),
      from_day: z.string().regex(SEARCH_CONSOLE_DAY),
      to_day: z.string().regex(SEARCH_CONSOLE_DAY),
      ...extra,
    })
    .superRefine((parsed, ctx) => {
      const value = parsed as unknown as { from_day: string; to_day: string }
      const from = Date.parse(`${value.from_day}T00:00:00Z`)
      const to = Date.parse(`${value.to_day}T00:00:00Z`)
      if (Number.isNaN(from) || Number.isNaN(to)) {
        ctx.addIssue({ code: 'custom', message: 'from_day and to_day must be calendar days' })
        return
      }
      if (from > to) ctx.addIssue({ code: 'custom', message: 'from_day must not be after to_day' })
      if ((to - from) / MS_PER_DAY + 1 > SEARCH_CONSOLE_MAX_SPAN_DAYS) {
        ctx.addIssue({
          code: 'custom',
          message: `search console range exceeds ${String(SEARCH_CONSOLE_MAX_SPAN_DAYS)} days`,
        })
      }
    })
}

/**
 * The current rows of one dataset in the range, as `r`.
 *
 * A day's current generation is the highest among the dataset's rows **and its
 * generation markers** (`SEARCH_CONSOLE_GENERATION_DATASET`, one per read of a
 * dataset and day, `query` naming the dataset). A read that returned nothing
 * left only a marker, at a generation no row carries, so that day selects no
 * row at all, which is the answer Google gave. Taking the maximum from the rows
 * alone kept reporting the rows of the read before it. Only rows of the
 * dataset are selected; a marker is never one.
 */
function searchConsoleCurrentRows(dataset: string): string {
  const range = (alias: string) =>
    [
      `${alias}.site_id = {site_id:UUID}`,
      `${alias}.property = {property:String}`,
      `${alias}.date >= toDate({from_day:String})`,
      `${alias}.date <= toDate({to_day:String})`,
    ].join(' AND ')
  return [
    'FROM search_console_rows AS r',
    `WHERE ${range('r')}`,
    `  AND r.dataset = '${dataset}'`,
    '  AND (r.date, r.generation) IN (',
    '    SELECT g.date, max(g.generation)',
    '    FROM search_console_rows AS g',
    `    WHERE ${range('g')}`,
    `      AND (g.dataset = '${dataset}'`,
    `        OR (g.dataset = '${SEARCH_CONSOLE_GENERATION_DATASET}' AND g.query = '${dataset}'))`,
    '    GROUP BY g.date',
    '  )',
  ].join('\n')
}

const SEARCH_CONSOLE_MEASURES = [
  '  sum(r.clicks) AS clicks,',
  '  sum(r.impressions) AS impressions,',
  '  sum(r.position * r.impressions) AS position_weight',
].join('\n')

const searchConsoleTotalsOperation = defineOperation({
  id: 'analytics.search_console_totals',
  summary:
    'Search Console clicks, impressions and position weight per Pacific day, from the totals read that counts anonymized queries.',
  requiresSiteScope: true,
  params: searchConsoleRangeShape({}),
  sql: [
    'SELECT',
    '  toString(r.date) AS date,',
    SEARCH_CONSOLE_MEASURES,
    searchConsoleCurrentRows('totals'),
    'GROUP BY r.date',
    'ORDER BY r.date ASC',
  ].join('\n'),
  maxRows: SEARCH_CONSOLE_MAX_SPAN_DAYS,
  bind: (params) => ({
    site_id: params.site_id,
    property: params.property,
    from_day: params.from_day,
    to_day: params.to_day,
  }),
})

function defineSearchConsoleReport(
  report: (typeof SEARCH_CONSOLE_REPORTS)[number],
): QueryOperation {
  return defineOperation({
    id: `analytics.search_console_${report.slug}`,
    summary: `Search Console top ${report.slug} rows over a day range; optionally only the named keys.`,
    requiresSiteScope: true,
    params: searchConsoleRangeShape({
      limit: z.number().int().min(1).max(TOP_N_MAX).default(TOP_N_DEFAULT),
      // The comparison read names the keys the current range returned, so the
      // previous range is read for exactly those rows.
      keys: z.array(z.string().max(2048)).max(TOP_N_MAX).optional(),
    }),
    sql: [
      'SELECT',
      `  ${report.key} AS key,`,
      SEARCH_CONSOLE_MEASURES,
      searchConsoleCurrentRows(report.dataset),
      `  AND ({use_keys:UInt8} = 0 OR ${report.key} IN {keys:Array(String)})`,
      'GROUP BY key',
      'ORDER BY clicks DESC, impressions DESC, key ASC',
      'LIMIT {limit:UInt32}',
    ].join('\n'),
    maxRows: TOP_N_MAX,
    bind: (params) => ({
      site_id: params.site_id,
      property: params.property,
      from_day: params.from_day,
      to_day: params.to_day,
      limit: params.limit,
      use_keys: params.keys === undefined ? 0 : 1,
      keys: toClickHouseStringArray(params.keys ?? []),
    }),
  })
}

const searchConsolePageQueriesOperation = defineOperation({
  id: 'analytics.search_console_page_queries',
  summary:
    'Search Console top queries for one page URL, from the query-and-page read; optionally only the named queries.',
  requiresSiteScope: true,
  params: searchConsoleRangeShape({
    page: z.string().min(1).max(2048),
    limit: z.number().int().min(1).max(TOP_N_MAX).default(TOP_N_DEFAULT),
    // As on the top-N reports: the comparison read names the queries the
    // current range returned, so the previous range is read for exactly
    // those, not for its own top N.
    keys: z.array(z.string().max(2048)).max(TOP_N_MAX).optional(),
  }),
  sql: [
    'SELECT',
    '  r.query AS key,',
    SEARCH_CONSOLE_MEASURES,
    searchConsoleCurrentRows('query_page'),
    '  AND r.page = {page:String}',
    '  AND ({use_keys:UInt8} = 0 OR r.query IN {keys:Array(String)})',
    'GROUP BY key',
    'ORDER BY clicks DESC, impressions DESC, key ASC',
    'LIMIT {limit:UInt32}',
  ].join('\n'),
  maxRows: TOP_N_MAX,
  bind: (params) => ({
    site_id: params.site_id,
    property: params.property,
    from_day: params.from_day,
    to_day: params.to_day,
    page: params.page,
    limit: params.limit,
    use_keys: params.keys === undefined ? 0 : 1,
    keys: toClickHouseStringArray(params.keys ?? []),
  }),
})

const searchConsoleOperations: readonly QueryOperation[] = [
  searchConsoleTotalsOperation,
  ...SEARCH_CONSOLE_REPORTS.map(defineSearchConsoleReport),
  searchConsolePageQueriesOperation,
]

// ---------------------------------------------------------------------------
// AI crawler hits (ClickHouse migration 0033).
//
// Live hits come from `crawler_hits_15m`. History adds day counts. The
// rollup is exactly additive (one `sum`, no uniq state), so a range total is a
// plain sum over quarter-hour buckets and no raw read is ever needed. None of
// them touches a visitor table, and the visitor operations above never touch
// these -- a crawler hit is not an event, on the read side as on the write.
//
// `verdicts` is required and never defaulted here. Which verdicts a number
// includes is the difference between "GPTBot fetched this" and "something
// calling itself GPTBot fetched this", and the api states its choice
// (verified by default) rather than inheriting one from SQL.
//
// `purpose` and `crawler` are optional filters spelled as "empty means all",
// because the statement is a constant: one SQL per operation, two bound
// strings, instead of four operations per shape.
// ---------------------------------------------------------------------------

/** A year and a day: the longest window the Crawlers report offers. */
const CRAWLER_MAX_SPAN_MS = 367 * MS_PER_DAY
/** Past this the hourly series would be more points than a chart can use. */
const CRAWLER_HOURLY_MAX_SPAN_MS = 8 * MS_PER_DAY
const CRAWLER_SUMMARY_MAX_ROWS = 2_000
const CRAWLER_TIMESERIES_MAX_ROWS = 20_000
const CRAWLER_PAGES_MAX_ROWS = TOP_N_MAX
const CRAWLER_PAGE_COMPANIES_MAX_ROWS = 5_000
const AI_REFERRAL_LANDINGS_MAX_ROWS = 5_000
const AI_REFERRAL_MAX_NEEDLES = 100

const CRAWLER_VERDICT_VALUES = ['verified', 'unverified', 'unknown'] as const
const CRAWLER_PURPOSE_VALUES = ['answer', 'index', 'train', 'other'] as const

const crawlerVerdictsSchema = z
  .array(z.enum(CRAWLER_VERDICT_VALUES))
  .min(1)
  .max(CRAWLER_VERDICT_VALUES.length)
  .refine((values) => new Set(values).size === values.length, {
    message: 'verdicts must not repeat a value',
  })

function crawlerParamsSchema<TExtra extends z.ZodRawShape>(extra: TExtra, maxSpanMs: number) {
  return z
    .strictObject({
      site_id: z.uuid(),
      from: utcInstantSchema,
      to: utcInstantSchema,
      verdicts: crawlerVerdictsSchema,
      ...extra,
    })
    .superRefine((value, ctx) => {
      halfOpenSpan(value as { from: string; to: string }, ctx, maxSpanMs, 'crawler')
    })
}

const CRAWLER_RANGE_FILTER = [
  'FROM crawler_hits_15m AS t',
  'WHERE t.site_id = {site_id:UUID}',
  "  AND t.bucket_start >= toDateTime64({from:String}, 3, 'UTC')",
  "  AND t.bucket_start < toDateTime64({to:String}, 3, 'UTC')",
  '  AND t.verdict IN {verdicts:Array(String)}',
].join('\n')

// The rollup retains keys but not directory versions. Correct these two
// version-one classifications everywhere, including filtered page reads.
const CRAWLER_PURPOSE = "if(t.crawler IN ('googlebot','bingbot'), 'index', t.purpose)"
const CRAWLER_PURPOSE_FILTER = `  AND ({purpose:String} = '' OR ${CRAWLER_PURPOSE} = {purpose:String})`
const CRAWLER_CRAWLER_FILTER = "  AND ({crawler:String} = '' OR t.crawler = {crawler:String})"

const crawlerPurposeParam = z.enum(CRAWLER_PURPOSE_VALUES).optional()
const crawlerKeyParam = z
  .string()
  .regex(/^[a-z0-9-]{1,64}$/)
  .optional()

/**
 * Everything the card's header, tabs and crawler list need, in one read: hits
 * by crawler, purpose, verdict and status class. Bounded by the directory, not
 * by traffic -- about forty crawlers, three verdicts and five status classes.
 *
 * `verdicts` is deliberately all three for this one in practice: the api asks
 * once and derives both the shown figure and the "spoofed" figure beside it.
 */
const crawlerSummaryOperation = defineOperation({
  id: 'analytics.crawler_summary',
  summary:
    'AI crawler hits by crawler, company, purpose, verdict and status class (crawler_hits_15m).',
  requiresSiteScope: true,
  params: crawlerParamsSchema({}, CRAWLER_MAX_SPAN_MS),
  sql: [
    'SELECT',
    '  t.crawler AS crawler,',
    '  t.company AS company,',
    `  ${CRAWLER_PURPOSE} AS purpose,`,
    "  '' AS crawler_name,",
    '  t.verdict AS verdict,',
    '  t.status_class AS status_class,',
    '  sum(t.hits) AS hits',
    CRAWLER_RANGE_FILTER,
    'GROUP BY crawler, company, purpose, verdict, status_class',
    'ORDER BY hits DESC, crawler ASC, verdict ASC, status_class ASC',
  ].join('\n'),
  maxRows: CRAWLER_SUMMARY_MAX_ROWS,
  bind: (params) => ({
    site_id: params.site_id,
    from: toClickHouseInstant(params.from),
    to: toClickHouseInstant(params.to),
    verdicts: toClickHouseStringArray(params.verdicts),
  }),
})

function defineCrawlerTimeseries(grain: 'hour' | 'day'): QueryOperation {
  const bucket =
    grain === 'hour'
      ? 'toStartOfHour(t.bucket_start, {tz:String})'
      : 'toStartOfDay(t.bucket_start, {tz:String})'
  return defineOperation({
    id: `analytics.crawler_timeseries_${grain}`,
    summary: `AI crawler hits per ${grain} and crawler, in the requested timezone (crawler_hits_15m).`,
    requiresSiteScope: true,
    params: crawlerParamsSchema(
      { timezone: timezoneSchema, purpose: crawlerPurposeParam },
      grain === 'hour' ? CRAWLER_HOURLY_MAX_SPAN_MS : CRAWLER_MAX_SPAN_MS,
    ),
    sql: [
      'SELECT',
      `  ${bucketUtc(bucket)} AS bucket,`,
      '  t.crawler AS crawler,',
      '  sum(t.hits) AS hits',
      CRAWLER_RANGE_FILTER,
      CRAWLER_PURPOSE_FILTER,
      'GROUP BY bucket, crawler',
      'ORDER BY bucket ASC, crawler ASC',
    ].join('\n'),
    maxRows: CRAWLER_TIMESERIES_MAX_ROWS,
    bind: (params) => ({
      site_id: params.site_id,
      from: toClickHouseInstant(params.from),
      to: toClickHouseInstant(params.to),
      verdicts: toClickHouseStringArray(params.verdicts),
      tz: params.timezone,
      purpose: params.purpose ?? '',
    }),
  })
}

/**
 * The most-fetched paths: hits, how many distinct crawlers asked, and how many
 * of the answers were errors. `error_hits` is 4xx and 5xx together -- the one
 * thing an owner acts on from this list is "a crawler keeps asking for a page
 * I am refusing or breaking".
 */
const crawlerPagesOperation = defineOperation({
  id: 'analytics.crawler_pages',
  summary: 'Top paths by AI crawler hits, with distinct crawlers and error hits.',
  requiresSiteScope: true,
  params: crawlerParamsSchema(
    {
      purpose: crawlerPurposeParam,
      crawler: crawlerKeyParam,
      limit: z.number().int().min(1).max(CRAWLER_PAGES_MAX_ROWS).default(TOP_N_DEFAULT),
    },
    CRAWLER_MAX_SPAN_MS,
  ),
  sql: [
    'SELECT',
    '  t.path AS path,',
    '  sum(t.hits) AS hits,',
    '  uniqExact(t.crawler) AS crawlers,',
    '  sumIf(t.hits, t.status_class >= 4) AS error_hits',
    CRAWLER_RANGE_FILTER,
    CRAWLER_PURPOSE_FILTER,
    CRAWLER_CRAWLER_FILTER,
    'GROUP BY path',
    'ORDER BY hits DESC, path ASC',
    'LIMIT {limit:UInt32}',
  ].join('\n'),
  maxRows: CRAWLER_PAGES_MAX_ROWS,
  bind: (params) => ({
    site_id: params.site_id,
    from: toClickHouseInstant(params.from),
    to: toClickHouseInstant(params.to),
    verdicts: toClickHouseStringArray(params.verdicts),
    purpose: params.purpose ?? '',
    crawler: params.crawler ?? '',
    limit: params.limit,
  }),
})

/**
 * Hits per path and company: the "crawled" half of crawled-vs-sent. The api
 * joins it, by path and company, with the landings read below.
 */
const crawlerPageCompaniesOperation = defineOperation({
  id: 'analytics.crawler_page_companies',
  summary: 'AI crawler hits per path and company.',
  requiresSiteScope: true,
  params: crawlerParamsSchema(
    {
      limit: z.number().int().min(1).max(CRAWLER_PAGE_COMPANIES_MAX_ROWS).default(1_000),
    },
    CRAWLER_MAX_SPAN_MS,
  ),
  sql: [
    'SELECT',
    '  t.path AS path,',
    '  t.company AS company,',
    '  sum(t.hits) AS hits',
    CRAWLER_RANGE_FILTER,
    'GROUP BY path, company',
    'ORDER BY hits DESC, path ASC, company ASC',
    'LIMIT {limit:UInt32}',
  ].join('\n'),
  maxRows: CRAWLER_PAGE_COMPANIES_MAX_ROWS,
  bind: (params) => ({
    site_id: params.site_id,
    from: toClickHouseInstant(params.from),
    to: toClickHouseInstant(params.to),
    verdicts: toClickHouseStringArray(params.verdicts),
    limit: params.limit,
  }),
})

/**
 * Landings that could be AI referrals: the "sent visitors" half.
 *
 * A page view carries a `referrer_domain` only when it arrived from outside
 * (an internal navigation is a self-referral and stores none, ADR-0028), so a
 * page view whose referrer is an assistant is a landing on that page. A click
 * from an assistant's app arrives with no referrer and the assistant's utm tag
 * instead, which is the second branch.
 *
 * **This is a pre-filter, not the classification.** `needles` is the channel
 * classifier's own host and tag lists, matched as substrings, so the row set
 * is a superset; the api runs every tuple through `classifyChannel` and keeps
 * exactly the ones the AI referrals card counts. Doing the membership test in
 * SQL would be a second copy of a rule that has precedence in it (a paid or
 * email tag outranks an assistant's).
 *
 * Reads `events_raw`, because no rollup keys a source by page; bounded to the
 * 92 days every raw read here is.
 */
const aiReferralLandingsOperation = defineOperation({
  id: 'analytics.ai_referral_landings',
  summary:
    'Landing page views per path and source tuple, pre-filtered to candidate AI referrals (events_raw).',
  requiresSiteScope: true,
  allowRawEvents: true,
  params: z
    .strictObject({
      site_id: z.uuid(),
      from: utcInstantSchema,
      to: utcInstantSchema,
      needles: z
        .array(
          z
            .string()
            .min(2)
            .max(64)
            .regex(/^[a-z0-9.]+$/),
        )
        .min(1)
        .max(AI_REFERRAL_MAX_NEEDLES),
    })
    .superRefine((value, ctx) => {
      halfOpenSpan(value, ctx, FILTERED_MAX_SPAN_MS, 'ai referral landings')
    }),
  sql: [
    'SELECT',
    '  er.page_path AS page_path,',
    '  er.referrer_domain AS referrer_domain,',
    '  er.utm_source AS utm_source,',
    '  er.utm_medium AS utm_medium,',
    '  count() AS views,',
    `  uniqExact(${FILTERED_VISITOR_EXPR}) AS visitors`,
    'FROM events_raw AS er',
    'WHERE er.site_id = {site_id:UUID}',
    "  AND er.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
    "  AND er.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
    "  AND er.type = 'page_view'",
    '  AND (',
    "    (er.referrer_domain != '' AND multiSearchAny(lowerUTF8(er.referrer_domain), {needles:Array(String)}))",
    "    OR (er.referrer_domain = '' AND (er.utm_source != '' OR er.utm_medium != '')",
    "      AND multiSearchAny(replaceRegexpAll(lowerUTF8(concat(er.utm_source, '|', er.utm_medium)), '[^a-z0-9.|]', ''), {needles:Array(String)}))",
    '  )',
    'GROUP BY page_path, referrer_domain, utm_source, utm_medium',
    'ORDER BY visitors DESC, views DESC, page_path ASC, referrer_domain ASC, utm_source ASC, utm_medium ASC',
    `LIMIT ${AI_REFERRAL_LANDINGS_MAX_ROWS}`,
  ].join('\n'),
  maxRows: AI_REFERRAL_LANDINGS_MAX_ROWS,
  bind: (params) => ({
    site_id: params.site_id,
    from: toClickHouseInstant(params.from),
    to: toClickHouseInstant(params.to),
    needles: toClickHouseStringArray(params.needles),
  }),
})

const crawlerOperations: readonly QueryOperation[] = [
  crawlerSummaryOperation,
  defineCrawlerTimeseries('hour'),
  defineCrawlerTimeseries('day'),
  crawlerPagesOperation,
  crawlerPageCompaniesOperation,
  aiReferralLandingsOperation,
]

const filteredOperations: readonly QueryOperation[] = [
  ...filteredOverviewOperations,
  ...filteredTimeseriesOperations,
  ...filteredReportOperations,
  ...filteredPageSessionOperations,
  ...filteredSessionOperations,
  ...filteredCustomEventPropertyOperations,
  defineSourceTuples('analytics.session_source_tuples'),
  defineSourceTuples('analytics.payment_source_tuples'),
  ...filteredRevenueOperations,
]

const OPERATIONS: readonly QueryOperation[] = [
  clickhouseRoundtripOperation,
  ...timeseriesOperations,
  ...overviewOperations,
  ...reportOperations,
  ...customEventSampleOperations,
  ...customEventPropertyOperations,
  ...importedReportOperations,
  ...sessionOperations,
  ...pageSessionOperations,
  ...funnelOperations(),
  ...recentVisitorOperations,
  ...visitorProfileOperations(),
  ...filteredOperations,
  ...visitorTypeOperations,
  ...referrerPathOperations,
  ...outboundLinkOperations,
  ...revenueOperations,
  ...revenueAttributionOperations,
  ...subscriptionOperations,
  ...revenueRecurringOperations,
  ...lifetimeValueOperations,
  ...searchConsoleOperations,
  ...siteCardOperations,
  ...crawlerOperations,
  freshnessOperation,
]

export const QUERY_OPERATIONS: ReadonlyMap<string, QueryOperation> = new Map(
  OPERATIONS.map((operation) => [operation.id, operation]),
)

export function historyPlan(id: string) {
  return historyPlans.get(id)
}

export function findOperation(id: string): QueryOperation | undefined {
  return QUERY_OPERATIONS.get(id)
}

export const queryRequestSchema = z.strictObject({
  operation: z.string().min(1).max(64),
  // Left as `unknown` on purpose: the operation's own schema is the only thing
  // allowed to interpret it, and it does so after the ID is known to be allowed.
  params: z.unknown().optional(),
  /**
   * The caller's cache generation for this site (ADR-0030, decision 6).
   *
   * The api sources it from `sites.config_version`, which every lifecycle
   * transition bumps, and the gateway mixes it into the cache key — so cached
   * entries for the previous version become unreachable garbage the LRU evicts,
   * without an invalidation channel that could only ever reach one instance.
   *
   * It is a *cache* input and nothing else: it is never bound into SQL, never
   * reaches an operation's parameter schema, and an absent value behaves exactly
   * as version 0 did. Optional because this schema is a `strictObject` and the
   * deploy order is gateway-before-api — the new gateway must accept a body from
   * the old api, which never sends it.
   */
  history: z.strictObject({ run: z.uuid(), cutover: utcInstantSchema }).optional(),
  cache_epoch: z.number().int().nonnegative().optional(),
})

export type QueryRequest = z.infer<typeof queryRequestSchema>
