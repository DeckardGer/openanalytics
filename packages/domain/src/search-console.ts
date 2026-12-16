import { shiftUtcDate } from './money-conversion.ts'
import { localDay } from './zoned-calendar.ts'

/**
 * Google Search Console (Postgres migration 0053, ClickHouse migration 0032):
 * the pure half.
 *
 * A site's owner connects a Google account through OAuth (offline access, the
 * read-only Search Console scope) and picks the Search Console property that is
 * the site. The worker reads Search Analytics day by day into ClickHouse; the
 * API reads it back through the query gateway and joins the landing pages to
 * the site's own visitors and revenue. Everything here is pure, so the parsers,
 * the error categories, the sync plan, the property match and the join are
 * tested without a network or a database.
 *
 * Facts this module encodes, each checked against Google's documentation on
 * 2026-12-15:
 *
 * - `POST https://www.googleapis.com/webmasters/v3/sites/{siteUrl}/searchAnalytics/query`
 *   takes `startDate`/`endDate` as `YYYY-MM-DD` **in Pacific time**, both
 *   inclusive; `rowLimit` is 1 to 25,000 (default 1,000); `startRow` pages, and a
 *   page past the end is an empty success; `dataState` defaults to `final`. The
 *   response's `rows[].keys` follow the requested dimension order, `clicks` and
 *   `impressions` are doubles, `ctr` is 0 to 1, `position` is the average
 *   position. With no data the `rows` member is absent. Either the
 *   `webmasters.readonly` or the `webmasters` scope is accepted
 *   (https://developers.google.com/webmaster-tools/v1/searchanalytics/query).
 * - At most 50,000 rows per day per search type are exposed, sorted by clicks;
 *   Google recommends one request per day for one day's data and paging by
 *   25,000 until a page comes back empty. Data is typically available after
 *   2-3 days, and the way to find the newest available day is a query grouped
 *   by date over the past 10 days
 *   (https://developers.google.com/webmaster-tools/v1/how-tos/all-your-data).
 * - Anonymized queries (not issued by more than a few dozen users over two to
 *   three months) never appear as rows but are counted in totals read without a
 *   query or page dimension; requests without query or page dimensions return
 *   all the data
 *   (https://developers.google.com/search/blog/2022/10/performance-data-deep-dive).
 *   So the totals here come from a dimensionless read, never from a sum of rows.
 * - Quotas: 1,200 queries per minute per site and per user, 40,000 per minute
 *   per project, and a "load" quota measured in 10-minute and 1-day chunks;
 *   query-and-page reads are the most expensive, long ranges cost more, and the
 *   remedy for the short-term load quota is to wait 15 minutes
 *   (https://developers.google.com/webmaster-tools/limits).
 * - `GET https://www.googleapis.com/webmasters/v3/sites` lists `siteEntry[]`
 *   with `siteUrl` (`sc-domain:example.com` for a Domain property,
 *   `http://www.example.com/` for a URL-prefix one) and `permissionLevel`
 *   (`siteOwner`, `siteFullUser`, `siteRestrictedUser`, `siteUnverifiedUser`)
 *   (https://developers.google.com/webmaster-tools/v1/sites).
 * - OAuth for web servers: `https://accounts.google.com/o/oauth2/v2/auth` with
 *   `access_type=offline` for a refresh token, which is returned only on the
 *   first authorization unless `prompt=consent`; the code is exchanged at
 *   `https://oauth2.googleapis.com/token`, and the response's `scope` must be
 *   checked because a user may grant fewer scopes than asked; tokens are revoked
 *   at `https://oauth2.googleapis.com/revoke`
 *   (https://developers.google.com/identity/protocols/oauth2/web-server).
 * - A refresh token stops working when the user revokes it, after six months
 *   unused, past 100 live tokens per account per client, and — for a project
 *   whose consent screen is External and in "Testing" — seven days after
 *   consent (https://developers.google.com/identity/protocols/oauth2#expiration,
 *   https://support.google.com/cloud/answer/15549945). Google answers all of
 *   them with `invalid_grant`, so they are one category here: `unauthorized`.
 */

/** The one scope asked for: read-only Search Console data. */
export const SEARCH_CONSOLE_SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly'
/** The read-write scope; a grant that carries it can read too. */
const SEARCH_CONSOLE_WRITE_SCOPE = 'https://www.googleapis.com/auth/webmasters'

export const GOOGLE_AUTHORIZATION_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth'
export const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'
export const GOOGLE_REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke'
export const SEARCH_CONSOLE_API_BASE = 'https://www.googleapis.com/webmasters/v3'
/** The hosts a token is ever sent to. */
export const GOOGLE_OAUTH_HOST = 'oauth2.googleapis.com'
export const SEARCH_CONSOLE_API_HOST = 'www.googleapis.com'

/** Search Console's days are Pacific days ("local time in California"). */
export const SEARCH_CONSOLE_TIMEZONE = 'America/Los_Angeles'
/** Rows per Search Analytics page: the documented maximum. */
export const SEARCH_CONSOLE_ROW_LIMIT = 25_000
/** Rows exposed per day per search type; two full pages. */
export const SEARCH_CONSOLE_MAX_ROWS_PER_DAY = 50_000
/** How far back the first sync reads. Google keeps sixteen months. */
export const SEARCH_CONSOLE_HISTORY_MONTHS = 16
/** The newest-day probe's window, as Google's guide suggests. */
export const SEARCH_CONSOLE_PROBE_DAYS = 10
/** How long a site waits between two routine syncs. */
export const SEARCH_CONSOLE_SYNC_INTERVAL_HOURS = 6
/**
 * Days read per sync, recent and backfill together. A day is six requests, a
 * little more for a site that fills two pages, so one sync stays far under the
 * per-minute quotas, and the load quota (10-minute chunks) is what the pace
 * between syncs of a backfill is for.
 */
export const SEARCH_CONSOLE_DAYS_PER_SYNC = 14
/** How long a backfilling site waits before its next chunk: one load-quota chunk. */
export const SEARCH_CONSOLE_BACKFILL_PACE_MINUTES = 10
/** Google's own advice for an exhausted load quota. */
export const SEARCH_CONSOLE_QUOTA_WAIT_MINUTES = 15
/** An OAuth state is good for this long after the owner clicks Connect. */
export const SEARCH_CONSOLE_OAUTH_STATE_TTL_MINUTES = 15

/**
 * What the worker stores, one dataset per read shape. `totals` is the per-day
 * total read with no query or page dimension, which is the only read that
 * counts anonymized queries; the others are top rows.
 */
export const SEARCH_CONSOLE_DATASETS = [
  'totals',
  'query',
  'page',
  'query_page',
  'country',
  'device',
] as const
export type SearchConsoleDataset = (typeof SEARCH_CONSOLE_DATASETS)[number]

/**
 * The `dataset` value of a generation marker in `search_console_rows`.
 *
 * Every read of one (dataset, day) is written with one marker row beside its
 * rows, at the read's generation: `dataset` is this value and `query` names
 * the dataset that was read. A read that returned nothing writes the marker
 * alone. The gateway takes a day's highest generation from the markers and the
 * rows together, so a day read again as empty is empty, instead of showing the
 * rows of the read before. Not a dataset: nothing asks Google for it, and no
 * report reads it as rows.
 */
export const SEARCH_CONSOLE_GENERATION_DATASET = 'generation'

/** The Search Analytics dimensions each dataset asks for, in key order. */
export const SEARCH_CONSOLE_DATASET_DIMENSIONS: Readonly<
  Record<SearchConsoleDataset, readonly SearchAnalyticsDimension[]>
> = {
  totals: ['date'],
  query: ['query'],
  page: ['page'],
  query_page: ['query', 'page'],
  country: ['country'],
  device: ['device'],
}

export type SearchAnalyticsDimension = 'date' | 'query' | 'page' | 'country' | 'device'

/** The dimensions a report reads, and the dataset behind each. */
export const SEARCH_CONSOLE_REPORT_DIMENSIONS = ['query', 'page', 'country', 'device'] as const
export type SearchConsoleReportDimension = (typeof SEARCH_CONSOLE_REPORT_DIMENSIONS)[number]

/**
 * Why a sync or a Google call failed, as stored in `last_error`.
 *
 * - `unauthorized`: Google refused the refresh token (`invalid_grant`):
 *   revoked, expired after seven days on a Testing app, unused for six months,
 *   or displaced by newer tokens. Polling stops until the owner reconnects.
 * - `forbidden`: the token works and the account cannot read the property any
 *   more. Polling stops until the owner reconnects or picks another property.
 * - `scope_missing`: the owner unticked the Search Console permission on
 *   Google's consent screen. Nothing is stored for it.
 * - `misconfigured`: Google refused this install's OAuth client
 *   (`invalid_client`, `unauthorized_client`). The operator's to fix; polling
 *   goes on so a corrected secret is picked up without the owner.
 * - `credential_undecryptable`: ours: the keyring cannot read the stored token.
 */
export const SEARCH_CONSOLE_ERRORS = [
  'unauthorized',
  'forbidden',
  'scope_missing',
  'misconfigured',
  'credential_undecryptable',
  'rate_limited',
  'unavailable',
  'invalid_response',
] as const
export type SearchConsoleError = (typeof SEARCH_CONSOLE_ERRORS)[number]

/**
 * `needs_property` is a connection with a token and no property yet, between
 * the OAuth callback and the owner's pick. `active` is synced on schedule.
 * `needs_reconnect` is one Google refused: polling stops until the owner
 * connects again.
 */
export const SEARCH_CONSOLE_STATUSES = ['needs_property', 'active', 'needs_reconnect'] as const
export type SearchConsoleStatus = (typeof SEARCH_CONSOLE_STATUSES)[number]

/** The errors that stop polling until the owner acts. */
export function searchConsoleErrorStopsSync(error: SearchConsoleError): boolean {
  return error === 'unauthorized' || error === 'forbidden' || error === 'scope_missing'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// ---------------------------------------------------------------------------
// OAuth
// ---------------------------------------------------------------------------

/**
 * The AAD a refresh token's ciphertext is bound to: the site. Not the
 * property, which the owner may change without a new token.
 */
export function searchConsoleCredentialAad(input: { readonly siteId: string }): string {
  return `search_console_connection:${input.siteId}`
}

/** The AAD an OAuth state's ciphertext is bound to. */
export const SEARCH_CONSOLE_OAUTH_STATE_AAD = 'search_console_oauth_state'

/**
 * What an OAuth state carries, encrypted with the keyring before it is put in
 * the authorization URL: the site, the user who asked, when it stops being
 * good, and a nonce so no two states are alike. The callback refuses a state
 * whose user is not the session's, which is what makes a code obtained by
 * somebody else useless here.
 */
export interface SearchConsoleOAuthState {
  readonly siteId: string
  readonly userId: string
  /** Epoch milliseconds. */
  readonly expiresAt: number
  readonly nonce: string
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

export function serializeSearchConsoleOAuthState(state: SearchConsoleOAuthState): string {
  return JSON.stringify({ s: state.siteId, u: state.userId, e: state.expiresAt, n: state.nonce })
}

/** The state, or null when the plaintext is not one this module wrote. */
export function parseSearchConsoleOAuthState(plaintext: string): SearchConsoleOAuthState | null {
  let value: unknown
  try {
    value = JSON.parse(plaintext)
  } catch {
    return null
  }
  if (!isRecord(value)) return null
  const { s, u, e, n } = value
  if (typeof s !== 'string' || !UUID.test(s)) return null
  if (typeof u !== 'string' || u.length === 0 || u.length > 200) return null
  if (typeof e !== 'number' || !Number.isSafeInteger(e)) return null
  if (typeof n !== 'string' || n.length < 16 || n.length > 128) return null
  return { siteId: s, userId: u, expiresAt: e, nonce: n }
}

/**
 * Google's consent URL. `access_type=offline` asks for a refresh token and
 * `prompt=consent` makes Google issue one on every connect, not only the
 * first: a reconnect after a revoked or expired token would otherwise come
 * back without one. `include_granted_scopes` is left off, so the grant carries
 * this scope and nothing an earlier consent for the same client gave.
 */
export function buildGoogleAuthorizationUrl(input: {
  readonly clientId: string
  readonly redirectUri: string
  readonly state: string
}): string {
  const params = new URLSearchParams({
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    response_type: 'code',
    scope: SEARCH_CONSOLE_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    state: input.state,
  })
  return `${GOOGLE_AUTHORIZATION_ENDPOINT}?${params.toString()}`
}

/** Whether a granted scope list lets this integration read Search Console. */
export function grantsSearchConsoleRead(scopes: readonly string[]): boolean {
  return scopes.includes(SEARCH_CONSOLE_SCOPE) || scopes.includes(SEARCH_CONSOLE_WRITE_SCOPE)
}

export interface GoogleTokenResponse {
  readonly accessToken: string
  /** Seconds the access token lives; 0 when Google did not say. */
  readonly expiresIn: number
  /** Present on a code exchange with offline access; absent on a refresh. */
  readonly refreshToken: string | null
  readonly scopes: readonly string[]
}

const TOKEN_SHAPE = /^[\x21-\x7e]{10,4096}$/u

/** A token endpoint's success body, or null when it is not one. */
export function parseGoogleTokenResponse(body: unknown): GoogleTokenResponse | null {
  if (!isRecord(body)) return null
  const accessToken = body['access_token']
  if (typeof accessToken !== 'string' || !TOKEN_SHAPE.test(accessToken)) return null
  const tokenType = body['token_type']
  if (tokenType !== undefined && (typeof tokenType !== 'string' || !/^bearer$/iu.test(tokenType))) {
    return null
  }
  const refresh = body['refresh_token']
  if (refresh !== undefined && (typeof refresh !== 'string' || !TOKEN_SHAPE.test(refresh))) {
    return null
  }
  const expires = body['expires_in']
  const scope = body['scope']
  return {
    accessToken,
    expiresIn: typeof expires === 'number' && Number.isFinite(expires) && expires > 0 ? expires : 0,
    refreshToken: typeof refresh === 'string' ? refresh : null,
    scopes: typeof scope === 'string' ? scope.split(' ').filter((s) => s.length > 0) : [],
  }
}

/**
 * The category of a failed token-endpoint response: RFC 6749 error codes,
 * read from the body's `error` member and never from `error_description`.
 */
export function classifyGoogleTokenError(status: number, body: unknown): SearchConsoleError {
  const code = isRecord(body) && typeof body['error'] === 'string' ? body['error'] : null
  if (code === 'invalid_grant') return 'unauthorized'
  if (code === 'invalid_client' || code === 'unauthorized_client') return 'misconfigured'
  if (code === 'invalid_scope') return 'scope_missing'
  if (status === 429) return 'rate_limited'
  if (status >= 500) return 'unavailable'
  if (status === 401) return 'misconfigured'
  return 'invalid_response'
}

/** Google API error reasons that mean "slow down". */
const QUOTA_REASONS = new Set([
  'quotaExceeded',
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'dailyLimitExceeded',
])

/**
 * The category of a failed Search Console API response, read from the HTTP
 * status, the error's `status` (`RESOURCE_EXHAUSTED`) and its `errors[].reason`
 * (`quotaExceeded`), never from its message: Google's message names the
 * property and the account.
 */
export function classifyGoogleApiError(status: number, body: unknown): SearchConsoleError {
  const error = isRecord(body) && isRecord(body['error']) ? body['error'] : null
  const statusText = error !== null && typeof error['status'] === 'string' ? error['status'] : ''
  const reasons = new Set<string>()
  if (error !== null && Array.isArray(error['errors'])) {
    for (const entry of error['errors']) {
      if (isRecord(entry) && typeof entry['reason'] === 'string') reasons.add(entry['reason'])
    }
  }
  if (status === 429 || statusText === 'RESOURCE_EXHAUSTED') return 'rate_limited'
  for (const reason of reasons) if (QUOTA_REASONS.has(reason)) return 'rate_limited'
  if (status === 401 || statusText === 'UNAUTHENTICATED') return 'unauthorized'
  if (status === 403 || statusText === 'PERMISSION_DENIED') return 'forbidden'
  if (status >= 500) return 'unavailable'
  return 'invalid_response'
}

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

export const SEARCH_CONSOLE_PERMISSION_LEVELS = [
  'siteOwner',
  'siteFullUser',
  'siteRestrictedUser',
] as const
export type SearchConsolePermissionLevel = (typeof SEARCH_CONSOLE_PERMISSION_LEVELS)[number]

export interface SearchConsoleProperty {
  /** Exactly as `sites.list` returned it; the API is addressed with it. */
  readonly siteUrl: string
  readonly permissionLevel: SearchConsolePermissionLevel
  readonly kind: 'domain' | 'url_prefix'
}

const PROPERTY_MAX_LENGTH = 2048
const HOST =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u

/**
 * A property's `siteUrl`, or null when it is not one this integration reads:
 * `sc-domain:` plus a host, or an `http(s)` URL ending in `/`. Platform
 * properties (`sc-creator-profile:`) are not websites and are left out.
 */
export function normalizeSearchConsoleProperty(
  raw: unknown,
): { readonly siteUrl: string; readonly kind: 'domain' | 'url_prefix' } | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > PROPERTY_MAX_LENGTH) return null
  if (raw.startsWith('sc-domain:')) {
    const host = raw.slice('sc-domain:'.length)
    return HOST.test(host) ? { siteUrl: raw, kind: 'domain' } : null
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    return null
  }
  if (!raw.endsWith('/')) return null
  return { siteUrl: raw, kind: 'url_prefix' }
}

/**
 * `GET /webmasters/v3/sites` as the properties an owner can pick: verified
 * access only (an unverified user's property reads nothing), websites only,
 * each once. A body without `siteEntry` is an account with no property, which
 * Google sends as `{}`.
 */
export function parseSearchConsoleSites(
  body: unknown,
): { readonly ok: true; readonly properties: SearchConsoleProperty[] } | { readonly ok: false } {
  if (!isRecord(body)) return { ok: false }
  const entries = body['siteEntry']
  if (entries === undefined) return { ok: true, properties: [] }
  if (!Array.isArray(entries)) return { ok: false }
  const seen = new Set<string>()
  const properties: SearchConsoleProperty[] = []
  for (const entry of entries) {
    if (!isRecord(entry)) continue
    const property = normalizeSearchConsoleProperty(entry['siteUrl'])
    const level = entry['permissionLevel']
    if (property === null || seen.has(property.siteUrl)) continue
    if (!(SEARCH_CONSOLE_PERMISSION_LEVELS as readonly unknown[]).includes(level)) continue
    seen.add(property.siteUrl)
    properties.push({ ...property, permissionLevel: level as SearchConsolePermissionLevel })
  }
  properties.sort((a, b) => (a.siteUrl < b.siteUrl ? -1 : a.siteUrl > b.siteUrl ? 1 : 0))
  return { ok: true, properties }
}

/** A site domain as a bare lowercase host: no scheme, port, path or `*.`. */
export function siteDomainHost(domain: string): string | null {
  let text = domain.trim().toLowerCase()
  if (text.startsWith('*.')) text = text.slice(2)
  if (!text.includes('://')) text = `https://${text}`
  try {
    const host = new URL(text).hostname
    return HOST.test(host) ? host : null
  } catch {
    return null
  }
}

/**
 * How well a property covers a site's hosts: 2 for a Domain property whose
 * domain is a site host or a parent of one, 1 for a URL-prefix property on a
 * site host, 0 for no match. A Domain property ranks first because it counts
 * every protocol and subdomain, which is what the site's own numbers count.
 */
export function propertyMatchScore(property: string, siteHosts: readonly string[]): number {
  const parsed = normalizeSearchConsoleProperty(property)
  if (parsed === null) return 0
  if (parsed.kind === 'domain') {
    const domain = parsed.siteUrl.slice('sc-domain:'.length)
    return siteHosts.some((host) => host === domain || host.endsWith(`.${domain}`)) ? 2 : 0
  }
  const host = new URL(parsed.siteUrl).hostname
  return siteHosts.includes(host) ? 1 : 0
}

/** The property to preselect for a site, or null when none matches. */
export function suggestSearchConsoleProperty(
  properties: readonly SearchConsoleProperty[],
  siteHosts: readonly string[],
): string | null {
  let best: { siteUrl: string; score: number } | null = null
  for (const property of properties) {
    const score = propertyMatchScore(property.siteUrl, siteHosts)
    if (score === 0) continue
    // Ties go to https over http, then to the shorter (wider) prefix.
    if (
      best === null ||
      score > best.score ||
      (score === best.score &&
        property.siteUrl.startsWith('https:') &&
        !best.siteUrl.startsWith('https:')) ||
      (score === best.score && property.siteUrl.length < best.siteUrl.length)
    ) {
      best = { siteUrl: property.siteUrl, score }
    }
  }
  return best?.siteUrl ?? null
}

// ---------------------------------------------------------------------------
// Search Analytics rows
// ---------------------------------------------------------------------------

/** One row as the worker stores it. Keys a dataset does not have are ''. */
export interface SearchAnalyticsRow {
  /** `YYYY-MM-DD`, a Pacific day. */
  readonly date: string
  readonly query: string
  readonly page: string
  /** ISO 3166-1 alpha-3, upper case, as Google reports it; '' elsewhere. */
  readonly country: string
  /** `desktop`, `mobile` or `tablet`; '' elsewhere. */
  readonly device: string
  readonly clicks: number
  readonly impressions: number
  /** Google's average position for the row; 0 when it sent none. */
  readonly position: number
}

export type SearchAnalyticsParse =
  | { readonly ok: true; readonly rows: SearchAnalyticsRow[]; readonly skipped: number }
  | { readonly ok: false; readonly detail: string }

const DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u
const COUNTRY = /^[a-z]{3}$/iu
const DEVICES = new Set(['desktop', 'mobile', 'tablet'])
/** Longer keys are cut: a query or a URL past this is noise for every read. */
export const SEARCH_CONSOLE_KEY_MAX_LENGTH = 2048

function count(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.round(value)
}

/**
 * One page of a Search Analytics response for one dataset.
 *
 * Strict about the document and tolerant about rows: a body that is not an
 * object, or whose `rows` is present and not an array, is a failure the worker
 * records as `invalid_response`, never an empty page. An absent `rows` is how
 * Google says there is no data. `day` fills the date for a dataset that does
 * not ask for one (every dataset but `totals` reads a single day).
 */
export function parseSearchAnalyticsPage(
  body: unknown,
  options: { readonly dataset: SearchConsoleDataset; readonly day: string | null },
): SearchAnalyticsParse {
  if (!isRecord(body)) return { ok: false, detail: 'search analytics body is not an object' }
  const data = body['rows']
  if (data === undefined) return { ok: true, rows: [], skipped: 0 }
  if (!Array.isArray(data)) return { ok: false, detail: 'search analytics rows is not an array' }
  const dimensions = SEARCH_CONSOLE_DATASET_DIMENSIONS[options.dataset]

  const rows: SearchAnalyticsRow[] = []
  let skipped = 0
  for (const item of data) {
    if (!isRecord(item) || !Array.isArray(item['keys'])) {
      skipped += 1
      continue
    }
    const keys = item['keys'] as unknown[]
    if (keys.length !== dimensions.length || !keys.every((k) => typeof k === 'string')) {
      skipped += 1
      continue
    }
    const clicks = count(item['clicks'])
    const impressions = count(item['impressions'])
    if (clicks === null || impressions === null) {
      skipped += 1
      continue
    }
    const rawPosition = item['position']
    const position =
      typeof rawPosition === 'number' && Number.isFinite(rawPosition) && rawPosition > 0
        ? rawPosition
        : 0
    const row = {
      date: options.day ?? '',
      query: '',
      page: '',
      country: '',
      device: '',
      clicks,
      impressions,
      position,
    }
    let usable = true
    dimensions.forEach((dimension, index) => {
      const key = (keys[index] as string).slice(0, SEARCH_CONSOLE_KEY_MAX_LENGTH)
      switch (dimension) {
        case 'date':
          if (!DAY.test(key)) usable = false
          row.date = key
          break
        case 'country':
          if (!COUNTRY.test(key)) usable = false
          row.country = key.toUpperCase()
          break
        case 'device': {
          const device = key.toLowerCase()
          if (!DEVICES.has(device)) usable = false
          row.device = device
          break
        }
        case 'query':
          row.query = key
          break
        case 'page':
          if (key === '') usable = false
          row.page = key
          break
      }
    })
    if (!usable || !DAY.test(row.date)) {
      skipped += 1
      continue
    }
    rows.push(row)
  }
  return { ok: true, rows, skipped }
}

/** The request body for one dataset over inclusive Pacific days. */
export function searchAnalyticsRequestBody(input: {
  readonly dataset: SearchConsoleDataset
  readonly startDate: string
  readonly endDate: string
  readonly startRow: number
}): Record<string, unknown> {
  return {
    startDate: input.startDate,
    endDate: input.endDate,
    dimensions: SEARCH_CONSOLE_DATASET_DIMENSIONS[input.dataset],
    type: 'web',
    // Final data only: a day is stored once, so it must be the day's last word.
    dataState: 'final',
    // A page read must be aggregated by page; a property read by property, so
    // the query table matches Search Console's own (`auto` does exactly this).
    aggregationType: 'auto',
    rowLimit: SEARCH_CONSOLE_ROW_LIMIT,
    startRow: input.startRow,
  }
}

// ---------------------------------------------------------------------------
// Sync planning
// ---------------------------------------------------------------------------

/** Today as Search Console counts days. */
export function searchConsoleToday(now: Date): string {
  return localDay(now, SEARCH_CONSOLE_TIMEZONE)
}

/** The oldest day a first sync reads: sixteen calendar months before today. */
export function searchConsoleHistoryFloor(today: string): string {
  const [year, month, day] = today.split('-').map(Number) as [number, number, number]
  const months = year * 12 + (month - 1) - SEARCH_CONSOLE_HISTORY_MONTHS
  const floorYear = Math.floor(months / 12)
  const floorMonth = (months % 12) + 1
  const lastDay = new Date(Date.UTC(floorYear, floorMonth, 0)).getUTCDate()
  return `${String(floorYear).padStart(4, '0')}-${String(floorMonth).padStart(2, '0')}-${String(
    Math.min(day, lastDay),
  ).padStart(2, '0')}`
}

/** Every day from `from` to `to`, inclusive, oldest first. */
export function daysBetween(from: string, to: string): string[] {
  const days: string[] = []
  for (let day = from; day <= to; day = shiftUtcDate(day, 1)) days.push(day)
  return days
}

export interface SearchConsoleSyncPlan {
  /** Days newer than what is stored, oldest first: read first. */
  readonly recent: readonly string[]
  /** Older days for the backfill, newest first, contiguous below the cursor. */
  readonly backfill: readonly string[]
  /** True when, after this plan, history still has days to read. */
  readonly backfillRemaining: boolean
}

/**
 * Which days one sync reads.
 *
 * What is stored is always one contiguous run, `[backfillCursor,
 * syncedThrough]`. A sync first extends it forward to `latest` (the newest
 * final day the probe saw), then, with the budget left, backward toward the
 * sixteen-month floor, newest first. Both ends move only with days that were
 * read in full, so a sync cut short by a quota resumes where it stopped and
 * the run never has a hole.
 *
 * A first sync (nothing stored) starts at `latest` and works back.
 */
export function planSearchConsoleSync(input: {
  readonly today: string
  readonly latest: string | null
  readonly syncedThrough: string | null
  readonly backfillCursor: string | null
  readonly budget: number
}): SearchConsoleSyncPlan {
  const floor = searchConsoleHistoryFloor(input.today)
  let budget = Math.max(0, input.budget)
  const recent: string[] = []
  const backfill: string[] = []

  if (input.syncedThrough === null || input.backfillCursor === null) {
    if (input.latest === null) return { recent, backfill, backfillRemaining: false }
    for (let day = input.latest; day >= floor && budget > 0; day = shiftUtcDate(day, -1)) {
      backfill.push(day)
      budget -= 1
    }
    const oldest = backfill[backfill.length - 1]
    return {
      recent,
      backfill,
      backfillRemaining: oldest === undefined || oldest > floor,
    }
  }

  if (input.latest !== null && input.latest > input.syncedThrough) {
    for (
      let day = shiftUtcDate(input.syncedThrough, 1);
      day <= input.latest && budget > 0;
      day = shiftUtcDate(day, 1)
    ) {
      recent.push(day)
      budget -= 1
    }
  }
  for (
    let day = shiftUtcDate(input.backfillCursor, -1);
    day >= floor && budget > 0;
    day = shiftUtcDate(day, -1)
  ) {
    backfill.push(day)
    budget -= 1
  }
  const oldest = backfill[backfill.length - 1] ?? input.backfillCursor
  const recentDone =
    input.latest === null || (recent[recent.length - 1] ?? input.syncedThrough) >= input.latest
  return { recent, backfill, backfillRemaining: oldest > floor || !recentDone }
}

/**
 * The Search Console days a half-open instant range covers, read in the
 * dashboard's timezone, as the Meta spend read does: a Search Console day is
 * a Pacific day the API cannot re-cut, and the reader's own calendar is the
 * closest honest match.
 */
export function searchConsoleDayRange(input: {
  readonly from: string
  readonly to: string
  readonly timezone: string
}): { readonly fromDay: string; readonly toDay: string } {
  const fromDay = localDay(new Date(input.from), input.timezone)
  const toDay = localDay(new Date(Date.parse(input.to) - 1), input.timezone)
  return { fromDay, toDay: toDay < fromDay ? fromDay : toDay }
}

/** The same number of days immediately before a day range. */
export function previousSearchConsoleDayRange(range: {
  readonly fromDay: string
  readonly toDay: string
}): { readonly fromDay: string; readonly toDay: string } {
  const length = daysBetween(range.fromDay, range.toDay).length
  return { fromDay: shiftUtcDate(range.fromDay, -length), toDay: shiftUtcDate(range.fromDay, -1) }
}

// ---------------------------------------------------------------------------
// Landing pages: Search Console pages beside the site's own visitors
// ---------------------------------------------------------------------------

/**
 * The path of a Search Console page URL, the way the tracker records an entry
 * page: no query, no fragment. Null for what is not an http(s) URL.
 */
export function searchConsolePagePath(url: string): string | null {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    return parsed.pathname === '' ? '/' : parsed.pathname
  } catch {
    return null
  }
}

export interface SearchConsoleMetrics {
  readonly clicks: number
  readonly impressions: number
  /** Impression-weighted average position, or null with no impressions. */
  readonly position: number | null
}

export interface SearchConsolePageInput extends SearchConsoleMetrics {
  readonly page: string
}

export interface LandingPageRow extends SearchConsoleMetrics {
  readonly path: string
  /** The URL with the most clicks among those with this path. */
  readonly topUrl: string
  /** How many Search Console URLs share the path (http/https, hosts, queries). */
  readonly urls: number
  readonly ctr: number | null
  /** Visitors whose session entered on this path; null when not read. */
  readonly visitors: number | null
  /** Last-touch revenue whose entry page is this path; null when not readable. */
  readonly revenueMinor: number | null
  readonly orders: number | null
}

/** Clicks over impressions, or null without impressions. */
export function ctrOf(clicks: number, impressions: number): number | null {
  return impressions > 0 ? clicks / impressions : null
}

/**
 * Group Search Console pages by path and put the site's own entry visitors
 * and last-touch revenue beside each.
 *
 * Several URLs can share a path (http and https, `www` and not, a Domain
 * property's subdomains); the site's entry pages are paths, so they are summed
 * into one row with the position re-weighted by impressions, and the URL that
 * brought the most clicks names it. Order: clicks, then impressions, then path.
 */
export function joinLandingPages(input: {
  readonly pages: readonly SearchConsolePageInput[]
  readonly visitorsByPath: ReadonlyMap<string, number> | null
  readonly revenueByPath: ReadonlyMap<string, { revenueMinor: number; orders: number }> | null
  readonly limit: number
}): LandingPageRow[] {
  const byPath = new Map<
    string,
    {
      path: string
      topUrl: string
      topClicks: number
      urls: number
      clicks: number
      impressions: number
      positionWeight: number
      positionImpressions: number
    }
  >()
  for (const page of input.pages) {
    const path = searchConsolePagePath(page.page)
    if (path === null) continue
    const entry = byPath.get(path) ?? {
      path,
      topUrl: page.page,
      topClicks: -1,
      urls: 0,
      clicks: 0,
      impressions: 0,
      positionWeight: 0,
      positionImpressions: 0,
    }
    entry.urls += 1
    entry.clicks += page.clicks
    entry.impressions += page.impressions
    if (page.position !== null && page.impressions > 0) {
      entry.positionWeight += page.position * page.impressions
      entry.positionImpressions += page.impressions
    }
    if (
      page.clicks > entry.topClicks ||
      (page.clicks === entry.topClicks && page.page < entry.topUrl)
    ) {
      entry.topUrl = page.page
      entry.topClicks = page.clicks
    }
    byPath.set(path, entry)
  }
  return [...byPath.values()]
    .sort(
      (a, b) => b.clicks - a.clicks || b.impressions - a.impressions || (a.path < b.path ? -1 : 1),
    )
    .slice(0, input.limit)
    .map((entry) => {
      const revenue = input.revenueByPath?.get(entry.path)
      return {
        path: entry.path,
        topUrl: entry.topUrl,
        urls: entry.urls,
        clicks: entry.clicks,
        impressions: entry.impressions,
        ctr: ctrOf(entry.clicks, entry.impressions),
        position:
          entry.positionImpressions > 0 ? entry.positionWeight / entry.positionImpressions : null,
        visitors:
          input.visitorsByPath === null ? null : (input.visitorsByPath.get(entry.path) ?? 0),
        revenueMinor: input.revenueByPath === null ? null : (revenue?.revenueMinor ?? 0),
        orders: input.revenueByPath === null ? null : (revenue?.orders ?? 0),
      }
    })
}
