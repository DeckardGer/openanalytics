import {
  historyReadPolicy,
  type AnalyticsDataSource,
  zonedDateStart,
  type ImportPointer,
} from '@openanalytics/domain'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { ApiError } from '@openanalytics/contracts'
import { signRequest } from '@openanalytics/auth'
import type { MiddlewareHandler } from 'hono'

/**
 * Signed service client for the query gateway (docs snapshot 05, D-208; plan
 * Milestone 7 item 5).
 *
 * This is the *only* way the API reaches analytics data. It never opens a
 * ClickHouse connection — the API is forbidden a ClickHouse credential
 * (packages/domain/src/env.ts FORBIDDEN_KEYS) — and it never speaks SQL. It posts
 * an allowlisted operation ID with typed parameters to `POST /v1/query`, under a
 * short-lived Ed25519 signature bound to method, path, body hash, audience and a
 * single-use nonce (the signing half lives in `@openanalytics/auth`; the gateway
 * verifies with the public key only).
 *
 * Two invariants this client keeps, both from AGENTS.md:
 *
 * - **A provider failure is never an empty result.** A dead gateway, a timeout or
 *   a non-2xx answer becomes a typed `ApiError`, never `{ rows: [] }`. The caller
 *   turns that into degraded/unavailable response metadata; it must not be able
 *   to mistake "the gateway is down" for "this site has no data".
 * - **The response's emptiness must stay interpretable.** The gateway's own
 *   `meta` (row_count, truncated, elapsed_ms, cached) is passed straight through
 *   so the read route can surface truncation and cache state.
 */

export interface GatewayMeta {
  readonly row_count: number
  readonly truncated: boolean
  readonly elapsed_ms: number
  readonly cached: boolean
}

export interface GatewayResult<TRow = Record<string, unknown>> {
  readonly operation: string
  readonly rows: readonly TRow[]
  readonly meta: GatewayMeta
}

/**
 * Per-request options that are not query parameters.
 *
 * `cacheEpoch` is the site's `sites.config_version` (ADR-0030, decision 6). It
 * travels beside `operation`/`params` in the signed body and the gateway mixes
 * it into its cache key, so a block, a reactivation or a deletion start makes
 * every entry cached under the previous version unreachable. It is never bound
 * into SQL and never reaches an operation's parameter schema.
 */
export interface GatewayQueryOptions {
  readonly cacheEpoch?: number | undefined
  /**
   * A deadline for this call alone, overriding the client's configured one.
   *
   * The constructed timeout is the backstop for a dashboard read, where waiting
   * is better than failing — the viewer asked for that number and has nothing
   * else to look at. `GET /v1/sites` is the opposite shape (ADR-0080 D6): it is
   * the dashboard shell's own load, its card figures are a decoration, and
   * twenty seconds of shell waiting on a decoration is a broken product. So that
   * caller passes a short one and renders `null` when it expires.
   *
   * It can only ever be shorter in practice — nothing in the product raises it —
   * but nothing structural enforces that, because the gateway and ClickHouse
   * have their own ceilings underneath and a longer value here would simply be
   * unreachable.
   */
  readonly timeoutMs?: number | undefined
  /**
   * The caller's own signal, when it is not the request's. Absent, the call
   * follows the api request it runs inside (`bindCallerSignal`).
   */
  readonly signal?: AbortSignal | undefined
}

// All reads in one HTTP request must observe the same publish generation,
// including secondary lookups for identity, filters and finalizer state.
interface EventHistory {
  crawlers: boolean
  siteId: string
  run: string
  cutover: string
  start?: string
}
const histories = new AsyncLocalStorage<{ current?: EventHistory }>()
function needsHistory(operation: string, params: Record<string, unknown>, cutover: string) {
  const policy = historyReadPolicy(operation)
  if (policy === 'lookback' || policy === 'payments') return true
  if (policy !== 'range') return false
  const filters = params['filters']
  if (Array.isArray(filters) && filters.some((filter) => filter?.dimension === 'visitor_type'))
    return true
  return typeof params['from'] !== 'string' || Date.parse(params['from']) < Date.parse(cutover)
}

export function currentHistory() {
  return histories.getStore()?.current
}
export function reconstructedTraffic(range: { from: string; to: string }) {
  const history = currentHistory()
  if (!history || Date.parse(range.from) >= Date.parse(history.cutover)) return {}
  const data_sources: AnalyticsDataSource[] =
    Date.parse(range.to) > Date.parse(history.cutover) ? ['live', 'imported'] : ['imported']
  return { data_sources, reconstructed: true }
}

export function bindPublishedImport(site: {
  siteId: string
  publishedImportRunId: string | null
  importCutoverDate: string | null
  historyTimezone?: string | null
  crawlerHistory?: boolean
  historyStartDate?: string | null
}): ImportPointer | null {
  const { siteId, publishedImportRunId: run, importCutoverDate: date, historyTimezone: zone } = site
  if (!run || !date) return null
  if (!zone) return { runId: run, cutoverDate: date }
  const context = histories.getStore()
  if (!context) throw new Error('Missing analytics request context')
  context.current = {
    siteId,
    run,
    crawlers: site.crawlerHistory === true,
    cutover: new Date(zonedDateStart(date, zone)).toISOString(),
    ...(site.historyStartDate && {
      start: new Date(zonedDateStart(site.historyStartDate, zone)).toISOString(),
    }),
  }
  // Keep aggregate branches empty for event imports.
  return null
}

/**
 * The signal of the api request a gateway call is made for.
 *
 * A dashboard that changes a filter drops the reads it no longer wants, and
 * the browser closes those requests. A gateway call made for one of them is
 * work nobody will read, and while it runs it holds one of the gateway's door
 * slots — enough of them, and the page's next burst is refused. So every call
 * follows the request it was made for and stops when its caller hangs up.
 *
 * Ambient rather than a parameter because the reads reach the gateway through
 * a service with hundreds of call sites, none of which should have to thread
 * it. Nothing in the api shares an in-flight gateway call between requests —
 * the caches hold answers, not promises — so one caller's hang-up cannot
 * cancel another's read.
 */
const callerSignals = new AsyncLocalStorage<AbortSignal>()

export function withCallerSignal<T>(signal: AbortSignal, fn: () => T): T {
  return callerSignals.run(signal, fn)
}

export function currentCallerSignal(): AbortSignal | undefined {
  return callerSignals.getStore()
}

/** Binds each request's signal for the gateway calls made while serving it. */
export function bindCallerSignal(): MiddlewareHandler {
  return async (c, next) => {
    await histories.run({}, () => withCallerSignal(c.req.raw.signal, next))
  }
}

/** The narrow contract the read routes depend on, so tests inject a fake. */
export interface AnalyticsGateway {
  query<TRow = Record<string, unknown>>(
    operation: string,
    params: Record<string, unknown>,
    options?: GatewayQueryOptions,
  ): Promise<GatewayResult<TRow>>
}

export interface HttpGatewayOptions {
  /** Base URL of the gateway, e.g. `https://query-gateway.internal`. */
  readonly gatewayUrl: string
  readonly privateKeyPem: string
  readonly keyId: string
  readonly audience: string
  readonly signatureLifetimeMs: number
  readonly timeoutMs: number
  /** Injectable for tests. */
  readonly fetch?: typeof globalThis.fetch
  readonly now?: () => Date
  readonly nonce?: () => string
  /**
   * The first retry's base delay after the gateway sheds a call; the second
   * waits twice as long, each with jitter. Injectable so a test need not wait.
   */
  readonly retryBackoffMs?: number
}

const QUERY_PATH = '/v1/query'

/**
 * Retries after a shed, beyond the first attempt.
 *
 * A shed is the gateway saying "at capacity", before it ran anything, so a
 * retry costs nothing there that the first attempt had not; a page's burst
 * that arrives a moment early is answered a moment later instead of showing a
 * blank card. Two, with backoff, inside the call's one deadline. A failed read
 * is not retried: a statement that ran out of memory would only do it again.
 */
const SHED_RETRIES = 2
const DEFAULT_RETRY_BACKOFF_MS = 100

function isShed(response: Response, payload: unknown): boolean {
  if (response.status !== 503 || !isErrorEnvelope(payload)) return false
  // Every refusal at the door or at an admission class names the limit it
  // hit; a read that failed in ClickHouse names its operation instead.
  return (
    payload.error.code === 'SERVICE_UNAVAILABLE' &&
    payload.error.details?.['max_concurrent'] !== undefined
  )
}

function isErrorEnvelope(
  value: unknown,
): value is { error: { code: string; message: string; details?: Record<string, unknown> } } {
  if (typeof value !== 'object' || value === null) return false
  const error = (value as { error?: unknown }).error
  return typeof error === 'object' && error !== null && 'code' in error
}

/**
 * The production gateway client. Constructed only when the URL and signing key
 * are both configured (see `createApp`), so its fields are non-optional here.
 */
export class HttpAnalyticsGateway implements AnalyticsGateway {
  readonly #url: string
  readonly #privateKeyPem: string
  readonly #keyId: string
  readonly #audience: string
  readonly #lifetimeMs: number
  readonly #timeoutMs: number
  readonly #fetch: typeof globalThis.fetch
  readonly #now: () => Date
  readonly #nonce: () => string
  readonly #retryBackoffMs: number

  constructor(options: HttpGatewayOptions) {
    // Normalise so `${base}${QUERY_PATH}` never doubles a slash.
    this.#url = `${options.gatewayUrl.replace(/\/+$/, '')}${QUERY_PATH}`
    this.#privateKeyPem = options.privateKeyPem
    this.#keyId = options.keyId
    this.#audience = options.audience
    this.#lifetimeMs = options.signatureLifetimeMs
    this.#timeoutMs = options.timeoutMs
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis)
    this.#now = options.now ?? (() => new Date())
    this.#nonce = options.nonce ?? (() => randomUUID())
    this.#retryBackoffMs = options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS
  }

  async query<TRow = Record<string, unknown>>(
    operation: string,
    params: Record<string, unknown>,
    options: GatewayQueryOptions = {},
  ): Promise<GatewayResult<TRow>> {
    // Omitted rather than sent as null when the caller has no site row to source
    // it from: the gateway's request schema is strict, and "absent" is exactly
    // the pre-ADR-0030 behaviour it must keep accepting.
    const history = currentHistory()
    const body = JSON.stringify({
      operation,
      params,
      cache_epoch: options.cacheEpoch,
      ...(history &&
        history.siteId === params['site_id'] &&
        (!operation.startsWith('analytics.crawler_') || history.crawlers) &&
        needsHistory(operation, params, history.cutover) && {
          history: { run: history.run, cutover: history.cutover },
        }),
    })
    // One deadline for the call, retries included, and the caller's own
    // signal beside it: a call whose caller hung up stops at once.
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(), options.timeoutMs ?? this.#timeoutMs)
    const caller = options.signal ?? currentCallerSignal()
    const signal = caller ? AbortSignal.any([deadline.signal, caller]) : deadline.signal

    let response: Response
    let payload: unknown
    try {
      for (let attempt = 0; ; attempt += 1) {
        response = await this.#send(body, signal)
        // Read under the same signals: a body can be cut short too.
        payload = parseJson(await response.text())
        if (attempt >= SHED_RETRIES || !isShed(response, payload)) break
        // A doubling base with jitter either side of it: a page's burst that
        // was shed together does not come back together.
        const delayMs = this.#retryBackoffMs * 2 ** attempt * (0.5 + Math.random())
        await sleep(delayMs, undefined, { signal })
      }
    } catch (error) {
      throw this.#unreachable(operation, error, caller)
    } finally {
      clearTimeout(timer)
    }

    if (!response.ok) {
      // The gateway answers every failure with the canonical envelope. Preserve
      // its code so a validation/unauthenticated fault is not laundered into a
      // generic 503, but never surface a bare non-envelope body.
      if (isErrorEnvelope(payload)) {
        throw new ApiError(
          asErrorCode(payload.error.code),
          'The analytics service rejected the request',
          {
            status: response.status,
            details: { operation, gateway_code: payload.error.code },
            expose: false,
          },
        )
      }
      throw new ApiError('SERVICE_UNAVAILABLE', 'The analytics service returned an error', {
        status: 503,
        details: { operation, gateway_status: response.status },
        expose: true,
      })
    }

    const result = payload as GatewayResult<TRow> | null
    if (!result || !Array.isArray(result.rows) || typeof result.meta !== 'object') {
      throw new ApiError(
        'SERVICE_UNAVAILABLE',
        'The analytics service returned a malformed answer',
        {
          status: 503,
          details: { operation },
          expose: true,
        },
      )
    }
    return result
  }

  async #send(body: string, signal: AbortSignal): Promise<Response> {
    // Signed per attempt: the gateway refuses a nonce it has seen.
    const headers = signRequest({
      privateKeyPem: this.#privateKeyPem,
      keyId: this.#keyId,
      audience: this.#audience,
      method: 'POST',
      url: this.#url,
      body,
      nonce: this.#nonce(),
      issuedAt: this.#now(),
      lifetimeMs: this.#lifetimeMs,
    })
    return await this.#fetch(this.#url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
      signal,
    })
  }

  /**
   * A refused connection, a DNS failure, the deadline or the caller's hang-up.
   * The gateway is unreachable — a "try again" for the caller, not empty data —
   * or, for a hang-up, there is nobody left to answer.
   */
  #unreachable(operation: string, error: unknown, caller: AbortSignal | undefined): ApiError {
    if (caller?.aborted) {
      return new ApiError('SERVICE_UNAVAILABLE', 'The request was abandoned', {
        status: 503,
        details: { operation, abandoned: true },
        expose: true,
        cause: error,
      })
    }
    const timedOut = error instanceof Error && error.name === 'AbortError'
    return new ApiError('SERVICE_UNAVAILABLE', 'The analytics service is unreachable', {
      status: timedOut ? 504 : 503,
      details: { operation, timed_out: timedOut },
      expose: true,
      cause: error,
    })
  }
}

function parseJson(text: string): unknown {
  if (text.length === 0) return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    return null
  }
}

/**
 * Maps a gateway error code back onto the shared catalog. The gateway only ever
 * emits codes from the same catalog (packages/contracts), but a defensive default
 * keeps an unexpected string from crashing the mapping.
 */
function asErrorCode(code: string) {
  const known = [
    'VALIDATION_FAILED',
    'UNAUTHENTICATED',
    'FORBIDDEN',
    'SERVICE_UNAVAILABLE',
    'RATE_LIMITED',
  ] as const
  return (known as readonly string[]).includes(code)
    ? (code as (typeof known)[number])
    : 'SERVICE_UNAVAILABLE'
}
