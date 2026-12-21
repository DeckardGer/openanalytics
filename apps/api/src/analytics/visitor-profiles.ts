import { createHash } from 'node:crypto'
import {
  ApiError,
  CHECKOUT_REFERENCE_EVENT,
  CHECKOUT_RETURN_EVENT,
  DATAFAST_ALIAS_EVENT,
  LINKING_EVENT_NAMES,
  OUTBOUND_LINK_EVENT,
  type components,
} from '@openanalytics/contracts'
import {
  classifyChannel,
  CUSTOMER_EMAIL_SEARCH_MAX_LENGTH,
  CUSTOMER_EMAIL_SEARCH_MIN_LENGTH,
  normalizeCustomerEmailSearch,
  propertiesForOutput,
  STABLE_VISITOR_PREFIX,
  type AnalyticsFilter,
  type OutputPropertyValue,
  type ResolvedAnalyticsFilter,
} from '@openanalytics/domain'
import { reconstructedTraffic, type AnalyticsGateway } from '../gateway-client.ts'
import { identifyLookupUnavailable, type IdentifyHasher } from '../identify-lookup.ts'
import { EMAIL_SEARCH_MAX_USERS, type CustomerEmailDirectory } from './customer-emails.ts'
import { purchaseKindOrNull } from './subscriptions.ts'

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
 * - **who "the visitor" is.** An anonymous id that signed in as more than one
 *   of the site's users is a shared device (or cookieless visitors behind one
 *   address), not a person. A profile never expands through such an id, and
 *   never folds one account's money into it — unless it was opened from a
 *   user-id search, whose rows carry an identity context naming the user.
 * - **who sees an email address.** A read is handed a `CustomerEmailDirectory`
 *   only when its caller may see addresses (`./customer-emails.ts`); without
 *   one nothing is joined, and a search by address is refused. The address
 *   follows the same rule as the money: it is the searched user's, or the
 *   id's only user, never the latest sign-in of a shared id.
 * - **what of an event is shown.** Every property bag goes through the one
 *   output policy (`propertiesForOutput`): linking hints such as `order_id`
 *   and checkout references are never returned, and an event definition's
 *   declared properties are an allowlist.
 */

type Schemas = components['schemas']

export const VISITOR_SEARCH_MAX_DAYS = 92
export const VISITOR_SEARCH_DEFAULT_DAYS = 30
const VISITOR_SEARCH_DEFAULT_LIMIT = 50
/** The tracker's own ceiling on an `identify()` id (`EXTERNAL_USER_ID_MAX_LENGTH`). */
export const VISITOR_USER_ID_MAX_LENGTH = 128
/** The contract's `linked_visitors` ceiling: the gateway's 50 ids, less the asked-for one. */
const LINKED_VISITORS_MAX = 49
/** The gateway's VISITOR_REVENUE_KEYS_MAX. */
const REVENUE_KEYS_PER_BATCH = 200

/**
 * The identity context a user-id search hands each row: a one-way digest of
 * the identify() hash it searched, never the hash. The gateway computes the
 * same digest in SQL (`IDENTITY_CONTEXT_PREFIX` in the gateway's operations)
 * to follow only that user's links when the row is opened.
 */
export function identityContextOf(userHash: string): string {
  return createHash('sha256').update(`oa-identity-context:${userHash}`).digest('hex')
}

/** The profile's `context` parameter: a 64-hex digest, or absent. */
export function parseProfileContext(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return undefined
  if (!/^[0-9a-f]{64}$/.test(raw)) {
    throw invalid('context', 'context must be the identity_context of a search row')
  }
  return raw
}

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
  /** An address or part of one, normalized. Resolved to hashes here and dropped. */
  readonly email?: string | undefined
  /** Present only for a caller who may see addresses. */
  readonly emails?: CustomerEmailDirectory | undefined
  readonly visitor?: string | undefined
  readonly filters: readonly AnalyticsFilter[]
  readonly cursor?: string | undefined
  readonly limit: number
  readonly includeRevenue: boolean
}

export interface VisitorProfileInput {
  readonly timelineCursor?: string
  readonly allTime?: boolean
  readonly siteId: string
  readonly cacheEpoch?: number | undefined
  readonly from: string
  readonly to: string
  readonly visitor: string
  /** A user-id search row's `identity_context`: follow only that user's links. */
  readonly context?: string | undefined
  /** Declared property allowlists by event name; an absent name has none. */
  readonly propertyAllowlists?: ReadonlyMap<string, readonly string[]> | undefined
  /** Owner-only lifetime value (and, with the next flag, its rows). */
  readonly includeRevenue: boolean
  /** Payments and subscriptions — the dashboard's, never `/v1/read`'s. */
  readonly includeMoneyRows: boolean
  /** Present only for a caller who may see addresses. */
  readonly emails?: CustomerEmailDirectory | undefined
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

export function parseProfileDays(raw: string | undefined, now: Date): number | undefined {
  if (raw === undefined) return undefined
  const days = Number(raw)
  if (!Number.isSafeInteger(days) || days < 1 || days * 86_400_000 > now.getTime()) {
    throw invalid('days', 'days must be a positive integer within the supported date range')
  }
  return days
}

/** The search body, validated field by field. Unknown fields are refused. */
export interface ParsedSearchBody {
  readonly userId?: string
  readonly email?: string
  readonly visitor?: string
  readonly kind: VisitorSearchKind
  readonly days: number | 'all'
  readonly filters?: string
  readonly cursor?: string
  readonly limit: number
}

const SEARCH_FIELDS = new Set(['user_id', 'visitor', 'kind', 'days', 'filters', 'cursor', 'limit'])
/** The dashboard's: a search by email address does not exist on `/v1/read`. */
const DASHBOARD_SEARCH_FIELDS = new Set([...SEARCH_FIELDS, 'email', 'all_time'])

export function parseSearchBody(
  body: unknown,
  options: { readonly allowEmail?: boolean } = {},
): ParsedSearchBody {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw invalid('(root)', 'the body must be a JSON object')
  }
  const record = body as Record<string, unknown>
  // `email` is a field only where it may be searched. Anywhere else it is an
  // unknown key and is refused as one, so an API key or an agent cannot probe
  // for it.
  const fields = options.allowEmail === true ? DASHBOARD_SEARCH_FIELDS : SEARCH_FIELDS
  // Never the field's name: an unknown key is caller input like any value, and
  // a client that put an address where a key goes would find it in our logs.
  if (Object.keys(record).some((key) => !fields.has(key))) {
    throw invalid('(root)', `the body may carry only ${[...fields].join(', ')}`)
  }
  /** Trimmed first, then measured: padding never turns a value into another. */
  const optionalString = (key: string, min: number, max: number): string | undefined => {
    const value = record[key]
    if (value === undefined) return undefined
    const trimmed = typeof value === 'string' ? value.trim() : undefined
    if (trimmed === undefined || trimmed.length < min || trimmed.length > max) {
      // Never the value itself: `user_id` is somebody's identifier.
      throw invalid(key, `${key} must be a string of ${min}–${max} characters`)
    }
    return trimmed
  }
  const integer = (key: string, min: number, max: number, fallback: number): number => {
    const value = record[key]
    if (value === undefined) return fallback
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      throw invalid(key, `${key} must be an integer in [${min}, ${max}]`)
    }
    return value
  }

  const userId = optionalString('user_id', 1, VISITOR_USER_ID_MAX_LENGTH)
  const visitor = optionalString('visitor', 6, 128)
  let email: string | undefined
  if (record['email'] !== undefined) {
    const term = normalizeCustomerEmailSearch(record['email'])
    if (term === null) {
      // Never the value itself: it is somebody's address, or the start of one.
      throw invalid(
        'email',
        `email must be ${CUSTOMER_EMAIL_SEARCH_MIN_LENGTH}–${CUSTOMER_EMAIL_SEARCH_MAX_LENGTH} characters with no spaces`,
      )
    }
    email = term
  }
  if ([userId, visitor, email].filter((value) => value !== undefined).length > 1) {
    throw invalid(
      userId !== undefined ? 'user_id' : 'email',
      options.allowEmail === true
        ? 'search by user_id, by email or by visitor, only one of them'
        : 'search by user_id or by visitor, not both',
    )
  }
  const kindRaw = record['kind'] ?? 'recent'
  if (kindRaw !== 'recent' && kindRaw !== 'identified' && kindRaw !== 'revenue') {
    throw invalid('kind', 'kind must be one of recent, identified, revenue')
  }
  const filters = optionalString('filters', 0, 8192)
  const cursor = optionalString('cursor', 1, 512)
  const all = record['all_time']
  if (all !== undefined && typeof all !== 'boolean') throw invalid('all_time', 'expected a boolean')
  if (all && (record['days'] !== undefined || filters || !(userId || email || visitor))) {
    throw invalid(
      'all_time',
      'All time requires a visitor, user ID or email without days or session filters',
    )
  }
  return {
    ...(userId === undefined ? {} : { userId }),
    ...(email === undefined ? {} : { email }),
    ...(visitor === undefined ? {} : { visitor }),
    kind: kindRaw,
    days: all ? 'all' : integer('days', 1, VISITOR_SEARCH_MAX_DAYS, VISITOR_SEARCH_DEFAULT_DAYS),
    ...(filters === undefined || filters === '' ? {} : { filters }),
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
  if (
    !Number.isSafeInteger(ms) ||
    ms < 0 ||
    ms > 8640000000000000 ||
    visitor.length === 0 ||
    visitor.length > 128
  ) {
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
    ...reconstructedTraffic(req),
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
  if (req.email !== undefined) {
    if (req.emails === undefined) {
      // One answer for a viewer and for a site with the setting off, and never
      // the term: it is somebody's address.
      throw new ApiError(
        'FORBIDDEN',
        'Searching by email is available to an owner or admin of a site with customer emails on',
      )
    }
    // Resolved in Postgres, where the addresses are. Only the hashes go on.
    userIds = await req.emails.searchUsers(req.siteId, req.email, EMAIL_SEARCH_MAX_USERS)
    if (userIds.length === 0) {
      // Nobody matched, so there is nobody to list. An empty `user_ids` means
      // "no user filter" to the gateway, which would browse everyone.
      return {
        meta: meta(range, await deps.freshness(req.siteId, req.cacheEpoch), false, deps.now()),
        items: [],
        next_cursor: null,
      }
    }
  }

  const filtered = req.filters.length > 0
  const params: Record<string, unknown> = {
    site_id: req.siteId,
    ...range,
    kind: req.kind,
    user_ids: userIds,
    // Use the spelling understood by pre-0.16 gateways for one release.
    ...(req.email !== undefined && { live_identity_only: true }),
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
  // A search by user id or by email names the user a row is about; the row
  // carries that as an opaque context to open it with. No other search names
  // anyone.
  const searched = new Set(userIds)

  /**
   * The identify() hash a row stands for, whose money its marker may include
   * and whose address it may show: the searched user's, or else the row's
   * own — but only when the row signed in as one user. A shared id's latest
   * sign-in is not who the id is.
   *
   * A search that named several users (an email search can) knows which of
   * them a row is only when the row's latest sign-in is one of them.
   */
  const userKeyOf = (row: Record<string, unknown>): string | undefined => {
    const userId = str(row['user_id'])
    if (searched.size === 1) return userIds[0]
    if (searched.size > 1) return searched.has(userId) ? userId : undefined
    return userId !== '' && num(row['user_hashes']) === 1 ? userId : undefined
  }
  const contextOf = (row: Record<string, unknown>): string | null => {
    const key = searched.size === 0 ? undefined : userKeyOf(row)
    return key === undefined ? null : identityContextOf(key)
  }

  const accountKeyOf = (row: Record<string, unknown>) =>
    num(row['user_hashes']) === 1 && str(row['user_id']) === userKeyOf(row)
      ? userKeyOf(row)
      : undefined
  // The gateway has already chosen one matching browser per account, before
  // paging. Keep the search row for identity and the cursor: a prefix or a
  // session filter may match an older browser than the profile's latest one.
  const accounts = rows.filter((row) => accountKeyOf(row) !== undefined)
  const [summaries, addresses] = await Promise.all([
    accounts.length === 0
      ? null
      : deps.gateway.query<Record<string, unknown>>(
          'analytics.visitor_accounts',
          {
            site_id: req.siteId,
            ...range,
            visitors: accounts.map((row) => str(row['visitor'])),
            user_ids: accounts.map((row) => str(row['user_id'])),
          },
          { cacheEpoch: req.cacheEpoch },
        ),
    req.emails?.users(
      req.siteId,
      accounts.map((row) => str(row['user_id'])),
    ),
  ])
  const byVisitor = new Map(summaries?.rows.map((summary) => [str(summary['visitor']), summary]))
  const page = rows.map((row) => {
    const visitor = str(row['visitor'])
    const candidate = accountKeyOf(row)
    const summary = byVisitor.get(visitor)
    // A late identify can turn a browser into a shared one between reads.
    // Never show an account or its money/address unless both reads agree.
    const matched = candidate !== undefined && summary?.['user_id'] === candidate
    const account = matched ? candidate : undefined
    const keys = new Set([visitor])
    if (Array.isArray(row['browser_ids'])) for (const id of row['browser_ids']) keys.add(str(id))
    const userKey = candidate === undefined ? userKeyOf(row) : account
    if (userKey !== undefined) keys.add(userKey)
    if (matched && Array.isArray(summary['visitors'])) {
      for (const id of summary['visitors']) keys.add(str(id))
    }
    return { row, activity: matched ? summary : row, keys: [...keys], visitor, account }
  })

  // Stay within the gateway's 200-key bound even on a page of accounts
  // with many devices. Never request money for a caller who cannot see it.
  const markers = new Map<string, Schemas['VisitorRevenue']>()
  if (req.includeRevenue) {
    const keys = [...new Set(page.flatMap((item) => item.keys))]
    for (let offset = 0; offset < keys.length; offset += REVENUE_KEYS_PER_BATCH) {
      const revenue = await deps.gateway.query<Record<string, unknown>>(
        'analytics.visitor_lifetime_revenue',
        { site_id: req.siteId, keys: keys.slice(offset, offset + REVENUE_KEYS_PER_BATCH) },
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
  }

  const items = page.map(({ row, activity, visitor, account, keys }) => {
    const userId = str(row['user_id'])
    const item: Schemas['VisitorSearchRow'] = {
      visitor,
      id_kind: idKindOf(visitor),
      is_account: account !== undefined,
      identified: userId !== '',
      country: str(activity['country']),
      device_type: str(activity['device_type']),
      browser: str(activity['browser']),
      os: str(activity['os']),
      first_seen: iso(activity['first_seen']),
      last_seen: iso(activity['last_seen']),
      pageviews: num(activity['pageviews']),
      sessions: num(activity['sessions']),
      events: num(activity['events']),
      conversions: num(activity['conversions']),
      identity_context: contextOf(row),
    }
    const email = account === undefined ? undefined : addresses?.get(account)
    if (email !== undefined) item.email = email
    const revenue = sumMarkers(keys.map((key) => markers.get(key)))
    if (revenue !== undefined) item.revenue = revenue
    return item
  })

  const full = items.length >= req.limit
  const last = rows.at(-1)
  return {
    meta: meta(range, freshness, full, deps.now()),
    items,
    next_cursor:
      full && last !== undefined
        ? encodeVisitorCursor(iso(last['last_seen']), str(last['visitor']))
        : null,
  }
}

// ---- Profile ---------------------------------------------------------------

const SCROLL_EVENT = /^oa:scroll_(\d{1,3})$/i

/**
 * One stored bag, through the output policy: linking hints never leave, and a
 * declared allowlist narrows what does. Copied onto a plain object so the
 * response serializes as every other one does.
 */
function parseProperties(
  raw: string,
  allowedKeys: readonly string[] | undefined,
): Record<string, OutputPropertyValue> {
  if (raw === '' || raw === '{}') return {}
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    // Truncated at the gateway's cap, or not JSON: no properties rather than
    // a broken entry.
    return {}
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return {
    ...propertiesForOutput(value as Record<string, unknown>, { allowedKeys: allowedKeys ?? null }),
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
      // The tracker's payment-linking signals (revenue linking). Stored as
      // conversions so the matcher can read them, but not conversions the
      // site tracked: said in words, and their ids never travel.
      if (entry.name === CHECKOUT_RETURN_EVENT) return 'Returned from a checkout'
      if (entry.name === CHECKOUT_REFERENCE_EVENT) return 'Started a checkout'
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
  allowlists: ReadonlyMap<string, readonly string[]> | undefined,
): Schemas['VisitorProfileSession'][] {
  const bySession = new Map<string, Schemas['VisitorTimelineEntry'][]>()
  for (const row of rows) {
    const type = str(row['type']) as Schemas['VisitorTimelineEntry']['type']
    const properties = parseProperties(str(row['properties']), allowlists?.get(str(row['name'])))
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
    // A linking signal is not a goal: everything that counts or lists
    // conversions leaves them out by name (`LINKING_EVENT_NAMES`).
    if (LINKING_EVENT_NAMES.includes(name)) continue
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
  return {
    object_id: str(row['object_id']),
    occurred_at: iso(row['occurred_at']),
    status: str(row['status']),
    currency: str(row['currency']).toUpperCase(),
    amount_minor: num(row['gross_minor']),
    reporting_currency: str(row['reporting_currency']),
    reporting_amount_minor: converted ? num(row['reporting_gross_minor']) : null,
    product_name: str(row['product_name']),
    // The shared parser, so a kind the contract adds (a trial's start order)
    // is named here too; '' and anything unknown read as a one-off.
    purchase_kind: purchaseKindOrNull(row['purchase_kind']) ?? 'one_off',
    session_id: str(row['session_id']),
  }
}

export async function visitorProfile(
  deps: VisitorReadDeps,
  req: VisitorProfileInput,
): Promise<Schemas['AnalyticsVisitorProfileResponse']> {
  const range = { from: req.from, to: req.to }
  // Timeline cursors name an event within the already authorized identity set.
  let before: { before_at: string; before_id: string } | undefined
  if (req.timelineCursor !== undefined) {
    const parts = /^vt1_([0-9]{1,13})_([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(
      req.timelineCursor,
    )
    if (!parts) throw invalid('timeline_cursor', 'Invalid timeline cursor')
    before = { before_at: new Date(Number(parts[1])).toISOString(), before_id: parts[2]! }
  }
  const scope = { cacheEpoch: req.cacheEpoch }

  // 1. Who "the visitor" is: the id plus its identify() links — through one
  //    user only, and never through an id that signed in as several.
  const [identity, freshness] = await Promise.all([
    deps.gateway.query<Record<string, unknown>>(
      'analytics.visitor_identity',
      { site_id: req.siteId, ...range, visitor: req.visitor, context: req.context ?? '' },
      scope,
    ),
    deps.freshness(req.siteId, req.cacheEpoch),
  ])
  const browserIds = (row: Record<string, unknown>) =>
    Array.isArray(row['browser_ids']) && row['browser_ids'].length
      ? row['browser_ids'].map(str)
      : [str(row['visitor'])]
  const own = identity.rows.filter((row) => browserIds(row).includes(req.visitor))
  const ownHashes = new Set(own.map((row) => str(row['user_id'])).filter((id) => id !== ''))
  // A shared device, or cookieless visitors behind one address: not one person.
  const ambiguous = ownHashes.size > 1 || own.some((row) => num(row['user_hashes']) > 1)
  // The user the profile follows: the one a context names (the gateway has
  // already narrowed the rows to it), or the id's only user. Otherwise nobody.
  const followed =
    ownHashes.size === 1 && (req.context !== undefined || !ambiguous)
      ? [...ownHashes][0]!
      : undefined
  const ids: string[] = [req.visitor]
  let linksCut = identity.meta.truncated
  // A cookie reset links browsers without claiming an account. Sign-ins
  // can expand that set only through an unambiguous account as before.
  for (const row of [...own, ...identity.rows]) {
    if (
      !own.includes(row) &&
      (followed === undefined || str(row['user_id']) !== followed || num(row['user_hashes']) > 1)
    )
      continue
    for (const id of browserIds(row)) {
      if (!id || ids.includes(id)) continue
      if (ids.length > LINKED_VISITORS_MAX) {
        linksCut = true
        break
      }
      ids.push(id)
    }
  }

  // 2. Everything about that set, in parallel. Money only when it may be seen,
  //    and its rows only where they may be shown.
  const set = { site_id: req.siteId, ...range, visitors: ids }
  const keys = followed === undefined ? [...ids] : [...ids, followed]
  const moneyKeys = { site_id: req.siteId, keys }
  const query = (operation: string, params: Record<string, unknown>) =>
    deps.gateway.query<Record<string, unknown>>(operation, params, scope)
  // Discover the first event across the complete, bounded identity set.
  // The summary already covers both live and imported events.
  const summaryRead = query('analytics.visitor_profile', set)
  const timelineRead = async () => {
    if (req.allTime) {
      const row = (await summaryRead).rows[0]
      if (!row || !num(row['rows'])) return { rows: [], meta: { truncated: false } }
      const first = iso(row['first_seen'])
      if (first && !isEpoch(first)) range.from = first
    }
    return query('analytics.visitor_timeline', { ...set, ...range, ...before })
  }
  const [summary, timeline, lifetime, payments, subscriptions, addresses] = await Promise.all([
    summaryRead,
    timelineRead(),
    req.includeRevenue
      ? query('analytics.visitor_lifetime_revenue', moneyKeys)
      : Promise.resolve(null),
    req.includeRevenue && req.includeMoneyRows
      ? query('analytics.visitor_payments', moneyKeys)
      : Promise.resolve(null),
    req.includeRevenue && req.includeMoneyRows
      ? query('analytics.visitor_subscriptions', moneyKeys)
      : Promise.resolve(null),
    req.emails && followed && !ambiguous ? req.emails.users(req.siteId, [followed]) : null,
  ])

  const row = summary.rows[0] ?? {}
  const found = num(row['rows']) > 0
  const firstSeen = iso(row['first_seen'])
  const lastSeen = iso(row['last_seen'])
  const ftAt = iso(row['ft_at'])
  const hasPageView = found && num(row['pageviews']) > 0 && !isEpoch(ftAt)

  const truncation: Schemas['VisitorProfileTruncation'] = {
    timeline: timeline.meta.truncated,
    linked_visitors: (followed !== undefined || ids.length > 1) && linksCut,
    payments: payments?.meta.truncated ?? false,
    subscriptions: subscriptions?.meta.truncated ?? false,
  }

  const activity = timeline.rows.filter((entry) => entry['name'] !== DATAFAST_ALIAS_EVENT)
  const groups = groupTimeline(activity, req.propertyAllowlists)
  const last = timeline.rows.at(-1)
  const response: Schemas['AnalyticsVisitorProfileResponse'] = {
    meta: meta(range, freshness, Object.values(truncation).some(Boolean), deps.now()),
    visitor: req.visitor,
    found,
    identity: {
      id_kind: idKindOf(req.visitor),
      is_account: followed !== undefined && !ambiguous,
      identified: ownHashes.size > 0 || num(row['identifies']) > 0,
      linked_visitors: ids.slice(1),
      ambiguous,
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
    next_timeline_cursor:
      timeline.meta.truncated && last
        ? 'vt1_' + Date.parse(iso(last['occurred_at'])) + '_' + str(last['event_id'])
        : null,
    sessions: groups.filter((group) => group.pageviews > 0),
    event_groups: groups.filter((group) => group.pageviews === 0),
    goals: goalsOf(activity),
    truncation,
  }

  const email = followed === undefined ? undefined : addresses?.get(followed)
  if (email !== undefined) response.identity.email = email

  if (lifetime !== null) {
    // The lifetime read's totals, one row per key: every eligible, converted
    // charge, however many there are. A marker, never zero (`VisitorRevenue`).
    const revenue = sumMarkers(
      lifetime.rows.map((total) => ({
        amount_minor: num(total['amount_minor']),
        currency: str(total['currency']),
        transaction_count: num(total['transaction_count']),
      })),
    )
    if (revenue !== undefined && revenue.transaction_count > 0) response.revenue = revenue
  }
  if (payments !== null) response.payments = payments.rows.map(paymentOf)
  if (subscriptions !== null) {
    response.subscriptions = subscriptions.rows.map((sub) => ({
      subscription_id: str(sub['subscription_id']),
      status: str(sub['status']),
      billing_interval: str(sub['billing_interval']),
      started_at: iso(sub['started_at']),
      updated_at: iso(sub['updated_at']),
      mrr_minor: Math.max(0, num(sub['mrr_minor'])),
      currency: str(sub['currency']),
    }))
  }

  return response
}
