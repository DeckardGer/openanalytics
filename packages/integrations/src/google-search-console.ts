import {
  GOOGLE_REVOKE_ENDPOINT,
  GOOGLE_TOKEN_ENDPOINT,
  SEARCH_CONSOLE_API_BASE,
  SEARCH_CONSOLE_MAX_ROWS_PER_DAY,
  SEARCH_CONSOLE_ROW_LIMIT,
  classifyGoogleApiError,
  classifyGoogleTokenError,
  grantsSearchConsoleRead,
  parseGoogleTokenResponse,
  parseSearchAnalyticsPage,
  parseSearchConsoleSites,
  searchAnalyticsRequestBody,
  type SearchAnalyticsRow,
  type SearchConsoleDataset,
  type SearchConsoleError,
  type SearchConsoleProperty,
} from '@openanalytics/domain'

/**
 * The Google client for Search Console (Postgres 0053, ClickHouse 0032).
 *
 * Five calls:
 *
 * - `exchangeCode`: `POST oauth2.googleapis.com/token`, `authorization_code`,
 *   once, from the API's OAuth callback;
 * - `refreshAccessToken`: the same endpoint, `refresh_token`, before every
 *   sync and every property listing; the access token is used and dropped,
 *   never stored;
 * - `listProperties`: `GET /webmasters/v3/sites`;
 * - `queryDay`: `POST /webmasters/v3/sites/{siteUrl}/searchAnalytics/query`,
 *   one dataset over inclusive Pacific days, paged by 25,000 until a short or
 *   empty page or the 50,000-row daily cap;
 * - `revoke`: `POST oauth2.googleapis.com/revoke`, on disconnect.
 *
 * The rules this file exists to keep, the Meta client's rules:
 *
 * - **A token is a header or a form body, never a URL.** The client secret,
 *   the code and the refresh token go in `application/x-www-form-urlencoded`
 *   POST bodies; the access token in `Authorization: Bearer`. Nothing that
 *   could reach a log line holds any of them.
 * - **Every failure is a category.** The detail is built from the HTTP status
 *   and Google's machine-readable code (`invalid_grant`, `RESOURCE_EXHAUSTED`)
 *   only. Google's message names the account and the property and is never
 *   copied; neither is a thrown error's.
 * - **It never throws.** It runs in the worker beside batch ingest, and in
 *   request handlers.
 */

/** Bounded so a hung socket cannot hold a sync forever. */
const FETCH_TIMEOUT_MS = 30_000
/** 25,000 rows of long URLs and queries; well over a real page. */
const MAX_BODY_BYTES = 16_000_000
const MAX_PAGES = Math.ceil(SEARCH_CONSOLE_MAX_ROWS_PER_DAY / SEARCH_CONSOLE_ROW_LIMIT)
const USER_AGENT_CONTACT = '+https://github.com/OpenLabs-so/openanalytics'

export interface GoogleSearchConsoleClientConfig {
  readonly clientId: string
  readonly clientSecret: string
  /** Sent in the User-Agent. */
  readonly version?: string
}

export interface GoogleRequestOptions {
  readonly signal?: AbortSignal
}

export type GoogleFailure = {
  readonly ok: false
  readonly reason: SearchConsoleError
  readonly detail: string
}

export type GoogleCodeExchangeResult =
  { readonly ok: true; readonly refreshToken: string; readonly accessToken: string } | GoogleFailure

export type GoogleRefreshResult =
  { readonly ok: true; readonly accessToken: string } | GoogleFailure

export type GooglePropertiesResult =
  { readonly ok: true; readonly properties: SearchConsoleProperty[] } | GoogleFailure

export type SearchAnalyticsResult =
  | {
      readonly ok: true
      readonly rows: SearchAnalyticsRow[]
      readonly skipped: number
      readonly pages: number
      /** True when the read stopped at Google's 50,000-row daily cap. */
      readonly capped: boolean
    }
  | GoogleFailure

export interface SearchAnalyticsInput {
  readonly accessToken: string
  readonly property: string
  readonly dataset: SearchConsoleDataset
  /** Inclusive Pacific days. Every dataset but `totals` is read one day at a time. */
  readonly startDate: string
  readonly endDate: string
}

export interface GoogleSearchConsoleClient {
  exchangeCode(
    input: { readonly code: string; readonly redirectUri: string },
    options?: GoogleRequestOptions,
  ): Promise<GoogleCodeExchangeResult>
  refreshAccessToken(
    refreshToken: string,
    options?: GoogleRequestOptions,
  ): Promise<GoogleRefreshResult>
  listProperties(
    accessToken: string,
    options?: GoogleRequestOptions,
  ): Promise<GooglePropertiesResult>
  query(input: SearchAnalyticsInput, options?: GoogleRequestOptions): Promise<SearchAnalyticsResult>
  /** Best effort: true when Google confirmed the revocation. */
  revoke(token: string, options?: GoogleRequestOptions): Promise<boolean>
}

async function readCapped(response: Response): Promise<string | null> {
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > MAX_BODY_BYTES) {
      void reader.cancel().catch(() => {})
      return null
    }
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

type Fetched = { readonly ok: true; readonly body: unknown } | GoogleFailure

/** Google's machine code for a detail string: `invalid_grant`, `RESOURCE_EXHAUSTED`. */
function googleCode(body: unknown): string {
  if (typeof body !== 'object' || body === null) return ''
  const record = body as Record<string, unknown>
  const error = record['error']
  if (typeof error === 'string' && /^[a-z_]{1,64}$/u.test(error)) return ` (${error})`
  if (typeof error === 'object' && error !== null) {
    const status = (error as Record<string, unknown>)['status']
    if (typeof status === 'string' && /^[A-Z_]{1,64}$/u.test(status)) return ` (${status})`
  }
  return ''
}

export function createGoogleSearchConsoleClient(
  config: GoogleSearchConsoleClientConfig,
  fetchImpl: typeof fetch = fetch,
): GoogleSearchConsoleClient {
  const userAgent = `OpenAnalytics-SearchConsole/${config.version ?? '0.0.0'} (${USER_AGENT_CONTACT})`

  const call = async (
    url: string,
    init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string },
    what: string,
    classify: (status: number, body: unknown) => SearchConsoleError,
    options: GoogleRequestOptions | undefined,
  ): Promise<Fetched> => {
    const deadline = AbortSignal.timeout(FETCH_TIMEOUT_MS)
    const signal =
      options?.signal === undefined ? deadline : AbortSignal.any([options.signal, deadline])
    let response: Response
    try {
      response = await fetchImpl(url, {
        method: init.method,
        headers: { accept: 'application/json', 'user-agent': userAgent, ...init.headers },
        ...(init.body === undefined ? {} : { body: init.body }),
        signal,
        redirect: 'error',
      })
    } catch {
      // DNS, TLS, a reset socket or a deadline. The thrown error is not
      // repeated: some runtimes put the request URL in its message.
      return { ok: false, reason: 'unavailable', detail: `${what} request did not complete` }
    }
    const declared = Number(response.headers.get('content-length') ?? '0')
    if (declared > MAX_BODY_BYTES) {
      void response.body?.cancel().catch(() => {})
      return { ok: false, reason: 'invalid_response', detail: `${what} body is too large` }
    }
    let text: string | null
    try {
      text = await readCapped(response)
    } catch {
      return { ok: false, reason: 'unavailable', detail: `${what} body did not arrive` }
    }
    if (text === null) {
      return { ok: false, reason: 'invalid_response', detail: `${what} body is too large` }
    }
    let body: unknown = text
    try {
      body = text === '' ? {} : JSON.parse(text)
    } catch {
      if (response.ok) {
        return { ok: false, reason: 'invalid_response', detail: `${what} body is not JSON` }
      }
    }
    if (!response.ok) {
      return {
        ok: false,
        reason: classify(response.status, body),
        detail: `${what} responded ${String(response.status)}${googleCode(body)}`,
      }
    }
    return { ok: true, body }
  }

  const form = (fields: Record<string, string>) => ({
    method: 'POST' as const,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  })

  const tokenCall = async (
    fields: Record<string, string>,
    what: string,
    options?: GoogleRequestOptions,
  ) =>
    await call(
      GOOGLE_TOKEN_ENDPOINT,
      form({ client_id: config.clientId, client_secret: config.clientSecret, ...fields }),
      what,
      classifyGoogleTokenError,
      options,
    )

  return {
    async exchangeCode(input, options) {
      const fetched = await tokenCall(
        {
          code: input.code,
          redirect_uri: input.redirectUri,
          grant_type: 'authorization_code',
        },
        'code exchange',
        options,
      )
      if (!fetched.ok) return fetched
      const tokens = parseGoogleTokenResponse(fetched.body)
      if (tokens === null) {
        return {
          ok: false,
          reason: 'invalid_response',
          detail: 'code exchange body is not a token',
        }
      }
      // A person may untick a scope on the consent screen (granular consent).
      if (!grantsSearchConsoleRead(tokens.scopes)) {
        return {
          ok: false,
          reason: 'scope_missing',
          detail: 'code exchange granted no Search Console scope',
        }
      }
      if (tokens.refreshToken === null) {
        return {
          ok: false,
          reason: 'invalid_response',
          detail: 'code exchange returned no refresh token',
        }
      }
      return { ok: true, refreshToken: tokens.refreshToken, accessToken: tokens.accessToken }
    },

    async refreshAccessToken(refreshToken, options) {
      const fetched = await tokenCall(
        { refresh_token: refreshToken, grant_type: 'refresh_token' },
        'token refresh',
        options,
      )
      if (!fetched.ok) return fetched
      const tokens = parseGoogleTokenResponse(fetched.body)
      if (tokens === null) {
        return {
          ok: false,
          reason: 'invalid_response',
          detail: 'token refresh body is not a token',
        }
      }
      if (tokens.scopes.length > 0 && !grantsSearchConsoleRead(tokens.scopes)) {
        return {
          ok: false,
          reason: 'scope_missing',
          detail: 'token refresh carries no Search Console scope',
        }
      }
      return { ok: true, accessToken: tokens.accessToken }
    },

    async listProperties(accessToken, options) {
      const fetched = await call(
        `${SEARCH_CONSOLE_API_BASE}/sites`,
        { method: 'GET', headers: { authorization: `Bearer ${accessToken}` } },
        'sites',
        classifyGoogleApiError,
        options,
      )
      if (!fetched.ok) return fetched
      const parsed = parseSearchConsoleSites(fetched.body)
      if (!parsed.ok) {
        return { ok: false, reason: 'invalid_response', detail: 'sites body has no site list' }
      }
      return { ok: true, properties: parsed.properties }
    },

    async query(input, options) {
      const url = `${SEARCH_CONSOLE_API_BASE}/sites/${encodeURIComponent(input.property)}/searchAnalytics/query`
      const rows: SearchAnalyticsRow[] = []
      let skipped = 0
      let pages = 0
      for (let startRow = 0; ; startRow += SEARCH_CONSOLE_ROW_LIMIT) {
        if (pages >= MAX_PAGES) return { ok: true, rows, skipped, pages, capped: true }
        const fetched = await call(
          url,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${input.accessToken}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify(
              searchAnalyticsRequestBody({
                dataset: input.dataset,
                startDate: input.startDate,
                endDate: input.endDate,
                startRow,
              }),
            ),
          },
          'search analytics',
          classifyGoogleApiError,
          options,
        )
        if (!fetched.ok) return fetched
        pages += 1
        const parsed = parseSearchAnalyticsPage(fetched.body, {
          dataset: input.dataset,
          day: input.dataset === 'totals' ? null : input.startDate,
        })
        if (!parsed.ok) return { ok: false, reason: 'invalid_response', detail: parsed.detail }
        rows.push(...parsed.rows)
        skipped += parsed.skipped
        const received = parsed.rows.length + parsed.skipped
        if (received < SEARCH_CONSOLE_ROW_LIMIT)
          return { ok: true, rows, skipped, pages, capped: false }
      }
    },

    async revoke(token, options) {
      const fetched = await call(
        GOOGLE_REVOKE_ENDPOINT,
        form({ token }),
        'revoke',
        classifyGoogleTokenError,
        options,
      )
      return fetched.ok
    },
  }
}
