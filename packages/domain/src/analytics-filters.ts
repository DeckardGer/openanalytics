import { DATACENTER_SOURCES, propertyKeySchema } from '@openanalytics/contracts'
import { CHANNELS, classifyChannel, isChannel, type Channel } from './channel.ts'
import { linkingHintPredicateRefusal } from './property-output.ts'
import { VISITOR_TYPES, isVisitorType, type VisitorType } from './visitor-type.ts'

/**
 * The dashboard filter grammar.
 *
 * One grammar, defined once, in the package both the API and the query gateway
 * already depend on — so the dashboard, `/v1/read`, MCP and the share board
 * cannot drift into four dialects of the same idea.
 *
 * ## The grain rule, which is the decision everything else follows from
 *
 * **A filter selects sessions, and the report then describes everything those
 * sessions did.**
 *
 * A visitor who arrives from YouTube and reads five pages must show five pages
 * under `Source: youtube.com`. Filtering pageviews instead would show one,
 * because only the landing pageview carries the referrer, and the customer
 * would conclude that YouTube sends people who bounce. That is not a rounding
 * difference: it is the opposite of the truth.
 *
 * ## Two kinds of dimension, one rule
 *
 * - A **session attribute** is a fact about the visit as a whole — where it
 *   came from, who was making it, where it began and ended. Each is one value
 *   per session, stored on `session_facts_versions`, and the clause compares
 *   that one value.
 * - An **event-scoped** dimension (`page`, `hostname`, `event`) is a fact about
 *   something that happened inside the visit, and a visit has many of those.
 *   So the clause is existential: `page is /pricing` selects the sessions that
 *   viewed `/pricing` **at least once**, and the report then shows everything
 *   those sessions did — every page, not just `/pricing`.
 *
 * Negation follows from that and is the part worth stating twice: `page is not
 * /pricing` selects the sessions that **never** viewed `/pricing`. It does not
 * mean "sessions that viewed some page other than /pricing", which is nearly
 * every session and a question nobody asks. The same holds for `event is not
 * signup` (sessions that never fired it) and for `not_contains`.
 *
 * ## Operators
 *
 * `is` and `is_not` compare exactly and case-sensitively against the stored
 * value. `contains` and `not_contains` are a case-insensitive substring match.
 * Within one clause the values are an OR: `country is [US, CA]` is either, and
 * `page contains [/blog, /docs]` is a session that viewed a page containing
 * either. A negative clause negates that OR — `is_not [US, CA]` is neither.
 *
 * `eq` and `in` are the operator names the first version of this grammar used.
 * They are still read, as `is`, so a link shared before the rename keeps
 * meaning what it meant.
 *
 * ## Combination
 *
 * Clauses combine with **AND**, and there is no OR across clauses. Two
 * clauses on one dimension are therefore both required — `page is /pricing`
 * AND `page is /signup` is a session that viewed both — with one exception
 * that exists because the alternative is always empty: a session attribute has
 * one value, so `country is US` AND `country is CA` can match nothing, and two
 * positive `is` clauses on one session attribute are merged into one OR. That
 * is what a row of chips naming two countries has always meant here.
 *
 * ## What is refused
 *
 * The vocabulary is closed, and anything outside it is refused **by name**,
 * never ignored: a filter that is silently dropped answers a question nobody
 * asked with numbers that look right.
 */

/**
 * The dimensions a filter may name, in the order a normalized filter set lists
 * them.
 */
export const FILTER_DIMENSIONS = [
  'referrer_domain',
  'channel',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'country',
  'city',
  'device_type',
  'browser',
  'os',
  'entry_page',
  'exit_page',
  'page',
  'hostname',
  'event',
  // Append only. A normalized set lists its clauses in this
  // order, so appending keeps every earlier clause where it was.
  'visitor_type',
  'datacenter',
] as const

export type FilterDimension = (typeof FILTER_DIMENSIONS)[number]

/**
 * The event-scoped dimensions: matched against the events inside a session
 * rather than against one stored value of it.
 *
 * - `datacenter` — a hosting range match on any event.
 * - `page` — the path of a page view.
 * - `hostname` — the host of a page view's URL, lower-cased, without a port.
 * - `event` — the name of a custom event or a conversion, whatever produced it
 *   (the tracker, a no-code rule, a server-side call). It never matches a page
 *   view.
 */
export const EVENT_FILTER_DIMENSIONS = ['page', 'hostname', 'event', 'datacenter'] as const

export type EventFilterDimension = (typeof EVENT_FILTER_DIMENSIONS)[number]

export function isEventFilterDimension(value: unknown): value is EventFilterDimension {
  return typeof value === 'string' && (EVENT_FILTER_DIMENSIONS as readonly string[]).includes(value)
}

/**
 * The `session_facts_versions` column behind each session attribute.
 *
 * `channel` is absent on purpose: a channel is not stored anywhere. It is the
 * classifier's answer for the session's entry `(referrer, utm_source,
 * utm_medium)` tuple, and a channel clause is resolved to the tuples that
 * classify to it before the gateway is asked (`resolveChannelFilters`).
 *
 * `visitor_type` is absent for a related reason: it is not stored either. It
 * is one value per VISITOR — new, returning or unknown, over the range being
 * read (`visitor-type.ts`) — which every session of that visitor in the range
 * carries, and the gateway answers it from the per-visitor first-seen record
 * rather than from a column.
 */
export const SESSION_FILTER_COLUMNS = {
  referrer_domain: 'referrer_domain',
  utm_source: 'utm_source',
  utm_medium: 'utm_medium',
  utm_campaign: 'utm_campaign',
  utm_term: 'utm_term',
  utm_content: 'utm_content',
  country: 'country',
  city: 'city',
  device_type: 'device_type',
  browser: 'browser',
  os: 'os',
  entry_page: 'entry_page_path',
  exit_page: 'exit_page_path',
} as const satisfies Partial<Record<FilterDimension, string>>

export type SessionColumnDimension = keyof typeof SESSION_FILTER_COLUMNS

export const FILTER_OPERATORS = ['is', 'is_not', 'contains', 'not_contains'] as const

export type FilterOperator = (typeof FILTER_OPERATORS)[number]

/** The first grammar's operator names, still read as `is`. */
const LEGACY_OPERATORS: Readonly<Record<string, FilterOperator>> = { eq: 'is', in: 'is' }

export function isNegativeOperator(operator: FilterOperator): boolean {
  return operator === 'is_not' || operator === 'not_contains'
}

export function isSubstringOperator(operator: FilterOperator): boolean {
  return operator === 'contains' || operator === 'not_contains'
}

/**
 * The operators a dimension takes. Every dimension takes all four but
 * `channel`, `datacenter` and `visitor_type`: each is one of a few fixed names, and a
 * substring of a fixed name is not a question.
 */
export function operatorsFor(dimension: FilterDimension): readonly FilterOperator[] {
  return dimension === 'channel' || dimension === 'visitor_type' || dimension === 'datacenter'
    ? ['is', 'is_not']
    : FILTER_OPERATORS
}

/** One property condition on an `event` clause: the property's value as text. */
export interface FilterPropertyCondition {
  readonly key: string
  readonly value: string
}

/** One clause. */
export interface AnalyticsFilter {
  readonly dimension: FilterDimension
  readonly operator: FilterOperator
  readonly values: readonly string[]
  /**
   * Only on an `event` clause: the event must also carry this property with
   * exactly this value, compared the way a funnel step compares it (a string
   * as itself, a number or boolean as its JSON text).
   */
  readonly where?: FilterPropertyCondition | undefined
}

/** Clauses per request. */
export const MAX_FILTER_CLAUSES = 10

/**
 * Event-scoped clauses per request.
 *
 * Lower than the clause cap because each one is evaluated against every event
 * of the range rather than against one row per session.
 */
export const MAX_EVENT_FILTER_CLAUSES = 4

/**
 * Values per clause.
 *
 * Bounded because the values reach ClickHouse as a constant array the planner
 * evaluates per row, and because a chip with two hundred countries in it is a
 * client bug rather than a question.
 */
export const MAX_FILTER_VALUES = 20

/** Longest single value: long enough for a real page path. */
export const MAX_FILTER_VALUE_LENGTH = 256

/**
 * Total characters across every value of a request.
 *
 * The bound values travel to ClickHouse in a query string, so the product of
 * the three caps above is not a size anyone should be able to ask for.
 */
export const MAX_FILTER_TOTAL_LENGTH = 4096

/** Longest property value a `where` may compare against (the funnel's own). */
export const MAX_FILTER_PROPERTY_VALUE_LENGTH = 256

export function isFilterDimension(value: unknown): value is FilterDimension {
  return typeof value === 'string' && (FILTER_DIMENSIONS as readonly string[]).includes(value)
}

export function isFilterOperator(value: unknown): value is FilterOperator {
  return typeof value === 'string' && (FILTER_OPERATORS as readonly string[]).includes(value)
}

/**
 * Why a filter set was refused.
 *
 * `dimension` is populated for the one case a client can actually act on
 * without reading prose — it named something this build does not have — and
 * `supported` travels with it so the recovery does not need a second request.
 * Refuse by name, never hang, never silently ignore.
 */
export interface FilterRefusal {
  readonly ok: false
  readonly message: string
  readonly dimension?: string
  readonly operator?: string
  readonly supported?: readonly string[]
}

export interface FilterAcceptance {
  readonly ok: true
  readonly filters: readonly AnalyticsFilter[]
}

export type FilterParseResult = FilterAcceptance | FilterRefusal

/**
 * Whether two clauses on one dimension and operator are one clause.
 *
 * A negative pair always is: "never A" AND "never B" is "never any of A, B",
 * for a session attribute and an event-scoped dimension alike, so merging
 * changes the spelling and not the answer. A positive `is` pair is one clause
 * only on a session attribute, where the AND could match nothing (the module
 * header). A positive pair on an event-scoped dimension is two requirements,
 * and a `contains` pair is two requirements everywhere — `contains blog` AND
 * `contains 2026` is a narrower question than either.
 */
function mergesOnRepeat(filter: AnalyticsFilter): boolean {
  if (isNegativeOperator(filter.operator)) return true
  return filter.operator === 'is' && !isEventFilterDimension(filter.dimension)
}

function whereKey(where: FilterPropertyCondition | undefined): string {
  return where === undefined ? '' : `${where.key}\u0000${where.value}`
}

/**
 * Normalizes a filter set into its canonical form.
 *
 * Two things depend on this being canonical rather than merely valid:
 *
 * - **The cache key.** The gateway keys its cache on the bound parameter map, so
 *   two requests that differ only in the order a user clicked their chips must
 *   produce the same bytes or a shared filtered link is a cache miss for every
 *   reader after the first.
 * - **Merging.** `mergesOnRepeat` says which repeated clauses are one.
 *
 * Clauses come out in `FILTER_DIMENSIONS` order, then operator order, values
 * sorted and deduplicated, and an exact duplicate of a clause is dropped.
 */
export function normalizeFilters(filters: readonly AnalyticsFilter[]): readonly AnalyticsFilter[] {
  const merged = new Map<string, { filter: AnalyticsFilter; values: Set<string> }>()
  const separate: AnalyticsFilter[] = []

  for (const filter of filters) {
    if (filter.values.length === 0) continue
    if (mergesOnRepeat(filter)) {
      const key = `${filter.dimension}\u0000${filter.operator}\u0000${whereKey(filter.where)}`
      const existing = merged.get(key) ?? { filter, values: new Set<string>() }
      for (const value of filter.values) existing.values.add(value)
      merged.set(key, existing)
    } else {
      separate.push({ ...filter, values: [...new Set(filter.values)].sort() })
    }
  }

  const all: AnalyticsFilter[] = [
    ...[...merged.values()].map(({ filter, values }) => ({
      ...filter,
      values: [...values].sort(),
    })),
    ...separate,
  ]

  const sortKey = (filter: AnalyticsFilter): string =>
    [
      String(FILTER_DIMENSIONS.indexOf(filter.dimension)).padStart(2, '0'),
      String(FILTER_OPERATORS.indexOf(filter.operator)),
      whereKey(filter.where),
      JSON.stringify(filter.values),
    ].join('\u0001')

  const seen = new Set<string>()
  const normalized: AnalyticsFilter[] = []
  for (const filter of all.sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : 1))) {
    const key = sortKey(filter)
    if (seen.has(key)) continue
    seen.add(key)
    normalized.push(
      filter.where === undefined
        ? { dimension: filter.dimension, operator: filter.operator, values: filter.values }
        : {
            dimension: filter.dimension,
            operator: filter.operator,
            values: filter.values,
            where: { key: filter.where.key, value: filter.where.value },
          },
    )
  }
  return normalized
}

const SHAPE_MESSAGE = 'filters must be a JSON array of {dimension, operator, values}'

/**
 * Parses the wire form: a JSON array of `{dimension, operator, values}`, with
 * an optional `where: {key: value}` on an `event` clause.
 *
 * JSON rather than a compact `dimension:op:value` string, and that is a
 * deliberate trade of URL prettiness for one property: a city name may contain a
 * comma, a colon and an apostrophe (`N'Djamena`), and a delimiter-based syntax
 * would need an escaping rule that the frontend, `/v1/read` and MCP would each
 * have to implement identically. JSON already has one.
 *
 * An **absent** parameter is the empty set rather than an error — every caller
 * written before filters existed keeps working, and an unfiltered read must stay
 * on the rollups. A *present* but malformed one is refused, because the caller
 * believed it was filtering and silently would not have been.
 */
export function parseAnalyticsFilters(raw: string | undefined | null): FilterParseResult {
  if (raw === undefined || raw === null || raw.trim() === '') return { ok: true, filters: [] }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, message: SHAPE_MESSAGE }
  }
  if (!Array.isArray(parsed)) return { ok: false, message: SHAPE_MESSAGE }
  if (parsed.length > MAX_FILTER_CLAUSES) {
    return { ok: false, message: `filters accepts at most ${MAX_FILTER_CLAUSES} clauses` }
  }

  const filters: AnalyticsFilter[] = []
  let totalLength = 0
  for (const entry of parsed) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return { ok: false, message: 'each filter must be an object {dimension, operator, values}' }
    }
    const clause = entry as Record<string, unknown>
    const unknownKey = Object.keys(clause).find(
      (key) => !['dimension', 'operator', 'values', 'where'].includes(key),
    )
    if (unknownKey !== undefined) {
      return { ok: false, message: `unsupported filter field: ${unknownKey}` }
    }

    const dimension = clause['dimension']
    if (!isFilterDimension(dimension)) {
      return {
        ok: false,
        message: `unsupported filter dimension: ${describe(dimension)}`,
        dimension: typeof dimension === 'string' ? dimension : describe(dimension),
        supported: FILTER_DIMENSIONS,
      }
    }

    const rawOperator = clause['operator'] ?? 'is'
    const operator =
      typeof rawOperator === 'string' && Object.hasOwn(LEGACY_OPERATORS, rawOperator)
        ? LEGACY_OPERATORS[rawOperator]
        : rawOperator
    const supportedOperators = operatorsFor(dimension)
    if (!isFilterOperator(operator) || !supportedOperators.includes(operator)) {
      return {
        ok: false,
        message: isFilterOperator(operator)
          ? `filter on ${dimension} does not take the ${operator} operator`
          : `unsupported filter operator: ${describe(rawOperator)}`,
        dimension,
        operator: typeof rawOperator === 'string' ? rawOperator : describe(rawOperator),
        supported: supportedOperators,
      }
    }

    const rawValues = clause['values']
    if (!Array.isArray(rawValues) || rawValues.length === 0) {
      return {
        ok: false,
        message: `filter on ${dimension} must carry at least one value`,
        dimension,
      }
    }
    if (rawValues.length > MAX_FILTER_VALUES) {
      return {
        ok: false,
        message: `filter on ${dimension} accepts at most ${MAX_FILTER_VALUES} values`,
        dimension,
      }
    }
    if (rawOperator === 'eq' && rawValues.length !== 1) {
      return {
        ok: false,
        message: `filter on ${dimension} uses eq, which takes exactly one value — use is`,
        dimension,
        operator: 'eq',
      }
    }

    const values: string[] = []
    for (const value of rawValues) {
      if (typeof value !== 'string' || value.length > MAX_FILTER_VALUE_LENGTH) {
        return {
          ok: false,
          message: `filter values on ${dimension} must be strings of at most ${MAX_FILTER_VALUE_LENGTH} characters`,
          dimension,
        }
      }
      // The empty string is a real stored value for a session attribute — no
      // referrer is Direct, an untagged visit has no campaign — and `is ""` is
      // how that is asked for. It is never a substring to search for, and no
      // page, host or event is named by it.
      if (value === '' && (isSubstringOperator(operator) || isEventFilterDimension(dimension))) {
        return {
          ok: false,
          message: `filter on ${dimension} with ${operator} does not take an empty value`,
          dimension,
          operator,
        }
      }
      if (dimension === 'channel' && !isChannel(value)) {
        return {
          ok: false,
          message: `unsupported channel: ${value}`,
          dimension,
          supported: CHANNELS,
        }
      }
      if (dimension === 'visitor_type' && !isVisitorType(value)) {
        return {
          ok: false,
          message: `unsupported visitor type: ${value}`,
          dimension,
          supported: VISITOR_TYPES,
        }
      }
      if (
        dimension === 'datacenter' &&
        value !== 'marked' &&
        !DATACENTER_SOURCES.some((name) => name === value)
      ) {
        return {
          ok: false,
          message: 'unsupported data-centre source',
          dimension,
          supported: ['marked', ...DATACENTER_SOURCES],
        }
      }
      totalLength += value.length
      values.push(value)
    }

    const where = parseWhere(clause['where'], dimension)
    if (!where.ok) return where
    if (where.condition !== undefined) {
      totalLength += where.condition.key.length + where.condition.value.length
    }

    filters.push(
      where.condition === undefined
        ? { dimension, operator, values }
        : { dimension, operator, values, where: where.condition },
    )
  }

  if (totalLength > MAX_FILTER_TOTAL_LENGTH) {
    return {
      ok: false,
      message: `filter values total at most ${MAX_FILTER_TOTAL_LENGTH} characters`,
    }
  }

  const normalized = normalizeFilters(filters)
  // Checked after the merge, because the merge is what can exceed it: two
  // clauses of twenty countries are one clause of forty.
  const tooWide = normalized.find((filter) => filter.values.length > MAX_FILTER_VALUES)
  if (tooWide !== undefined) {
    return {
      ok: false,
      message: `filter on ${tooWide.dimension} accepts at most ${MAX_FILTER_VALUES} values`,
      dimension: tooWide.dimension,
    }
  }
  const eventClauses = normalized.filter((filter) => isEventFilterDimension(filter.dimension))
  if (eventClauses.length > MAX_EVENT_FILTER_CLAUSES) {
    return {
      ok: false,
      message:
        `filters accepts at most ${MAX_EVENT_FILTER_CLAUSES} clauses on ` +
        `${EVENT_FILTER_DIMENSIONS.join(', ')} together`,
    }
  }

  return { ok: true, filters: normalized }
}

function parseWhere(
  raw: unknown,
  dimension: FilterDimension,
): { ok: true; condition: FilterPropertyCondition | undefined } | FilterRefusal {
  if (raw === undefined || raw === null) return { ok: true, condition: undefined }
  if (dimension !== 'event') {
    return {
      ok: false,
      message: `filter on ${dimension} does not take a where condition — only event does`,
      dimension,
    }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: 'where must be an object {property_key: value}', dimension }
  }
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length === 0) return { ok: true, condition: undefined }
  if (entries.length > 1) {
    return { ok: false, message: 'where takes exactly one property condition', dimension }
  }
  const [key, value] = entries[0] as [string, unknown]
  if (!propertyKeySchema.safeParse(key).success) {
    return { ok: false, message: 'where names an invalid property key', dimension }
  }
  if (typeof value !== 'string' || value.length > MAX_FILTER_PROPERTY_VALUE_LENGTH) {
    return {
      ok: false,
      message: `where compares against a string of at most ${MAX_FILTER_PROPERTY_VALUE_LENGTH} characters`,
      dimension,
    }
  }
  // Selection is output (`property-output.ts`): what no read returns, no
  // filter compares against. Without this a person who may browse visitors
  // and knows an order number finds its visitor by filtering on it.
  const linking = linkingHintPredicateRefusal(key, value)
  if (linking !== null) return { ok: false, message: `where: ${linking}`, dimension }
  return { ok: true, condition: { key, value } }
}

function describe(value: unknown): string {
  return typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value))
}

/** Whether a read carries any filter at all — the routing question. */
export function hasActiveFilters(filters: readonly AnalyticsFilter[]): boolean {
  return filters.some((filter) => filter.values.length > 0)
}

/** Whether a filter set names a channel, and so needs resolving first. */
export function hasChannelFilter(filters: readonly AnalyticsFilter[]): boolean {
  return filters.some((filter) => filter.dimension === 'channel')
}

/** The wire form of a filter set: what `parseAnalyticsFilters` reads back. */
export function serializeAnalyticsFilters(filters: readonly AnalyticsFilter[]): string {
  return JSON.stringify(
    filters.map((filter) => ({
      dimension: filter.dimension,
      operator: filter.operator,
      values: filter.values,
      ...(filter.where === undefined ? {} : { where: { [filter.where.key]: filter.where.value } }),
    })),
  )
}

/** A stable, human-readable rendering, for logs and error details. */
export function describeFilters(filters: readonly AnalyticsFilter[]): string {
  return normalizeFilters(filters)
    .map((filter) => {
      const where =
        filter.where === undefined ? '' : ` where ${filter.where.key} = ${filter.where.value}`
      return `${filter.dimension} ${filter.operator} [${filter.values.join(', ')}]${where}`
    })
    .join(' AND ')
}

// ---------------------------------------------------------------------------
// Channel resolution
// ---------------------------------------------------------------------------

/**
 * The dimension a channel clause becomes before the gateway sees it.
 *
 * A channel is computed, never stored (`channel.ts`): the Sources card
 * classifies each `(referrer, utm_source, utm_medium)` tuple at read time, and
 * a rule that also lived in SQL would be a second definition that drifts from
 * the first. So a channel filter is answered in two steps. The API reads the
 * distinct entry tuples of the range's sessions, classifies each with the same
 * function the card uses, and hands the gateway the tuples that matched as an
 * ordinary `is` / `is_not` clause on this dimension.
 *
 * It is not part of the public vocabulary: `parseAnalyticsFilters` refuses it
 * like any other unknown name.
 */
export const SOURCE_TUPLE_DIMENSION = 'source_tuple'

/**
 * The most distinct entry tuples a channel filter resolves over.
 *
 * Past it the filter is refused by name rather than answered from the head of
 * the list — a channel filter that silently forgot the long tail would
 * under-count exactly the channels made of many small sources.
 */
export const MAX_SOURCE_TUPLES = 1000

const SOURCE_TUPLE_SEPARATOR = '\u001f'

export interface SourceTuple {
  readonly referrerDomain: string
  readonly utmSource: string
  readonly utmMedium: string
}

/** One tuple as the gateway compares it. The statement builds the same string. */
export function sourceTupleKey(tuple: SourceTuple): string {
  return [tuple.referrerDomain, tuple.utmSource, tuple.utmMedium].join(SOURCE_TUPLE_SEPARATOR)
}

export type ResolvedFilterDimension =
  Exclude<FilterDimension, 'channel'> | typeof SOURCE_TUPLE_DIMENSION

/** A clause as the gateway takes it: no `channel`, possibly a `source_tuple`. */
export interface ResolvedAnalyticsFilter {
  readonly dimension: ResolvedFilterDimension
  readonly operator: FilterOperator
  readonly values: readonly string[]
  readonly where?: FilterPropertyCondition | undefined
}

export const RESOLVED_FILTER_DIMENSIONS: readonly ResolvedFilterDimension[] = [
  ...FILTER_DIMENSIONS.filter(
    (dimension): dimension is Exclude<FilterDimension, 'channel'> => dimension !== 'channel',
  ),
  SOURCE_TUPLE_DIMENSION,
]

/**
 * Replaces every channel clause with the entry tuples that classify to it.
 *
 * A channel no tuple of the range belongs to resolves to an EMPTY value list,
 * which is kept rather than dropped: `is` over nothing selects no session and
 * `is_not` over nothing selects every one, and both are the right answer.
 */
export function resolveChannelFilters(
  filters: readonly AnalyticsFilter[],
  tuples: readonly SourceTuple[],
): readonly ResolvedAnalyticsFilter[] {
  let classified: readonly { key: string; channel: Channel }[] | null = null
  return filters.map((filter) => {
    if (filter.dimension !== 'channel') return filter as ResolvedAnalyticsFilter
    classified ??= tuples.map((tuple) => ({
      key: sourceTupleKey(tuple),
      channel: classifyChannel(tuple),
    }))
    const wanted = new Set(filter.values)
    return {
      dimension: SOURCE_TUPLE_DIMENSION,
      operator: filter.operator,
      values: [
        ...new Set(classified.filter((row) => wanted.has(row.channel)).map((row) => row.key)),
      ].sort(),
    }
  })
}

// ---------------------------------------------------------------------------
// The reference semantics
// ---------------------------------------------------------------------------

/** What a filter is evaluated against: one session and the events inside it. */
export interface FilterSubject {
  /** The session's stored value per session attribute; absent reads as `''`. */
  readonly attributes: Readonly<Partial<Record<SessionColumnDimension, string>>>
  readonly events: readonly FilterSubjectEvent[]
  /**
   * The type of the session's visitor over the range being read, as
   * `classifyVisitor` answers it from all of that visitor's sessions in the
   * range. Absent reads as `unknown`.
   */
  readonly visitorType?: VisitorType | undefined
}

export interface FilterSubjectEvent {
  readonly datacenterSource?: string
  readonly type: 'page_view' | 'custom_event' | 'conversion'
  /** The page path of a page view; ignored otherwise. */
  readonly pagePath?: string
  /** The host of a page view's URL; ignored otherwise. */
  readonly hostname?: string
  /** The name of a custom event or conversion; ignored for a page view. */
  readonly name?: string
  readonly properties?: Readonly<Record<string, unknown>>
}

/** One value against a clause's values, before any negation. */
export function filterValueMatches(
  operator: FilterOperator,
  values: readonly string[],
  actual: string,
): boolean {
  if (isSubstringOperator(operator)) {
    const haystack = actual.toLowerCase()
    return values.some((value) => haystack.includes(value.toLowerCase()))
  }
  return values.includes(actual)
}

function propertyText(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value)
  return null
}

function eventMatches(filter: AnalyticsFilter, event: FilterSubjectEvent): boolean {
  switch (filter.dimension) {
    case 'datacenter':
      return (
        !!event.datacenterSource &&
        (filter.values.includes('marked') || filter.values.includes(event.datacenterSource))
      )
    case 'page':
      return (
        event.type === 'page_view' &&
        filterValueMatches(filter.operator, filter.values, event.pagePath ?? '')
      )
    case 'hostname':
      return (
        event.type === 'page_view' &&
        filterValueMatches(filter.operator, filter.values, (event.hostname ?? '').toLowerCase())
      )
    case 'event':
      return (
        event.type !== 'page_view' &&
        filterValueMatches(filter.operator, filter.values, event.name ?? '') &&
        (filter.where === undefined ||
          propertyText(event.properties?.[filter.where.key]) === filter.where.value)
      )
    default:
      return false
  }
}

/**
 * Whether one session is selected by a filter set — the rule, executable.
 *
 * This is the definition the gateway's statement is tested against, not a
 * second implementation anyone calls at runtime: the integration suite builds
 * sessions, asks ClickHouse, and compares with this.
 */
export function sessionMatchesFilters(
  subject: FilterSubject,
  filters: readonly AnalyticsFilter[],
): boolean {
  return normalizeFilters(filters).every((filter) => {
    const negative = isNegativeOperator(filter.operator)
    let matched: boolean
    if (isEventFilterDimension(filter.dimension)) {
      matched = subject.events.some((event) => eventMatches(filter, event))
    } else if (filter.dimension === 'channel') {
      const channel = classifyChannel({
        referrerDomain: subject.attributes.referrer_domain ?? '',
        utmSource: subject.attributes.utm_source ?? '',
        utmMedium: subject.attributes.utm_medium ?? '',
      })
      matched = filter.values.includes(channel)
    } else if (filter.dimension === 'visitor_type') {
      matched = filter.values.includes(subject.visitorType ?? 'unknown')
    } else {
      matched = filterValueMatches(
        filter.operator,
        filter.values,
        subject.attributes[filter.dimension] ?? '',
      )
    }
    return negative ? !matched : matched
  })
}

// ---------------------------------------------------------------------------
// Visitor type
// ---------------------------------------------------------------------------

/**
 * The visitor types a filter set leaves selectable, or `null` when it names
 * none and nothing has to be looked up.
 *
 * A type is one of three names, so however many `visitor_type` clauses a set
 * carries they reduce to one allowed list: the `is` values (all three when
 * there is no `is` clause) minus the `is_not` values. The gateway binds that
 * list into one slot. An empty list is kept, not dropped: `is new` AND
 * `is_not new` selects no session, which is the right answer.
 */
export function visitorTypeSelection(
  filters: readonly {
    readonly dimension: string
    readonly operator: FilterOperator
    readonly values: readonly string[]
  }[],
): readonly VisitorType[] | null {
  const clauses = filters.filter((filter) => filter.dimension === 'visitor_type')
  if (clauses.length === 0) return null
  const positive = clauses.filter((clause) => !isNegativeOperator(clause.operator))
  const excluded = clauses
    .filter((clause) => isNegativeOperator(clause.operator))
    .flatMap((clause) => clause.values)
  // Two `is` clauses on a session attribute are one OR (the module header).
  const included = positive.flatMap((clause) => clause.values)
  return VISITOR_TYPES.filter(
    (type) => (positive.length === 0 || included.includes(type)) && !excluded.includes(type),
  )
}
