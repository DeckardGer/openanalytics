import type { components } from '@openanalytics/contracts'
import {
  MAX_FUNNEL_RANGE_MS,
  ctrOf,
  daysBetween,
  joinLandingPages,
  previousSearchConsoleDayRange,
  searchConsoleDayRange,
  searchConsolePagePath,
  shiftUtcDate,
  type SearchConsoleReportDimension,
} from '@openanalytics/domain'
import type { AnalyticsGateway } from '../gateway-client.ts'

type Schemas = components['schemas']

/**
 * Google Search Console reads (ClickHouse 0032), for `AnalyticsService`.
 *
 * Kept in their own module, beside the service rather than inside it, so the
 * fork's rebases of the service touch one import and one block. Every read
 * here goes through the gateway like every other analytics read; the api adds
 * the parts a statement cannot: the connection's property (from Postgres), the
 * Pacific-day cut of the dashboard's range, the comparison range, and the
 * landing-page join to the site's own entry visitors and revenue.
 */

/** What the route read from Postgres: the property and the sync state. */
export interface SearchConsoleReadConnection {
  readonly status: 'active' | 'needs_reconnect'
  readonly property: string
  readonly syncedThrough: string | null
  readonly historyFrom: string | null
  readonly historyComplete: boolean
  readonly lastError: Schemas['SearchConsoleError'] | null
}

/** The gateway's cap on one read's day span (`SEARCH_CONSOLE_MAX_SPAN_DAYS`). */
const MAX_SPAN_DAYS = 550
/** Revenue by entry page reads at most this many days (the hour-rollup cap). */
const REVENUE_MAX_SPAN_MS = 400 * 86_400_000
const QUARTER_HOUR_MS = 15 * 60_000
/** Google's rows per landing-page read, before grouping by path. */
const LANDING_PAGE_ROWS = 500

function num(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : 0
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : String(value ?? '')
}

function metrics(clicks: number, impressions: number, positionWeight: number) {
  return {
    clicks,
    impressions,
    ctr: ctrOf(clicks, impressions),
    position: impressions > 0 ? positionWeight / impressions : null,
  }
}

function connectionJson(connection: SearchConsoleReadConnection | null) {
  if (connection === null) return null
  return {
    status: connection.status,
    property: connection.property,
    synced_through: connection.syncedThrough,
    history_from: connection.historyFrom,
    history_complete: connection.historyComplete,
    last_error: connection.lastError,
  }
}

/**
 * The days a range reads, capped to the gateway's span by moving the start:
 * an "all time" range asks for what Google keeps, which is less.
 */
function dayRange(req: { from: string; to: string; timezone: string }) {
  const { fromDay, toDay } = searchConsoleDayRange(req)
  const earliest = shiftUtcDate(toDay, -(MAX_SPAN_DAYS - 1))
  return { fromDay: fromDay < earliest ? earliest : fromDay, toDay }
}

export interface SearchConsoleReportRequest {
  readonly siteId: string
  readonly cacheEpoch: number
  readonly connection: SearchConsoleReadConnection | null
  readonly from: string
  readonly to: string
  readonly timezone: string
  readonly dimension: SearchConsoleReportDimension
  /** With `dimension: 'query'`, narrow to the queries of one page URL. */
  readonly page: string | null
  readonly compare: boolean
  readonly limit: number
}

type ReadRow = { key: string; clicks: number; impressions: number; positionWeight: number }

export async function searchConsoleReport(
  gateway: AnalyticsGateway,
  req: SearchConsoleReportRequest,
): Promise<Schemas['SearchConsoleReportResponse']> {
  const { fromDay, toDay } = dayRange(req)
  const page = req.dimension === 'query' ? req.page : null
  const empty = metrics(0, 0, 0)
  if (req.connection === null) {
    return {
      connection: null,
      dimension: req.dimension,
      page,
      from_day: fromDay,
      to_day: toDay,
      totals: empty,
      timeseries: [],
      rows: [],
      comparison: null,
    }
  }
  const base = {
    site_id: req.siteId,
    property: req.connection.property,
  }
  const options = { cacheEpoch: req.cacheEpoch }

  const readRows = async (
    range: { fromDay: string; toDay: string },
    keys: readonly string[] | null,
  ): Promise<ReadRow[]> => {
    const result =
      page !== null
        ? await gateway.query<Record<string, unknown>>(
            'analytics.search_console_page_queries',
            {
              ...base,
              from_day: range.fromDay,
              to_day: range.toDay,
              page,
              limit: keys === null ? req.limit : Math.max(1, keys.length),
              ...(keys === null ? {} : { keys }),
            },
            options,
          )
        : await gateway.query<Record<string, unknown>>(
            `analytics.search_console_${req.dimension}`,
            {
              ...base,
              from_day: range.fromDay,
              to_day: range.toDay,
              limit: keys === null ? req.limit : Math.max(1, keys.length),
              ...(keys === null ? {} : { keys }),
            },
            options,
          )
    return result.rows.map((row) => ({
      key: str(row['key']),
      clicks: num(row['clicks']),
      impressions: num(row['impressions']),
      positionWeight: num(row['position_weight']),
    }))
  }
  const readTotals = async (range: { fromDay: string; toDay: string }) => {
    const result = await gateway.query<Record<string, unknown>>(
      'analytics.search_console_totals',
      { ...base, from_day: range.fromDay, to_day: range.toDay },
      options,
    )
    return result.rows.map((row) => ({
      date: str(row['date']),
      clicks: num(row['clicks']),
      impressions: num(row['impressions']),
      positionWeight: num(row['position_weight']),
    }))
  }
  const sum = (days: { clicks: number; impressions: number; positionWeight: number }[]) =>
    metrics(
      days.reduce((n, d) => n + d.clicks, 0),
      days.reduce((n, d) => n + d.impressions, 0),
      days.reduce((n, d) => n + d.positionWeight, 0),
    )

  const range = { fromDay, toDay }
  const [rows, days] = await Promise.all([readRows(range, null), readTotals(range)])

  let comparison: Schemas['SearchConsoleReportResponse']['comparison'] = null
  const previousByKey = new Map<string, ReadRow>()
  if (req.compare) {
    const previous = previousSearchConsoleDayRange(range)
    // The previous range is read for exactly the keys this range returned,
    // on the page-scoped read as on the others. Read as its own top N, a
    // query that rose into this range's top N would have no previous value
    // and be shown as new.
    const [previousRows, previousDays] = await Promise.all([
      rows.length > 0
        ? readRows(
            previous,
            rows.map((row) => row.key),
          )
        : Promise.resolve([]),
      readTotals(previous),
    ])
    for (const row of previousRows) previousByKey.set(row.key, row)
    comparison = { from_day: previous.fromDay, to_day: previous.toDay, totals: sum(previousDays) }
  }

  return {
    connection: connectionJson(req.connection),
    dimension: req.dimension,
    page,
    from_day: fromDay,
    to_day: toDay,
    totals: sum(days),
    timeseries: days.map((day) => ({
      date: day.date,
      ...metrics(day.clicks, day.impressions, day.positionWeight),
    })),
    rows: rows.map((row) => {
      const before = previousByKey.get(row.key)
      return {
        key: row.key,
        ...metrics(row.clicks, row.impressions, row.positionWeight),
        previous:
          before === undefined
            ? null
            : metrics(before.clicks, before.impressions, before.positionWeight),
      }
    }),
    comparison,
  }
}

export interface SearchConsoleLandingPagesRequest {
  readonly siteId: string
  readonly cacheEpoch: number
  readonly connection: SearchConsoleReadConnection | null
  readonly reportingCurrency: string
  readonly from: string
  readonly to: string
  readonly timezone: string
  readonly limit: number
  /** Whether the caller may read revenue (owner-only). */
  readonly withRevenue: boolean
}

/** A range snapped outward to quarter hours, the alignment the fact reads need. */
function quarterRange(req: { from: string; to: string }) {
  const from = Math.floor(Date.parse(req.from) / QUARTER_HOUR_MS) * QUARTER_HOUR_MS
  const to = Math.ceil(Date.parse(req.to) / QUARTER_HOUR_MS) * QUARTER_HOUR_MS
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), spanMs: to - from }
}

/**
 * Google's top pages beside the site's entry visitors and last-touch revenue.
 *
 * Three reads. Google's pages first; then, both bound to the paths those pages
 * have, the entry visitors (session facts, 92 days at most) and the revenue
 * by entry page. Bound, not joined to the site's own top entry pages: a page
 * Google ranks that is outside that list would otherwise be reported as having
 * earned nothing. A path the revenue read does not return had no attributed
 * revenue in the range, and zero is then the true figure. Each is optional: a range too long for it, a caller who may
 * not read revenue, or a failed read leaves that column null and says so in
 * `visitors_available` / `revenue_available` rather than losing the Search
 * Console answer that was asked for.
 */
export async function searchConsoleLandingPages(
  gateway: AnalyticsGateway,
  req: SearchConsoleLandingPagesRequest,
): Promise<Schemas['SearchConsoleLandingPagesResponse']> {
  const { fromDay, toDay } = dayRange(req)
  const currency = req.reportingCurrency.toUpperCase()
  if (req.connection === null) {
    return {
      connection: null,
      from_day: fromDay,
      to_day: toDay,
      currency,
      visitors_available: false,
      revenue_available: false,
      rows: [],
    }
  }
  const options = { cacheEpoch: req.cacheEpoch }
  const pages = await gateway.query<Record<string, unknown>>(
    'analytics.search_console_page',
    {
      site_id: req.siteId,
      property: req.connection.property,
      from_day: fromDay,
      to_day: toDay,
      limit: LANDING_PAGE_ROWS,
    },
    options,
  )
  const pageRows = pages.rows.map((row) => {
    const impressions = num(row['impressions'])
    return {
      page: str(row['key']),
      clicks: num(row['clicks']),
      impressions,
      position: impressions > 0 ? num(row['position_weight']) / impressions : null,
    }
  })
  const paths = [
    ...new Set(
      pageRows
        .map((row) => searchConsolePagePath(row.page))
        .filter((path): path is string => path !== null && path.length <= 2048),
    ),
  ].slice(0, LANDING_PAGE_ROWS)

  const facts = quarterRange(req)
  const visitorsWanted = paths.length > 0 && facts.spanMs <= MAX_FUNNEL_RANGE_MS
  const revenueWanted = req.withRevenue && paths.length > 0 && facts.spanMs <= REVENUE_MAX_SPAN_MS
  const [visitors, revenue] = await Promise.all([
    visitorsWanted
      ? gateway
          .query<Record<string, unknown>>(
            'analytics.revenue_attribution_visitors_entry_page',
            { site_id: req.siteId, from: facts.from, to: facts.to, values: paths },
            options,
          )
          .then(
            (result) =>
              new Map(result.rows.map((row) => [str(row['value']), num(row['visitors'])])),
            () => null,
          )
      : Promise.resolve(null),
    revenueWanted
      ? gateway
          .query<Record<string, unknown>>(
            'analytics.revenue_attribution_last_entry_page',
            {
              site_id: req.siteId,
              from: facts.from,
              to: facts.to,
              values: paths,
              limit: paths.length,
            },
            options,
          )
          .then(
            (result) =>
              new Map(
                result.rows
                  .filter((row) => row['value'] !== null && row['value'] !== undefined)
                  .map((row) => [
                    str(row['value']),
                    { revenueMinor: num(row['revenue_minor']), orders: num(row['orders']) },
                  ]),
              ),
            () => null,
          )
      : Promise.resolve(null),
  ])

  const joined = joinLandingPages({
    pages: pageRows,
    visitorsByPath: visitors,
    revenueByPath: revenue,
    limit: req.limit,
  })
  return {
    connection: connectionJson(req.connection),
    from_day: fromDay,
    to_day: toDay,
    currency,
    visitors_available: visitors !== null,
    revenue_available: revenue !== null,
    rows: joined.map((row) => ({
      path: row.path,
      top_url: row.topUrl,
      urls: row.urls,
      clicks: row.clicks,
      impressions: row.impressions,
      ctr: row.ctr,
      position: row.position,
      visitors: row.visitors,
      revenue_minor: row.revenueMinor,
      orders: row.orders,
    })),
  }
}

/** Days in a report's range, for a caller that wants to say how many. */
export function searchConsoleRangeDays(fromDay: string, toDay: string): number {
  return daysBetween(fromDay, toDay).length
}
