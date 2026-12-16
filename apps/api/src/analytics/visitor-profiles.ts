import { ApiError, OUTBOUND_LINK_EVENT, type components } from '@openanalytics/contracts'
import {
  classifyChannel,
  STABLE_VISITOR_PREFIX,
  type AnalyticsFilter,
  type ResolvedAnalyticsFilter,
} from '@openanalytics/domain'
import type { AnalyticsGateway } from '../gateway-client.ts'
import { identifyLookupUnavailable, type IdentifyHasher } from '../identify-lookup.ts'

/**
 * Visitor search and profiles: the api half.
 *
 * The gateway answers the per-visitor questions (`analytics.visitor_*`); this
 * module turns a request into those reads and their rows into the contract. It
 * also owns the two things only the api can do:
 *
 * - **the identify() lookup.** A search by the site's own user id hashes it
 *   through the collector (`../identify-lookup.ts`) and from then on carries
 *   only the hash. The raw value is never put in a gateway request, a log, an
 *   error or a response.
 * - **who sees money.** The route decides `includeRevenue` (owner-only, plus
 *   the `revenue:read` scope on `/v1/read`) and `includeMoneyRows` (the
 *   dashboard only); a caller who may not see revenue never has it *read*, not
 *   merely not shown.
 */

type Schemas = components['schemas']

export const VISITOR_SEARCH_MAX_DAYS = 92
export const VISITOR_SEARCH_DEFAULT_DAYS = 30
export const VISITOR_PROFILE_DEFAULT_DAYS = 90
const VISITOR_SEARCH_DEFAULT_LIMIT = 50
const TIMELINE_CAP = 1000

export type VisitorSearchKind = 'recent' | 'identified' | 'revenue'

export interface VisitorFreshness {
  readonly state: Schemas['FreshnessState']
  readonly watermark: string | null
}

export interface VisitorReadDeps {
  readonly gateway: AnalyticsGateway
  readonly now: () => Date
  readonly freshness: (siteId: string, cacheEpoch: number | undefined) => Promise<VisitorFreshness>
  readonly gatewayFilters: (
    siteId: string,
    filters: readonly AnalyticsFilter[],
    range: { from: string; to: string },
    cacheEpoch: number | undefined,
  ) => Promise<readonly ResolvedAnalyticsFilter[]>
  readonly identifyHasher?: IdentifyHasher | undefined
}

export interface VisitorSearchInput {
  readonly siteId: string
  readonly cacheEpoch?: number | undefined
  readonly from: string
  readonly to: string
  readonly kind: VisitorSearchKind
  /** The site's own user id, raw. Hashed here and dropped. */
  readonly userId?: string | undefined
  readonly visitor?: string | undefined
  readonly filters: readonly AnalyticsFilter[]
  readonly cursor?: string | undefined
  readonly limit: number
  readonly includeRevenue: boolean
}

export interface VisitorProfileInput {
  readonly siteId: string
  readonly cacheEpoch?: number | undefined
  readonly from: string
  readonly to: string
  readonly visitor: string
  /** Owner-only lifetime value (and, with the next flag, its rows). */
  readonly includeRevenue: boolean
  /** Payments and subscriptions — the dashboard's, never `/v1/read`'s. */
  readonly includeMoneyRows: boolean
}

// ---- Parsing -------------------------------------------------------------

function invalid(path: string, message: string): ApiError {
  return new ApiError('VALIDATION_FAILED', message, {
    details: { issues: [{ path, message }] },
  })
}

/** `days` back from now, as the half-open range the gateway takes. */
export function trailingDays(days: number, now: Date): { from: string; to: string } {
  return {
    from: new Date(now.getTime() - days * 86_400_000).toISOString(),
    to: now.toISOString(),
  }
}

export function parseProfileDays(raw: string | undefined): number {
  if (raw === undefined) return VISITOR_PROFILE_DEFAULT_DAYS
  const days = Number(raw)
  if (!Number.isInteger(days) || days < 1 || days > VISITOR_SEARCH_MAX_DAYS) {
    throw invalid('days', `days must be an integer in [1, ${VISITOR_SEARCH_MAX_DAYS}]`)
  }
  return days
}

/** The search body, validated field by field. Unknown fields are refused. */
export interface ParsedSearchBody {
  readonly userId?: string
  readonly visitor?: string
  readonly kind: VisitorSearchKind
  readonly days: number
  readonly filters?: string
  readonly cursor?: string
  readonly limit: number
}

const SEARCH_FIELDS = new Set(['user_id', 'visitor', 'kind', 'days', 'filters', 'cursor', 'limit'])

export function parseSearchBody(body: unknown): ParsedSearchBody {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw invalid('(root)', 'the body must be a JSON object')
  }
  const record = body as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!SEARCH_FIELDS.has(key)) throw invalid(key, `unknown field ${key}`)
  }
  const optionalString = (key: string, min: number, max: number): string | undefined => {
    const value = record[key]
    if (value === undefined) return undefined
    if (typeof value !== 'string' || value.length < min || value.length > max) {
      // Never the value itself: `user_id` is somebody's identifier.
      throw invalid(key, `${key} must be a string of ${min}–${max} characters`)
    }
    return value
  }
  const integer = (key: string, min: number, max: number, fallback: number): number => {
    const value = record[key]
    if (value === undefined) return fallback
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      throw invalid(key, `${key} must be an integer in [${min}, ${max}]`)
    }
    return value
  }

  const rawUserId = optionalString('user_id', 1, 256)
  const userId = rawUserId?.trim()
  if (rawUserId !== undefined && userId === '') {
    throw invalid('user_id', 'user_id must not be blank')
  }
  const visitor = optionalString('visitor', 6, 128)?.trim()
  if (userId !== undefined && visitor !== undefined) {
    throw invalid('user_id', 'search by user_id or by visitor, not both')
  }
  const kindRaw = record['kind'] ?? 'recent'
  if (kindRaw !== 'recent' && kindRaw !== 'identified' && kindRaw !== 'revenue') {
    throw invalid('kind', 'kind must be one of recent, identified, revenue')
  }
  const filters = optionalString('filters', 0, 8192)
  const cursor = optionalString('cursor', 1, 512)
  return {
    ...(userId === undefined ? {} : { userId }),
    ...(visitor === undefined || visitor.length < 6 ? {} : { visitor }),
    kind: kindRaw,
    days: integer('days', 1, VISITOR_SEARCH_MAX_DAYS, VISITOR_SEARCH_DEFAULT_DAYS),
    ...(filters === undefined || filters.trim() === '' ? {} : { filters }),
    ...(cursor === undefined ? {} : { cursor }),
    limit: integer('limit', 1, 100, VISITOR_SEARCH_DEFAULT_LIMIT),
  }
}

// ---- Cursor --------------------------------------------------------------

const CURSOR_VERSION = 'vs1'

/** Opaque keyset `(last_seen, visitor)`. Unsigned for the reason the revenue
 * cursor gives: it moves a caller within their own site's list and no further. */
export function encodeVisitorCursor(lastSeen: string, visitor: string): string {
  return Buffer.from(
    [CURSOR_VERSION, String(Date.parse(lastSeen)), visitor].join('|'),
    'utf8',
  ).toString('base64url')
}

export function decodeVisitorCursor(
  cursor: string,
): { readonly lastSeen: string; readonly visitor: string } | null {
  if (cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) return null
  const text = Buffer.from(cursor, 'base64url').toString('utf8')
  const first = text.indexOf('|')
  const second = text.indexOf('|', first + 1)
  if (first < 0 || second < 0) return null
  if (text.slice(0, first) !== CURSOR_VERSION) return null
  const ms = Number(text.slice(first + 1, second))
  const visitor = text.slice(second + 1)
  if (!Number.isSafeInteger(ms) || ms < 0 || visitor.length === 0 || visitor.length > 128) {
    return null
  }
  return { lastSeen: new Date(ms).toISOString(), visitor }
}

// ---- Row helpers -----------------------------------------------------------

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

/** ClickHouse renders a UTC DateTime64 with no zone; every column here is UTC. */
function iso(value: unknown): string {
  const text = str(value)
  if (text.endsWith('Z')) return text
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?$/.exec(text)
  if (match) return `${match[1]}T${match[2]}${match[3] ?? '.000'}Z`
  const parsed = Date.parse(text)
  return Number.isNaN(parsed) ? text : new Date(parsed).toISOString()
}

/** ClickHouse's zero instant: what `min`/`minIf` of nothing returns. */
function isEpoch(value: string): boolean {
  return value.startsWith('1970-01-01')
}

export function idKindOf(visitor: string): Schemas['VisitorIdKind'] {
  return visitor.startsWith(STABLE_VISITOR_PREFIX) ? 'stable' : 'daily'
}

function meta(
  req: { from: string; to: string },
  freshness: VisitorFreshness,
  truncated: boolean,
  now: Date,
): Schemas['VisitorReadMeta'] {
  return {
    requested_range: { from: req.from, to: req.to },
    freshness: { state: freshness.state, watermark: freshness.watermark, as_of: now.toISOString() },
    truncated,
    provisional: true,
  }
}

/** Sums the lifetime marker over a visitor's keys (its ids and identify() hashes). */
function sumMarkers(
  parts: readonly (Schemas['VisitorRevenue'] | undefined)[],
): Schemas['VisitorRevenue'] | undefined {
  const present = parts.filter((part): part is Schemas['VisitorRevenue'] => part !== undefined)
  if (present.length === 0) return undefined
  return {
    amount_minor: present.reduce((sum, part) => sum + part.amount_minor, 0),
    currency: present[0]!.currency,
    transaction_count: present.reduce((sum, part) => sum + part.transaction_count, 0),
  }
}

// ---- Search ----------------------------------------------------------------

export async function searchVisitors(
  deps: VisitorReadDeps,
  req: VisitorSearchInput,
): Promise<Schemas['VisitorSearchResponse']> {
  if (req.kind === 'revenue' && !req.includeRevenue) {
    // A list of who paid is revenue, whatever it is called.
    throw new ApiError(
      'FORBIDDEN',
      'Browsing visitors with revenue is available to a site owner only',
    )
  }
  const cursor = req.cursor === undefined ? null : decodeVisitorCursor(req.cursor)
  if (req.cursor !== undefined && cursor === null) {
    throw invalid('cursor', 'cursor is not one this server issued')
  }

  let userIds: string[] = []
  if (req.userId !== undefined) {
    if (deps.identifyHasher === undefined) throw identifyLookupUnavailable()
    userIds = [await deps.identifyHasher.hash(req.siteId, req.userId)]
  }

  const range = { from: req.from, to: req.to }
  const filtered = req.filters.length > 0
  const params: Record<string, unknown> = {
    site_id: req.siteId,
    ...range,
    kind: req.kind,
    user_ids: userIds,
    visitor_prefix: req.visitor ?? '',
    ...(cursor === null
      ? {}
      : { cursor_last_seen: cursor.lastSeen, cursor_visitor: cursor.visitor }),
    limit: req.limit,
    ...(filtered
      ? { filters: await deps.gatewayFilters(req.siteId, req.filters, range, req.cacheEpoch) }
      : {}),
  }

  const [result, freshness] = await Promise.all([
    deps.gateway.query<Record<string, unknown>>(
      filtered ? 'analytics.visitor_search_filtered' : 'analytics.visitor_search',
      params,
      { cacheEpoch: req.cacheEpoch },
    ),
    deps.freshness(req.siteId, req.cacheEpoch),
  ])
  const rows = result.rows

  // Lifetime markers for this page only: its ids and their identify() folds.
  const markers = new Map<string, Schemas['VisitorRevenue']>()
  if (req.includeRevenue && rows.length > 0) {
    const keys = new Set<string>()
    for (const row of rows) {
      keys.add(str(row['visitor']))
      if (str(row['user_id']) !== '') keys.add(str(row['user_id']))
    }
    const revenue = await deps.gateway.query<Record<string, unknown>>(
      'analytics.visitor_lifetime_revenue',
      { site_id: req.siteId, keys: [...keys] },
      { cacheEpoch: req.cacheEpoch },
    )
    for (const row of revenue.rows) {
      markers.set(str(row['visitor_key']), {
        amount_minor: num(row['amount_minor']),
        currency: str(row['currency']),
        transaction_count: num(row['transaction_count']),
      })
    }
  }

  const items = rows.map((row) => {
    const visitor = str(row['visitor'])
    const userId = str(row['user_id'])
    const item: Schemas['VisitorSearchRow'] = {
      visitor,
      id_kind: idKindOf(visitor),
      identified: userId !== '',
      country: str(row['country']),
      device_type: str(row['device_type']),
      browser: str(row['browser']),
      os: str(row['os']),
      first_seen: iso(row['first_seen']),
      last_seen: iso(row['last_seen']),
      pageviews: num(row['pageviews']),
      sessions: num(row['sessions']),
      events: num(row['events']),
      conversions: num(row['conversions']),
    }
    const revenue = sumMarkers([
      markers.get(visitor),
      userId === '' ? undefined : markers.get(userId),
    ])
    if (revenue !== undefined) item.revenue = revenue
    return item
  })

  const full = items.length >= req.limit
  const last = items[items.length - 1]
  return {
    meta: meta(range, freshness, full, deps.now()),
    items,
    next_cursor:
      full && last !== undefined ? encodeVisitorCursor(last.last_seen, last.visitor) : null,
  }
}

// ---- Profile ---------------------------------------------------------------

const SCROLL_EVENT = /^oa:scroll_(\d{1,3})$/i

function parseProperties(raw: string): Record<string, string | number | boolean> {
  if (raw === '' || raw === '{}') return {}
  try {
    const value: unknown = JSON.parse(raw)
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
    const out: Record<string, string | number | boolean> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean') {
        out[key] = entry
      }
    }
    return out
  } catch {
    // Truncated at the gateway's cap, or not an object: no properties rather
    // than a broken entry.
    return {}
  }
}

/** One timeline entry in words — what the tracker's own events mean. */
export function describeTimelineEntry(entry: {
  type: string
  name: string
  pagePath: string
  properties: Record<string, string | number | boolean>
}): string {
  switch (entry.type) {
    case 'page_view':
      return entry.pagePath === '' ? 'Viewed a page' : entry.pagePath
    case 'identify':
      return 'Signed in (identified as one of your users)'
    default: {
      const scroll = SCROLL_EVENT.exec(entry.name)
      if (scroll) return `Scrolled ${scroll[1]}% of the page`
      if (entry.name.toLowerCase() === OUTBOUND_LINK_EVENT) {
        const url = entry.properties['url']
        return typeof url === 'string' && url !== ''
          ? `Clicked a link to ${url}`
          : 'Clicked a link to another site'
      }
      return entry.type === 'conversion' ? `Converted: ${entry.name}` : entry.name
    }
  }
}

function groupTimeline(
  rows: readonly Record<string, unknown>[],
): Schemas['VisitorProfileSession'][] {
  const bySession = new Map<string, Schemas['VisitorTimelineEntry'][]>()
  for (const row of rows) {
    const type = str(row['type']) as Schemas['VisitorTimelineEntry']['type']
    const properties = parseProperties(str(row['properties']))
    const entry: Schemas['VisitorTimelineEntry'] = {
      event_id: str(row['event_id']),
      occurred_at: iso(row['occurred_at']),
      type,
      name: str(row['name']),
      label: describeTimelineEntry({
        type,
        name: str(row['name']),
        pagePath: str(row['page_path']),
        properties,
      }),
      page_path: str(row['page_path']),
      page_title: str(row['page_title']),
      referrer_domain: str(row['referrer_domain']),
      properties,
    }
    const key = str(row['session_id'])
    const list = bySession.get(key)
    if (list === undefined) bySession.set(key, [entry])
    else list.push(entry)
  }
  const sessions = [...bySession.entries()].map(([sessionId, newestFirst]) => {
    const entries = [...newestFirst].reverse()
    return {
      session_id: sessionId,
      started_at: entries[0]?.occurred_at ?? '',
      ended_at: entries[entries.length - 1]?.occurred_at ?? '',
      pageviews: entries.filter((entry) => entry.type === 'page_view').length,
      entries,
    }
  })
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

function goalsOf(rows: readonly Record<string, unknown>[]): Schemas['VisitorGoal'][] {
  const goals = new Map<string, Schemas['VisitorGoal']>()
  for (const row of rows) {
    if (str(row['type']) !== 'conversion') continue
    const name = str(row['name'])
    const at = iso(row['occurred_at'])
    const goal = goals.get(name)
    if (goal === undefined) goals.set(name, { name, count: 1, last_at: at })
    else {
      goal.count += 1
      if (at > goal.last_at) goal.last_at = at
    }
  }
  return [...goals.values()].sort((a, b) => (a.last_at < b.last_at ? 1 : -1))
}

function paymentOf(row: Record<string, unknown>): Schemas['VisitorPayment'] {
  const converted = str(row['conversion_source']) !== 'unavailable'
  const kind = str(row['purchase_kind'])
  return {
    object_id: str(row['object_id']),
    occurred_at: iso(row['occurred_at']),
    status: str(row['status']),
    currency: str(row['currency']).toUpperCase(),
    amount_minor: num(row['gross_minor']),
    reporting_currency: str(row['reporting_currency']),
    reporting_amount_minor: converted ? num(row['reporting_gross_minor']) : null,
    product_name: str(row['product_name']),
    purchase_kind:
      kind === 'new' || kind === 'renewal' || kind === 'plan_change' ? kind : 'one_off',
    session_id: str(row['session_id']),
  }
}

export async function visitorProfile(
  deps: VisitorReadDeps,
  req: VisitorProfileInput,
): Promise<Schemas['AnalyticsVisitorProfileResponse']> {
  const range = { from: req.from, to: req.to }
  const scope = { cacheEpoch: req.cacheEpoch }

  // 1. Who "the visitor" is: the id plus its identify() links.
  const [identity, freshness] = await Promise.all([
    deps.gateway.query<Record<string, unknown>>(
      'analytics.visitor_identity',
      { site_id: req.siteId, ...range, visitor: req.visitor },
      scope,
    ),
    deps.freshness(req.siteId, req.cacheEpoch),
  ])
  const ids: string[] = [req.visitor]
  const userHashes = new Set<string>()
  for (const row of identity.rows) {
    const id = str(row['visitor'])
    if (id !== '' && !ids.includes(id)) ids.push(id)
    if (str(row['user_id']) !== '') userHashes.add(str(row['user_id']))
  }

  // 2. Everything about that set, in parallel. Money only when it may be seen.
  const set = { site_id: req.siteId, ...range, visitors: ids }
  const keys = [...ids, ...userHashes]
  const [summary, timeline, payments] = await Promise.all([
    deps.gateway.query<Record<string, unknown>>('analytics.visitor_profile', set, scope),
    deps.gateway.query<Record<string, unknown>>('analytics.visitor_timeline', set, scope),
    req.includeRevenue
      ? deps.gateway.query<Record<string, unknown>>(
          'analytics.visitor_payments',
          { site_id: req.siteId, keys },
          scope,
        )
      : Promise.resolve(null),
  ])

  const row = summary.rows[0] ?? {}
  const found = num(row['rows']) > 0
  const firstSeen = iso(row['first_seen'])
  const lastSeen = iso(row['last_seen'])
  const ftAt = iso(row['ft_at'])
  const hasPageView = found && num(row['pageviews']) > 0 && !isEpoch(ftAt)

  const response: Schemas['AnalyticsVisitorProfileResponse'] = {
    meta: meta(range, freshness, timeline.rows.length >= TIMELINE_CAP, deps.now()),
    visitor: req.visitor,
    found,
    identity: {
      id_kind: idKindOf(req.visitor),
      identified: userHashes.size > 0 || num(row['identifies']) > 0,
      linked_visitors: ids.slice(1),
      first_seen: found && !isEpoch(firstSeen) ? firstSeen : null,
      last_seen: found && !isEpoch(lastSeen) ? lastSeen : null,
      country: str(row['country']),
      device_type: str(row['device_type']),
      browser: str(row['browser']),
      os: str(row['os']),
    },
    activity: {
      pageviews: num(row['pageviews']),
      sessions: num(row['sessions']),
      events: num(row['events']),
      conversions: num(row['conversions']),
    },
    acquisition: hasPageView
      ? {
          first_touch_at: ftAt,
          referrer_domain: str(row['ft_referrer_domain']),
          utm_source: str(row['ft_utm_source']),
          utm_medium: str(row['ft_utm_medium']),
          utm_campaign: str(row['ft_utm_campaign']),
          entry_page: str(row['ft_page_path']),
          channel: classifyChannel({
            referrerDomain: str(row['ft_referrer_domain']),
            utmSource: str(row['ft_utm_source']),
            utmMedium: str(row['ft_utm_medium']),
          }),
        }
      : null,
    sessions: groupTimeline(timeline.rows),
    goals: goalsOf(timeline.rows),
  }

  if (payments !== null) {
    const charges = payments.rows
    const converted = charges.filter((charge) => str(charge['conversion_source']) !== 'unavailable')
    // A marker, not a column (`VisitorRevenue`): only when something converted.
    if (converted.length > 0) {
      response.revenue = {
        amount_minor: converted.reduce(
          (sum, charge) => sum + num(charge['reporting_gross_minor']),
          0,
        ),
        currency: str((converted[0] ?? charges[0])!['reporting_currency']),
        transaction_count: converted.length,
      }
    }
    if (req.includeMoneyRows) {
      response.payments = charges.map(paymentOf)
      const subscriptionIds = [
        ...new Set(
          charges.map((charge) => str(charge['subscription_id'])).filter((id) => id !== ''),
        ),
      ].slice(0, 50)
      response.subscriptions =
        subscriptionIds.length === 0
          ? []
          : (
              await deps.gateway.query<Record<string, unknown>>(
                'analytics.visitor_subscriptions',
                { site_id: req.siteId, subscription_ids: subscriptionIds },
                scope,
              )
            ).rows.map((sub) => ({
              subscription_id: str(sub['subscription_id']),
              status: str(sub['status']),
              billing_interval: str(sub['billing_interval']),
              started_at: iso(sub['started_at']),
              updated_at: iso(sub['updated_at']),
              mrr_minor: Math.max(0, num(sub['mrr_minor'])),
              currency: str(sub['currency']),
            }))
    }
  }

  return response
}
