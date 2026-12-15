import { ApiError, type components } from '@openanalytics/contracts'
import {
  AI_REFERRAL_HOSTS,
  AI_REFERRAL_TAGS,
  CRAWLER_COMPANIES,
  CRAWLER_CONTROL_TOKENS,
  CRAWLER_DIRECTORY_VERSION,
  CRAWLER_PURPOSES,
  CRAWLER_VERDICTS,
  aiReferralCompanyOf,
  classifyTimezoneAlignment,
  crawlerByKey,
  isCrawlerCompanyKey,
  isCrawlerPurpose,
  isCrawlerVerdict,
  type CrawlerCompanyKey,
  type CrawlerPurpose,
  type CrawlerVerdict,
} from '@openanalytics/domain'
import type { AnalyticsGateway } from '../gateway-client.ts'
import { FILTERED_MAX_SPAN_DAYS } from './resolve.ts'

/**
 * The Crawlers report: which AI crawlers fetched a site, what for, which pages,
 * and — beside it — how many people the same companies' assistants sent back.
 *
 * It reads `crawler_hits_15m` through the gateway and nothing that holds a
 * visitor, with one deliberate exception: the "sent visitors" half of
 * crawled-vs-sent is the AI-referral classification the AI referrals card
 * already uses (`classifyChannel`), read per landing page. The two halves are
 * joined here, by path and company, and they stay two different kinds of
 * number: a hit is a request, a visitor is a person.
 *
 * ## The verdict filter is always stated
 *
 * Every figure is a sum over a set of verdicts. The default is `verified` and
 * `unknown` — hits whose address matched the vendor's published ranges, and
 * hits nobody could check — and it leaves out `unverified`, where the vendor
 * publishes ranges and the address was in none of them. Those are reported
 * beside the totals as `spoofed_hits` whatever the filter, so a reader who
 * never changes it still sees that they exist. The response's `meta.verdicts`
 * names the set the numbers were summed over.
 *
 * ## Time
 *
 * The rollup's atom is fifteen minutes, so a range is snapped outward to
 * quarter-hour boundaries (`effective_range`) and a timezone whose offset is
 * not a multiple of fifteen minutes is refused, as the rest of the product
 * refuses it. The series is hourly up to a week and daily beyond, bucketed in
 * the requested timezone.
 */

type Schemas = components['schemas']

const QUARTER_MS = 900_000
const MS_PER_DAY = 86_400_000
/** The gateway's own bound on a crawler read (a year and a day). */
const MAX_SPAN_DAYS = 367
/** At or under this the series is hourly; over it, daily. */
const HOURLY_MAX_SPAN_DAYS = 7

/** What the dashboard shows when nobody chose: everything not known to be spoofed. */
export const DEFAULT_CRAWLER_VERDICTS: readonly CrawlerVerdict[] = ['verified', 'unknown']

export interface CrawlerRequest {
  readonly siteId: string
  readonly cacheEpoch?: number | undefined
  readonly from: string
  readonly to: string
  readonly timezone: string
  readonly verdicts: readonly CrawlerVerdict[]
}

export interface CrawlerPagesRequest extends CrawlerRequest {
  readonly purpose?: CrawlerPurpose | undefined
  readonly crawler?: string | undefined
  readonly limit: number
}

export interface CrawlerReferralsRequest extends CrawlerRequest {
  readonly limit: number
}

/**
 * `verdicts=verified,unknown`. Absent is the default set; `all` is every
 * verdict. An unknown word is a named refusal rather than a silently narrower
 * answer.
 */
export function parseCrawlerVerdicts(raw: string | undefined): CrawlerVerdict[] {
  if (raw === undefined || raw.trim() === '') return [...DEFAULT_CRAWLER_VERDICTS]
  if (raw.trim() === 'all') return [...CRAWLER_VERDICTS]
  const parts = [
    ...new Set(
      raw
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part !== ''),
    ),
  ]
  const unknown = parts.filter((part) => !isCrawlerVerdict(part))
  if (parts.length === 0 || unknown.length > 0) {
    throw new ApiError('VALIDATION_FAILED', 'verdicts must name verified, unverified or unknown', {
      details: {
        issues: [
          {
            path: 'verdicts',
            message: `must be "all" or a comma-separated list of: ${CRAWLER_VERDICTS.join(', ')}`,
          },
        ],
      },
    })
  }
  return parts as CrawlerVerdict[]
}

export function parseCrawlerPurpose(raw: string | undefined): CrawlerPurpose | undefined {
  if (raw === undefined || raw === '') return undefined
  if (!isCrawlerPurpose(raw)) {
    throw new ApiError('VALIDATION_FAILED', 'purpose must name a crawler purpose', {
      details: {
        issues: [{ path: 'purpose', message: `must be one of: ${CRAWLER_PURPOSES.join(', ')}` }],
      },
    })
  }
  return raw
}

export function parseCrawlerKey(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return undefined
  if (crawlerByKey(raw) === null) {
    throw new ApiError('VALIDATION_FAILED', 'crawler must be a key from the crawler directory', {
      details: { issues: [{ path: 'crawler', message: 'unknown crawler key' }] },
    })
  }
  return raw
}

function num(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'string') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : value == null ? '' : String(value)
}

/** ClickHouse renders a UTC DateTime with no zone; every bucket here is UTC. */
function bucketToIso(value: unknown): string {
  const text = str(value)
  if (text.endsWith('Z')) return text
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?$/.exec(text)
  if (match) return `${match[1]}T${match[2]}${match[3] ?? '.000'}Z`
  const parsed = Date.parse(text)
  return Number.isNaN(parsed) ? text : new Date(parsed).toISOString()
}

interface ResolvedRange {
  readonly effective: { readonly from: string; readonly to: string }
  readonly spanDays: number
  readonly resolution: 'hour' | 'day'
}

function resolveRange(req: CrawlerRequest): ResolvedRange {
  const fromMs = Date.parse(req.from)
  const toMs = Date.parse(req.to)
  if (Number.isNaN(fromMs) || Number.isNaN(toMs) || toMs <= fromMs) {
    throw new ApiError('VALIDATION_FAILED', 'range must be half-open with from < to', {
      details: { issues: [{ path: 'from', message: 'must be before to' }] },
    })
  }
  if (classifyTimezoneAlignment(new Date(fromMs), new Date(toMs), req.timezone) === 'unservable') {
    throw new ApiError(
      'RESOLUTION_NOT_AVAILABLE',
      'a timezone offset that is not a multiple of fifteen minutes cannot be aligned to the crawler rollup',
      { details: { reason: 'timezone_not_quarter_aligned' } },
    )
  }
  // Snapped outward: a hit at 10:07 belongs to the 10:00 bucket, and a range
  // starting at 10:05 that dropped that bucket would lose it.
  const effectiveFrom = Math.floor(fromMs / QUARTER_MS) * QUARTER_MS
  const effectiveTo = Math.ceil(toMs / QUARTER_MS) * QUARTER_MS
  const spanDays = (effectiveTo - effectiveFrom) / MS_PER_DAY
  if (spanDays > MAX_SPAN_DAYS) {
    throw new ApiError('RANGE_TOO_LARGE', `crawler reads cover at most ${MAX_SPAN_DAYS} days`, {
      details: { max_span_days: MAX_SPAN_DAYS, requested_span_days: Number(spanDays.toFixed(2)) },
    })
  }
  return {
    effective: {
      from: new Date(effectiveFrom).toISOString(),
      to: new Date(effectiveTo).toISOString(),
    },
    spanDays,
    resolution: spanDays <= HOURLY_MAX_SPAN_DAYS ? 'hour' : 'day',
  }
}

function metaOf(
  req: CrawlerRequest,
  range: ResolvedRange,
  result: { truncated: boolean; cached: boolean },
): Schemas['CrawlerMeta'] {
  return {
    requested_range: { from: req.from, to: req.to },
    effective_range: range.effective,
    timezone: req.timezone,
    resolution: range.resolution,
    verdicts: [...req.verdicts],
    directory_version: CRAWLER_DIRECTORY_VERSION,
    truncated: result.truncated,
    cached: result.cached,
  }
}

function companyFields(key: string): {
  company: string
  company_name: string
  company_domain: string
} {
  if (isCrawlerCompanyKey(key)) {
    const company = CRAWLER_COMPANIES[key]
    return { company: key, company_name: company.name, company_domain: company.domain }
  }
  // A row stamped by a newer directory than this build knows. Shown under its
  // key rather than dropped: the hits are real.
  return { company: key, company_name: key, company_domain: '' }
}

const zeroPurposes = (): Record<CrawlerPurpose, number> => ({
  answer: 0,
  index: 0,
  train: 0,
  other: 0,
})

const zeroVerdicts = (): Record<CrawlerVerdict, number> => ({
  verified: 0,
  unverified: 0,
  unknown: 0,
})

/**
 * The summary: totals by purpose, the crawler list and the time series.
 *
 * Two gateway reads. The summary read asks for **every** verdict and the
 * filter is applied here, because the response has to state the spoofed figure
 * whatever the caller filtered to; the series read carries the filter, since
 * nothing else is derived from it.
 */
export async function readCrawlers(
  gateway: AnalyticsGateway,
  req: CrawlerRequest,
): Promise<Schemas['CrawlersResponse']> {
  const range = resolveRange(req)
  const shown = new Set<string>(req.verdicts)

  const [summary, series] = await Promise.all([
    gateway.query<Record<string, unknown>>(
      'analytics.crawler_summary',
      { site_id: req.siteId, ...range.effective, verdicts: [...CRAWLER_VERDICTS] },
      { cacheEpoch: req.cacheEpoch },
    ),
    gateway.query<Record<string, unknown>>(
      `analytics.crawler_timeseries_${range.resolution}`,
      {
        site_id: req.siteId,
        ...range.effective,
        verdicts: [...req.verdicts],
        timezone: req.timezone,
      },
      { cacheEpoch: req.cacheEpoch },
    ),
  ])

  const byPurpose = zeroPurposes()
  const byVerdict = zeroVerdicts()
  let hits = 0
  const crawlers = new Map<string, Schemas['CrawlerRow']>()

  for (const row of summary.rows) {
    const key = str(row['crawler'])
    const verdict = str(row['verdict'])
    const purposeRaw = str(row['purpose'])
    const rowHits = num(row['hits'])
    if (key === '' || !isCrawlerVerdict(verdict) || rowHits <= 0) continue

    const entry = crawlerByKey(key)
    // The purpose a hit was *stamped* with is the one it is counted under: the
    // rollup grouped by it, and re-reading old hits under today's directory
    // would move history every time an entry is corrected.
    const purpose: CrawlerPurpose = isCrawlerPurpose(purposeRaw) ? purposeRaw : 'other'
    byVerdict[verdict] += rowHits

    let item = crawlers.get(key)
    if (item === undefined) {
      item = {
        crawler: key,
        token: entry?.token ?? key,
        ...companyFields(str(row['company'])),
        product: entry?.product ?? '',
        purpose,
        hits: 0,
        verified_hits: 0,
        unknown_hits: 0,
        spoofed_hits: 0,
        error_hits: 0,
        verifiable: (entry?.ranges.length ?? 0) > 0,
        docs_url: entry?.docs ?? null,
        note: entry?.note ?? null,
      }
      crawlers.set(key, item)
    }

    if (verdict === 'verified') item.verified_hits += rowHits
    else if (verdict === 'unknown') item.unknown_hits += rowHits
    else item.spoofed_hits += rowHits

    if (!shown.has(verdict)) continue
    hits += rowHits
    byPurpose[purpose] += rowHits
    item.hits += rowHits
    if (num(row['status_class']) >= 4) item.error_hits += rowHits
  }

  const items = [...crawlers.values()].sort(
    (a, b) => b.hits - a.hits || (a.crawler < b.crawler ? -1 : a.crawler > b.crawler ? 1 : 0),
  )

  return {
    meta: metaOf(req, range, {
      truncated: summary.meta.truncated || series.meta.truncated,
      cached: summary.meta.cached && series.meta.cached,
    }),
    totals: {
      hits,
      by_purpose: byPurpose,
      by_verdict: byVerdict,
      spoofed_hits: byVerdict.unverified,
    },
    crawlers: items,
    series: series.rows.flatMap((row) => {
      const crawler = str(row['crawler'])
      const rowHits = num(row['hits'])
      if (crawler === '' || rowHits <= 0) return []
      return [{ bucket_start: bucketToIso(row['bucket']), crawler, hits: rowHits }]
    }),
    // Robots-only tokens that can never appear above, so a reader who went
    // looking for Google-Extended finds out why it is not there.
    control_tokens: CRAWLER_CONTROL_TOKENS.map((token) => ({
      token: token.token,
      ...companyFields(token.company),
      governs: token.governs,
      crawled_by: token.crawledBy,
      docs_url: token.docs,
    })),
  }
}

export async function readCrawlerPages(
  gateway: AnalyticsGateway,
  req: CrawlerPagesRequest,
): Promise<Schemas['CrawlerPagesResponse']> {
  const range = resolveRange(req)
  const result = await gateway.query<Record<string, unknown>>(
    'analytics.crawler_pages',
    {
      site_id: req.siteId,
      ...range.effective,
      verdicts: [...req.verdicts],
      limit: req.limit,
      ...(req.purpose === undefined ? {} : { purpose: req.purpose }),
      ...(req.crawler === undefined ? {} : { crawler: req.crawler }),
    },
    { cacheEpoch: req.cacheEpoch },
  )
  return {
    meta: metaOf(req, range, {
      // The statement's own LIMIT is the caller's; a full page is a capped one.
      truncated: result.meta.truncated || result.rows.length >= req.limit,
      cached: result.meta.cached,
    }),
    items: result.rows.map((row) => ({
      path: str(row['path']),
      hits: num(row['hits']),
      crawlers: num(row['crawlers']),
      error_hits: num(row['error_hits']),
    })),
  }
}

/**
 * The needles the landings read pre-filters by: the channel classifier's own
 * assistant hosts and tags, in the charset the operation accepts. A superset
 * filter — `aiReferralCompanyOf` below is what decides.
 */
const AI_REFERRAL_NEEDLES: readonly string[] = [
  ...new Set(
    [...AI_REFERRAL_HOSTS, ...AI_REFERRAL_TAGS]
      .map((value) => value.toLowerCase().replace(/[^a-z0-9.]/g, ''))
      .filter((value) => value.length >= 2),
  ),
]

/** Rows asked of each half before the join. Far above any page list shown. */
const REFERRALS_SCAN_ROWS = 2_000

/**
 * Crawled vs. sent visitors: per page and company, how often the company's
 * crawlers fetched the page and how many people its assistant sent there.
 *
 * The "sent" half reads raw events and shares their 92-day bound, so a longer
 * range is refused rather than answered with half the table missing.
 *
 * `referred_visitors` is a sum of per-tuple unique counts: somebody who
 * arrived twice from the same assistant under two different utm tags is
 * counted twice. It is the same over-count the dashboard's source folds make,
 * and it is small; it is stated here so nobody subtracts these from a
 * site-wide unique figure.
 */
export async function readCrawlerReferrals(
  gateway: AnalyticsGateway,
  req: CrawlerReferralsRequest,
): Promise<Schemas['CrawlerReferralsResponse']> {
  const range = resolveRange(req)
  if (range.spanDays > FILTERED_MAX_SPAN_DAYS) {
    throw new ApiError(
      'RANGE_TOO_LARGE',
      `crawled vs. sent visitors covers at most ${FILTERED_MAX_SPAN_DAYS} days`,
      {
        details: {
          max_span_days: FILTERED_MAX_SPAN_DAYS,
          requested_span_days: Number(range.spanDays.toFixed(2)),
          reason: 'the visits an assistant sent are read from the raw events, not from a rollup',
        },
      },
    )
  }

  const [crawled, landings] = await Promise.all([
    gateway.query<Record<string, unknown>>(
      'analytics.crawler_page_companies',
      {
        site_id: req.siteId,
        ...range.effective,
        verdicts: [...req.verdicts],
        limit: REFERRALS_SCAN_ROWS,
      },
      { cacheEpoch: req.cacheEpoch },
    ),
    gateway.query<Record<string, unknown>>(
      'analytics.ai_referral_landings',
      { site_id: req.siteId, ...range.effective, needles: [...AI_REFERRAL_NEEDLES] },
      { cacheEpoch: req.cacheEpoch },
    ),
  ])

  interface Cell {
    path: string
    company: string
    crawlerHits: number
    referredVisitors: number
    referredViews: number
  }
  const cells = new Map<string, Cell>()
  const cellFor = (path: string, company: string): Cell => {
    const key = `${company}\u0000${path}`
    let cell = cells.get(key)
    if (cell === undefined) {
      cell = { path, company, crawlerHits: 0, referredVisitors: 0, referredViews: 0 }
      cells.set(key, cell)
    }
    return cell
  }

  const companyTotals = new Map<string, { crawlerHits: number; referredVisitors: number }>()
  const totalFor = (company: string) => {
    let total = companyTotals.get(company)
    if (total === undefined) {
      total = { crawlerHits: 0, referredVisitors: 0 }
      companyTotals.set(company, total)
    }
    return total
  }

  for (const row of crawled.rows) {
    const path = str(row['path'])
    const company = str(row['company'])
    const hits = num(row['hits'])
    if (path === '' || company === '' || hits <= 0) continue
    cellFor(path, company).crawlerHits += hits
    totalFor(company).crawlerHits += hits
  }

  for (const row of landings.rows) {
    const company: CrawlerCompanyKey | null = aiReferralCompanyOf({
      referrerDomain: str(row['referrer_domain']),
      utmSource: str(row['utm_source']),
      utmMedium: str(row['utm_medium']),
    })
    const path = str(row['page_path'])
    if (company === null || path === '') continue
    const visitors = num(row['visitors'])
    const cell = cellFor(path, company)
    cell.referredVisitors += visitors
    cell.referredViews += num(row['views'])
    totalFor(company).referredVisitors += visitors
  }

  const sorted = [...cells.values()].sort(
    (a, b) =>
      b.crawlerHits - a.crawlerHits ||
      b.referredVisitors - a.referredVisitors ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
      (a.company < b.company ? -1 : a.company > b.company ? 1 : 0),
  )

  return {
    meta: metaOf(req, range, {
      truncated: crawled.meta.truncated || landings.meta.truncated || sorted.length > req.limit,
      cached: crawled.meta.cached && landings.meta.cached,
    }),
    companies: [...companyTotals.entries()]
      .map(([company, total]) => ({
        ...companyFields(company),
        crawler_hits: total.crawlerHits,
        referred_visitors: total.referredVisitors,
      }))
      .sort(
        (a, b) =>
          b.crawler_hits - a.crawler_hits ||
          b.referred_visitors - a.referred_visitors ||
          (a.company < b.company ? -1 : 1),
      ),
    items: sorted.slice(0, req.limit).map((cell) => ({
      path: cell.path,
      ...companyFields(cell.company),
      crawler_hits: cell.crawlerHits,
      referred_visitors: cell.referredVisitors,
      referred_views: cell.referredViews,
    })),
  }
}
