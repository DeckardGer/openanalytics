import { currentHistory, reconstructedTraffic } from '../gateway-client.ts'
import {
  ApiError,
  DATAFAST_ALIAS_EVENT,
  LINKING_EVENT_NAMES,
  buildCursorPage,
} from '@openanalytics/contracts'
import type { components } from '@openanalytics/contracts'
import {
  classifyChannel,
  classifyImportedRange,
  CHANNELS,
  buildLifetimeValueCohorts,
  EMPTY_LIFETIME_VALUE_COUNTS,
  LIFETIME_VALUE_COHORT_MAX_MONTHS,
  LIFETIME_VALUE_CONFIDENCE_EDGES,
  LIFETIME_VALUE_MAX_SPAN_DAYS,
  LIFETIME_VALUE_PRIOR_K,
  lifetimeValueByChannel,
  mergeLifetimeValueCounts,
  rankLifetimeValueRows,
  type LifetimeValueAcquisitionDimension,
  type LifetimeValueCounts,
  type LifetimeValueRow,
  type LifetimeValueTouchTuple,
  coarsenPublicGeography,
  derivePreviousPeriod,
  MAX_SOURCE_TUPLES,
  hasActiveFilters,
  hasChannelFilter,
  resolveChannelFilters,
  MAX_FUNNEL_RANGE_MS,
  mergeImportedRows,
  rankRevenueSegments,
  REVENUE_SEGMENT_CONFIDENCE_EDGES,
  REVENUE_SEGMENT_MIN_VISITORS,
  REVENUE_SEGMENT_PRIOR_K,
  REVENUE_SEGMENTS_MAX_SPAN_DAYS,
  REVENUE_SEGMENTS_MIN_BUYERS,
  revenueSegmentsStatus,
  revenueSiteRates,
  withholdBesideLoneHidden,
  isEventFilterDimension,
  normalizeFilters,
  type ResolvedAnalyticsFilter,
  mergeSessionLayers,
  outboundDestination,
  referrerPathForDisplay,
  resolveAnalyticsSources,
  spansOneProviderDay,
  splitSessionRange,
  type AnalyticsFilter,
  type AnalyticsSourceVerdict,
  type FunnelScope,
  type GeographyRow as DomainGeographyRow,
  type ImportPointer,
  type ImportedSurface,
  renderRevenueJourneyEntry,
  type MoneyEntryInput,
  type SessionMeasures,
  type SessionMetrics,
  propertiesForOutput,
  propertyEntryForOutput,
  type VisitorType,
} from '@openanalytics/domain'
import type { AnalyticsGateway } from '../gateway-client.ts'
import {
  buildSubscriptionSeries,
  mapPurchaseKinds,
  mapSubscriptionTotals,
  purchaseKindOrNull,
} from './subscriptions.ts'
import {
  FILTERABLE_REPORT_SLUGS,
  FILTERED_MAX_SPAN_DAYS,
  REVENUE_FILTER_REACH_DAYS,
  IMPORT_RUN_OPERATIONS,
  TIMEZONE_OPERATIONS,
  customEventPropertiesOperationFor,
  customEventSamplesOperationFor,
  filteredOperationFor,
  importedReportOperationFor,
  operationParamsFor,
  outboundLinksOperationFor,
  overviewOperationFor,
  pageSessionsOperationFor,
  reportOperationFor,
  resolveAggregate,
  resolveRevenue,
  resolveSession,
  resolveTimeseries,
  snapStepMsForRollup,
  type ReportSlug,
} from './resolve.ts'
import {
  readCrawlerPages,
  readCrawlerReferrals,
  readCrawlers,
  type CrawlerPagesRequest,
  type CrawlerReferralsRequest,
  type CrawlerRequest,
} from './crawlers.ts'
import {
  lifetimeValueAsOf,
  lifetimeValueAsOfMonth,
  lifetimeValueCohortRange,
  lifetimeValueCountsFrom,
  lifetimeValueExcluded,
  lifetimeValueGroup,
  lifetimeValueRow,
  lifetimeValueTotals,
} from './lifetime-value.ts'
import { encodeRevenueCursor, type RevenueCursor } from './revenue-cursor.ts'
import { foldBySource } from './referrer-sources.ts'

/**
 * The revenue breakdown's own order (the gateway statement's `ORDER BY`), for
 * rows folded after it: the unattributed row first, then by revenue, orders
 * and value.
 */
function byAttributionRank(
  a: { value: string | null; revenueMinor: number; orders: number },
  b: { value: string | null; revenueMinor: number; orders: number },
): number {
  if ((a.value === null) !== (b.value === null)) return a.value === null ? -1 : 1
  return (
    b.revenueMinor - a.revenueMinor ||
    b.orders - a.orders ||
    (a.value ?? '').localeCompare(b.value ?? '')
  )
}
import type { IdentifyHasher } from '../identify-lookup.ts'
import type { CustomerEmailDirectory } from './customer-emails.ts'
import {
  searchVisitors,
  visitorProfile,
  type VisitorProfileInput,
  type VisitorReadDeps,
  type VisitorSearchInput,
} from './visitor-profiles.ts'
import {
  searchConsoleLandingPages,
  searchConsoleReport,
  type SearchConsoleLandingPagesRequest,
  type SearchConsoleReportRequest,
} from './search-console.ts'

/**
 * The analytics read service (plan Milestone 7 items 6 and 9).
 *
 * It owns everything between an authorized request and a contract-shaped
 * response: resolve the range to a gateway operation, call the signed gateway,
 * map raw rollup rows onto the typed response shapes, read freshness, and build
 * the §18 metadata block (requested vs effective range, timezone, resolution,
 * freshness state, comparison range, truncation/cache/partial). Authorization is
 * *not* here — it has already passed in the route middleware; this service is
 * only reached once membership and billing entitlement are established.
 *
 * A gateway failure propagates as a typed `ApiError` (from the client), never as
 * empty rows: the route turns that into a 503, so "the service is down" can never
 * be mistaken for "this site has no data" (AGENTS.md).
 */

type Schemas = components['schemas']

/**
 * How far the *pipeline* may fall behind before a read is `stale` (ADR-0025).
 *
 * It bounds processing lag — the age of the ingest loop's last tick, and the age
 * of the oldest message still waiting in the queue — not the recency of the
 * site's own traffic. A site nobody visited all night is not stale; a pipeline
 * that stopped ten minutes ago is. An engineering value (the worker's flush lag
 * is seconds), not a gate item.
 */
const STALE_AFTER_MS = 10 * 60_000

/**
 * How far behind the revenue pipeline may fall before a revenue read is `stale`.
 *
 * Thirty minutes, which is twice the attribution job's own staleness clause: a
 * site with no new heads and no new hints is re-run when its watermark passes
 * fifteen minutes, so a watermark past thirty means a pass was skipped or the
 * loop is not running. Two intervals rather than one, for the same reason
 * ADR-0025 measures the pipeline's heartbeat rather than the site's last
 * visitor — a single interval would flag every site during the ordinary gap
 * between passes, and an alarm that is usually on is an alarm nobody reads.
 *
 * An engineering value derived from a loop constant, not a gate item.
 */
const REVENUE_ROLLUP_STALE_AFTER_MS = 30 * 60_000

/**
 * The site's cache generation (`sites.config_version`), threaded to the gateway
 * as `cache_epoch` (ADR-0030, decision 6).
 *
 * Optional throughout: a caller with no site row to source it from behaves
 * exactly as every caller did before the field existed. The routes take it from
 * the row the authorization middleware already loaded, so it costs no extra read.
 */
export interface CacheEpochScoped {
  readonly cacheEpoch?: number | undefined
}

/**
 * The site's published import, threaded from the row the authorization
 * middleware already loaded (ADR-0032, D2b).
 *
 * Optional throughout, and absent means "no published import" rather than
 * "unknown": a caller with no site row to source it from — a test, or a surface
 * that predates M11 — reads exactly as it did before imports existed, because
 * the gateway then binds the nil run and the epoch cutover.
 *
 * Never cached. The pointer **is** the invalidation mechanism: it reaches the
 * gateway as a bound parameter, so the gateway's cache key changes the moment a
 * publish or a rollback moves it.
 */
export interface ImportScoped {
  readonly importPointer?: ImportPointer | null | undefined
}

export interface AnalyticsRequest extends CacheEpochScoped, ImportScoped {
  readonly siteId: string
  readonly from: string
  readonly to: string
  readonly timezone: string
  /**
   * The session-scoped filter set (ADR-0075, D-F1), already parsed, validated
   * and normalized at the edge.
   *
   * Absent or empty is the unfiltered read, and D-F4 makes that a structural
   * promise rather than a hope: an empty set routes to the rollup operation,
   * which is the only thing this field can do — the filtered operations refuse
   * an empty filter list in their own parameter schema, so a future edit that
   * sent an unfiltered read down the filtered path fails loudly instead of
   * quietly costing a raw scan.
   */
  readonly filters?: readonly AnalyticsFilter[] | undefined
}

export interface AnalyticsReportRequest extends AnalyticsRequest {
  readonly limit: number
}

export interface AnalyticsSourcesRequest extends AnalyticsReportRequest {
  /**
   * `channel` collapses the tuples into one row per channel. Absent is the
   * tuple list, every row carrying its channel.
   */
  readonly groupBy?: 'channel' | undefined
}

export interface AnalyticsReferrerPathsRequest extends AnalyticsReportRequest {
  /** The referrer hosts to read paths for, as the sources rows spell them. */
  readonly referrerDomains: readonly string[]
}

/** Which measure decides the pages report's top-N cut (ADR-0075, D-E2). */
export type PagesSort = 'views' | 'entrances' | 'exits'

export interface AnalyticsPagesRequest extends AnalyticsReportRequest {
  /**
   * Whether to read entry/exit/bounce from the session facts (ADR-0075, D-E1).
   *
   * Opt-in, and absent means no. The decoration is a second gateway query, and
   * the surfaces that do not display it — the public share, the widget read —
   * must not pay for it: their read stays byte-identical to what it was, which
   * is the same rule D-F4 states for an unfiltered dashboard.
   */
  readonly sessionMetrics?: boolean | undefined
  /** Absent is `views`, which is the pre-D-E2 behaviour exactly. */
  readonly sort?: PagesSort | undefined
}

export interface AnalyticsOverviewRequest extends AnalyticsRequest {
  readonly compare: boolean
  /**
   * Forced source rollup (CP3). Absent = automatic selection. Only `hour` and
   * `day` are accepted; the route layer rejects anything else.
   */
  readonly resolution?: Schemas['Resolution'] | undefined
}

export interface AnalyticsTimeseriesRequest extends AnalyticsRequest {
  readonly compare: boolean
  /** Forced bucket grain (CP3). Absent = automatic selection. */
  readonly resolution?: Schemas['Resolution'] | undefined
}

export interface AnalyticsSessionsRequest extends AnalyticsRequest {
  /** The site's session-finalizer watermark from Postgres, or null when the
   * finalizer has never run for it (then the whole range is provisional). */
  readonly finalizedThrough: Date | null
}

/**
 * A short recent window over the event facts (ADR-0024). Deliberately not an
 * `AnalyticsRequest`: there is no rollup resolution to resolve here, so the
 * range is used as given rather than snapped to a bucket boundary.
 */
export interface AnalyticsRecentRequest extends CacheEpochScoped, ImportScoped {
  readonly siteId: string
  readonly from: string
  readonly to: string
  readonly timezone: string
}

/**
 * Page views one trail returns at most. Not a caller's parameter: a trail is
 * read whole or not at all, and the number exists so `meta.truncated` has
 * something to be true about.
 */
const VISITOR_TRAIL_LIMIT = 500

/**
 * The site's revenue connection, as the route reads it from Postgres (D7).
 *
 * Threaded in rather than read here for the reason `finalizedThrough` is: this
 * service holds a gateway and nothing else, and the credential row is a Postgres
 * read the route is already positioned to make. It is also the only input that
 * can distinguish "no sales" from "no provider" from "the provider is down", so
 * it is required rather than optional -- a revenue response with no connection
 * block would be exactly the uninterpretable empty result AGENTS.md forbids.
 */
export interface RevenueConnectionInput {
  /** The connected provider id, or null when nothing has ever been connected. */
  readonly provider: string | null
  readonly connectionStatus: 'connected' | 'degraded' | 'disconnected' | 'not_connected'
  readonly lastSyncedAt: string | null
  readonly lastWebhookAt: string | null
  /**
   * `revenue_attribution_state.computed_through` — the instant OUR pipeline last
   * computed this site's buckets against, or null if it never has.
   *
   * The other three fields are all about the *provider*. This one is about us,
   * and without it acceptance criterion 3 is only half-covered: a provider that
   * is answering perfectly while our own projection or attribution loop is dead
   * would render zeros under `connected` and a cheerful `ok`, which is the
   * confident-zero failure with the blame moved rather than removed.
   */
  readonly rollupThrough: string | null
}

export interface RevenueRequest extends CacheEpochScoped {
  readonly siteId: string
  readonly from: string
  readonly to: string
  readonly timezone: string
  /** The site's `reporting_currency`, from the row the middleware already read. */
  readonly reportingCurrency: string
  readonly connection: RevenueConnectionInput
  /**
   * The session filter, already parsed. With one, the read answers for the
   * payments whose last-touch visit the filter selects (`#revenueFilter`);
   * absent or empty is the read as it always was, on the rollups.
   */
  readonly filters?: readonly AnalyticsFilter[] | undefined
}

export interface RevenueSummaryRequest extends RevenueRequest {
  readonly compare: boolean
  /** Forced grain. `hour` or `day` only -- revenue has no other rollup. */
  readonly resolution?: Schemas['Resolution'] | undefined
}

export interface RevenueTimeseriesRequest extends RevenueRequest {
  readonly resolution?: Schemas['Resolution'] | undefined
}

export interface RevenueTransactionsRequest extends RevenueRequest {
  /** Decoded keyset position, or null for the first page. */
  readonly cursor: RevenueCursor | null
  readonly limit: number
  /**
   * Present only for a caller who may see addresses (`./customer-emails.ts`):
   * the dashboard's owner on a site with customer emails on. `/v1/read`
   * passes none, and then the buyers' hashes are not even read.
   */
  readonly emails?: CustomerEmailDirectory | undefined
}

export interface RevenueJourneyRequest extends RevenueRequest {
  readonly objectId: string
}

/** Revenue by first/last-touch dimension (Perier fork). */
export interface RevenueAttributionRequest extends RevenueRequest {
  readonly touch: Schemas['RevenueAttributionTouch']
  readonly dimension: Schemas['RevenueAttributionDimension']
  readonly limit: number
}

/** Revenue by segment: source × country × device. */
export interface RevenueSegmentsRequest extends RevenueRequest {
  readonly limit: number
}

/** Customer lifetime value by first-touch dimension (Perier fork). */
export interface LifetimeValueAcquisitionRequest extends RevenueRequest {
  readonly dimension: LifetimeValueAcquisitionDimension
  readonly limit: number
}

/** Custom events before a purchase (Perier fork). */
export interface RevenueEventsBeforePurchaseRequest extends RevenueRequest {
  readonly windowMs: number
  readonly limit: number
}

export interface AnalyticsCustomEventPropertiesRequest extends AnalyticsRequest {
  readonly eventName: string
  /**
   * The keys the event's definition declares, or null when no definition
   * restricts it. Read from Postgres by the route (the gateway cannot).
   */
  readonly allowedKeys: readonly string[] | null
  /** Values per key before the `other` row. */
  readonly limit: number
}

export interface AnalyticsOutboundLinksRequest extends AnalyticsRequest {
  /** A destination host: the URLs under it. Absent: the hosts. */
  readonly host?: string | undefined
  readonly limit: number
}

export interface AnalyticsVisitorTypesRequest extends AnalyticsRequest {
  /**
   * The site's identity mode now, read from Postgres by the route (the
   * gateway cannot). Reported with the split, because `cookieless` is the
   * reason most of a range is `unknown`.
   */
  readonly visitorIdentity: Schemas['VisitorIdentity']
}

export interface AnalyticsFunnelRequest extends CacheEpochScoped, ImportScoped {
  readonly siteId: string
  readonly from: string
  readonly to: string
  readonly timezone: string
  readonly scope: FunnelScope
  readonly steps: readonly string[]
  readonly windowMs: number
  /**
   * Whether to read and return buyers and revenue per step. Owner-only
   * (ADR-0036 CP7), decided by the route; when false the fields are absent,
   * never zero, and the gateway never reads the revenue facts.
   */
  readonly withRevenue: boolean
  /**
   * The session filter, already parsed. With one, the funnel is computed over
   * the events of the sessions it selects; absent or empty is the funnel as it
   * always was.
   */
  readonly filters?: readonly AnalyticsFilter[] | undefined
}

/** Every event one property breakdown counts: its kept values and its `other` row. */
function totalEvents(entry: Schemas['CustomEventPropertyBreakdown']): number {
  return entry.values.reduce((sum, value) => sum + value.events, entry.other?.events ?? 0)
}

/** Coerces a ClickHouse JSON scalar (UInt64 arrives as a string) to a number. */
function num(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'string') {
    const n = Number(value)
    return Number.isFinite(n) ? n : 0
  }
  return 0
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : value == null ? '' : String(value)
}

/**
 * Normalises a ClickHouse bucket value to an ISO-8601 UTC instant. ClickHouse
 * renders DateTime as `YYYY-MM-DD HH:MM:SS(.mmm)` with no zone; the gateway binds
 * and reads everything in UTC, so the wall-clock string is a UTC instant.
 *
 * That last sentence is the invariant this function rests on, and it is true by
 * construction rather than by convention: every stored bucket column is
 * DateTime('UTC') or DateTime64(3, 'UTC'), and the gateway wraps each of its
 * timezone-parameterised bucket expressions — `toStartOf*(col, {tz:String})`,
 * which would otherwise be *typed* in the request's zone and therefore rendered
 * as that zone's wall clock — in `toDateTime64(…, 3, 'UTC')`. A future operation
 * that re-buckets to a local grain without that wrapper would feed this function
 * a local wall clock it would then stamp "Z" onto, silently shifting every bucket
 * by the zone's offset; `tests/unit/query-gateway-operations.test.ts` fails such
 * an operation structurally.
 */
function bucketToIso(value: unknown): string {
  const s = str(value)
  if (s.endsWith('Z')) return s
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?$/.exec(s)
  if (m) return `${m[1]}T${m[2]}${m[3] ?? '.000'}Z`
  const parsed = Date.parse(s)
  return Number.isNaN(parsed) ? s : new Date(parsed).toISOString()
}

interface FreshnessResult {
  readonly state: Schemas['FreshnessState']
  /**
   * The site's latest data instant — the newest rollup bucket it has. It is a
   * fact about the site's traffic, not a claim about pipeline health: an old
   * watermark on a quiet site is ordinary, and `state` is what says whether
   * anything is wrong (ADR-0025).
   */
  readonly watermark: string | null
  readonly partial: boolean
}

/**
 * The ingest pipeline's last observed tick (ADR-0025), as the read API sees it.
 *
 * Deliberately not the site's data: this says whether the *pipeline* is running
 * and keeping up, which is the only thing that can distinguish "this site had no
 * visitors" from "we are not processing".
 */
export interface PipelineHeartbeat {
  readonly lastTickAt: Date
  readonly queueOldestAgeMs: number
}

export interface AnalyticsServiceOptions {
  readonly now?: () => Date
  /**
   * Reads the ingest pipeline's heartbeat, or null when it has never written
   * one. Optional: without it (and on any read failure) freshness falls back to
   * the pre-ADR-0025 watermark-age rule, which is conservative — it can call a
   * quiet site stale, but it never calls a stalled pipeline healthy.
   */
  readonly pipelineHeartbeat?: () => Promise<PipelineHeartbeat | null>
  /**
   * The collector's identify() lookup, for visitor search by the site's own
   * user id (`../identify-lookup.ts`). Absent, that one search answers
   * "unavailable" and the rest of visitor search works.
   */
  readonly identifyHasher?: IdentifyHasher
}

export class AnalyticsService {
  readonly #gateway: AnalyticsGateway
  readonly #now: () => Date
  readonly #pipelineHeartbeat: (() => Promise<PipelineHeartbeat | null>) | undefined
  readonly #identifyHasher: IdentifyHasher | undefined

  constructor(gateway: AnalyticsGateway, options: AnalyticsServiceOptions = {}) {
    this.#gateway = gateway
    this.#now = options.now ?? (() => new Date())
    this.#pipelineHeartbeat = options.pipelineHeartbeat
    this.#identifyHasher = options.identifyHasher
  }

  /** What the visitor search and profile reads need from this service. */
  #visitorDeps(): VisitorReadDeps {
    return {
      gateway: this.#gateway,
      now: this.#now,
      freshness: (siteId, cacheEpoch) => this.#freshness(siteId, cacheEpoch, null),
      gatewayFilters: (siteId, filters, range, cacheEpoch) =>
        this.#gatewayFilters(siteId, filters, range, cacheEpoch),
      identifyHasher: this.#identifyHasher,
    }
  }

  /** Visitor search (`./visitor-profiles.ts`). */
  async visitorSearch(req: VisitorSearchInput): Promise<Schemas['VisitorSearchResponse']> {
    return searchVisitors(this.#visitorDeps(), req)
  }

  /** One visitor's profile (`./visitor-profiles.ts`). */
  async visitorProfile(
    req: VisitorProfileInput,
  ): Promise<Schemas['AnalyticsVisitorProfileResponse']> {
    return visitorProfile(this.#visitorDeps(), req)
  }

  /**
   * Reads the site watermark and the pipeline heartbeat, and decides freshness
   * from them (ADR-0025).
   *
   * The two answer different questions and only the second one is about us: the
   * watermark is the instant of the site's latest data, so its age is how long
   * ago somebody visited — a number that says nothing about whether ingest is
   * running. `stale` is therefore decided by the pipeline's own liveness and
   * backlog, and a site with no traffic since yesterday reads `ok`.
   *
   * A gateway failure here degrades freshness but never fails the whole read —
   * the data query is what matters. A *heartbeat* failure is quieter still: it
   * is not evidence of anything, so it falls back to the old watermark rule
   * rather than reporting `degraded` on a working read.
   */
  async #freshness(
    siteId: string,
    cacheEpoch: number | undefined,
    pointer: ImportPointer | null = null,
  ): Promise<FreshnessResult> {
    const nowMs = this.#now().getTime()
    // Started before the gateway probe so the Postgres read overlaps it rather
    // than adding its latency to every analytics request. It never rejects.
    const heartbeatRead = this.#readHeartbeat()

    let watermark: string
    try {
      const result = await this.#gateway.query<{ watermark: unknown; buckets: unknown }>(
        'analytics.freshness',
        { site_id: siteId },
        { cacheEpoch },
      )
      const row = result.rows[0]
      const buckets = num(row?.buckets)
      if (buckets === 0) {
        // **Imported-only sites read as alive** (ADR-0032, D5). The primary
        // migration case is "import first, install the tracker second", and a
        // site whose entire history is a published import has no live bucket at
        // all — the pre-M11 rule would answer `no_data` and paint every panel
        // with an empty state while the data sits right there. The watermark
        // stays null because it is a statement about *live* ingest, and there
        // has been none.
        if (pointer !== null || currentHistory()?.siteId === siteId)
          return { state: 'ok', watermark: null, partial: false }
        return { state: 'no_data', watermark: null, partial: false }
      }
      watermark = bucketToIso(row?.watermark)
    } catch {
      // The freshness probe is the one degradable sub-query: mark it, keep going.
      return { state: 'degraded', watermark: null, partial: true }
    }

    const heartbeat = await heartbeatRead
    if (heartbeat === null) {
      // No heartbeat wired, no row yet (pre-migration, or a worker that has not
      // ticked since deploy), or the read failed. Fall back to the old rule: it
      // is wrong about quiet sites, but it is wrong in the safe direction.
      const wmMs = Date.parse(watermark)
      const stale = Number.isNaN(wmMs) || nowMs - wmMs > STALE_AFTER_MS
      return { state: stale ? 'stale' : 'ok', watermark, partial: false }
    }

    // Two ways to be behind, one verdict. A loop that stopped ticking is dead;
    // a loop that ticks in front of a backlog older than the threshold is alive
    // and still not delivering data the customer would call current.
    const behind =
      nowMs - heartbeat.lastTickAt.getTime() > STALE_AFTER_MS ||
      heartbeat.queueOldestAgeMs > STALE_AFTER_MS
    return { state: behind ? 'stale' : 'ok', watermark, partial: false }
  }

  /** The heartbeat read, reduced to "a heartbeat or nothing" — it never throws. */
  async #readHeartbeat(): Promise<PipelineHeartbeat | null> {
    if (this.#pipelineHeartbeat === undefined) return null
    try {
      return await this.#pipelineHeartbeat()
    } catch {
      return null
    }
  }

  #meta(input: {
    requested: { from: string; to: string }
    effective: { from: string; to: string }
    timezone: string
    resolution: Schemas['Resolution']
    freshness: FreshnessResult
    comparisonRange: { from: string; to: string } | null
    /**
     * The instant the read was answered at, when the caller already took it
     * (a comparison cut on it, `derivePreviousPeriod`): `as_of` must be that
     * same instant, or the window it claims to be cut at would not be.
     */
    asOf?: Date
    truncated: boolean
    cached: boolean
    /** Traffic from a published timeline, including any query lookback. */
    historyLookbackMs?: number
    eventHistory?: boolean
    sources?: AnalyticsSourceVerdict
    /**
     * A degradation this response knows about that freshness does not.
     *
     * OR'd with the freshness probe's own `partial`, because both mean the same
     * thing to a client — "some part of this answer is missing" — and a second
     * field for the second cause would make a caller check two.
     */
    partial?: boolean
  }): Schemas['AnalyticsMeta'] {
    let sources = input.sources ?? LIVE_ONLY_SOURCES
    const history = input.eventHistory ? currentHistory() : undefined
    if (history) {
      const ranges = rangesOf(input.effective, input.comparisonRange)
      const at = Date.parse(history.cutover)
      if (ranges.some((r) => Date.parse(r.from) - (input.historyLookbackMs ?? 0) < at)) {
        sources = {
          accuracy: 'estimated',
          dataSources: ranges.some((r) => Date.parse(r.to) > at)
            ? ['live', 'imported']
            : ['imported'],
        }
      }
    }
    return {
      requested_range: { from: input.requested.from, to: input.requested.to },
      effective_range: { from: input.effective.from, to: input.effective.to },
      timezone: input.timezone,
      resolution: input.resolution,
      data_sources: [...sources.dataSources],
      ...(history && sources.dataSources.includes('imported') && { reconstructed: true }),
      accuracy: sources.accuracy,
      freshness: {
        state: input.freshness.state,
        watermark: input.freshness.watermark,
        as_of: (input.asOf ?? this.#now()).toISOString(),
      },
      comparison_range: input.comparisonRange,
      truncated: input.truncated,
      cached: input.cached,
      partial: input.freshness.partial || input.partial === true,
    }
  }

  #notServable(reason: string): never {
    throw new ApiError('RESOLUTION_NOT_AVAILABLE', reason, {
      details: { reason },
    })
  }

  // ---- Filters (ADR-0075) ------------------------------------------------

  /**
   * The active filter set of a request, or the empty list.
   *
   * Normalized here as well as at the edge, and deliberately: the normal form is
   * what makes two chip orders one cache entry, and the service is the last
   * place that can guarantee it before the parameter map — which IS the cache
   * key — is built.
   */
  #filtersOf(req: AnalyticsRequest): readonly AnalyticsFilter[] {
    const filters = normalizeFilters(req.filters ?? [])
    return hasActiveFilters(filters) ? filters : []
  }

  /**
   * Refuses a filtered read the fact path cannot serve, by name (D-F5).
   *
   * Two refusals, and they are different failures with different recoveries:
   * a report with no filtered twin is a `VALIDATION_FAILED` naming the report
   * (the caller asked for something this build does not have), and a range wider
   * than the raw path's cap is a `RANGE_TOO_LARGE` naming the cap (the request
   * is well-formed and the recovery is "ask for less", which is exactly what
   * that code already means everywhere else in this contract).
   *
   * Neither is a timeout, which is the whole point: a filtered read that cannot
   * be answered says so in milliseconds.
   */
  #filteredOperation(operation: string, range: { from: string; to: string }): string {
    const filtered = filteredOperationFor(operation)
    if (filtered === null) {
      throw new ApiError('VALIDATION_FAILED', 'this report does not accept a filter yet', {
        details: {
          operation,
          supported_reports: FILTERABLE_REPORT_SLUGS,
          issues: [{ path: 'filters', message: 'this report does not accept a filter yet' }],
        },
      })
    }
    this.#refuseWideFilteredRange(range)
    return filtered
  }

  /** `RANGE_TOO_LARGE` for a filtered range past the fact path's cap (D-F5). */
  #refuseWideFilteredRange(range: { from: string; to: string }): void {
    const spanDays = (Date.parse(range.to) - Date.parse(range.from)) / 86_400_000
    if (spanDays > FILTERED_MAX_SPAN_DAYS) {
      throw new ApiError(
        'RANGE_TOO_LARGE',
        `a filtered read covers at most ${FILTERED_MAX_SPAN_DAYS} days`,
        {
          details: {
            max_span_days: FILTERED_MAX_SPAN_DAYS,
            requested_span_days: Number(spanDays.toFixed(2)),
            reason: 'a filter is answered from the event and session facts, not from a rollup',
          },
        },
      )
    }
  }

  /**
   * Whether a filtered range reaches into days only the import can answer.
   *
   * A staged provider day carries no session — no entry source, no country, no
   * device — so a session-scoped filter has nothing to select there and the
   * filtered operations read live rows only. When the range overlaps such days
   * the answer is genuinely missing a part of itself, and `meta.partial` is the
   * field that already means exactly that.
   */
  #filteredPartial(range: { from: string; to: string }, req: AnalyticsRequest): boolean {
    const pointer = req.importPointer ?? null
    if (pointer === null) return false
    return classifyImportedRange(range, pointer, req.timezone) !== 'live_only'
  }

  /**
   * The filter set as the gateway takes it, for one range.
   *
   * Every clause passes through unchanged but a channel: a channel is computed
   * by `classifyChannel` and stored nowhere, so the clause is resolved to the
   * entry `(referrer, utm_source, utm_medium)` tuples of the range's sessions
   * that classify to it — with the one function the Sources card uses, so the
   * filter and the card cannot disagree about what Paid is.
   *
   * Per range, not per request: a comparison period has its own sessions and
   * therefore its own tuples.
   *
   * A range with more distinct tuples than `MAX_SOURCE_TUPLES` is refused by
   * name. Resolving over the head of the list would silently drop the long
   * tail, and a channel made of many small sources is exactly where the tail
   * is the answer.
   */
  async #gatewayFilters(
    siteId: string,
    filters: readonly AnalyticsFilter[],
    range: { from: string; to: string },
    cacheEpoch: number | undefined,
    // How far before the range a selected session may have begun: a session
    // cap for the traffic reads, the revenue reach for a payment's visit.
    reachMs = 86_400_000,
  ): Promise<readonly ResolvedAnalyticsFilter[]> {
    if (!hasChannelFilter(filters)) return filters as readonly ResolvedAnalyticsFilter[]
    const from = new Date(Date.parse(range.from) - reachMs).toISOString()
    const read = (payments: boolean) =>
      this.#gateway.query<Record<string, unknown>>(
        payments ? 'analytics.payment_source_tuples' : 'analytics.session_source_tuples',
        { site_id: siteId, from, to: range.to },
        { cacheEpoch },
      )
    // A channel may exist only on a DataFast credit or an overlapping
    // live payment session. Keep the traffic denominator's tuples too.
    const history = currentHistory()
    const includePayments =
      history &&
      Date.parse(from) < Date.parse(history.cutover) &&
      reachMs === REVENUE_FILTER_REACH_DAYS * 86_400_000
    const [traffic, payments] = await Promise.all([
      read(false),
      includePayments ? read(true) : null,
    ])
    const rows = payments ? [...traffic.rows, ...payments.rows] : traffic.rows
    const tuples = new Map(
      rows.map((row) => {
        const tuple = {
          referrerDomain: str(row['referrer_domain']),
          utmSource: str(row['utm_source']),
          utmMedium: str(row['utm_medium']),
        }
        return [JSON.stringify(tuple), tuple]
      }),
    )
    if (
      traffic.rows.length > MAX_SOURCE_TUPLES ||
      (payments?.rows.length ?? 0) > MAX_SOURCE_TUPLES ||
      tuples.size > MAX_SOURCE_TUPLES
    ) {
      const message = `this range has more than ${MAX_SOURCE_TUPLES} distinct sources, which is too many to filter by channel — narrow the range or filter by source instead`
      throw new ApiError('VALIDATION_FAILED', message, {
        details: {
          dimension: 'channel',
          max_sources: MAX_SOURCE_TUPLES,
          issues: [{ path: 'filters', message }],
        },
      })
    }
    return resolveChannelFilters(filters, [...tuples.values()])
  }

  // ---- Overview ---------------------------------------------------------

  async overview(req: AnalyticsOverviewRequest): Promise<Schemas['AnalyticsOverviewResponse']> {
    const resolved = resolveAggregate(req)
    if (!resolved.servable) this.#notServable(resolved.reason)

    const pointer = req.importPointer ?? null
    const filters = this.#filtersOf(req)
    const operation = overviewOperationFor(resolved.sourceRollup)
    // The `no_data` override is only honest where the import is actually being
    // read: a range entirely after the cutover that comes back empty *is* empty,
    // and answering `ok` because the site imported something a year ago would
    // replace one wrong empty state with a wrong healthy one.
    //
    // A filtered read never reads the import — a provider day has no session for
    // a session-scoped filter to select — so it is live-only, and `partial`
    // below is what says so.
    const touchesImported =
      filters.length === 0 &&
      classifyImportedRange(
        { from: resolved.effectiveFrom, to: resolved.effectiveTo },
        pointer,
        req.timezone,
      ) !== 'live_only'
    const [primary, freshness] = await Promise.all([
      this.#queryOverview(
        operation,
        req.siteId,
        resolved.effectiveFrom,
        resolved.effectiveTo,
        req.cacheEpoch,
        pointer,
        req.timezone,
        filters,
      ),
      this.#freshness(req.siteId, req.cacheEpoch, touchesImported ? pointer : null),
    ])

    let comparison: Schemas['AnalyticsOverviewResponse']['comparison'] = null
    let comparisonRange: { from: string; to: string } | null = null
    const asOf = this.#now()
    if (req.compare) {
      const prev = derivePreviousPeriod(
        { from: resolved.effectiveFrom, to: resolved.effectiveTo },
        { asOf: asOf.toISOString(), stepMs: snapStepMsForRollup(resolved.sourceRollup) },
      )
      if (prev) {
        comparisonRange = prev
        const prevTotals = await this.#queryOverview(
          operation,
          req.siteId,
          prev.from,
          prev.to,
          req.cacheEpoch,
          pointer,
          req.timezone,
          filters,
        )
        comparison = { totals: prevTotals.totals }
      }
    }

    return {
      meta: this.#meta({
        eventHistory: true,
        requested: { from: req.from, to: req.to },
        effective: { from: resolved.effectiveFrom, to: resolved.effectiveTo },
        timezone: req.timezone,
        resolution: resolved.grain,
        freshness,
        comparisonRange,
        asOf,
        truncated: primary.truncated,
        cached: primary.cached,
        // A filtered total reads live rows only, so it claims nothing about the
        // import — `partial` beside it says the range had imported days this
        // answer could not include.
        partial:
          filters.length > 0 &&
          this.#filteredPartial({ from: resolved.effectiveFrom, to: resolved.effectiveTo }, req),
        sources:
          filters.length > 0
            ? LIVE_ONLY_SOURCES
            : resolveAnalyticsSources({
                ranges: rangesOf(
                  { from: resolved.effectiveFrom, to: resolved.effectiveTo },
                  comparisonRange,
                ),
                pointer,
                timezone: req.timezone,
                surface: 'imported',
                // A range total is `provider_defined` in exactly one case: the range is
                // one provider day, so the total *is* that day's row. Two days already
                // means summing dailies the provider refuses to add — the number is
                // then ours, not theirs.
                providerDefinedWhenFullyImported: spansOneProviderDay(
                  { from: resolved.effectiveFrom, to: resolved.effectiveTo },
                  req.timezone,
                ),
              }),
      }),
      totals: primary.totals,
      comparison,
    }
  }

  async #queryOverview(
    operation: string,
    siteId: string,
    from: string,
    to: string,
    cacheEpoch: number | undefined,
    pointer: ImportPointer | null,
    timezone: string,
    filters: readonly AnalyticsFilter[] = [],
  ): Promise<{ totals: Schemas['OverviewTotals']; truncated: boolean; cached: boolean }> {
    if (Date.parse(to) <= Date.parse(from)) {
      return { totals: emptyTotals(), truncated: false, cached: false }
    }
    // A filtered total is a different operation over different tables, so the
    // import parameters it does not declare are not bound — the operation id
    // decides what it takes, here as everywhere else in this file.
    const filtered = filters.length > 0
    const target = filtered ? this.#filteredOperation(operation, { from, to }) : operation
    const result = await this.#gateway.query<Record<string, unknown>>(
      target,
      filtered
        ? {
            site_id: siteId,
            from,
            to,
            filters: await this.#gatewayFilters(siteId, filters, { from, to }, cacheEpoch),
          }
        : // The zone is bound even though a total has no bucket to label: it decides
          // which provider days the window contains, and the chart of this window
          // decides the same thing the same way.
          { site_id: siteId, from, to, ...operationParamsFor(operation, pointer, timezone) },
      { cacheEpoch },
    )
    const row = result.rows[0]
    return {
      totals: {
        events: num(row?.['events']),
        pageviews: num(row?.['pageviews']),
        visitors: num(row?.['visitors']),
        billable_events: num(row?.['billable_events']),
      },
      truncated: result.meta.truncated,
      cached: result.meta.cached,
    }
  }

  // ---- Timeseries -------------------------------------------------------

  async timeseries(
    req: AnalyticsTimeseriesRequest,
  ): Promise<Schemas['AnalyticsTimeseriesResponse']> {
    const resolved = resolveTimeseries(req)
    if (!resolved.servable) this.#notServable(resolved.reason)

    const pointer = req.importPointer ?? null
    const filters = this.#filtersOf(req)
    // Minute and hour charts have no imported branch (an aggregate-only export
    // has no sub-day grain) but do apply the cutover, so they answer a knowable
    // subset rather than the whole range. A filtered chart has no imported
    // branch at all, for the reason `overview` states.
    const surface: ImportedSurface =
      filters.length > 0
        ? 'live'
        : IMPORT_RUN_OPERATIONS.has(resolved.operation)
          ? 'imported'
          : 'partitioned_live'
    const touchesImported =
      surface === 'imported' &&
      classifyImportedRange(
        { from: resolved.effectiveFrom, to: resolved.effectiveTo },
        pointer,
        req.timezone,
      ) !== 'live_only'
    const [primary, freshness] = await Promise.all([
      this.#queryTimeseries(
        resolved.operation,
        req.siteId,
        resolved.effectiveFrom,
        resolved.effectiveTo,
        req.timezone,
        req.cacheEpoch,
        pointer,
        filters,
      ),
      this.#freshness(req.siteId, req.cacheEpoch, touchesImported ? pointer : null),
    ])

    let comparison: Schemas['AnalyticsTimeseriesResponse']['comparison'] = null
    let comparisonRange: { from: string; to: string } | null = null
    const asOf = this.#now()
    if (req.compare) {
      // Cut like the overview's, so the previous series stops at the bucket
      // the current one has reached instead of running to a finished end.
      const prev = derivePreviousPeriod(
        { from: resolved.effectiveFrom, to: resolved.effectiveTo },
        { asOf: asOf.toISOString(), stepMs: snapStepMsForRollup(resolved.sourceRollup) },
      )
      if (prev) {
        comparisonRange = prev
        const prevSeries = await this.#queryTimeseries(
          resolved.operation,
          req.siteId,
          prev.from,
          prev.to,
          req.timezone,
          req.cacheEpoch,
          pointer,
          filters,
        )
        comparison = { series: prevSeries.series }
      }
    }

    return {
      meta: this.#meta({
        eventHistory: true,
        requested: { from: req.from, to: req.to },
        effective: { from: resolved.effectiveFrom, to: resolved.effectiveTo },
        timezone: req.timezone,
        resolution: resolved.grain,
        freshness,
        comparisonRange,
        asOf,
        truncated: primary.truncated,
        cached: primary.cached,
        partial:
          filters.length > 0 &&
          this.#filteredPartial({ from: resolved.effectiveFrom, to: resolved.effectiveTo }, req),
        sources: resolveAnalyticsSources({
          ranges: rangesOf(
            { from: resolved.effectiveFrom, to: resolved.effectiveTo },
            comparisonRange,
          ),
          pointer,
          timezone: req.timezone,
          surface,
          // Day resolution is one bucket per provider day, so every number in the
          // series is that day's row unmodified — `provider_defined` at any
          // length. A week bucket groups dailies the provider refuses to add, so
          // it only qualifies in the degenerate case where the whole range is one
          // provider day anyway.
          providerDefinedWhenFullyImported:
            resolved.grain === 'day' ||
            spansOneProviderDay(
              { from: resolved.effectiveFrom, to: resolved.effectiveTo },
              req.timezone,
            ),
        }),
      }),
      series: primary.series,
      comparison,
    }
  }

  async #queryTimeseries(
    operation: string,
    siteId: string,
    from: string,
    to: string,
    timezone: string,
    cacheEpoch: number | undefined,
    pointer: ImportPointer | null,
    filters: readonly AnalyticsFilter[] = [],
  ): Promise<{ series: Schemas['TimeseriesPoint'][]; truncated: boolean; cached: boolean }> {
    if (Date.parse(to) <= Date.parse(from)) {
      return { series: [], truncated: false, cached: false }
    }
    // The operation id decides what it takes, in one place: every parameter
    // schema is a `strictObject`, so binding a zone or a cutover an operation
    // does not declare is rejected exactly as loudly as omitting one it does.
    const filtered = filters.length > 0
    const target = filtered ? this.#filteredOperation(operation, { from, to }) : operation
    const params: Record<string, unknown> = filtered
      ? {
          site_id: siteId,
          from,
          to,
          filters: await this.#gatewayFilters(siteId, filters, { from, to }, cacheEpoch),
          // The filtered chart re-buckets `occurred_at` itself, so it takes the
          // zone wherever the unfiltered one does and never takes a cutover.
          ...(TIMEZONE_OPERATIONS.has(operation) ? { timezone } : {}),
        }
      : {
          site_id: siteId,
          from,
          to,
          ...operationParamsFor(operation, pointer, timezone),
        }
    const result = await this.#gateway.query<Record<string, unknown>>(target, params, {
      cacheEpoch,
    })
    return {
      series: result.rows.map((row) => ({
        bucket: bucketToIso(row['bucket']),
        events: num(row['events']),
        pageviews: num(row['pageviews']),
        visitors: num(row['visitors']),
      })),
      truncated: result.meta.truncated,
      cached: result.meta.cached,
    }
  }

  // ---- Top-N reports ----------------------------------------------------

  /**
   * One breakdown read, and the imported one beside it when the range needs it
   * (ADR-0032, D2b).
   *
   * The two operations run concurrently and come back in the **same column
   * names**, because the imported operations project the live report's shape —
   * so the caller maps both lists with one mapper and merges the results. What
   * the merge cannot do is invent a dimension: an imported geography row carries
   * no city and an imported devices row carries no browser or OS, so those
   * columns come back empty, exactly as a live row with an unresolved value
   * already does. No city, browser or OS is ever fabricated for an imported row.
   *
   * A range with no imported days runs **only** the live operation and returns
   * its rows untouched — no second query, no re-sort, no re-cut.
   *
   * When it does merge, **each side is asked for twice the requested top-N**
   * (capped at the gateway's own 500). Two independently ranked top-N lists
   * cannot be merged exactly: a key that is 101st on both sides can outrank the
   * 100th of the merged list. Doubling does not remove that — it moves the bound
   * to "rank > 2 × limit on *both* sides", which for the shapes this serves (a
   * page that is popular in neither half of the range) is a row nobody was going
   * to read. Fetching everything is the only exact answer and is unbounded, which
   * is what the top-N cap exists to refuse.
   */
  async #report(
    slug: ReportSlug,
    req: AnalyticsReportRequest,
  ): Promise<{
    meta: Schemas['AnalyticsMeta']
    rows: readonly Record<string, unknown>[]
    imported: readonly Record<string, unknown>[]
  }> {
    const resolved = resolveAggregate(req)
    if (!resolved.servable) this.#notServable(resolved.reason)

    const filters = this.#filtersOf(req)
    if (filters.length > 0) return this.#filteredReport(slug, req, resolved, filters)

    const pointer = req.importPointer ?? null
    const effective = { from: resolved.effectiveFrom, to: resolved.effectiveTo }
    const operation = reportOperationFor(slug, resolved.sourceRollup)
    const importedOperation = importedReportOperationFor(slug)
    const surface: ImportedSurface = importedOperation === null ? 'live' : 'imported'
    const touchesImported =
      importedOperation !== null &&
      classifyImportedRange(effective, pointer, req.timezone) !== 'live_only'

    const liveParams: Record<string, unknown> = {
      site_id: req.siteId,
      from: effective.from,
      to: effective.to,
      // Deepened only when there is a second list to merge with, so a live-only
      // range still asks for exactly what it returns.
      limit: touchesImported ? mergeFetchLimit(req.limit) : req.limit,
      // The operation id decides whether it takes a zone and a cutover at all.
      // `performance` takes neither, and binding either would be rejected by its
      // strict parameter schema exactly as loudly as omitting a required one.
      ...operationParamsFor(operation, pointer, req.timezone),
    }

    const [primary, importedResult, freshness] = await Promise.all([
      this.#gateway.query<Record<string, unknown>>(operation, liveParams, {
        cacheEpoch: req.cacheEpoch,
      }),
      touchesImported && importedOperation !== null
        ? this.#gateway.query<Record<string, unknown>>(
            importedOperation,
            { ...liveParams, ...operationParamsFor(importedOperation, pointer, req.timezone) },
            { cacheEpoch: req.cacheEpoch },
          )
        : Promise.resolve(null),
      this.#freshness(req.siteId, req.cacheEpoch, touchesImported ? pointer : null),
    ])

    return {
      meta: this.#meta({
        eventHistory: slug !== 'performance',
        requested: { from: req.from, to: req.to },
        effective,
        timezone: req.timezone,
        resolution: resolved.grain,
        freshness,
        comparisonRange: null,
        truncated: primary.meta.truncated || (importedResult?.meta.truncated ?? false),
        cached: primary.meta.cached && (importedResult?.meta.cached ?? true),
        sources: resolveAnalyticsSources({
          ranges: [effective],
          pointer,
          timezone: req.timezone,
          surface,
          // A breakdown over one provider day returns that day's rows unmodified;
          // over two it sums dailies, which is ours rather than theirs.
          providerDefinedWhenFullyImported: spansOneProviderDay(effective, req.timezone),
        }),
      }),
      rows: primary.rows,
      imported: importedResult?.rows ?? [],
    }
  }

  /**
   * A breakdown restricted to the sessions a filter set selects (ADR-0075).
   *
   * A **separate operation over the facts**, never a widening of the rollup read
   * (D-F4): the unfiltered statement, its tables and its cost are exactly what
   * they were, and the raw scan is paid only by the request that asked for it.
   *
   * There is no imported half. A staged provider day carries no session, so a
   * session-scoped filter has nothing to select in it — the response is live-only
   * and says so, and `partial` is set when the range reached into days the import
   * owns, because a total that is quietly missing a fortnight is worse than one
   * that admits it.
   *
   * The grain decision is the resolver's, unchanged, so a filtered and an
   * unfiltered read of the same range answer over the same effective window.
   */
  async #filteredReport(
    slug: ReportSlug,
    req: AnalyticsReportRequest & { readonly sort?: PagesSort | undefined },
    resolved: Extract<ReturnType<typeof resolveAggregate>, { servable: true }>,
    filters: readonly AnalyticsFilter[],
  ): Promise<{
    meta: Schemas['AnalyticsMeta']
    rows: readonly Record<string, unknown>[]
    imported: readonly Record<string, unknown>[]
  }> {
    const effective = { from: resolved.effectiveFrom, to: resolved.effectiveTo }
    const operation = this.#filteredOperation(
      reportOperationFor(slug, resolved.sourceRollup),
      effective,
    )

    const [primary, freshness] = await Promise.all([
      this.#gateway.query<Record<string, unknown>>(
        operation,
        {
          site_id: req.siteId,
          ...effective,
          // Deepened on exactly the same condition the unfiltered path deepens
          // on: a session sort re-cuts this list afterwards, and a list already
          // cut at the caller's limit would arrive missing the rows that cut is
          // for. A `views` sort takes the caller's own limit, so a filtered read
          // with no sort issues exactly the rows it returns.
          limit: (req.sort ?? 'views') === 'views' ? req.limit : mergeFetchLimit(req.limit),
          filters: await this.#gatewayFilters(req.siteId, filters, effective, req.cacheEpoch),
        },
        { cacheEpoch: req.cacheEpoch },
      ),
      this.#freshness(req.siteId, req.cacheEpoch, null),
    ])

    return {
      meta: this.#meta({
        eventHistory: slug !== 'performance',
        requested: { from: req.from, to: req.to },
        effective,
        timezone: req.timezone,
        resolution: resolved.grain,
        freshness,
        comparisonRange: null,
        truncated: primary.meta.truncated,
        cached: primary.meta.cached,
        partial: this.#filteredPartial(effective, req),
      }),
      rows: primary.rows,
      imported: [],
    }
  }

  /**
   * Top pages, optionally decorated with entry, exit and bounce (ADR-0075, D-E1).
   *
   * The decoration is a **second operation joined by path**, exactly as the
   * custom-events route joins its sample operation onto the counts report, and
   * for the same two reasons: it reads a different table with different
   * parameters (the session facts, no zone, no cutover), and the counts read is
   * served to surfaces these fields have no business on. `analytics.pages_*` is
   * not widened.
   *
   * A caller that asks for neither session metrics nor a session sort gets the
   * pre-D-E1 read unchanged — one gateway query, the same rows, the same cut.
   *
   * **Sorting is a server decision (D-E2).** The top-N cut and the sort order are
   * one decision: the rollup cuts by views, so a client that re-sorted the
   * returned page by `exits` would be presenting that page's biggest exits as the
   * site's biggest exits, and for a site with more paths than the limit those are
   * different sets. So `sort` selects the rank, and when it is a session measure
   * the import merge is taken at the deepened limit first and the final cut is
   * made on the requested measure afterwards. The bound is the one ADR-0032 D2b
   * already documents for the imported merge: a path outside `2 x limit` on
   * BOTH reads can in principle outrank the last row of the merged list, and it
   * is a path nobody was going to read.
   */
  async pages(req: AnalyticsPagesRequest): Promise<Schemas['AnalyticsPagesResponse']> {
    const sort: PagesSort = req.sort ?? 'views'
    // A session sort has to read the sessions, whatever the caller said about
    // the decoration: there is no other source for the measure it orders by.
    const wantsSessions = req.sessionMetrics === true || sort !== 'views'

    const [{ meta, rows, imported }, sessions] = await Promise.all([
      this.#report('pages', req),
      wantsSessions ? this.#pageSessions(req) : Promise.resolve(null),
    ])

    // Merged on the **page path alone**. The live pages report has no hostname
    // dimension, and the staged table has one because a provider export can
    // span several hosts of the same property — so the imported operation sums
    // across hostnames before the top-N cut and the two lists share a key.
    const byViews = mergeImportedRows(rows.map(mapPageRow), imported.map(mapPageRow), {
      keyOf: (row) => row.page_path,
      add: (a, b) => ({ ...a, views: a.views + b.views, visitors: a.visitors + b.visitors }),
      rank: (row) => row.views,
      tieBreak: (row) => row.visitors,
      // Deepened only when a later cut on another measure still has to happen.
      // A `views` sort takes the caller's own limit here, so its statement, its
      // row count and its answer are byte-identical to the pre-D-E2 read.
      limit: sort === 'views' ? req.limit : mergeFetchLimit(req.limit),
    }) as Schemas['PageRow'][]

    if (sessions === null) return { meta, items: byViews }

    const decorated = byViews.map((row) => decoratePageRow(row, sessions))
    const items = sort === 'views' ? decorated : this.#cutPagesBySession(decorated, sessions, req)

    return {
      // The decoration's own truncation is OR'd into the response's, because a
      // client asking "is this list complete" means the whole list.
      meta: { ...meta, truncated: meta.truncated || sessions.truncated },
      items: items as Schemas['AnalyticsPagesResponse']['items'],
    }
  }

  /**
   * The final cut when the sort is a session measure.
   *
   * A path can be a busy exit and a thin view — a checkout confirmation, a 404,
   * a deep-linked article — so the union has to include paths the views read
   * never returned, or the very rows a customer opened this sort to find are the
   * ones missing. Such a row enters with `views: 0` and `visitors: 0`, which is
   * the same trade the imported merge already takes: the path is outside the
   * deepened top-N by views, so its true value there is small, and reporting the
   * bound rather than the number is the honest half of a cut that had to happen
   * somewhere.
   */
  #cutPagesBySession(
    decorated: readonly Schemas['PageRow'][],
    sessions: PageSessionsRead,
    req: AnalyticsPagesRequest,
  ): Schemas['PageRow'][] {
    const seen = new Set(decorated.map((row) => row.page_path))
    const extras: Schemas['PageRow'][] = []
    for (const [path, measures] of sessions.byPath) {
      if (seen.has(path)) continue
      extras.push({
        page_path: path,
        views: 0,
        visitors: 0,
        entrances: measures.entrances,
        exits: measures.exits,
        bounces: measures.bounces,
        bounce_rate: bounceRateOf(measures),
      })
    }

    const rank = pageRankOf(req.sort ?? 'views')
    return [...decorated, ...extras]
      .sort((a, b) => {
        const difference = rank(b) - rank(a)
        if (difference !== 0) return difference
        // Ties break on the path, so equal counts come out in a stable order
        // rather than in whichever list happened to be walked first — the same
        // rule `mergeImportedRows` uses.
        return a.page_path < b.page_path ? -1 : a.page_path > b.page_path ? 1 : 0
      })
      .slice(0, req.limit)
  }

  /**
   * Entry, exit and bounce per path over the session facts.
   *
   * Read at `mergeFetchLimit` for the reason the custom-event sample read gives:
   * a decoration that covered fewer paths than the list it decorates renders as
   * a null on a row that has data. Unlike that one it also reports whether it was
   * complete, because absence has to mean different things in the two cases —
   * see `PageSessionsRead.complete`.
   *
   * A range the resolver cannot serve returns nothing and issues no query: the
   * report running beside it is about to raise the same refusal with the reason
   * in it, and two refusals for one request is one too many.
   */
  async #pageSessions(req: AnalyticsReportRequest): Promise<PageSessionsRead | null> {
    const resolved = resolveAggregate(req)
    if (!resolved.servable) return null

    // A filtered pages screen reads the filtered twin, so `views` and
    // `entrances` on one row describe the same population. The alternative —
    // filtering one column and not the other — is two numbers in one table that
    // quietly mean different things.
    const filters = this.#filtersOf(req)
    const range = { from: resolved.effectiveFrom, to: resolved.effectiveTo }
    const base = pageSessionsOperationFor(resolved.sourceRollup)
    const operation = filters.length > 0 ? this.#filteredOperation(base, range) : base

    const fetchLimit = mergeFetchLimit(req.limit)
    const result = await this.#gateway.query<Record<string, unknown>>(
      operation,
      {
        site_id: req.siteId,
        ...range,
        limit: fetchLimit,
        ...(filters.length > 0
          ? { filters: await this.#gatewayFilters(req.siteId, filters, range, req.cacheEpoch) }
          : {}),
      },
      { cacheEpoch: req.cacheEpoch },
    )

    const byPath = new Map<string, PageSessionMeasures>()
    for (const row of result.rows) {
      byPath.set(str(row['page_path']), {
        entrances: num(row['entrances']),
        exits: num(row['exits']),
        bounces: num(row['bounces']),
      })
    }
    return { byPath, complete: result.rows.length < fetchLimit, truncated: result.meta.truncated }
  }

  /**
   * Top sources, every tuple carrying its channel (`classifyChannel`, computed
   * here at read time from the tuple itself — the rollup stores no channel).
   *
   * `groupBy: 'channel'` collapses the tuples into one row per channel. It
   * reads the deepest tuple list the gateway serves rather than the caller's
   * `limit`, because a channel total over the top ten tuples is not the
   * channel's total, and it merges the live and imported lists without a cut:
   * every tuple either list returned counts towards its channel. When either
   * list came back full (`TOP_N_MAX` tuples) there may be more past it, so the
   * totals are a floor and `meta.truncated` says so.
   */
  async sources(req: AnalyticsSourcesRequest): Promise<Schemas['AnalyticsSourcesResponse']> {
    const byChannel = req.groupBy === 'channel'
    const limit = byChannel ? TOP_N_MAX : req.limit
    const { meta, rows, imported } = await this.#report('sources', { ...req, limit })
    const items = mergeImportedRows(rows.map(mapSourceRow), imported.map(mapSourceRow), {
      keyOf: (row) =>
        [row.referrer_domain, row.utm_source, row.utm_medium, row.utm_campaign].join('\u0000'),
      add: (a, b) => ({ ...a, views: a.views + b.views, visitors: a.visitors + b.visitors }),
      rank: (row) => row.views,
      tieBreak: (row) => row.visitors,
      limit: byChannel ? rows.length + imported.length : limit,
    }) as Schemas['SourceRow'][]
    if (!byChannel) return { meta, items }
    const readFull = rows.length >= TOP_N_MAX || imported.length >= TOP_N_MAX
    return {
      meta: readFull && !meta.truncated ? { ...meta, truncated: true } : meta,
      items: collapseByChannel(items),
    }
  }

  /**
   * The referring pages behind one Sources row: the top paths per named host.
   *
   * Read from `events_raw` (the only table that keeps `referrer_path`), so it is
   * held to the filtered family's 92-day cap and refused by name past it, before
   * any query. A filter set routes to the filtered twin, so the paths under a
   * filtered Sources card describe the same sessions the card does. Imported
   * days carry no referrer path, so a range that reaches into them is `partial`.
   */
  async referrerPaths(
    req: AnalyticsReferrerPathsRequest,
  ): Promise<Schemas['ReferrerPathsResponse']> {
    const resolved = resolveAggregate(req)
    if (!resolved.servable) this.#notServable(resolved.reason)

    const effective = { from: resolved.effectiveFrom, to: resolved.effectiveTo }
    const spanDays = (Date.parse(effective.to) - Date.parse(effective.from)) / 86_400_000
    if (spanDays > FILTERED_MAX_SPAN_DAYS) {
      throw new ApiError(
        'RANGE_TOO_LARGE',
        `referring pages cover at most ${FILTERED_MAX_SPAN_DAYS} days`,
        {
          details: {
            max_span_days: FILTERED_MAX_SPAN_DAYS,
            requested_span_days: Number(spanDays.toFixed(2)),
            reason: 'referring pages are read from the raw events, not from a rollup',
          },
        },
      )
    }

    const hosts = [...new Set(req.referrerDomains)]
    const filters = this.#filtersOf(req)
    const operation =
      filters.length > 0 ? 'analytics.filtered_referrer_paths' : 'analytics.referrer_paths'

    const [result, freshness] = await Promise.all([
      this.#gateway.query<Record<string, unknown>>(
        operation,
        {
          site_id: req.siteId,
          ...effective,
          referrer_domains: hosts,
          limit: req.limit,
          ...(filters.length > 0
            ? {
                filters: await this.#gatewayFilters(req.siteId, filters, effective, req.cacheEpoch),
              }
            : {}),
        },
        { cacheEpoch: req.cacheEpoch },
      ),
      this.#freshness(req.siteId, req.cacheEpoch, null),
    ])

    // Redaction can make two stored paths one shown path (`/reset/<token>` →
    // `/reset/[redacted]`), so the rows are merged after it. Visitors are
    // summed: a visitor who arrived through two such links counts twice, the
    // same over-count the dashboard's own folds make.
    const order = new Map(hosts.map((host, index) => [host, index]))
    const merged = new Map<string, Schemas['ReferrerPathRow']>()
    for (const row of result.rows) {
      const referrer_domain = str(row['referrer_domain'])
      const path = referrerPathForDisplay(str(row['ref_path']))
      if (path === '') continue
      const key = `${referrer_domain}\u0000${path}`
      const existing = merged.get(key)
      merged.set(key, {
        referrer_domain,
        path,
        views: num(row['views']) + (existing?.views ?? 0),
        visitors: num(row['visitors']) + (existing?.visitors ?? 0),
      })
    }
    const items = [...merged.values()].sort(
      (a, b) =>
        (order.get(a.referrer_domain) ?? hosts.length) -
          (order.get(b.referrer_domain) ?? hosts.length) ||
        b.visitors - a.visitors ||
        b.views - a.views ||
        (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
    )

    return {
      meta: this.#meta({
        eventHistory: true,
        requested: { from: req.from, to: req.to },
        effective,
        timezone: req.timezone,
        resolution: resolved.grain,
        freshness,
        comparisonRange: null,
        truncated: result.meta.truncated,
        cached: result.meta.cached,
        partial: this.#filteredPartial(effective, req),
      }),
      items,
    }
  }

  async geography(req: AnalyticsReportRequest): Promise<Schemas['AnalyticsGeographyResponse']> {
    const { meta, rows, imported } = await this.#report('geography', req)
    return { meta, items: this.#mergeGeography(rows, imported, req.limit) }
  }

  /** Geography for the public surface: the same read, then city coarsening. */
  async publicGeography(
    req: AnalyticsReportRequest,
    cityThreshold: number | undefined,
  ): Promise<Schemas['PublicGeographyResponse']> {
    const { meta, rows, imported } = await this.#report('geography', req)
    const coarsened = coarsenPublicGeography(
      this.#mergeGeography(rows, imported, req.limit),
      cityThreshold,
    )
    return { meta: toPublicMeta(meta), items: coarsened }
  }

  /**
   * Live geography rows plus the imported country totals.
   *
   * The merge key is the live report's own `(country, city)`, and every imported
   * row carries the empty city — which is not a placeholder but the same value a
   * live row whose GeoLite2 lookup missed already carries. An imported country
   * therefore lands on the site's existing "country, city unknown" row rather
   * than beside it, and no city is invented for a provider that ships a GeoNames
   * id nothing here can resolve. City-level rows over an imported range come
   * from live data only.
   */
  #mergeGeography(
    rows: readonly Record<string, unknown>[],
    imported: readonly Record<string, unknown>[],
    limit: number,
  ): DomainGeographyRow[] {
    return mergeImportedRows(rows.map(mapGeographyRow), imported.map(mapGeographyRow), {
      keyOf: (row) => `${row.country}\u0000${row.city}`,
      add: (a, b) => ({ ...a, views: a.views + b.views, visitors: a.visitors + b.visitors }),
      rank: (row) => row.views,
      tieBreak: (row) => row.visitors,
      limit,
    }) as DomainGeographyRow[]
  }

  async devices(req: AnalyticsReportRequest): Promise<Schemas['AnalyticsDevicesResponse']> {
    const { meta, rows, imported } = await this.#report('devices', req)
    return {
      meta,
      // Only the imported **devices** report merges here, never the browser or OS
      // ones. The live row is a joint `(device_type, browser, os)` tuple and an
      // aggregate-only export carries one of the three per file: adding all three
      // lists would count the same visits three times, and each row would have
      // two invented blanks. The browser and OS imports are read through their
      // own operations, which is where a per-dimension surface would take them.
      items: mergeImportedRows(rows.map(mapDeviceRow), imported.map(mapImportedDeviceRow), {
        keyOf: (row) => [row.device_type, row.browser, row.os].join('\u0000'),
        add: (a, b) => ({ ...a, views: a.views + b.views, visitors: a.visitors + b.visitors }),
        rank: (row) => row.views,
        tieBreak: (row) => row.visitors,
        limit: req.limit,
      }) as Schemas['AnalyticsDevicesResponse']['items'],
    }
  }

  /**
   * Custom events, and what each one last did (ADR-0038, D5).
   *
   * The samples are a *decoration*: a second, additive operation over the
   * migration-0021 tables, joined onto the live rows by the response's own key.
   * It runs beside the report rather than inside it because it reads different
   * tables with different parameters — no zone, no cutover — and because the
   * counts operation is read by callers these fields have no business on.
   *
   * A failure is **not** swallowed. The two queries fail together, so `null` on
   * these fields keeps meaning exactly the three things the contract says it
   * means; a caught error would silently add a fourth, indistinguishable one.
   *
   * Only live rows are decorated. An imported row's three fields are null by
   * construction (`mapImportedCustomEventRow`) and the merge keeps them null,
   * because a provider's daily aggregate carries no event to sample.
   */
  async customEvents(
    req: AnalyticsReportRequest,
  ): Promise<Schemas['AnalyticsCustomEventsResponse']> {
    const [{ meta, rows, imported }, samples] = await Promise.all([
      this.#report('custom_events', req),
      this.#customEventSamples(req),
    ])
    return {
      meta,
      items: mergeImportedRows(
        rows
          .filter((row) => row['event_name'] !== DATAFAST_ALIAS_EVENT)
          .map((row) => decorateCustomEventRow(mapCustomEventRow(row), samples))
          // The tracker's linking events (`oa:purchase`, `oa:checkout`) are
          // stored as conversions and are not ones the site tracked: beside
          // the site's own purchase event they would show every sale twice.
          .filter((row) => !LINKING_EVENT_NAMES.includes(row.event_name)),
        imported
          .filter((row) => row['event_name'] !== DATAFAST_ALIAS_EVENT)
          .map(mapImportedCustomEventRow),
        {
          keyOf: (row) => customEventKey(row.event_name, row.event_type),
          add: (a, b) => ({
            ...a,
            events: a.events + b.events,
            billable_events: a.billable_events + b.billable_events,
            visitors: a.visitors + b.visitors,
          }),
          rank: (row) => row.events,
          limit: req.limit,
        },
      ) as Schemas['AnalyticsCustomEventsResponse']['items'],
    }
  }

  /**
   * The sample rows for one custom-events read, keyed by the response's own key.
   *
   * It asks for `mergeFetchLimit(limit)` unconditionally rather than repeating
   * the report's import classification. The deeper list is what the live half
   * takes whenever the range touches an import, and a decoration that covered
   * fewer names than the list it decorates would render as a null on a row that
   * has data — a wrong answer, where a few extra rows off a small aggregate are
   * only a slightly larger read.
   *
   * A range the resolver cannot serve returns nothing and issues no query: the
   * report is about to raise the same refusal with the reason in it.
   */
  async #customEventSamples(
    req: AnalyticsReportRequest,
  ): Promise<ReadonlyMap<string, Record<string, unknown>>> {
    const resolved = resolveAggregate(req)
    if (!resolved.servable) return new Map()
    // The samples are stored per event name with no session in them, so there
    // is no "last signup of the filtered sessions" to read. Under a filter the
    // three fields are null — the contract's own "nothing to say" — rather
    // than a sample of traffic the row beside it has just excluded.
    if (this.#filtersOf(req).length > 0) return new Map()

    const result = await this.#gateway.query<Record<string, unknown>>(
      customEventSamplesOperationFor(resolved.sourceRollup),
      {
        site_id: req.siteId,
        from: resolved.effectiveFrom,
        to: resolved.effectiveTo,
        limit: mergeFetchLimit(req.limit),
      },
      { cacheEpoch: req.cacheEpoch },
    )

    return new Map(
      result.rows.map((row) => [
        customEventKey(str(row['event_name']), str(row['event_type'])),
        row,
      ]),
    )
  }

  /**
   * One custom event's property breakdown (migration 0030):
   * per key, the top `limit` values by events and an `other` row for the rest.
   *
   * Live only. An imported provider day carries event counts, never their
   * properties, so the range's imported part has nothing to contribute and
   * the meta says the answer is ours (the default sources).
   */
  async customEventProperties(
    req: AnalyticsCustomEventPropertiesRequest,
  ): Promise<Schemas['AnalyticsCustomEventPropertiesResponse']> {
    const resolved = resolveAggregate(req)
    if (!resolved.servable) this.#notServable(resolved.reason)
    const effective = { from: resolved.effectiveFrom, to: resolved.effectiveTo }

    const filters = this.#filtersOf(req)
    const base = customEventPropertiesOperationFor(resolved.sourceRollup)
    const [result, freshness] = await Promise.all([
      this.#gateway.query<Record<string, unknown>>(
        filters.length > 0 ? this.#filteredOperation(base, effective) : base,
        {
          site_id: req.siteId,
          from: effective.from,
          to: effective.to,
          event_name: req.eventName,
          all_keys: req.allowedKeys === null,
          keys: req.allowedKeys ?? [],
          limit: req.limit,
          ...(filters.length > 0
            ? {
                filters: await this.#gatewayFilters(req.siteId, filters, effective, req.cacheEpoch),
              }
            : {}),
        },
        { cacheEpoch: req.cacheEpoch },
      ),
      this.#freshness(req.siteId, req.cacheEpoch, null),
    ])

    // Rows arrive ordered by key, then the kept values by events, then the
    // key's `other` row.
    const byKey = new Map<string, Schemas['CustomEventPropertyBreakdown']>()
    const visibleRows = req.eventName === DATAFAST_ALIAS_EVENT ? [] : result.rows
    for (const row of visibleRows) {
      const key = str(row['property_key'])
      // The output policy (`propertiesForOutput`'s rule, per row): a linking
      // hint's key is never listed, nor a checkout reference under any key.
      // The `other` row has no value of its own; its key decides.
      const isOther = num(row['is_other']) === 1
      if (
        !propertyEntryForOutput(key, isOther ? '' : str(row['property_value']), {
          allowedKeys: req.allowedKeys,
        })
      ) {
        continue
      }
      let entry = byKey.get(key)
      if (entry === undefined) {
        entry = { key, values: [], other: null }
        byKey.set(key, entry)
      }
      const counts = { events: num(row['events']), visitors: num(row['visitors']) }
      if (isOther) entry.other = counts
      else entry.values.push({ value: str(row['property_value']), ...counts })
    }
    const properties = [...byKey.values()].sort(
      (a, b) => totalEvents(b) - totalEvents(a) || a.key.localeCompare(b.key),
    )

    return {
      meta: this.#meta({
        eventHistory: true,
        requested: { from: req.from, to: req.to },
        effective,
        timezone: req.timezone,
        resolution: resolved.grain,
        freshness,
        comparisonRange: null,
        truncated: result.meta.truncated,
        cached: result.meta.cached,
      }),
      event_name: req.eventName,
      properties,
    }
  }

  /**
   * Where visitors went when they left by a link: destination hosts, or the
   * URLs under one host (`oa:outbound_link`, `packages/domain/src/outbound.ts`).
   *
   * Unfiltered it reads the custom-event property rollup, at the grain and
   * span every other breakdown has. A filter set routes to the raw-event twin,
   * held to the filtered family's 92-day cap and refused by name past it, and
   * resolved by `#gatewayFilters` like every other filtered read (a channel
   * becomes entry tuples), so the card under a chip describes the same
   * sessions every other card does — every dimension, the event-scoped ones
   * and the tracker's own `oa:` events included.
   * Imported days carry no clicks, so a filtered range reaching them is
   * `partial` as everywhere else.
   *
   * Every row is redacted again on the way out (`outboundDestination`: the
   * canonical host, `referrerPathForDisplay` on the path) rather than trusting
   * the write, and rows that become one URL are merged — visitors summed, the
   * same over-count the referring-pages read accepts.
   */
  async outboundLinks(
    req: AnalyticsOutboundLinksRequest,
  ): Promise<Schemas['OutboundLinksResponse']> {
    const resolved = resolveAggregate(req)
    if (!resolved.servable) this.#notServable(resolved.reason)
    const effective = { from: resolved.effectiveFrom, to: resolved.effectiveTo }

    const filters = this.#filtersOf(req)
    if (filters.length > 0) {
      const spanDays = (Date.parse(effective.to) - Date.parse(effective.from)) / 86_400_000
      if (spanDays > FILTERED_MAX_SPAN_DAYS) {
        throw new ApiError(
          'RANGE_TOO_LARGE',
          `a filtered read covers at most ${FILTERED_MAX_SPAN_DAYS} days`,
          {
            details: {
              max_span_days: FILTERED_MAX_SPAN_DAYS,
              requested_span_days: Number(spanDays.toFixed(2)),
              reason: 'a filter is answered from the event and session facts, not from a rollup',
            },
          },
        )
      }
    }
    const host = req.host ?? null
    const operation =
      filters.length > 0
        ? 'analytics.filtered_outbound_links'
        : outboundLinksOperationFor(resolved.sourceRollup)

    const [result, freshness] = await Promise.all([
      this.#gateway.query<Record<string, unknown>>(
        operation,
        {
          site_id: req.siteId,
          ...effective,
          host: host ?? '',
          limit: req.limit,
          // Through the same resolution every filtered card takes: a channel
          // clause becomes the range's entry tuples, everything else passes.
          ...(filters.length > 0
            ? {
                filters: await this.#gatewayFilters(req.siteId, filters, effective, req.cacheEpoch),
              }
            : {}),
        },
        { cacheEpoch: req.cacheEpoch },
      ),
      this.#freshness(req.siteId, req.cacheEpoch, null),
    ])

    const merged = new Map<string, Schemas['OutboundLinkRow']>()
    for (const row of result.rows) {
      const destination = outboundDestination(str(row['destination']))
      if (destination === null) continue
      const key = host === null ? destination.host : destination.url
      const existing = merged.get(key)
      merged.set(key, {
        host: host === null ? destination.host : host,
        url: host === null ? null : destination.url,
        clicks: num(row['clicks']) + (existing?.clicks ?? 0),
        visitors: num(row['visitors']) + (existing?.visitors ?? 0),
      })
    }
    const items = [...merged.values()].sort(
      (a, b) =>
        b.visitors - a.visitors ||
        b.clicks - a.clicks ||
        ((a.url ?? a.host) < (b.url ?? b.host) ? -1 : 1),
    )

    return {
      meta: this.#meta({
        eventHistory: true,
        requested: { from: req.from, to: req.to },
        effective,
        timezone: req.timezone,
        resolution: resolved.grain,
        freshness,
        comparisonRange: null,
        truncated: result.meta.truncated,
        cached: result.meta.cached,
        ...(filters.length > 0 ? { partial: this.#filteredPartial(effective, req) } : {}),
      }),
      host,
      items,
    }
  }

  /**
   * New, returning and unknown visitors of a range (ClickHouse migration
   * 0035; the definition is `packages/domain/src/visitor-type.ts`).
   *
   * Answered from the session facts and the per-visitor first-seen record,
   * never from a rollup, so it takes the filtered family's 92-day cap whether
   * or not a filter is set and refuses a longer range by name. A filter set
   * routes to the twin over the selected sessions, resolved by
   * `#gatewayFilters` like every other filtered read.
   *
   * Live data only: an imported day carries no session, so a range reaching
   * one is `partial`, filtered or not.
   */
  async visitorTypes(req: AnalyticsVisitorTypesRequest): Promise<Schemas['VisitorTypesResponse']> {
    const resolved = resolveAggregate(req)
    if (!resolved.servable) this.#notServable(resolved.reason)
    const effective = { from: resolved.effectiveFrom, to: resolved.effectiveTo }

    const spanDays = (Date.parse(effective.to) - Date.parse(effective.from)) / 86_400_000
    if (spanDays > FILTERED_MAX_SPAN_DAYS) {
      throw new ApiError(
        'RANGE_TOO_LARGE',
        `new and returning visitors cover at most ${FILTERED_MAX_SPAN_DAYS} days`,
        {
          details: {
            max_span_days: FILTERED_MAX_SPAN_DAYS,
            requested_span_days: Number(spanDays.toFixed(2)),
            reason: 'a visitor type is answered from the session facts, not from a rollup',
          },
        },
      )
    }

    const filters = this.#filtersOf(req)
    const [result, freshness] = await Promise.all([
      this.#gateway.query<Record<string, unknown>>(
        filters.length > 0 ? 'analytics.filtered_visitor_types' : 'analytics.visitor_types',
        {
          site_id: req.siteId,
          ...effective,
          ...(filters.length > 0
            ? {
                filters: await this.#gatewayFilters(req.siteId, filters, effective, req.cacheEpoch),
              }
            : {}),
        },
        { cacheEpoch: req.cacheEpoch },
      ),
      this.#freshness(req.siteId, req.cacheEpoch, null),
    ])

    const row = result.rows[0] ?? {}
    const counts = (type: VisitorType): Schemas['VisitorTypeCounts'] => ({
      visitors: num(row[`${type}_visitors`]),
      sessions: num(row[`${type}_sessions`]),
      engaged_sessions: num(row[`${type}_engaged_sessions`]),
      pageviews: num(row[`${type}_pageviews`]),
    })
    const types = { new: counts('new'), returning: counts('returning'), unknown: counts('unknown') }
    const firstVisits = num(row['first_visits'])

    return {
      meta: this.#meta({
        eventHistory: true,
        requested: { from: req.from, to: req.to },
        effective,
        timezone: req.timezone,
        resolution: resolved.grain,
        freshness,
        comparisonRange: null,
        truncated: result.meta.truncated,
        cached: result.meta.cached,
        partial: this.#filteredPartial(effective, req),
      }),
      visitor_identity: req.visitorIdentity,
      types,
      // A new visitor has exactly one first-ever session, and it began in the
      // range by the definition of new. Whether it is among the SELECTED
      // sessions is another matter: a filter can keep a new visitor's second
      // session and drop their first, so the gateway counts the first visits
      // itself rather than this assuming one per new visitor. Every other
      // session of a recognised visitor is a repeat.
      visits: {
        first: firstVisits,
        repeat: types.new.sessions + types.returning.sessions - firstVisits,
        unknown: types.unknown.sessions,
      },
    }
  }

  async performance(req: AnalyticsReportRequest): Promise<Schemas['AnalyticsPerformanceResponse']> {
    const { meta, rows } = await this.#report('performance', req)
    return {
      meta,
      items: rows.map((r) => {
        const samples = num(r['samples'])
        const valueSum = num(r['value_sum'])
        const percentiles = Array.isArray(r['percentiles'])
          ? (r['percentiles'] as unknown[]).map(num)
          : []
        return {
          metric: str(r['metric']),
          device_type: str(r['device_type']),
          samples,
          mean: samples > 0 ? valueSum / samples : 0,
          p50: percentiles[0] ?? 0,
          p75: percentiles[1] ?? 0,
          p90: percentiles[2] ?? 0,
          p95: percentiles[3] ?? 0,
          p99: percentiles[4] ?? 0,
          good_samples: num(r['good_samples']),
          needs_improvement_samples: num(r['needs_improvement_samples']),
          poor_samples: num(r['poor_samples']),
        }
      }),
    }
  }

  // ---- Session metrics (finalized + provisional layer merge, §15) -------

  async sessions(req: AnalyticsSessionsRequest): Promise<Schemas['AnalyticsSessionsResponse']> {
    const resolved = resolveSession(req)
    if (!resolved.servable) this.#notServable(resolved.reason)

    const finalizedThroughIso = req.finalizedThrough ? req.finalizedThrough.toISOString() : null
    const filters = this.#filtersOf(req)
    if (filters.length > 0) {
      return this.#filteredSessions(req, resolved, filters, finalizedThroughIso)
    }
    const split = splitSessionRange({
      effectiveFrom: resolved.effectiveFrom,
      effectiveTo: resolved.effectiveTo,
      finalizedThrough: finalizedThroughIso,
      splitUnit: resolved.splitUnit,
    })
    const tz = resolved.withTimezone ? req.timezone : undefined

    const [finalizedLayer, provisionalLayer, freshness] = await Promise.all([
      split.finalized
        ? this.#querySessionLayer(
            resolved.finalizedOperation,
            req.siteId,
            split.finalized,
            tz,
            req.cacheEpoch,
          )
        : Promise.resolve(EMPTY_LAYER),
      split.provisional
        ? this.#querySessionLayer(
            resolved.provisionalOperation,
            req.siteId,
            split.provisional,
            tz,
            req.cacheEpoch,
          )
        : Promise.resolve(EMPTY_LAYER),
      this.#freshness(req.siteId, req.cacheEpoch, null),
    ])

    const merged = mergeSessionLayers(finalizedLayer.rows, provisionalLayer.rows)

    return {
      meta: this.#meta({
        eventHistory: true,
        requested: { from: req.from, to: req.to },
        effective: { from: resolved.effectiveFrom, to: resolved.effectiveTo },
        timezone: req.timezone,
        resolution: resolved.grain,
        freshness,
        comparisonRange: null,
        truncated: finalizedLayer.truncated || provisionalLayer.truncated,
        cached: finalizedLayer.cached && provisionalLayer.cached,
      }),
      layering: {
        // finalized_through comes from Postgres (the finalizer watermark);
        // provisional_through is the leading edge of the data we have, reported
        // from the freshness watermark so a client can bound the revisable window
        // [finalized_through, provisional_through] (docs snapshot 02 §10, §15).
        finalized_through: finalizedThroughIso,
        provisional_through: freshness.watermark,
      },
      totals: mapSessionMetrics(merged.totals),
      series: merged.series.map((point) => ({
        bucket: point.bucket,
        ...mapSessionMetrics(point),
      })),
    }
  }

  /**
   * Session metrics for the sessions a filter set selects.
   *
   * One read over the session facts for the whole range, where the unfiltered
   * read splits it into a finalized rollup layer and a provisional facts
   * layer: the session rollups are keyed by bucket alone and carry nothing a
   * filter could select on, so there is no finalized layer to read. The
   * measures are the provisional layer's own, and `layering` still reports the
   * finalizer's watermark — sessions after it can still be revised, filtered
   * or not.
   */
  async #filteredSessions(
    req: AnalyticsSessionsRequest,
    resolved: Extract<ReturnType<typeof resolveSession>, { servable: true }>,
    filters: readonly AnalyticsFilter[],
    finalizedThroughIso: string | null,
  ): Promise<Schemas['AnalyticsSessionsResponse']> {
    const range = { from: resolved.effectiveFrom, to: resolved.effectiveTo }
    const operation = this.#filteredOperation(resolved.provisionalOperation, range)
    const [layer, freshness] = await Promise.all([
      this.#gateway.query<Record<string, unknown>>(
        operation,
        {
          site_id: req.siteId,
          ...range,
          ...(resolved.withTimezone ? { timezone: req.timezone } : {}),
          filters: await this.#gatewayFilters(req.siteId, filters, range, req.cacheEpoch),
        },
        { cacheEpoch: req.cacheEpoch },
      ),
      this.#freshness(req.siteId, req.cacheEpoch, null),
    ])
    const merged = mergeSessionLayers(layer.rows.map(sessionLayerRow), [])
    return {
      meta: this.#meta({
        eventHistory: true,
        requested: { from: req.from, to: req.to },
        effective: range,
        timezone: req.timezone,
        resolution: resolved.grain,
        freshness,
        comparisonRange: null,
        truncated: layer.meta.truncated,
        cached: layer.meta.cached,
      }),
      layering: {
        finalized_through: finalizedThroughIso,
        provisional_through: freshness.watermark,
      },
      totals: mapSessionMetrics(merged.totals),
      series: merged.series.map((point) => ({
        bucket: point.bucket,
        ...mapSessionMetrics(point),
      })),
    }
  }

  /**
   * Session metrics for the public surface: the same read, minus `layering`
   * (ADR-0039, D4).
   *
   * `finalized_through` and `provisional_through` are not metrics or dimensions
   * of the site — they are the revisable-window bounds of *our* session
   * finalizer, and `finalized_through` is the watermark of a batch job we run.
   * A share page has nothing to render from them, and publishing them would make
   * every share link an unauthenticated probe of this pipeline's lag.
   *
   * The watermark is still **read**, and still decides the answer: it splits the
   * range into the finalized and provisional layers exactly as on the private
   * surface, so the two surfaces report identical numbers. It stops being
   * reported, not being used.
   *
   * The narrowing is structural rather than a delete: the declared return type
   * has no `layering`, so putting it back is a type error, and the schema's
   * `additionalProperties: false` rejects it on the wire.
   */
  async publicSessions(req: AnalyticsSessionsRequest): Promise<Schemas['PublicSessionsResponse']> {
    const { meta, totals, series } = await this.sessions(req)
    return { meta: toPublicMeta(meta), totals, series }
  }

  /**
   * The public traffic chart (ADR-0039, D8; narrowed by D10).
   *
   * `comparison` is deliberately kept and is always `null` — the route passes
   * `compare: false`, and D8 already weighed whether one permanently-null field
   * justifies a second response shape and said no. What changes here is `meta`.
   */
  async publicTimeseries(
    req: AnalyticsTimeseriesRequest,
  ): Promise<Schemas['PublicTimeseriesResponse']> {
    const { meta, series, comparison } = await this.timeseries(req)
    return { meta: toPublicMeta(meta), series, comparison }
  }

  /** Public top pages (ADR-0039, D10). Rows unchanged — a path is not a person. */
  async publicPages(req: AnalyticsReportRequest): Promise<Schemas['PublicPagesResponse']> {
    const { meta, items } = await this.pages(req)
    return { meta: toPublicMeta(meta), items }
  }

  /**
   * The Crawlers report (ClickHouse migration 0033): AI crawler hits by
   * purpose and crawler, the pages they fetched, and crawled vs. sent
   * visitors. The reads live in `./crawlers.ts`; they are methods here so every
   * surface that holds this service — the dashboard routes, `/v1/read` and MCP
   * — reaches them through the one gateway client it already has.
   */
  async crawlers(req: CrawlerRequest): Promise<Schemas['CrawlersResponse']> {
    return await readCrawlers(this.#gateway, req)
  }

  async crawlerPages(req: CrawlerPagesRequest): Promise<Schemas['CrawlerPagesResponse']> {
    return await readCrawlerPages(this.#gateway, req)
  }

  async crawlerReferrals(
    req: CrawlerReferralsRequest,
  ): Promise<Schemas['CrawlerReferralsResponse']> {
    return await readCrawlerReferrals(this.#gateway, req)
  }

  /** Public traffic sources (ADR-0039, D10). */
  async publicSources(req: AnalyticsReportRequest): Promise<Schemas['PublicSourcesResponse']> {
    const { meta, items } = await this.sources(req)
    return { meta: toPublicMeta(meta), items }
  }

  /** Public device/browser/OS breakdown (ADR-0039, D10). */
  async publicDevices(req: AnalyticsReportRequest): Promise<Schemas['PublicDevicesResponse']> {
    const { meta, items } = await this.devices(req)
    return { meta: toPublicMeta(meta), items }
  }

  /**
   * Range totals for the public share surface (ADR-0039, decision 4 as amended).
   *
   * The private read, then a literal built field by field. `billable_events` is
   * a billing quantity — how much of this site's traffic is charged for — and an
   * owner who shares the overview is publishing how many people visited, not
   * what they pay. `comparison` goes with it for a duller reason: the public
   * route asks for no comparison period, so the field was `null` on every
   * response this surface has ever sent.
   *
   * Field by field rather than a destructure-and-spread, and that is the whole
   * mechanism: a field added to `OverviewTotals` tomorrow cannot reach the
   * public surface by inheritance, because this literal would not compile
   * without someone deciding to add it here.
   */
  async publicOverview(req: AnalyticsOverviewRequest): Promise<Schemas['PublicOverviewResponse']> {
    const { meta, totals } = await this.overview(req)
    return {
      meta: toPublicMeta(meta),
      totals: { events: totals.events, pageviews: totals.pageviews, visitors: totals.visitors },
    }
  }

  async #querySessionLayer(
    operation: string,
    siteId: string,
    range: { from: string; to: string },
    timezone: string | undefined,
    cacheEpoch: number | undefined,
  ): Promise<{
    rows: (SessionMeasures & { bucket: string })[]
    truncated: boolean
    cached: boolean
  }> {
    const params: Record<string, unknown> = { site_id: siteId, from: range.from, to: range.to }
    if (timezone !== undefined) params['timezone'] = timezone
    const result = await this.#gateway.query<Record<string, unknown>>(operation, params, {
      cacheEpoch,
    })
    return {
      rows: result.rows.map(sessionLayerRow),
      truncated: result.meta.truncated,
      cached: result.meta.cached,
    }
  }

  // ---- Funnels (ordered steps over events_raw, bounded, §15) ------------

  async funnel(req: AnalyticsFunnelRequest): Promise<Schemas['AnalyticsFunnelResponse']> {
    const fromMs = Date.parse(req.from)
    const toMs = Date.parse(req.to)
    if (Number.isNaN(fromMs) || Number.isNaN(toMs) || toMs <= fromMs) {
      throw new ApiError('VALIDATION_FAILED', 'Funnel range must be half-open with from < to')
    }
    if (toMs - fromMs > MAX_FUNNEL_RANGE_MS) {
      // A larger range is an async job (§15), which is a documented follow-up
      // (ADR-0012); refuse rather than run an unbounded synchronous scan.
      this.#notServable(
        'funnel range exceeds the synchronous maximum; a larger range needs the async funnel job',
      )
    }

    const filters = normalizeFilters(req.filters ?? [])
    const range = { from: req.from, to: req.to }
    const base = req.scope === 'session' ? 'analytics.funnel_session' : 'analytics.funnel_visitor'
    // A filtered funnel is the same funnel over the events of the sessions the
    // filter selects, on its own operation so an unfiltered funnel issues the
    // statement it always issued.
    const operation = filters.length > 0 ? this.#filteredOperation(base, range) : base
    const [result, freshness] = await Promise.all([
      this.#gateway.query<Record<string, unknown>>(
        operation,
        {
          site_id: req.siteId,
          from: req.from,
          to: req.to,
          steps: req.steps,
          window_ms: req.windowMs,
          with_revenue: req.withRevenue,
          ...(filters.length > 0
            ? {
                filters: await this.#gatewayFilters(
                  req.siteId,
                  filters,
                  range,
                  req.cacheEpoch,
                  // A channel clause becomes the source tuples of a window.
                  // With money on the steps, the statement also selects
                  // PAYMENTS by their visit, and reaches 31 days back for it
                  // (`REVENUE_FILTER_REACH_DAYS`). Resolved over the funnel's
                  // own day of lookback, a visit from last week had no tuple
                  // in the list and its payment silently failed the clause.
                  req.withRevenue ? REVENUE_FILTER_REACH_DAYS * 86_400_000 : undefined,
                ),
              }
            : {}),
        },
        { cacheEpoch: req.cacheEpoch },
      ),
      this.#freshness(req.siteId, req.cacheEpoch, null),
    ])

    const row = result.rows[0]
    const entry = num(row?.['step_1'])
    const steps = req.steps.map((key, index) => {
      const count = num(row?.[`step_${index + 1}`])
      return {
        step: index + 1,
        key,
        count,
        conversion_rate: entry > 0 ? count / entry : 0,
        // Buyers are counted per resolved visitor (identify hash, else
        // anonymous id) whatever the scope, because that is the identity a
        // charge is attributed to.
        ...(req.withRevenue
          ? {
              buyers: num(row?.[`buyers_${index + 1}`]),
              revenue_minor: num(row?.[`revenue_${index + 1}`]),
            }
          : {}),
      }
    })

    // The site's reporting currency, or null when no step had a buyer.
    const currency = str(row?.['currency'])
    return {
      meta: {
        ...reconstructedTraffic(req),
        requested_range: { from: req.from, to: req.to },
        timezone: req.timezone,
        scope: req.scope,
        window_ms: req.windowMs,
        freshness: {
          state: freshness.state,
          watermark: freshness.watermark,
          as_of: this.#now().toISOString(),
        },
        cached: result.meta.cached,
      },
      steps,
      ...(req.withRevenue ? { currency: currency === '' ? null : currency } : {}),
    }
  }

  // ---- Recent visitors (event facts at the leading edge, ADR-0024) ------

  async recentVisitors(
    req: AnalyticsRecentRequest & {
      limit: number
      includeRevenue: boolean
      /** Present only for a caller who may see addresses (`./customer-emails.ts`). */
      emails?: CustomerEmailDirectory | undefined
    },
  ): Promise<Schemas['AnalyticsRecentVisitorsResponse']> {
    const [result, freshness, revenue] = await Promise.all([
      this.#gateway.query<Record<string, unknown>>(
        'analytics.recent_visitors',
        { site_id: req.siteId, from: req.from, to: req.to, limit: req.limit },
        { cacheEpoch: req.cacheEpoch },
      ),
      this.#freshness(req.siteId, req.cacheEpoch, null),
      // Owner-only (revenue:read), decided by the route. The rows come back
      // keyed on the attribution's own identity — the identify() hash for an
      // identified buyer, the anonymous id otherwise — so a visitor row is
      // matched on either of its two ids below.
      req.includeRevenue
        ? this.#gateway.query<Record<string, unknown>>(
            'analytics.visitor_revenue',
            { site_id: req.siteId, from: req.from, to: req.to },
            { cacheEpoch: req.cacheEpoch },
          )
        : Promise.resolve(null),
    ])

    const revenueByKey = new Map<string, Schemas['VisitorRevenue']>()
    for (const row of revenue?.rows ?? []) {
      revenueByKey.set(str(row['visitor_key']), {
        amount_minor: num(row['amount_minor']),
        currency: str(row['currency']),
        transaction_count: num(row['transaction_count']),
      })
    }

    // The user a row's address may be read for: the one user its anonymous id
    // identified as, and nobody when it identified as more than one. A shared
    // browser folds its latest user onto the row, and showing that person's
    // address would label everything the others did there with it; the
    // visitor search and the profile apply the same rule. Exactly one, not
    // "at most one": a row whose count did not arrive is not shown either.
    const emailUserOf = (row: Record<string, unknown>): string =>
      num(row['user_hashes']) === 1 ? str(row['user_id']) : ''

    // Their addresses, for a caller who may see one. Without a directory
    // nothing is read.
    const addresses =
      req.emails === undefined
        ? new Map<string, string>()
        : await req.emails.users(
            req.siteId,
            result.rows.map(emailUserOf).filter((id) => id !== ''),
          )

    return {
      // The gateway's own `truncated` cannot fire here — its row cap is the
      // parameter's own maximum, so a bound query never exceeds it. A full page
      // is the honest signal instead: "this is exactly what you asked for, and
      // there may be more behind it".
      meta: this.#recentMeta(req, result.meta, freshness, result.rows.length >= req.limit),
      items: result.rows.map((row) => {
        const item: Schemas['RecentVisitor'] = {
          visitor: str(row['visitor']),
          country: str(row['country']),
          device_type: str(row['device_type']),
          browser: str(row['browser']),
          os: str(row['os']),
          first_seen: bucketToIso(row['first_seen']),
          last_seen: bucketToIso(row['last_seen']),
          pageviews: num(row['pageviews']),
        }
        const email = addresses.get(emailUserOf(row))
        if (email !== undefined) item.email = email
        // A marker, not a column: attached only when the window holds
        // attributed revenue for either of the row's identities. The row key
        // is the anonymous id; `user_id` is the CP3 fold the response never
        // carries — it exists on the gateway row precisely for this join.
        const parts = [
          revenueByKey.get(str(row['visitor'])),
          str(row['user_id']) !== '' ? revenueByKey.get(str(row['user_id'])) : undefined,
        ].filter((part): part is Schemas['VisitorRevenue'] => part !== undefined)
        if (parts.length > 0) {
          item.revenue = {
            amount_minor: parts.reduce((sum, part) => sum + part.amount_minor, 0),
            currency: parts[0]!.currency,
            transaction_count: parts.reduce((sum, part) => sum + part.transaction_count, 0),
          }
        }
        return item
      }),
    }
  }

  async visitorTrail(
    req: AnalyticsRecentRequest & { visitor: string; includeRevenue: boolean },
  ): Promise<Schemas['AnalyticsVisitorResponse']> {
    const [result, freshness, revenue] = await Promise.all([
      this.#gateway.query<Record<string, unknown>>(
        'analytics.visitor_trail',
        {
          site_id: req.siteId,
          from: req.from,
          to: req.to,
          visitor: req.visitor,
          limit: VISITOR_TRAIL_LIMIT,
        },
        { cacheEpoch: req.cacheEpoch },
      ),
      this.#freshness(req.siteId, req.cacheEpoch, null),
      // Owner-only (revenue:read), decided by the route. The operation widens
      // the match to the identify() hash through the identify event's own
      // dual carry, so an identified buyer's charges land on their one row.
      req.includeRevenue
        ? this.#gateway.query<Record<string, unknown>>(
            'analytics.visitor_revenue_entries',
            { site_id: req.siteId, from: req.from, to: req.to, visitor: req.visitor },
            { cacheEpoch: req.cacheEpoch },
          )
        : Promise.resolve(null),
    ])

    const response: Schemas['AnalyticsVisitorResponse'] = {
      meta: this.#recentMeta(
        req,
        result.meta,
        freshness,
        result.rows.length >= VISITOR_TRAIL_LIMIT,
      ),
      visitor: req.visitor,
      sessions: groupVisitorSessions(
        result.rows.map((row) => ({
          sessionId: str(row['session_id']),
          pageView: {
            event_id: str(row['event_id']),
            occurred_at: bucketToIso(row['occurred_at']),
            page_path: str(row['page_path']),
            page_title: str(row['page_title']),
            referrer_domain: str(row['referrer_domain']),
          },
        })),
      ),
    }

    const charges = revenue?.rows ?? []
    if (charges.length > 0) {
      // The summed marker counts converted charges only — an unconverted
      // amount belongs in the summary's per-currency remainder, and folding
      // its zeroed reporting value in would show a real payment as worthless.
      const converted = charges.filter((row) => str(row['conversion_source']) !== 'unavailable')
      response.revenue = {
        amount_minor: converted.reduce((sum, row) => sum + num(row['reporting_gross_minor']), 0),
        currency: str((converted[0] ?? charges[0])!['reporting_currency']),
        transaction_count: converted.length,
      }
      response.revenue_events = charges.map((row) => {
        const entry = renderRevenueJourneyEntry({
          kind: 'revenue_charge',
          objectId: str(row['object_id']),
          occurredAt: bucketToIso(row['occurred_at']),
          status: str(row['status']),
          currency: str(row['currency']),
          amountMinor: num(row['gross_minor']),
          reportingCurrency: str(row['reporting_currency']),
          reportingAmountMinor: num(row['reporting_gross_minor']),
          conversionSource: str(row['conversion_source']),
        })
        return {
          ...entry,
          properties: {
            ...entry.properties,
            // The attribution row's LAST-TOUCH session — an approximation,
            // stated as such on the contract: which session a payment
            // happened inside is not measured anywhere.
            session_id: str(row['session_id']),
          },
        }
      })
    }

    return response
  }

  #recentMeta(
    req: AnalyticsRecentRequest,
    result: { truncated: boolean; cached: boolean },
    freshness: FreshnessResult,
    hitRowCap: boolean,
  ): Schemas['RecentVisitorsMeta'] {
    return {
      ...reconstructedTraffic(req),
      requested_range: { from: req.from, to: req.to },
      timezone: req.timezone,
      freshness: {
        state: freshness.state,
        watermark: freshness.watermark,
        as_of: this.#now().toISOString(),
      },
      cached: result.cached,
      truncated: result.truncated || hitRowCap,
      // Not a computed field. These reads sit where the sessionizer has not
      // finalized and late events can still arrive — there is no range over which
      // they could honestly claim otherwise.
      provisional: true,
    }
  }

  // ---- Revenue (ADR-0033, D7; ClickHouse 0016/0017/0018). CP5. -----------
  //
  // Four reads, one metadata rule. Everything below builds the section 18
  // `AnalyticsMeta` through the same `#meta` and `#freshness` the rest of this
  // service uses -- so a revenue panel's freshness means exactly what the
  // chart's does -- and adds the `revenue` block, which is the part that makes an
  // empty response interpretable.
  //
  // **The empty-state trichotomy is decidable from one response** (D7,
  // 03 section 17, and the rule AGENTS.md states as "a provider failure is never
  // an empty result"):
  //
  //   * `meta.revenue.connection_status = 'not_connected'` -- nothing has ever
  //     been connected. Zero is not a number about this site's sales.
  //   * `'connected'` with zero totals -- genuinely no sales in the range.
  //   * `'degraded'` or `'disconnected'` -- the facts we have are served, and the
  //     status plus `last_synced_at` says how far they can be trusted. The
  //     totals are NOT zeroed, and that is the whole point: legacy showed a
  //     provider outage as a confident "0 revenue" (01 section 12.3).
  //
  // The service never invents that status. It is derived from the credential row
  // the route reads, and a site with no row at all is `not_connected` -- a
  // distinction the API can only make because CP1 kept the row after a
  // disconnect.

  /**
   * The revenue-specific freshness verdict, from the shared probe plus this
   * site's own rollup watermark. See `revenueFreshness` for the four rules and
   * why the event pipeline's answer is not the revenue answer.
   */
  #revenueFreshness(base: FreshnessResult, connection: RevenueConnectionInput): FreshnessResult {
    return revenueFreshness({
      base,
      rollupThrough: connection.rollupThrough,
      connected: connection.connectionStatus !== 'not_connected',
      nowMs: this.#now().getTime(),
    })
  }

  /**
   * The connection facts the route reads from Postgres and threads in, and —
   * on a filtered read — what the filter left out (`#revenueLeftOut`).
   */
  #revenueMeta(
    connection: RevenueConnectionInput,
    filter: Schemas['RevenueFilterMeta'] | null = null,
  ): Schemas['RevenueConnectionMeta'] {
    return {
      provider: connection.provider,
      connection_status: connection.connectionStatus,
      last_synced_at: connection.lastSyncedAt,
      last_webhook_at: connection.lastWebhookAt,
      rollup_through: connection.rollupThrough,
      filter,
    }
  }

  // ---- Revenue under a filter --------------------------------------------
  //
  // One rule for every revenue read: a payment belongs to the visit it is
  // attributed to at LAST touch, and a filtered read answers for the payments
  // of the visits the filter selects. A refund or a dispute follows its
  // charge. A payment with no visit to check is left out and counted in
  // `meta.revenue.filter`. The statements are the gateway's
  // `analytics.filtered_revenue_*` / `filtered_lifetime_value_*` family; the
  // header of that block is the long form of this paragraph.

  /**
   * The filter of a revenue request as the gateway takes it for one range, or
   * `null` for an unfiltered read — which then issues exactly the statement
   * it always issued.
   *
   * Refuses a range past the fact path's cap by name, like every filtered
   * read. Channels are resolved over the visits a payment of the range can
   * name: the range and the revenue reach before it.
   */
  async #revenueFilter(
    req: RevenueRequest,
    range: { from: string; to: string },
  ): Promise<readonly ResolvedAnalyticsFilter[] | null> {
    const filters = normalizeFilters(req.filters ?? [])
    if (!hasActiveFilters(filters)) return null
    this.#refuseWideFilteredRange(range)
    return await this.#gatewayFilters(
      req.siteId,
      filters,
      range,
      req.cacheEpoch,
      REVENUE_FILTER_REACH_DAYS * 86_400_000,
    )
  }

  /** The filtered twin of a revenue operation; every one of them has one. */
  #filteredRevenueOperation(operation: string): string {
    const filtered = filteredOperationFor(operation)
    if (filtered === null) throw new Error(`no filtered twin for ${operation}`)
    return filtered
  }

  /**
   * How many payments of the range a filtered read could not check against a
   * visit, and therefore left out.
   *
   * Independent of the filter itself — whether a payment HAS a visit is not
   * something a clause can change — so every card of a filtered dashboard
   * shares one cached answer per range. Never degraded to zero: a failure
   * here fails the read, because "nothing was left out" is a claim.
   */
  async #revenueLeftOut(
    req: RevenueRequest,
    range: { from: string; to: string },
  ): Promise<Schemas['RevenueFilterMeta']> {
    const result = await this.#gateway.query<Record<string, unknown>>(
      'analytics.revenue_filter_left_out',
      // The read's own range, exactly. Widened to the quarter hours around it
      // (what this sent before), the count took in payments the read it
      // annotates never looked at.
      { site_id: req.siteId, from: range.from, to: range.to },
      { cacheEpoch: req.cacheEpoch },
    )
    // A visit beyond the reach is uncheckable only for a clause answered from
    // a window: an event-scoped one (the events scanned) or a channel (the
    // source tuples enumerated). A session-attribute filter reads the visit.
    const reach = normalizeFilters(req.filters ?? []).some(
      (filter) => isEventFilterDimension(filter.dimension) || filter.dimension === 'channel',
    )
    return {
      basis: 'last_touch_visit',
      left_out_unit: 'payments',
      left_out: num(result.rows[0]?.['payments']),
      adjustments_left_out: num(result.rows[0]?.['adjustments']),
      outside_reach: reach ? num(result.rows[0]?.['payments_outside_reach']) : 0,
      adjustments_outside_reach: reach ? num(result.rows[0]?.['adjustments_outside_reach']) : 0,
    }
  }

  /**
   * The same, for lifetime value: the customers whose FIRST payment has no
   * visit to check. Read off the filtered summary statement, which the
   * summary card of the same range has usually just cached.
   */
  async #lifetimeValueLeftOut(
    req: RevenueRequest,
    range: { from: string; to: string },
    asOf: string,
    filters: readonly ResolvedAnalyticsFilter[],
  ): Promise<Schemas['RevenueFilterMeta']> {
    const result = await this.#gateway.query<Record<string, unknown>>(
      'analytics.filtered_lifetime_value_summary',
      { site_id: req.siteId, from: range.from, to: range.to, as_of: asOf, filters },
      { cacheEpoch: req.cacheEpoch },
    )
    return lifetimeValueFilterMeta(result.rows[0])
  }

  /**
   * Range totals, an optional comparison, and the unconverted remainder.
   *
   * The remainder is a **separate read of the facts**, per original currency,
   * and it is the contract CP3's projection demanded in as many words: a fact
   * with no usable exchange rate carries zeroed reporting amounts that mean
   * "unknown", and folding them into a total would be the confident zero this
   * milestone is named after. It is fetched only for the primary range --
   * a comparison period's remainder would be a fourth number nobody could act
   * on, and the comparison exists to say "up or down", which a per-currency
   * residue cannot.
   */
  async revenueSummary(req: RevenueSummaryRequest): Promise<Schemas['RevenueSummaryResponse']> {
    const resolved = resolveRevenue(req)
    if (!resolved.servable) this.#notServable(resolved.reason)
    const range = { from: resolved.effectiveFrom, to: resolved.effectiveTo }
    const filter = await this.#revenueFilter(req, range)

    const [primary, unconverted, freshness, leftOut] = await Promise.all([
      this.#queryRevenueTotals(resolved.summaryOperation, req, range, filter),
      this.#queryRevenueUnconverted(req, range, filter),
      this.#freshness(req.siteId, req.cacheEpoch, null),
      filter === null ? null : this.#revenueLeftOut(req, range),
    ])

    let comparison: Schemas['RevenueSummaryResponse']['comparison'] = null
    let comparisonRange: { from: string; to: string } | null = null
    const asOf = this.#now()
    if (req.compare) {
      // Revenue reads the day rollup without a zone and the quarter-hour one
      // with it; the cut lands on whichever boundary this read is snapped to.
      const prev = derivePreviousPeriod(
        { from: resolved.effectiveFrom, to: resolved.effectiveTo },
        {
          asOf: asOf.toISOString(),
          stepMs: snapStepMsForRollup(resolved.withTimezone ? '15m' : '1d'),
        },
      )
      if (prev) {
        comparisonRange = prev
        comparison = {
          totals: (
            await this.#queryRevenueTotals(
              resolved.summaryOperation,
              req,
              prev,
              // Per range: a comparison period has its own visits, and so its
              // own channels.
              filter === null ? null : await this.#revenueFilter(req, prev),
            )
          ).totals,
        }
      }
    }

    return {
      meta: {
        ...this.#meta({
          requested: { from: req.from, to: req.to },
          effective: { from: resolved.effectiveFrom, to: resolved.effectiveTo },
          timezone: req.timezone,
          resolution: resolved.grain,
          freshness: this.#revenueFreshness(freshness, req.connection),
          comparisonRange,
          asOf,
          truncated: primary.truncated,
          cached: primary.cached,
          // The remainder read degraded. The totals are still the answer that
          // was asked for, so the response is served — but `partial` is what
          // stops a client reading an empty `unconverted` as "everything
          // converted" when it means "we could not find out".
          partial: unconverted.degraded,
        }),
        revenue: this.#revenueMeta(req.connection, leftOut),
      },
      totals: primary.totals,
      comparison,
      unconverted: unconverted.rows,
    }
  }

  async #queryRevenueTotals(
    operation: string,
    req: RevenueRequest,
    range: { from: string; to: string },
    filter: readonly ResolvedAnalyticsFilter[] | null = null,
  ): Promise<{
    totals: Schemas['RevenueTotals']
    truncated: boolean
    cached: boolean
  }> {
    if (Date.parse(range.to) <= Date.parse(range.from)) {
      return { totals: emptyRevenueTotals(req.reportingCurrency), truncated: false, cached: false }
    }
    // Unfiltered: the rollup, as ever. Filtered: the same measures from the
    // facts of the selected visits, at the same grain's alignment.
    const result = await this.#gateway.query<Record<string, unknown>>(
      filter === null ? operation : this.#filteredRevenueOperation(operation),
      {
        site_id: req.siteId,
        from: range.from,
        to: range.to,
        ...(filter === null ? {} : { filters: filter }),
      },
      { cacheEpoch: req.cacheEpoch },
    )
    const row = result.rows[0]
    return {
      totals:
        row === undefined
          ? emptyRevenueTotals(req.reportingCurrency)
          : mapRevenueTotals(row, req.reportingCurrency),
      truncated: result.meta.truncated,
      cached: result.meta.cached,
    }
  }

  /**
   * The unconverted remainder, per original currency.
   *
   * Degrades rather than fails: a gateway error here marks the response
   * `partial` and returns an empty list, exactly as the freshness probe does.
   * The totals are the answer to the question that was asked, and losing a whole
   * revenue summary because a secondary read failed would be the wrong trade —
   * but silently reporting "no remainder" would be the worse one, which is what
   * `degraded` is threaded back for.
   */
  async #queryRevenueUnconverted(
    req: RevenueRequest,
    range: { from: string; to: string },
    filter: readonly ResolvedAnalyticsFilter[] | null = null,
  ): Promise<{ rows: Schemas['RevenueUnconvertedCurrency'][]; degraded: boolean }> {
    if (Date.parse(range.to) <= Date.parse(range.from)) return { rows: [], degraded: false }
    try {
      const result = await this.#gateway.query<Record<string, unknown>>(
        filter === null
          ? 'analytics.revenue_unconverted'
          : 'analytics.filtered_revenue_unconverted',
        {
          site_id: req.siteId,
          from: range.from,
          to: range.to,
          ...(filter === null ? {} : { filters: filter }),
        },
        { cacheEpoch: req.cacheEpoch },
      )
      return {
        rows: result.rows.map((row) => ({
          currency: str(row['currency']).toUpperCase(),
          charge_gross_minor: num(row['charge_gross_minor']),
          refund_minor: num(row['refund_minor']),
          dispute_minor: num(row['dispute_minor']),
          transactions: num(row['transactions']),
        })),
        degraded: false,
      }
    } catch {
      return { rows: [], degraded: true }
    }
  }

  /** Bucketed revenue over the range, at the grain the rollups can honestly serve. */
  async revenueTimeseries(
    req: RevenueTimeseriesRequest,
  ): Promise<Schemas['RevenueTimeseriesResponse']> {
    const resolved = resolveRevenue(req)
    if (!resolved.servable) this.#notServable(resolved.reason)
    const range = { from: resolved.effectiveFrom, to: resolved.effectiveTo }
    const filter = await this.#revenueFilter(req, range)

    const [primary, freshness, leftOut, recurring] = await Promise.all([
      this.#gateway.query<Record<string, unknown>>(
        filter === null
          ? resolved.timeseriesOperation
          : this.#filteredRevenueOperation(resolved.timeseriesOperation),
        {
          site_id: req.siteId,
          ...range,
          ...(resolved.withTimezone ? { timezone: req.timezone } : {}),
          ...(filter === null ? {} : { filters: filter }),
        },
        { cacheEpoch: req.cacheEpoch },
      ),
      this.#freshness(req.siteId, req.cacheEpoch, null),
      filter === null ? null : this.#revenueLeftOut(req, range),
      // A filtered read already carries its own split.
      filter === null ? this.#queryRevenueRecurring(req, resolved, range) : null,
    ])

    return {
      meta: {
        ...this.#meta({
          requested: { from: req.from, to: req.to },
          effective: { from: resolved.effectiveFrom, to: resolved.effectiveTo },
          timezone: req.timezone,
          resolution: resolved.grain,
          freshness: this.#revenueFreshness(freshness, req.connection),
          comparisonRange: null,
          truncated: primary.meta.truncated,
          cached: primary.meta.cached,
          partial: recurring?.degraded === true,
        }),
        revenue: this.#revenueMeta(req.connection, leftOut),
      },
      series: primary.rows.map((row) => {
        const bucket = bucketToIso(row['bucket'])
        return {
          bucket,
          ...mapRevenueTotals(row, req.reportingCurrency),
          recurring_gross_minor:
            recurring === null
              ? num(row['recurring_gross_minor'])
              : recurring.byBucket === null
                ? null
                : (recurring.byBucket.get(bucket) ?? 0),
        }
      }),
    }
  }

  /**
   * The recurring part of each bucket of an unfiltered timeseries, keyed by
   * the bucket's ISO instant; only buckets with a recurring charge come back,
   * so a missing one is zero.
   *
   * The rollups have no purchase kind, so this is a fact read (the invoice
   * join revenue by source uses) at the timeseries' own grain and zone. Over
   * the fact reads' span cap it is not asked at all, and a failure degrades
   * like the unconverted remainder: the buckets still answer, their split is
   * `null` rather than zero, and `partial` says why.
   */
  async #queryRevenueRecurring(
    req: RevenueTimeseriesRequest,
    resolved: { recurringOperation: string; withTimezone: boolean },
    range: { from: string; to: string },
  ): Promise<{ byBucket: Map<string, number> | null; degraded: boolean }> {
    const spanMs = Date.parse(range.to) - Date.parse(range.from)
    if (spanMs > REVENUE_ATTRIBUTION_MAX_SPAN_DAYS * 86_400_000) {
      return { byBucket: null, degraded: false }
    }
    try {
      const result = await this.#gateway.query<Record<string, unknown>>(
        resolved.recurringOperation,
        {
          site_id: req.siteId,
          ...range,
          ...(resolved.withTimezone ? { timezone: req.timezone } : {}),
        },
        { cacheEpoch: req.cacheEpoch },
      )
      return {
        byBucket: new Map(
          result.rows.map((row) => [bucketToIso(row['bucket']), num(row['recurring_gross_minor'])]),
        ),
        degraded: false,
      }
    } catch {
      return { byBucket: null, degraded: true }
    }
  }

  // -------------------------------------------------------------------------
  // Subscription lifecycle (Perier fork). Kept in one block so
  // neighbouring gaps can rebase around it; the row mapping is in
  // `subscriptions.ts`.
  // -------------------------------------------------------------------------

  /**
   * MRR, active and trialing subscriptions at both ends of the range, the
   * movements inside it, and the range's charges split by purchase kind.
   *
   * The range is the revenue summary's own (`resolveRevenue`), so the two
   * cards on one dashboard always describe the same instants. The purchase-kind
   * split is a fact read capped at the hour-rollup span: it degrades rather than
   * fails, exactly like the unconverted remainder, and `partial` says so.
   */
  async subscriptionSummary(req: RevenueRequest): Promise<Schemas['SubscriptionSummaryResponse']> {
    const resolved = resolveRevenue(req)
    if (!resolved.servable) this.#notServable(resolved.reason)
    const range = { from: resolved.effectiveFrom, to: resolved.effectiveTo }

    const [totals, kinds, freshness] = await Promise.all([
      this.#gateway.query<Record<string, unknown>>(
        'analytics.subscription_lifecycle_totals',
        { site_id: req.siteId, ...range },
        { cacheEpoch: req.cacheEpoch },
      ),
      this.#querySubscriptionPurchaseKinds(req, range),
      this.#freshness(req.siteId, req.cacheEpoch, null),
    ])

    return {
      meta: {
        ...this.#meta({
          requested: { from: req.from, to: req.to },
          effective: range,
          timezone: req.timezone,
          resolution: resolved.grain,
          freshness: this.#revenueFreshness(freshness, req.connection),
          comparisonRange: null,
          truncated: totals.meta.truncated,
          cached: totals.meta.cached,
          partial: kinds.degraded,
        }),
        revenue: this.#revenueMeta(req.connection),
      },
      totals: mapSubscriptionTotals(totals.rows[0], req.reportingCurrency),
      purchase_kinds: kinds.rows,
    }
  }

  async #querySubscriptionPurchaseKinds(
    req: RevenueRequest,
    range: { from: string; to: string },
  ): Promise<{ rows: Schemas['SubscriptionPurchaseKindRow'][]; degraded: boolean }> {
    try {
      const result = await this.#gateway.query<Record<string, unknown>>(
        'analytics.revenue_purchase_kinds',
        { site_id: req.siteId, ...range },
        { cacheEpoch: req.cacheEpoch },
      )
      return { rows: mapPurchaseKinds(result.rows), degraded: false }
    } catch {
      return { rows: [], degraded: true }
    }
  }

  /**
   * MRR, active and trialing subscriptions per site-local day.
   *
   * Two reads for one chart: the range's starting levels from the totals
   * operation, and the per-day movements. The api runs the levels forward and
   * fills the days with no movement, so the line is continuous and its last
   * point equals the summary's `mrr_end_minor` for the same range.
   */
  async subscriptionTimeseries(
    req: RevenueRequest,
  ): Promise<Schemas['SubscriptionTimeseriesResponse']> {
    const resolved = resolveRevenue(req)
    if (!resolved.servable) this.#notServable(resolved.reason)
    const range = { from: resolved.effectiveFrom, to: resolved.effectiveTo }

    const [totals, days, freshness] = await Promise.all([
      this.#gateway.query<Record<string, unknown>>(
        'analytics.subscription_lifecycle_totals',
        { site_id: req.siteId, ...range },
        { cacheEpoch: req.cacheEpoch },
      ),
      this.#gateway.query<Record<string, unknown>>(
        'analytics.subscription_timeseries_day',
        { site_id: req.siteId, ...range, timezone: req.timezone },
        { cacheEpoch: req.cacheEpoch },
      ),
      this.#freshness(req.siteId, req.cacheEpoch, null),
    ])
    const start = mapSubscriptionTotals(totals.rows[0], req.reportingCurrency)

    return {
      meta: {
        ...this.#meta({
          requested: { from: req.from, to: req.to },
          effective: range,
          timezone: req.timezone,
          resolution: 'day',
          freshness: this.#revenueFreshness(freshness, req.connection),
          comparisonRange: null,
          truncated: totals.meta.truncated || days.meta.truncated,
          cached: totals.meta.cached && days.meta.cached,
        }),
        revenue: this.#revenueMeta(req.connection),
      },
      series: buildSubscriptionSeries({
        rows: days.rows,
        start: {
          mrr: start.mrr_start_minor,
          active: start.active_start,
          trialing: start.trialing_start,
        },
        ...range,
        timezone: req.timezone,
        currency: req.reportingCurrency,
      }),
    }
  }

  /**
   * One page of transactions, newest first.
   *
   * The **first consumer of `packages/contracts/src/pagination.ts`**, which has
   * defined `{ items, next_cursor, has_more }` and the over-fetch-by-one rule
   * since M0 with no call site. The gateway is asked for `limit + 1` rows and
   * `buildCursorPage` decides `has_more` from whether it got them -- exact on the
   * last page, and without the second count query an offset scheme would need.
   */
  async revenueTransactions(
    req: RevenueTransactionsRequest,
  ): Promise<Schemas['RevenueTransactionsResponse']> {
    const filter = await this.#revenueFilter(req, req)
    const [result, freshness, leftOut] = await Promise.all([
      this.#gateway.query<Record<string, unknown>>(
        filter === null
          ? 'analytics.revenue_transactions'
          : 'analytics.filtered_revenue_transactions',
        {
          site_id: req.siteId,
          from: req.from,
          to: req.to,
          ...(filter === null ? {} : { filters: filter }),
          // The first page starts at the range's own upper bound with an empty
          // id, so one statement serves the first page and every later one.
          cursor_occurred_at:
            req.cursor === null ? req.to : new Date(req.cursor.occurredAtMs).toISOString(),
          cursor_object_id: req.cursor === null ? '' : req.cursor.objectId,
          limit: req.limit + 1,
        },
        { cacheEpoch: req.cacheEpoch },
      ),
      this.#freshness(req.siteId, req.cacheEpoch, null),
      filter === null ? null : this.#revenueLeftOut(req, req),
    ])

    const rows = result.rows.map((row) => mapRevenueTransaction(row))
    const page = buildCursorPage(rows, req.limit, (row) =>
      encodeRevenueCursor({
        occurredAtMs: Date.parse(row.occurred_at),
        objectId: row.object_id,
      }),
    )
    if (req.emails !== undefined) {
      await this.#attachBuyerEmails(req, req.emails, page.items)
    }

    return {
      meta: {
        ...this.#meta({
          requested: { from: req.from, to: req.to },
          effective: { from: req.from, to: req.to },
          timezone: req.timezone,
          // A list is not bucketed. `hour` is reported because the field is
          // required and is the grain this range would have been served at; a
          // client reading a resolution off a transactions response is reading a
          // field with no meaning here, and inventing a `none` value for one
          // surface would widen a shared enum for nothing.
          resolution: 'hour',
          freshness: this.#revenueFreshness(freshness, req.connection),
          comparisonRange: null,
          truncated: result.meta.truncated,
          cached: result.meta.cached,
        }),
        revenue: this.#revenueMeta(req.connection, leftOut),
      },
      items: page.items,
      next_cursor: page.next_cursor,
      has_more: page.has_more,
    }
  }

  /**
   * The buyer's address on each transaction of a page, for a caller who may
   * see one.
   *
   * The transactions read does not return who paid, on purpose: it is shared
   * with `/v1/read`, and a hash that was never read cannot leak. So this asks
   * the gateway for the two hashes of exactly this page's objects, and joins
   * them here:
   *
   * 1. the `identify()` address, when the payment's customer carries the
   *    site's own id for the person (`external_user_hash`);
   * 2. else the address the payment provider sent for the customer
   *    (`customer_hash`).
   *
   * That order is the precedence rule again (`identityEmailReplaces`): what
   * the site says about its own user wins. Neither hash is put on the row.
   */
  async #attachBuyerEmails(
    req: RevenueTransactionsRequest,
    emails: CustomerEmailDirectory,
    items: Schemas['RevenueTransaction'][],
  ): Promise<void> {
    if (items.length === 0) return
    const identities = await this.#gateway.query<Record<string, unknown>>(
      'analytics.revenue_transaction_identities',
      {
        site_id: req.siteId,
        // The page's own range: the fact table is partitioned by month, and
        // these are the bounds the page itself was read under.
        from: req.from,
        to: req.to,
        object_ids: items.map((item) => item.object_id),
      },
      { cacheEpoch: req.cacheEpoch },
    )
    const keyOf = (provider: string, objectId: string): string => `${provider}\n${objectId}`
    const byObject = new Map<string, { user: string; customer: string }>()
    for (const row of identities.rows) {
      byObject.set(keyOf(str(row['provider']), str(row['object_id'])), {
        user: str(row['external_user_hash']),
        customer: str(row['customer_hash']),
      })
    }
    const known = [...byObject.values()]
    const [users, customers] = await Promise.all([
      emails.users(
        req.siteId,
        known.map((identity) => identity.user),
      ),
      emails.customers(
        req.siteId,
        known.map((identity) => identity.customer),
      ),
    ])
    for (const item of items) {
      const identity = byObject.get(keyOf(item.provider, item.object_id))
      if (identity === undefined) continue
      const email = users.get(identity.user) ?? customers.get(identity.customer)
      if (email !== undefined) item.email = email
    }
  }

  /**
   * One transaction's journey: its session touchpoints and the money events of
   * its order, rendered through the 03 section 11 display contract.
   *
   * Two reads rather than one, because they answer different questions and
   * neither can be derived from the other: the attribution row carries the
   * touchpoints and the model metadata, and the fact read carries the charge
   * plus every refund and dispute pointing at it. D2d deliberately put the
   * refund's *money* in its own bucket while keeping the *link* -- this is the
   * surface that link exists for.
   *
   * An unmatched charge is not an error. It has no attribution row, so the
   * journey is the money events alone with `confidence = 'none'` -- a
   * first-class outcome (D6), and the response says so rather than 404ing a
   * transaction that plainly exists.
   */
  async revenueTransactionJourney(
    req: RevenueJourneyRequest,
  ): Promise<Schemas['RevenueJourneyResponse']> {
    const [attribution, objects, freshness] = await Promise.all([
      this.#gateway.query<Record<string, unknown>>(
        'analytics.revenue_transaction_journey',
        { site_id: req.siteId, object_id: req.objectId },
        { cacheEpoch: req.cacheEpoch },
      ),
      this.#gateway.query<Record<string, unknown>>(
        'analytics.revenue_order_objects',
        {
          site_id: req.siteId,
          object_id: req.objectId,
          // Bounded so one journey does not scan every partition the site has
          // ever had. A day below the viewed range absorbs the resolver's
          // boundary snapping, and the ceiling runs to now because a refund or a
          // dispute can be issued long after the range being looked at — they
          // only ever FOLLOW their charge, never precede it.
          ...journeyObjectWindow(req.from, req.to, this.#now()),
        },
        { cacheEpoch: req.cacheEpoch },
      ),
      this.#freshness(req.siteId, req.cacheEpoch, null),
    ])

    if (objects.rows.length === 0) {
      throw new ApiError('NOT_FOUND', 'No such revenue transaction on this site')
    }

    const row = attribution.rows[0]
    /**
     * Whether this transaction has a journey at all.
     *
     * **Not `row !== undefined`**, and that distinction is the CP7 deviation.
     * The matcher writes an attribution row for an unmatched charge too — that
     * is D6's "unmatched is a first-class outcome", and the row carries
     * `matched_via: 'none'`, `confidence: 'none'`, empty touch blocks and a
     * `ft_session_start` of zero. Reading row-presence as "matched" therefore
     * served an unmatched charge a first-touch block of empty strings dated
     * **1970-01-01**, beside `model_version: 1` and `window_days: 30`, where the
     * contract requires all five to be null. A client rendering "first seen"
     * from that shows the epoch.
     *
     * `none` on either field is the matcher's own vocabulary for "there is no
     * journey here", so it is what this reads.
     */
    const matchedVia_ = matchedVia(row === undefined ? '' : str(row['matched_via']))
    const confidence_ = matchConfidence(row === undefined ? '' : str(row['confidence']))
    const matched = row !== undefined && matchedVia_ !== 'none' && confidence_ !== 'none'

    const entries: Schemas['RevenueJourneyEntry'][] = [
      ...parseJourneyTouchpoints(matched ? str(row['journey']) : ''),
      ...objects.rows.map((object) =>
        renderRevenueJourneyEntry({
          kind: moneyEntryKind(str(object['object_kind'])),
          objectId: str(object['object_id']),
          occurredAt: bucketToIso(object['occurred_at']),
          status: str(object['status']),
          currency: str(object['currency']).toUpperCase(),
          amountMinor: num(object['gross_minor']),
          reportingCurrency: str(object['reporting_currency']).toUpperCase(),
          reportingAmountMinor: num(object['reporting_gross_minor']),
          conversionSource: str(object['conversion_source']),
        }),
      ),
    ].sort((a, b) => (a.occurred_at < b.occurred_at ? -1 : a.occurred_at > b.occurred_at ? 1 : 0))

    return {
      meta: {
        ...this.#meta({
          requested: { from: req.from, to: req.to },
          effective: { from: req.from, to: req.to },
          timezone: req.timezone,
          resolution: 'hour',
          freshness: this.#revenueFreshness(freshness, req.connection),
          comparisonRange: null,
          truncated: false,
          cached: attribution.meta.cached && objects.meta.cached,
        }),
        revenue: this.#revenueMeta(req.connection),
      },
      object_id: req.objectId,
      // `none`/`none` is the matcher's own answer for an unmatched charge and is
      // never null: an unmatched transaction is a first-class outcome (D6), not
      // a gap. Everything BELOW is null in that case — see `matched`.
      matched_via: matchedVia_,
      confidence: confidence_,
      identity_scope: matched ? identityScope(str(row['identity_scope'])) : null,
      model_version: matched ? num(row['model_version']) : null,
      window_days: matched ? num(row['window_days']) : null,
      touchpoint_count: matched ? num(row['touchpoint_count']) : 0,
      journey_truncated: matched ? num(row['journey_truncated']) === 1 : false,
      first_touch: matched ? mapTouchBlock(row, 'ft_') : null,
      last_touch: matched ? mapTouchBlock(row, 'lt_') : null,
      entries,
    }
  }

  // ---- Revenue by source / entry page, events before purchase -----------
  //
  // Perier fork: revenue by source and events before purchase. Kept together and apart from the four
  // CP5 reads above so the fork's rebases touch one block.

  /**
   * Converted revenue, orders and buyers per first- or last-touch dimension
   * value, plus visitors, conversion rate and revenue per visitor where the
   * range is short enough to read the session facts.
   *
   * Two reads, and the second depends on the first: the visitors read is bound
   * to the values the revenue read returned, so its work is proportional to the
   * rows shown rather than to every referrer the site ever had. It is optional
   * twice over. Above 92 days it is not attempted (the session facts are a
   * fact-grain scan, capped like every other one), and a failed visitors read
   * degrades to `visitors_available: false` with `meta.partial` rather than
   * losing the revenue answer that was asked for.
   */
  async revenueAttribution(
    req: RevenueAttributionRequest,
  ): Promise<Schemas['RevenueAttributionResponse']> {
    const range = revenueAttributionRange(req, REVENUE_ATTRIBUTION_MAX_SPAN_DAYS)
    const filter = await this.#revenueFilter(req, range)
    const filtered = filter === null ? '' : 'filtered_'
    const filterParams = filter === null ? {} : { filters: filter }
    const [result, freshness, leftOut] = await Promise.all([
      this.#gateway.query<Record<string, unknown>>(
        `analytics.${filtered}revenue_attribution_${req.touch}_${req.dimension}`,
        { site_id: req.siteId, from: range.from, to: range.to, limit: req.limit, ...filterParams },
        { cacheEpoch: req.cacheEpoch },
      ),
      this.#freshness(req.siteId, req.cacheEpoch, null),
      filter === null ? null : this.#revenueLeftOut(req, range),
    ])

    const hostRows = result.rows.map((row) => ({
      value: row['value'] === null || row['value'] === undefined ? null : str(row['value']),
      revenueMinor: num(row['revenue_minor']),
      recurringRevenueMinor: num(row['recurring_revenue_minor']),
      orders: num(row['orders']),
      unconvertedOrders: num(row['unconverted_orders']),
      buyers: num(row['buyers']),
    }))
    // One row per source, as the Sources card shows it (`foldBySource`).
    // Buyers are summed: a buyer is under one host of a touch, so the sum is
    // their count unless one person's payments came in through two hosts of
    // the same source. Visitors are summed below, the over-count the Sources
    // card makes for a visitor who arrived through both.
    const folded =
      req.dimension === 'referrer_domain'
        ? foldBySource(
            hostRows,
            (row) => row.value,
            (into, row) => ({
              value: into.value,
              revenueMinor: into.revenueMinor + row.revenueMinor,
              recurringRevenueMinor: into.recurringRevenueMinor + row.recurringRevenueMinor,
              orders: into.orders + row.orders,
              unconvertedOrders: into.unconvertedOrders + row.unconvertedOrders,
              buyers: into.buyers + row.buyers,
            }),
          )
        : null
    const rows = folded === null ? hostRows : [...folded.rows].sort(byAttributionRank)
    const hostsOf = (row: (typeof hostRows)[number]): readonly string[] =>
      folded?.hosts.get(row) ?? (row.value === null ? [] : [row.value])

    const spanMs = Date.parse(range.to) - Date.parse(range.from)
    let visitorsAvailable = spanMs <= MAX_FUNNEL_RANGE_MS
    let visitorsDegraded = false
    let visitorsCached = true
    const visitorsByValue = new Map<string, number>()
    const values = hostRows
      .map((row) => row.value)
      .filter((value): value is string => value !== null && value.length <= 2048)
    if (visitorsAvailable && values.length > 0) {
      try {
        // Filtered, the denominator is the selected visits' visitors, so a
        // rate divides like by like.
        const visitors = await this.#gateway.query<Record<string, unknown>>(
          `analytics.${filtered}revenue_attribution_visitors_${req.dimension}`,
          { site_id: req.siteId, from: range.from, to: range.to, values, ...filterParams },
          { cacheEpoch: req.cacheEpoch },
        )
        visitorsCached = visitors.meta.cached
        for (const row of visitors.rows) {
          visitorsByValue.set(str(row['value']), num(row['visitors']))
        }
      } catch {
        visitorsAvailable = false
        visitorsDegraded = true
      }
    }

    return {
      meta: {
        ...this.#meta({
          eventHistory: visitorsAvailable && values.length > 0 && !visitorsDegraded,
          requested: { from: req.from, to: req.to },
          effective: range,
          timezone: req.timezone,
          // A breakdown is not bucketed; `hour` is the grain the range is
          // aligned to, for the reason the transactions list reports it.
          resolution: 'hour',
          freshness: this.#revenueFreshness(freshness, req.connection),
          comparisonRange: null,
          truncated: result.meta.truncated,
          cached: result.meta.cached && visitorsCached,
          partial: visitorsDegraded,
        }),
        revenue: this.#revenueMeta(req.connection, leftOut),
      },
      touch: req.touch,
      dimension: req.dimension,
      currency: req.reportingCurrency,
      visitors_available: visitorsAvailable,
      rows: rows.map((row) => {
        // The unattributed row has no session entry to count, and a value the
        // visitors read never saw had no session in the range: zero visitors
        // with buyers is a fact about identities (see the contract), not an
        // error, and the rates are null rather than infinite.
        const visitors =
          !visitorsAvailable || row.value === null
            ? null
            : hostsOf(row).reduce((sum, host) => sum + (visitorsByValue.get(host) ?? 0), 0)
        const ratable = visitors !== null && visitors > 0
        return {
          value: row.value,
          revenue_minor: row.revenueMinor,
          recurring_revenue_minor: row.recurringRevenueMinor,
          orders: row.orders,
          unconverted_orders: row.unconvertedOrders,
          buyers: row.buyers,
          visitors,
          conversion_rate: ratable ? row.buyers / visitors : null,
          revenue_per_visitor_minor: ratable ? row.revenueMinor / visitors : null,
        }
      }),
    }
  }

  /**
   * Last-touch revenue per `utm_campaign` value, for the Meta Ads campaigns
   * read (migration 0052): the gateway operation behind
   * `/revenue/attribution?touch=last&dimension=utm_campaign`, without that
   * route's visitors read, which the campaigns join does not use. The rows are
   * the converted revenue and the orders; the unattributed row is included and
   * the join ignores it.
   */
  async lastTouchUtmCampaignRevenue(req: {
    readonly siteId: string
    readonly cacheEpoch: number
    readonly from: string
    readonly to: string
    readonly limit: number
  }): Promise<{ value: string | null; revenueMinor: number; orders: number }[]> {
    const range = revenueAttributionRange(req, REVENUE_ATTRIBUTION_MAX_SPAN_DAYS)
    const result = await this.#gateway.query<Record<string, unknown>>(
      'analytics.revenue_attribution_last_utm_campaign',
      { site_id: req.siteId, from: range.from, to: range.to, limit: req.limit },
      { cacheEpoch: req.cacheEpoch },
    )
    return result.rows.map((row) => ({
      value: row['value'] === null || row['value'] === undefined ? null : str(row['value']),
      revenueMinor: num(row['revenue_minor']),
      orders: num(row['orders']),
    }))
  }

  // ---- Google Search Console (ClickHouse 0032) -------------------------------
  //
  // Delegated to `./search-console.ts`, which holds the reads, the day cut,
  // the comparison and the landing-page join, so rebases touch one block here.

  /** Google's clicks, impressions, CTR and position by query, page, country or device. */
  async searchConsoleReport(
    req: SearchConsoleReportRequest,
  ): Promise<Schemas['SearchConsoleReportResponse']> {
    return await searchConsoleReport(this.#gateway, req)
  }

  /** Google's top pages beside the site's entry visitors and last-touch revenue. */
  async searchConsoleLandingPages(
    req: SearchConsoleLandingPagesRequest,
  ): Promise<Schemas['SearchConsoleLandingPagesResponse']> {
    return await searchConsoleLandingPages(this.#gateway, req)
  }

  /**
   * Visitor segments (entry referrer × country × device) by conversion and
   * value per visitor, smoothed toward the site's own rates.
   *
   * Two reads, and the second depends on the first: the totals read gives the
   * site's rates and the hidden-segment count, and the segments read is
   * ranked in ClickHouse against the site's value per visitor so its limit
   * keeps the rows this method would have put first. Under the minimum
   * (`revenueSegmentsStatus`) the segments read is not sent at all. The
   * smoothing and the final order are `rankRevenueSegments`, one definition
   * for every surface. With exactly one segment hidden, one more row is read
   * and the smallest is withheld beside it (`withholdBesideLoneHidden`).
   *
   * Capped at `REVENUE_SEGMENTS_MAX_SPAN_DAYS` (92, the session-fact cap),
   * refused by name here before the gateway sees it.
   */
  async revenueSegments(req: RevenueSegmentsRequest): Promise<Schemas['RevenueSegmentsResponse']> {
    const range = revenueAttributionRange(req, REVENUE_SEGMENTS_MAX_SPAN_DAYS)
    const filter = await this.#revenueFilter(req, range)
    const filterParams = filter === null ? {} : { filters: filter }
    const [totals, freshness, filterMeta] = await Promise.all([
      this.#gateway.query<Record<string, unknown>>(
        filter === null
          ? 'analytics.revenue_segment_totals'
          : 'analytics.filtered_revenue_segment_totals',
        { site_id: req.siteId, from: range.from, to: range.to, ...filterParams },
        { cacheEpoch: req.cacheEpoch },
      ),
      this.#freshness(req.siteId, req.cacheEpoch, null),
      filter === null ? null : this.#revenueLeftOut(req, range),
    ])

    const row = totals.rows[0] ?? {}
    const site = {
      visitors: num(row['visitors']),
      buyers: num(row['buyers']),
      orders: num(row['orders']),
      revenueMinor: num(row['revenue_minor']),
      unconvertedOrders: num(row['unconverted_orders']),
    }
    // Buyers who are not visitors of the range: their purchases are in no
    // count above, and the screen says how many there were.
    const leftOut = {
      beforeRange: num(row['buyers_last_visit_before_range']),
      missing: num(row['buyers_last_visit_missing']),
    }
    const shownTotal = num(row['segments']) - num(row['hidden_segments'])
    let hidden = num(row['hidden_segments'])
    let shownLeft = shownTotal
    // One hidden segment would be the site totals minus the shown ones, so
    // one more row is read to withhold beside it (`withholdBesideLoneHidden`).
    const spare = hidden === 1 ? 1 : 0
    const status = revenueSegmentsStatus(site)
    const rates = revenueSiteRates(site)

    let segments: Schemas['RevenueSegment'][] = []
    let segmentsCached = true
    if (status === 'ok') {
      const result = await this.#gateway.query<Record<string, unknown>>(
        filter === null ? 'analytics.revenue_segments' : 'analytics.filtered_revenue_segments',
        {
          site_id: req.siteId,
          from: range.from,
          to: range.to,
          prior_value_minor: rates.valuePerVisitorMinor ?? 0,
          limit: Math.min(req.limit + spare, TOP_N_MAX),
          ...filterParams,
        },
        { cacheEpoch: req.cacheEpoch },
      )
      segmentsCached = result.meta.cached
      const ranked = rankRevenueSegments(
        result.rows.map((segment) => ({
          source: str(segment['source']),
          country: str(segment['country']),
          device: str(segment['device']),
          visitors: num(segment['visitors']),
          buyers: num(segment['buyers']),
          orders: num(segment['orders']),
          revenueMinor: num(segment['revenue_minor']),
          unconvertedOrders: num(segment['unconverted_orders']),
        })),
        site,
      )
      const kept = withholdBesideLoneHidden(ranked.slice(0, req.limit + spare), hidden)
      shownLeft -= kept.hidden - hidden
      hidden = kept.hidden
      segments = kept.segments.slice(0, req.limit).map((score) => ({
        source: score.source,
        country: score.country,
        device: score.device,
        visitors: score.visitors,
        buyers: score.buyers,
        orders: score.orders,
        revenue_minor: score.revenueMinor,
        unconverted_orders: score.unconvertedOrders,
        conversion_rate: score.conversionRate,
        smoothed_conversion_rate: score.smoothedConversionRate,
        average_order_value_minor: score.averageOrderValueMinor,
        value_per_visitor_minor: score.valuePerVisitorMinor,
        smoothed_value_per_visitor_minor: score.smoothedValuePerVisitorMinor,
        confidence: score.confidence,
      }))
    }

    return {
      meta: {
        ...this.#meta({
          requested: { from: req.from, to: req.to },
          effective: range,
          timezone: req.timezone,
          resolution: 'hour',
          freshness: this.#revenueFreshness(freshness, req.connection),
          comparisonRange: null,
          truncated: status === 'ok' && shownLeft > segments.length,
          cached: totals.meta.cached && segmentsCached,
        }),
        revenue: this.#revenueMeta(req.connection, filterMeta),
      },
      status,
      currency: req.reportingCurrency,
      site: {
        visitors: site.visitors,
        buyers: site.buyers,
        orders: site.orders,
        revenue_minor: site.revenueMinor,
        unconverted_orders: site.unconvertedOrders,
        buyers_last_visit_before_range: leftOut.beforeRange,
        buyers_last_visit_missing: leftOut.missing,
        conversion_rate: rates.conversionRate,
        value_per_visitor_minor: rates.valuePerVisitorMinor,
      },
      segments,
      hidden_segments: hidden,
      thresholds: {
        min_buyers: REVENUE_SEGMENTS_MIN_BUYERS,
        min_segment_visitors: REVENUE_SEGMENT_MIN_VISITORS,
        confidence: {
          low_visitors: REVENUE_SEGMENT_CONFIDENCE_EDGES.lowVisitors,
          low_buyers: REVENUE_SEGMENT_CONFIDENCE_EDGES.lowBuyers,
          high_visitors: REVENUE_SEGMENT_CONFIDENCE_EDGES.highVisitors,
          high_buyers: REVENUE_SEGMENT_CONFIDENCE_EDGES.highBuyers,
        },
      },
      prior: { k: REVENUE_SEGMENT_PRIOR_K },
    }
  }

  // -------------------------------------------------------------------------
  // Customer lifetime value (Perier fork). Three reads; the row mapping is in
  // `lifetime-value.ts`, the arithmetic in the domain's `lifetime-value.ts`.
  // -------------------------------------------------------------------------

  /**
   * The customers whose first payment is in the range, and what they have
   * paid up to `as_of` (now, rounded up to the quarter hour). One gateway
   * read; the range only selects customers, so it is capped at the day-rollup
   * span and snapped to quarter hours like every fact-grain revenue read.
   */
  async lifetimeValue(req: RevenueRequest): Promise<Schemas['LifetimeValueResponse']> {
    const range = revenueAttributionRange(req, LIFETIME_VALUE_MAX_SPAN_DAYS)
    const asOf = lifetimeValueAsOf(this.#now())
    // Filtered: the customers whose FIRST payment belongs to a selected
    // visit. Their whole history is still theirs.
    const filter = await this.#revenueFilter(req, range)
    const [result, freshness] = await Promise.all([
      this.#gateway.query<Record<string, unknown>>(
        filter === null
          ? 'analytics.lifetime_value_summary'
          : 'analytics.filtered_lifetime_value_summary',
        {
          site_id: req.siteId,
          from: range.from,
          to: range.to,
          as_of: asOf,
          ...(filter === null ? {} : { filters: filter }),
        },
        { cacheEpoch: req.cacheEpoch },
      ),
      this.#freshness(req.siteId, req.cacheEpoch, null),
    ])
    const row = result.rows[0]
    return {
      meta: {
        ...this.#lifetimeValueMeta(req, range, freshness, result.meta),
        revenue: this.#revenueMeta(
          req.connection,
          filter === null ? null : lifetimeValueFilterMeta(row),
        ),
      },
      currency: req.reportingCurrency,
      as_of: asOf,
      totals: lifetimeValueTotals(row),
      excluded: lifetimeValueExcluded(row),
    }
  }

  /**
   * The same customers per first-touch value, ranked by average lifetime
   * value smoothed toward the site's own (`rankLifetimeValueRows`). `channel`
   * reads the referrer × utm tuples and folds them with the Sources card's
   * classifier, so a channel here is the channel there.
   */
  async lifetimeValueAcquisition(
    req: LifetimeValueAcquisitionRequest,
  ): Promise<Schemas['LifetimeValueAcquisitionResponse']> {
    const range = revenueAttributionRange(req, LIFETIME_VALUE_MAX_SPAN_DAYS)
    const asOf = lifetimeValueAsOf(this.#now())
    const filter = await this.#revenueFilter(req, range)
    const filtered = filter === null ? '' : 'filtered_'
    const params = {
      site_id: req.siteId,
      from: range.from,
      to: range.to,
      as_of: asOf,
      ...(filter === null ? {} : { filters: filter }),
    }
    const isChannel = req.dimension === 'channel'
    const [result, freshness, leftOut] = await Promise.all([
      this.#gateway.query<Record<string, unknown>>(
        isChannel
          ? `analytics.${filtered}lifetime_value_acquisition_touch_tuples`
          : `analytics.${filtered}lifetime_value_acquisition_${req.dimension}`,
        // The filtered touch-tuples read takes the limit its siblings take,
        // and ignores it for the same reason: the channel fold needs every
        // tuple.
        isChannel && filter === null ? params : { ...params, limit: req.limit },
        { cacheEpoch: req.cacheEpoch },
      ),
      this.#freshness(req.siteId, req.cacheEpoch, null),
      filter === null ? null : this.#lifetimeValueLeftOut(req, range, asOf, filter),
    ])

    let site = EMPTY_LIFETIME_VALUE_COUNTS
    let unattributed: LifetimeValueCounts | null = null
    const values: LifetimeValueRow[] = []
    const tuples: LifetimeValueTouchTuple[] = []
    for (const row of result.rows) {
      const counts = lifetimeValueCountsFrom(row)
      if (num(row['site_row']) === 1) {
        site = counts
      } else if (isChannel ? num(row['attributed']) === 0 : row['value'] === null) {
        unattributed = counts
      } else if (isChannel) {
        tuples.push({
          ...counts,
          referrerDomain: str(row['referrer_domain']),
          utmSource: str(row['utm_source']),
          utmMedium: str(row['utm_medium']),
        })
      } else {
        values.push({ ...counts, value: str(row['value']) })
      }
    }
    // A customer has one first touch, so a source's hosts sum exactly.
    const byValue =
      req.dimension === 'referrer_domain'
        ? foldBySource(
            values,
            (row) => row.value,
            (into, row) => ({ ...mergeLifetimeValueCounts(into, row), value: into.value }),
          ).rows
        : values
    const ranked = rankLifetimeValueRows(isChannel ? lifetimeValueByChannel(tuples) : byValue, site)
    // The gateway cut values by revenue at `limit` (the touch tuples at their
    // own cap); a site row with more customers than the rows hold says so.
    const shown =
      ranked.reduce((sum, row) => sum + row.customers, 0) + (unattributed?.customers ?? 0)
    return {
      meta: {
        ...this.#lifetimeValueMeta(req, range, freshness, {
          ...result.meta,
          truncated: result.meta.truncated || shown < site.customers || ranked.length > req.limit,
        }),
        revenue: this.#revenueMeta(req.connection, leftOut),
      },
      currency: req.reportingCurrency,
      as_of: asOf,
      touch: 'first',
      dimension: req.dimension,
      site: lifetimeValueGroup(site),
      unattributed: unattributed === null ? null : lifetimeValueGroup(unattributed),
      rows: ranked.slice(0, req.limit).map(lifetimeValueRow),
      prior: { k: LIFETIME_VALUE_PRIOR_K },
      thresholds: {
        confidence: {
          low_customers: LIFETIME_VALUE_CONFIDENCE_EDGES.lowCustomers,
          high_customers: LIFETIME_VALUE_CONFIDENCE_EDGES.highCustomers,
        },
      },
    }
  }

  /**
   * Revenue by first-purchase month and month since, in the site's zone.
   * The range is snapped outward to whole local months and capped at 24; the
   * table is filled out by `buildLifetimeValueCohorts`, so a month nobody paid
   * in is a zero and not a missing cell.
   */
  async lifetimeValueCohorts(
    req: RevenueRequest,
  ): Promise<Schemas['LifetimeValueCohortsResponse']> {
    const range = lifetimeValueCohortRange(req)
    const asOf = lifetimeValueAsOf(this.#now())
    // The range is whole local months, so a filtered table holds the three
    // months or so the fact path's cap admits; a wider one is refused by name.
    const filter = await this.#revenueFilter(req, range)
    const [result, freshness, leftOut] = await Promise.all([
      this.#gateway.query<Record<string, unknown>>(
        filter === null
          ? 'analytics.lifetime_value_cohorts'
          : 'analytics.filtered_lifetime_value_cohorts',
        {
          site_id: req.siteId,
          from: range.from,
          to: range.to,
          as_of: asOf,
          timezone: req.timezone,
          ...(filter === null ? {} : { filters: filter }),
        },
        { cacheEpoch: req.cacheEpoch },
      ),
      this.#freshness(req.siteId, req.cacheEpoch, null),
      filter === null ? null : this.#lifetimeValueLeftOut(req, range, asOf, filter),
    ])
    const cohorts = buildLifetimeValueCohorts({
      cells: result.rows.map((row) => ({
        cohort: str(row['cohort']),
        offset: num(row['month_offset']),
        revenueMinor: num(row['revenue_minor']),
        payingCustomers: num(row['paying_customers']),
      })),
      firstMonth: range.firstMonth,
      lastMonth: range.lastMonth,
      asOfMonth: lifetimeValueAsOfMonth(asOf, req.timezone),
    })
    return {
      meta: {
        ...this.#meta({
          requested: { from: req.from, to: req.to },
          effective: { from: range.from, to: range.to },
          timezone: req.timezone,
          // Grouped by local month at read time from the facts; `day` is the
          // calendar the month boundaries are cut on.
          resolution: 'day',
          freshness: this.#revenueFreshness(freshness, req.connection),
          comparisonRange: null,
          truncated: result.meta.truncated,
          cached: result.meta.cached,
        }),
        revenue: this.#revenueMeta(req.connection, leftOut),
      },
      currency: req.reportingCurrency,
      timezone: req.timezone,
      as_of: asOf,
      max_months: LIFETIME_VALUE_COHORT_MAX_MONTHS,
      cohorts: cohorts.map((cohort) => ({
        month: cohort.month,
        customers: cohort.customers,
        months: cohort.months.map((month) => ({
          offset: month.offset,
          revenue_minor: month.revenueMinor,
          cumulative_revenue_minor: month.cumulativeRevenueMinor,
          cumulative_revenue_per_customer_minor: month.cumulativeRevenuePerCustomerMinor,
          paying_customers: month.payingCustomers,
        })),
      })),
    }
  }

  #lifetimeValueMeta(
    req: RevenueRequest,
    range: { from: string; to: string },
    freshness: FreshnessResult,
    result: { truncated: boolean; cached: boolean },
  ): Schemas['AnalyticsMeta'] {
    return this.#meta({
      requested: { from: req.from, to: req.to },
      effective: range,
      timezone: req.timezone,
      // Not bucketed; `hour` is the grain the range is aligned to, as on
      // every fact-grain revenue breakdown.
      resolution: 'hour',
      freshness: this.#revenueFreshness(freshness, req.connection),
      comparisonRange: null,
      truncated: result.truncated,
      cached: result.cached,
    })
  }

  /**
   * The custom events buyers fired before their first purchase, beside the
   * share of non-buyers who fired the same event.
   *
   * Reads `events_raw`, so the range is capped at 92 days here as well as in
   * the gateway, and over the cap is a named `RANGE_TOO_LARGE` in milliseconds
   * rather than a gateway validation error.
   */
  async revenueEventsBeforePurchase(
    req: RevenueEventsBeforePurchaseRequest,
  ): Promise<Schemas['RevenueEventsBeforePurchaseResponse']> {
    const range = revenueAttributionRange(req, MAX_FUNNEL_RANGE_MS / 86_400_000)
    // Filtered: the buyers are the visitors who paid from a selected visit,
    // and the baseline is the non-buyers of the selected visits.
    const filter = await this.#revenueFilter(req, range)
    const filtered = filter === null ? '' : 'filtered_'
    const filterParams = filter === null ? {} : { filters: filter }
    const [events, population, freshness, leftOut] = await Promise.all([
      this.#gateway.query<Record<string, unknown>>(
        `analytics.${filtered}revenue_events_before_purchase`,
        {
          site_id: req.siteId,
          from: range.from,
          to: range.to,
          window_ms: req.windowMs,
          limit: req.limit,
          ...filterParams,
        },
        { cacheEpoch: req.cacheEpoch },
      ),
      this.#gateway.query<Record<string, unknown>>(
        `analytics.${filtered}revenue_purchase_population`,
        { site_id: req.siteId, from: range.from, to: range.to, ...filterParams },
        { cacheEpoch: req.cacheEpoch },
      ),
      this.#freshness(req.siteId, req.cacheEpoch, null),
      filter === null ? null : this.#revenueLeftOut(req, range),
    ])

    const buyersTotal = num(population.rows[0]?.['buyers_total'])
    // Every payer, renewal-only ones included: they are not buyers here (a
    // renewal is not a purchase decision) but they did pay, so they are not
    // part of the non-buyer baseline either.
    const payersTotal = num(population.rows[0]?.['payers_total'] ?? buyersTotal)
    const visitorsTotal = num(population.rows[0]?.['visitors_total'])
    // The baseline is counted, not derived: the range's visitors (the selected
    // visits', under a filter) who are not in the payer set. `visitors -
    // payers` is not that number. A payer need not be a visitor OF THE RANGE
    // at all (a renewal credited to a visit from months ago, a purchase made
    // from a visit that began the day before), so the difference subtracted
    // people who were never in the minuend and came out at zero or below.
    // An older gateway has no such column, and the difference is then floored.
    const counted = population.rows[0]?.['non_buyers_total']
    const nonBuyersTotal =
      counted === undefined || counted === null
        ? Math.max(0, visitorsTotal - payersTotal)
        : num(counted)

    return {
      meta: {
        ...this.#meta({
          eventHistory: true,
          historyLookbackMs: req.windowMs,
          requested: { from: req.from, to: req.to },
          effective: range,
          timezone: req.timezone,
          resolution: 'hour',
          freshness: this.#revenueFreshness(freshness, req.connection),
          comparisonRange: null,
          truncated: events.meta.truncated,
          cached: events.meta.cached && population.meta.cached,
        }),
        revenue: this.#revenueMeta(req.connection, leftOut),
      },
      window_ms: req.windowMs,
      totals: { buyers: buyersTotal, visitors: visitorsTotal },
      rows: events.rows.map((row) => {
        const buyers = num(row['buyers'])
        const nonBuyers = num(row['non_buyer_visitors'])
        return {
          event_name: str(row['event_name']),
          event_type: str(row['event_type']),
          buyers,
          events: num(row['events']),
          buyer_rate: buyersTotal > 0 ? buyers / buyersTotal : null,
          non_buyer_visitors: nonBuyers,
          non_buyer_rate: nonBuyersTotal > 0 ? nonBuyers / nonBuyersTotal : null,
        }
      }),
    }
  }
}

/**
 * Longest range the revenue breakdown serves, and the longest a timeseries'
 * new/recurring split is read for. The gateway's own cap is the hour-rollup
 * span (`MAX_SPAN_HOUR_DAYS`, 400 days by default); this is the same number,
 * refused here by name before the gateway sees it.
 */
const REVENUE_ATTRIBUTION_MAX_SPAN_DAYS = 400
const QUARTER_HOUR_MS = 15 * 60_000

/** What a filtered lifetime-value read left out, from its summary row. */
function lifetimeValueFilterMeta(
  row: Record<string, unknown> | undefined,
): Schemas['RevenueFilterMeta'] {
  return {
    basis: 'last_touch_visit',
    left_out_unit: 'customers',
    left_out: num(row?.['customers_left_out']),
    adjustments_left_out: 0,
    outside_reach: 0,
    adjustments_outside_reach: 0,
  }
}

/**
 * The range a fact-grain revenue breakdown reads: snapped outward to whole
 * quarter hours (the gateway's alignment, which every timezone in force meets
 * at its own midnight), then checked against the span cap.
 *
 * Snapped rather than refused because these reads have no bucket to misalign:
 * a caller asking from 10:07 gets 10:00, and `meta.effective_range` says so.
 */
function revenueAttributionRange(
  req: { from: string; to: string },
  maxSpanDays: number,
): { from: string; to: string } {
  const fromMs = Date.parse(req.from)
  const toMs = Date.parse(req.to)
  if (Number.isNaN(fromMs) || Number.isNaN(toMs) || toMs <= fromMs) {
    throw new ApiError('VALIDATION_FAILED', 'range must be half-open with from < to', {
      details: { issues: [{ path: 'from', message: 'must be before to' }] },
    })
  }
  const from = Math.floor(fromMs / QUARTER_HOUR_MS) * QUARTER_HOUR_MS
  const to = Math.ceil(toMs / QUARTER_HOUR_MS) * QUARTER_HOUR_MS
  const spanDays = (to - from) / 86_400_000
  if (spanDays > maxSpanDays) {
    throw new ApiError('RANGE_TOO_LARGE', `this revenue read covers at most ${maxSpanDays} days`, {
      details: { max_span_days: maxSpanDays, requested_span_days: Number(spanDays.toFixed(2)) },
    })
  }
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() }
}

/**
 * Groups a visitor's page views into client-hinted sessions.
 *
 * The gateway returns rows newest-first (its row cap has to cut the *oldest*
 * activity, not the newest), so each session's pages are reversed back into the
 * order they happened. Sessions come out newest-first by start instant, which is
 * the order a trail is read in.
 *
 * A page view whose client sent no session hint lands in a single group keyed by
 * the empty string rather than being dropped or given a session of its own: it is
 * honestly unattributed, and inventing a session per orphan would read as a
 * visitor bouncing in and out.
 */
function groupVisitorSessions(
  rows: readonly { sessionId: string; pageView: Schemas['VisitorPageView'] }[],
): Schemas['VisitorSession'][] {
  const bySession = new Map<string, Schemas['VisitorPageView'][]>()
  for (const row of rows) {
    const pages = bySession.get(row.sessionId)
    if (pages === undefined) bySession.set(row.sessionId, [row.pageView])
    else pages.push(row.pageView)
  }

  const sessions = [...bySession.entries()].map(([sessionId, pages]) => {
    const ordered = [...pages].reverse()
    return {
      session_id: sessionId,
      started_at: ordered[0]?.occurred_at ?? '',
      ended_at: ordered[ordered.length - 1]?.occurred_at ?? '',
      pages: ordered,
    }
  })

  // Ties break on session_id so a visitor with two sessions starting in the same
  // millisecond gets a stable order rather than insertion order.
  return sessions.sort((a, b) =>
    a.started_at === b.started_at
      ? a.session_id < b.session_id
        ? 1
        : -1
      : a.started_at < b.started_at
        ? 1
        : -1,
  )
}

/** One row of a session read, in the layer merge's own names. */
function sessionLayerRow(row: Record<string, unknown>): SessionMeasures & { bucket: string } {
  return {
    bucket: bucketToIso(row['bucket']),
    sessions: num(row['sessions']),
    engagedSessions: num(row['engaged_sessions']),
    bouncedSessions: num(row['bounced_sessions']),
    pageviews: num(row['pageviews']),
    totalSessionDurationMs: num(row['total_session_duration_ms']),
    totalActiveDurationMs: num(row['total_active_duration_ms']),
  }
}

const EMPTY_LAYER = {
  rows: [] as (SessionMeasures & { bucket: string })[],
  truncated: false,
  cached: true,
}

function mapSessionMetrics(m: SessionMetrics): Schemas['SessionMetricValues'] {
  return {
    sessions: m.sessions,
    engaged_sessions: m.engagedSessions,
    bounced_sessions: m.bouncedSessions,
    bounce_rate: m.bounceRate,
    pageviews: m.pageviews,
    avg_session_duration_ms: m.avgSessionDurationMs,
    avg_active_duration_ms: m.avgActiveDurationMs,
  }
}

function emptyTotals(): Schemas['OverviewTotals'] {
  return { events: 0, pageviews: 0, visitors: 0, billable_events: 0 }
}

function mapGeographyRow(r: Record<string, unknown>): DomainGeographyRow {
  return {
    country: str(r['country']),
    city: str(r['city']),
    views: num(r['views']),
    visitors: num(r['visitors']),
  }
}

/**
 * The verdict every surface with no imported branch reports.
 *
 * A frozen constant rather than a fresh object per response, so a surface that
 * never touches an import cannot accidentally start reporting something else.
 */
const LIVE_ONLY_SOURCES: AnalyticsSourceVerdict = Object.freeze({
  dataSources: Object.freeze(['live'] as const),
  accuracy: 'exact',
})

/** The gateway's own top-N ceiling. Asking past it is a validation failure, not
 * a deeper read. */
const TOP_N_MAX = 500

/** How deep each side of a merge is read (ADR-0032, D2b). */
function mergeFetchLimit(limit: number): number {
  return Math.min(limit * 2, TOP_N_MAX)
}

/** The ranges a response actually answered over: primary, then comparison. */
function rangesOf(
  primary: { from: string; to: string },
  comparison: { from: string; to: string } | null,
): { from: string; to: string }[] {
  return comparison === null ? [primary] : [primary, comparison]
}

// The live and imported operations project the same column names for a given
// report, so one mapper reads both — which is what makes a merged row
// indistinguishable from a live one. The only exception is custom events, where
// the imported side has no event type to report.

function mapPageRow(r: Record<string, unknown>): Schemas['PageRow'] {
  return {
    page_path: str(r['page_path']),
    views: num(r['views']),
    visitors: num(r['visitors']),
    // Undecorated until the session read lands on it. `null` here is the
    // contract's "not measured on this response" and never a zero — the
    // difference matters on the public surface, which never asks.
    entrances: null,
    exits: null,
    bounces: null,
    bounce_rate: null,
  }
}

/** One path's session-grain measures, as the decoration operation returns them. */
interface PageSessionMeasures {
  readonly entrances: number
  readonly exits: number
  readonly bounces: number
}

interface PageSessionsRead {
  readonly byPath: ReadonlyMap<string, PageSessionMeasures>
  /**
   * Whether the decoration covered every entry/exit path in the range.
   *
   * `rows.length < fetchLimit` and NOT the gateway's `meta.truncated`, which
   * answers a different question: it is true only when a statement returned more
   * rows than the operation's own `maxRows`, and this read's SQL `LIMIT` is well
   * below that. A path absent from a complete read is a path no session entered
   * or exited, which is `0`. A path absent from an incomplete one is unknown,
   * which is `null`. Conflating them would print a confident zero on a busy page.
   */
  readonly complete: boolean
  readonly truncated: boolean
}

/** `bounces / entrances`, or null when there is no denominator to divide by. */
function bounceRateOf(measures: PageSessionMeasures | null): number | null {
  if (measures === null || measures.entrances === 0) return null
  return measures.bounces / measures.entrances
}

function decoratePageRow(row: Schemas['PageRow'], read: PageSessionsRead): Schemas['PageRow'] {
  const found = read.byPath.get(row.page_path) ?? null
  const measures = found ?? (read.complete ? { entrances: 0, exits: 0, bounces: 0 } : null)
  if (measures === null) return row
  return {
    ...row,
    entrances: measures.entrances,
    exits: measures.exits,
    bounces: measures.bounces,
    bounce_rate: bounceRateOf(measures),
  }
}

/** The rank a `sort` selects, so the cut and the order are one decision. */
function pageRankOf(sort: PagesSort): (row: Schemas['PageRow']) => number {
  switch (sort) {
    case 'entrances':
      return (row) => row.entrances ?? 0
    case 'exits':
      return (row) => row.exits ?? 0
    case 'views':
      return (row) => row.views
  }
}

function mapSourceRow(r: Record<string, unknown>): Schemas['SourceRow'] {
  const referrer_domain = str(r['referrer_domain'])
  const utm_source = str(r['utm_source'])
  const utm_medium = str(r['utm_medium'])
  return {
    referrer_domain,
    utm_source,
    utm_medium,
    utm_campaign: str(r['utm_campaign']),
    // The rollup carries no click id, so none is passed: see `channel.ts`.
    channel: classifyChannel({
      referrerDomain: referrer_domain,
      utmSource: utm_source,
      utmMedium: utm_medium,
    }),
    views: num(r['views']),
    visitors: num(r['visitors']),
  }
}

/**
 * One row per channel: the tuple fields empty, views and visitors summed. A
 * visitor who arrived through two tuples of one channel counts twice, the same
 * over-count the dashboard's own folds make. Ranked by visitors, then views,
 * then channel precedence, so equal channels come out in a stable order.
 */
function collapseByChannel(rows: readonly Schemas['SourceRow'][]): Schemas['SourceRow'][] {
  const totals = new Map<Schemas['SourceChannel'], { views: number; visitors: number }>()
  for (const row of rows) {
    const total = totals.get(row.channel) ?? { views: 0, visitors: 0 }
    total.views += row.views
    total.visitors += row.visitors
    totals.set(row.channel, total)
  }
  return [...totals.entries()]
    .map(([channel, total]) => ({
      referrer_domain: '',
      utm_source: '',
      utm_medium: '',
      utm_campaign: '',
      channel,
      views: total.views,
      visitors: total.visitors,
    }))
    .sort(
      (a, b) =>
        b.visitors - a.visitors ||
        b.views - a.views ||
        CHANNELS.indexOf(a.channel) - CHANNELS.indexOf(b.channel),
    )
}

function mapDeviceRow(r: Record<string, unknown>): Schemas['DeviceRow'] {
  return {
    device_type: str(r['device_type']),
    browser: str(r['browser']),
    os: str(r['os']),
    views: num(r['views']),
    visitors: num(r['visitors']),
  }
}

/**
 * An imported device class, in the live row's shape.
 *
 * `browser` and `os` are **`unknown`**, not the empty string. `unknown` is the
 * token the live user-agent classifier emits when it could not tell
 * (`normalizeUserAgentClass`), so an imported device row lands on the site's
 * existing "device known, browser and OS unknown" row instead of forming a third
 * value that merges with neither. Geography is deliberately the opposite: the
 * live geo path stores `''` for an unresolved city, so that is what an imported
 * geography row carries.
 */
function mapImportedDeviceRow(r: Record<string, unknown>): Schemas['DeviceRow'] {
  return {
    device_type: str(r['device_type']),
    browser: 'unknown',
    os: 'unknown',
    views: num(r['views']),
    visitors: num(r['visitors']),
  }
}

function mapCustomEventRow(r: Record<string, unknown>): Schemas['CustomEventRow'] {
  return {
    event_name: str(r['event_name']),
    event_type: str(r['event_type']),
    events: num(r['events']),
    billable_events: num(r['billable_events']),
    visitors: num(r['visitors']),
    // Filled in by the route, which is the only layer with a Postgres handle
    // (ADR-0034, D7). Null here rather than absent, so the shape is complete
    // whichever caller assembles it.
    display_name: null,
    display_template: null,
    // Filled in from the sample operation when it has something to say
    // (ADR-0038, D5). Null is the shipped answer for every range that ends
    // before ClickHouse migration 0021 — nothing backfills a materialized view.
    last_seen_at: null,
    sample_page_path: null,
    sample_properties: null,
  }
}

/**
 * An imported custom event, in the live row's shape.
 *
 * `event_type` is `custom_event` rather than the empty string, and that choice is
 * what lets an imported "Signup" merge onto the live "Signup" instead of sitting
 * beside it as a second row with a blank type. `conversion` is our own
 * classification of a customer's own goal and no provider export carries it.
 *
 * `billable_events` is zero: import data is not billable (D10), and there is no
 * code path from the import pipeline to the usage ledger for it to have come
 * from.
 */
function mapImportedCustomEventRow(r: Record<string, unknown>): Schemas['CustomEventRow'] {
  return {
    event_name: str(r['event_name']),
    event_type: 'custom_event',
    events: num(r['events']),
    billable_events: 0,
    visitors: num(r['visitors']),
    display_name: null,
    display_template: null,
    // An aggregate-only export has no event instant, no path and no properties
    // in it, so these are null for an imported row permanently, not pending a
    // migration (ADR-0038, D5).
    last_seen_at: null,
    sample_page_path: null,
    sample_properties: null,
  }
}

/**
 * The key a custom-event row is identified by everywhere: its name and its
 * type. One function, so the sample join and the imported merge below cannot
 * drift into keying on different things.
 */
function customEventKey(name: string, type: string): string {
  return `${name}\u0000${type}`
}

/**
 * Joins one sample row onto its live custom-event row (ADR-0038, D5).
 *
 * A name with no sample keeps the three nulls it was mapped with — the shipped
 * answer for a range that ends before ClickHouse migration 0021, for an event
 * that has not fired inside the range, and for anything the top-N cut left out.
 * An empty `sample_page_path` becomes `null` rather than travelling as `""`: a
 * custom event fired outside any page context has no path, and the empty string
 * would render as a link to the site root.
 */
function decorateCustomEventRow(
  row: Schemas['CustomEventRow'],
  samples: ReadonlyMap<string, Record<string, unknown>>,
): Schemas['CustomEventRow'] {
  const sample = samples.get(customEventKey(row.event_name, row.event_type))
  if (!sample) return row
  const path = str(sample['sample_page_path'])
  return {
    ...row,
    last_seen_at: bucketToIso(sample['last_seen_at']),
    sample_page_path: path === '' ? null : path,
    sample_properties: parseSampleProperties(sample['sample_properties']),
  }
}

/**
 * Parses one stored properties bag (ADR-0038, D5/D7).
 *
 * The column is JSON *text* — `events_raw.properties` as the collector wrote it
 * — and a bag that does not parse, or that parses to something other than an
 * object, answers `null` rather than throwing: one unreadable sample must not
 * fail a whole custom-events read. An event that fired with no properties
 * stored `{}` and answers `{}`, which is a different fact from `null`.
 */
function parseSampleProperties(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string' || value === '') return null
  try {
    const parsed: unknown = JSON.parse(value)
    // Through the output policy, stored rows included: the sample MVs keep
    // the whole bag, `order_id` and checkout references with it, and those
    // never reach a reader. The route narrows to a declared allowlist on top.
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? { ...propertiesForOutput(parsed as Record<string, unknown>) }
      : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Revenue mappers (ADR-0033, D7). Milestone 12 Checkpoint 5.
// ---------------------------------------------------------------------------

/**
 * Freshness for a revenue read, which is a different question from freshness
 * for a pageview read (ADR-0025's philosophy, applied to a second pipeline).
 *
 * The shared `#freshness` answers "is the EVENT pipeline running and current",
 * from the ingest heartbeat and the newest `metrics_1m` bucket. Neither input
 * says anything about revenue, and two consequences follow that this function
 * exists to fix:
 *
 * 1. **A revenue-only site reads `no_data`.** A customer who connected Stripe
 *    and has not installed the tracker has no live bucket at all, so the shared
 *    probe answers `no_data` — beside real, non-zero revenue totals. That is the
 *    same shape ADR-0032 D5 fixed for imported-only sites, and the same escape
 *    applies: when this site's revenue pipeline has a watermark, that watermark
 *    is what freshness is about.
 * 2. **A dead projection or attribution loop reads `ok`.** The provider is
 *    answering, the credential is `connected`, the event pipeline is healthy —
 *    and the buckets stopped being computed an hour ago, so the totals are
 *    silently frozen. This is the internal half of acceptance criterion 3, and
 *    nothing in the credential row can see it.
 *
 * The rules, in order:
 *
 * - **Never connected** — nothing revenue-specific to say. The base verdict
 *   stands and `connection_status` carries the story.
 * - **No watermark** — `no_data`. Our pipeline has computed nothing for this
 *   site, which is exactly true and is distinguishable from `ok` with zeros.
 * - **Watermark older than the threshold** — `stale`. The loop is behind
 *   whatever the provider is doing.
 * - **Otherwise** — `ok`, unless the base probe itself degraded, which is a
 *   statement about the gateway and outranks a healthy watermark.
 *
 * The reported watermark is always the revenue one when there is one: a client
 * showing "as of" beside a revenue figure should be shown when that figure was
 * computed, not when somebody last loaded a page.
 */
export function revenueFreshness(input: {
  readonly base: FreshnessResult
  readonly rollupThrough: string | null
  readonly connected: boolean
  readonly nowMs: number
}): FreshnessResult {
  if (!input.connected) return input.base
  if (input.base.state === 'degraded') return input.base

  if (input.rollupThrough === null) {
    return { state: 'no_data', watermark: null, partial: input.base.partial }
  }

  const throughMs = Date.parse(input.rollupThrough)
  if (Number.isNaN(throughMs)) {
    return { state: 'no_data', watermark: null, partial: input.base.partial }
  }
  const behind = input.nowMs - throughMs > REVENUE_ROLLUP_STALE_AFTER_MS
  return {
    state: behind ? 'stale' : 'ok',
    watermark: input.rollupThrough,
    partial: input.base.partial,
  }
}

/**
 * A bucket or a range total, in the site's reporting currency.
 *
 * `currency` comes from the site row rather than from the rollup, and that is
 * deliberate: the rollup has no currency column because every amount in it is
 * already materialized in the site's reporting currency (0018), and a column
 * repeating the setting on every bucket would be a second place for it to be
 * wrong. If a reporting-currency change is mid-flight, the label is the NEW
 * currency while some old buckets may still hold the old one -- which is exactly
 * why the currency change queues a full-site re-roll rather than trusting the
 * rolling horizon.
 */
function mapRevenueTotals(r: Record<string, unknown>, currency: string): Schemas['RevenueTotals'] {
  return {
    currency,
    charge_gross_minor: num(r['charge_gross_minor']),
    refund_minor: num(r['refund_minor']),
    dispute_withdrawn_minor: num(r['dispute_withdrawn_minor']),
    dispute_reinstated_minor: num(r['dispute_reinstated_minor']),
    fee_minor: num(r['fee_minor']),
    net_minor: num(r['net_minor']),
    charge_count: num(r['charge_count']),
    refund_count: num(r['refund_count']),
    dispute_count: num(r['dispute_count']),
    unconverted_count: num(r['unconverted_count']),
  }
}

/**
 * The all-zero total.
 *
 * Returned only when the range is empty or degenerate -- never as a substitute
 * for a failed read. A gateway failure propagates as a typed `ApiError` and the
 * route answers 503, because "the provider is down" and "you earned nothing" are
 * the two things this milestone exists to keep apart.
 */
function emptyRevenueTotals(currency: string): Schemas['RevenueTotals'] {
  return {
    currency,
    charge_gross_minor: 0,
    refund_minor: 0,
    dispute_withdrawn_minor: 0,
    dispute_reinstated_minor: 0,
    fee_minor: 0,
    net_minor: 0,
    charge_count: 0,
    refund_count: 0,
    dispute_count: 0,
    unconverted_count: 0,
  }
}

/**
 * One transaction row, with money in the `money.ts` shapes.
 *
 * `reporting` and `conversion` are **null together** when there was no usable
 * rate. Null rather than zero, and that is the single most important line in
 * this mapper: a zero is a number a client will happily add up, and the whole
 * D2c contract is that an unconverted amount is *unknown*, not *nothing*. The
 * original `gross`/`refund`/`fee`/`net` are always present and always real.
 */
function mapRevenueTransaction(r: Record<string, unknown>): Schemas['RevenueTransaction'] {
  const currency = str(r['currency']).toUpperCase()
  const kind = str(r['object_kind'])
  const conversionSource = str(r['conversion_source'])
  const converted = conversionSource !== 'unavailable'
  const grossMinor = num(r['gross_minor'])
  const feeMinor = num(r['fee_minor'])
  const netMinor = num(r['net_minor'])

  return {
    object_id: str(r['object_id']),
    provider: str(r['provider']),
    object_kind: objectKind(kind),
    occurred_at: bucketToIso(r['occurred_at']),
    status: str(r['status']),
    livemode: num(r['livemode']) === 1,
    // Gross and refund are the same stored magnitude read through the kind: a
    // refund object's `gross_minor` IS the refunded amount (D2d applies the sign
    // at rollup and read, never in storage). Separate fields so a client never
    // has to infer a refund by subtracting rounded values (03 section 6.5).
    gross: { amount_minor: kind === 'charge' ? grossMinor : 0, currency },
    refund: { amount_minor: kind === 'refund' ? grossMinor : 0, currency },
    fee: { amount_minor: feeMinor, currency },
    net: { amount_minor: netMinor, currency },
    reporting: converted
      ? {
          amount_minor: num(r['reporting_net_minor']),
          currency: str(r['reporting_currency']).toUpperCase(),
        }
      : null,
    conversion: converted
      ? {
          source: conversionSource,
          rate: num(r['conversion_rate']),
          // The ECB banking day the rate came from, at midnight UTC. It is a
          // date in ClickHouse and an instant on the wire, because every other
          // timestamp in this contract is.
          rate_at: `${str(r['conversion_rate_date'])}T00:00:00.000Z`,
        }
      : null,
    parent_object_id: emptyToNull(str(r['parent_object_id'])),
    order_id: emptyToNull(str(r['order_id'])),
    product_name: emptyToNull(str(r['product_name'])),
    // The attribution is a LEFT JOIN, so an unmatched transaction arrives with
    // empty strings rather than absent keys. Normalized to the matcher's own
    // vocabulary: `none` is a first-class outcome (D6), not a gap.
    matched_via: matchedVia(str(r['matched_via'])),
    confidence: matchConfidence(str(r['confidence'])),
    // Perier gap 7: what a charge paid for, from the invoice join; null on a
    // refund or dispute (the gateway answers '' for those).
    purchase_kind: purchaseKindOrNull(r['purchase_kind']),
    // The buyer's rotating anonymous id from the last-touch session, so a sale
    // can wear the same generated face as its visitor elsewhere. The gateway
    // answers '' for a charge that matched nobody; that is null here, never an
    // id. It is never the identify() hash (see the gateway operation).
    visitor: emptyToNull(str(r['visitor'])),
  }
}

/**
 * The window the order's money objects are read over.
 *
 * A day below the viewed range and up to a day past now. The charge is inside
 * the viewed range by construction — the caller reached this endpoint from the
 * transactions list — and refunds and disputes only ever follow it, so nothing
 * relevant can be missed at either end. What this buys is the difference between
 * reading the monthly partitions of one range and reading every partition the
 * site has ever had, on every journey a customer opens.
 */
function journeyObjectWindow(from: string, to: string, now: Date): { from: string; to: string } {
  const fromMs = Date.parse(from) - 86_400_000
  // `now` rather than `to`, and a day past it for clock skew: a refund issued
  // after the range being viewed still belongs to this journey.
  const toMs = Math.max(Date.parse(to), now.getTime()) + 86_400_000
  return { from: new Date(Math.max(0, fromMs)).toISOString(), to: new Date(toMs).toISOString() }
}

/** ClickHouse's absence sentinel is `''`; the wire's is `null`. */
function emptyToNull(value: string): string | null {
  return value === '' ? null : value
}

/** `object_kind` to the journey's display kind. */
function moneyEntryKind(objectKind: string): MoneyEntryInput['kind'] {
  if (objectKind === 'refund') return 'revenue_refund'
  if (objectKind === 'dispute') return 'revenue_dispute'
  return 'revenue_charge'
}

/**
 * The stored journey document, rendered as display entries.
 *
 * Defensive about the parse and silent about a failure, which is unusual here
 * and is the right call for this one field: the document is written by the
 * worker and is a bounded JSON array by construction, so a parse failure means
 * a corrupted row rather than a client error, and answering the journey with its
 * money events and no touchpoints is strictly better than 500ing a page that
 * would otherwise render.
 */
function parseJourneyTouchpoints(document: string): Schemas['RevenueJourneyEntry'][] {
  if (document === '') return []
  let parsed: unknown
  try {
    parsed = JSON.parse(document)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []

  const entries: Schemas['RevenueJourneyEntry'][] = []
  for (const raw of parsed) {
    if (typeof raw !== 'object' || raw === null) continue
    const touchpoint = raw as Record<string, unknown>
    entries.push(
      renderRevenueJourneyEntry({
        kind: 'session_entry',
        sessionId: str(touchpoint['session_id']),
        occurredAt: str(touchpoint['session_start']),
        entryPage: str(touchpoint['entry_page']),
        referrerDomain: str(touchpoint['referrer_domain']),
        utmSource: str(touchpoint['utm_source']),
        utmMedium: str(touchpoint['utm_medium']),
        utmCampaign: str(touchpoint['utm_campaign']),
        utmContent: str(touchpoint['utm_content']),
        utmTerm: str(touchpoint['utm_term']),
      }),
    )
  }
  return entries
}

/**
 * A first- or last-touch block, from its `ft_`/`lt_` prefixed columns.
 *
 * An unmatched charge has no attribution row at all and gets `null` from the
 * caller; a matched one whose touch block is empty (structurally impossible
 * today, since a match implies at least one session) would render as a block of
 * empty strings, which is honest rather than absent.
 */
function mapTouchBlock(r: Record<string, unknown>, prefix: 'ft_' | 'lt_'): Schemas['RevenueTouch'] {
  return {
    session_id: str(r[`${prefix}session_id`]),
    session_start: bucketToIso(r[`${prefix}session_start`]),
    referrer_domain: str(r[`${prefix}referrer_domain`]),
    utm_source: str(r[`${prefix}utm_source`]),
    utm_medium: str(r[`${prefix}utm_medium`]),
    utm_campaign: str(r[`${prefix}utm_campaign`]),
    utm_content: str(r[`${prefix}utm_content`]),
    utm_term: str(r[`${prefix}utm_term`]),
    entry_page: str(r[`${prefix}entry_page`]),
  }
}

/**
 * ClickHouse returns a `LowCardinality(String)`, the contract declares a closed
 * enum, and the two are only the same set while both ends agree. These three
 * narrow explicitly and fall back to the vocabulary's own "nothing here" value.
 *
 * Falling back rather than throwing is deliberate and it is the same judgement
 * the matcher makes about an unknown provider status: a value this build has not
 * learned about should degrade a single field, not fail a whole revenue page. An
 * empty string is what a `LEFT JOIN` produces for an unmatched transaction, and
 * `none` is precisely what the matcher itself would have written for one.
 */
export function matchedVia(value: string): Schemas['RevenueMatchedVia'] {
  return value === 'conversion_event' ||
    value === 'client_reference' ||
    value === 'customer_identity' ||
    value === 'subscription' ||
    value === 'import'
    ? value
    : 'none'
}

function matchConfidence(value: string): Schemas['RevenueMatchConfidence'] {
  return value === 'exact' || value === 'linked' ? value : 'none'
}

function identityScope(value: string): Schemas['RevenueIdentityScope'] | null {
  return value === 'identified' || value === 'anonymous_day' || value === 'anonymous_stable'
    ? value
    : null
}

/** The three kinds `revenue_events` stores. `charge` is the fallback because it
 * is the only kind that can exist without a parent, so an unknown kind renders
 * as a standalone money movement rather than as an orphan refund. */
function objectKind(value: string): Schemas['RevenueTransaction']['object_kind'] {
  return value === 'refund' || value === 'dispute' ? value : 'charge'
}

/**
 * `AnalyticsMeta` narrowed for the public share surface (ADR-0039, D10).
 *
 * **Field by field, and that is the whole mechanism** — the same one
 * `publicOverview` uses for `OverviewTotals` and `toPublicSnapshot` uses for the
 * realtime board (ADR-0024, D2). A field added to `AnalyticsMeta` tomorrow
 * cannot reach an anonymous caller by inheritance, because this literal would
 * not compile without someone deciding to add it here. A spread with a `delete`,
 * or a filter at the route, would both have carried the next field silently.
 *
 * What is dropped, and why each is not a fact about the site being shared:
 *
 * - **`freshness`** — `state` is our ingest pipeline's health, computed from the
 *   worker's heartbeat and its queue age (ADR-0025). Publishing it makes every
 *   share link an unauthenticated probe of our own lag, which is exactly what D4
 *   removed `layering` for one level down. `watermark` is the site's newest
 *   rolled-up minute **for all time** — `analytics.freshness` is
 *   `max(bucket_start) FROM metrics_1m WHERE site_id = …` with no range filter —
 *   so on an anonymous surface it answers "when did this site last have a
 *   visitor", to the minute, including right now and including outside the
 *   window the share displays. `as_of` goes with them rather than moving to a
 *   new home: nothing on the share page renders it, and relocating a field is a
 *   decision to add one.
 * - **`revenue`** — present only on revenue reads, which are owner-only behind
 *   `revenue:read` and can never be reached through a share slug. Omitting it
 *   from the type makes that structural instead of incidental.
 *
 * Everything kept describes the *query*: what was asked for, what was served, in
 * which zone, at which grain, from which stores, and how far the answer can be
 * trusted. That is what this object is for (ADR-0039 D9).
 */
function toPublicMeta(meta: Schemas['AnalyticsMeta']): Schemas['PublicAnalyticsMeta'] {
  return {
    requested_range: meta.requested_range,
    effective_range: meta.effective_range,
    timezone: meta.timezone,
    resolution: meta.resolution,
    data_sources: meta.data_sources,
    ...(meta.reconstructed && { reconstructed: true }),
    accuracy: meta.accuracy,
    comparison_range: meta.comparison_range,
    truncated: meta.truncated,
    cached: meta.cached,
    partial: meta.partial,
  }
}
