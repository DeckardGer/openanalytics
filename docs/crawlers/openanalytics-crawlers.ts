/**
 * OpenAnalytics crawler reporting, in one dependency-free file.
 *
 * AI crawlers (GPTBot, ClaudeBot, ChatGPT-User, PerplexityBot, ...) run no
 * JavaScript, so the tracker never sees them. Your server does. Copy this file
 * into your project and call `reportCrawlerHit` from a Next.js middleware or
 * proxy, a Cloudflare Worker, or anything else that has a `Request`.
 *
 * What it promises:
 *
 * - **It never slows a page.** It returns a promise you hand to `waitUntil` /
 *   `after`; nothing awaits it on the response path.
 * - **It never breaks a page.** The promise never rejects: a collector that is
 *   down, slow or answering errors is swallowed, with a hard timeout.
 * - **It sends four things** about an automated request: the page's address
 *   without its query string (host and path), the user agent, the response
 *   status when you know it, and the address the request came from. The host
 *   is how the site's hostname exclusions apply (a staging host you excluded
 *   is not counted); only the path is kept. The request's address is how the
 *   collector checks a crawler is genuine (against the ranges its vendor
 *   publishes); it is used for that and dropped, never stored.
 * - **It samples nothing by default.** Every automated request is reported.
 *   The collector keeps only user agents it recognises as documented crawlers
 *   and discards the rest, so the pre-filter here is deliberately generous.
 *
 * The key is a `server_ingest` key (Settings -> API keys). It is a secret:
 * read it from the server's environment, never ship it to a browser.
 *
 * MIT licensed, like the tracker: this file runs in other people's projects.
 */

export interface CrawlerReportOptions {
  /** Your collector's base URL, e.g. `https://collect.example.com`. */
  readonly endpoint: string
  /** A `server_ingest` key (`oa_ik_...`). */
  readonly ingestKey: string
  /**
   * Fraction of automated requests to report, 0..1. Default 1: everything.
   * Lower it only if a crawler floods you and the volume is a cost.
   */
  readonly sampleRate?: number
  /** Give up after this long. Default 2000 ms. */
  readonly timeoutMs?: number
  /** Paths not worth reporting. Default: build assets and common static files. */
  readonly skipPath?: (path: string) => boolean
  /** For tests, and for runtimes with their own fetch. */
  readonly fetch?: typeof fetch
}

export interface CrawlerHitInfo {
  /** The status you answered with, when you know it. */
  readonly status?: number
  /** The client address, when your platform gives it to you directly. */
  readonly ip?: string
}

export interface CrawlerHitPayload {
  hit_id: string
  occurred_at: string
  /**
   * The page, as origin and path: no query string and no fragment. The host
   * lets the collector apply the site's hostname exclusions; it keeps only
   * the path.
   */
  url: string
  user_agent: string
  ip?: string
  status?: number
}

/**
 * Whether a user agent is worth sending. A superset on purpose: the collector
 * holds the real directory and decides what is stored, so a miss here loses a
 * crawler forever while a false positive costs one small request.
 */
const AUTOMATED =
  /bot\b|bot\/|crawl|spider|slurp|fetcher|-user\b|-agent\b|gpt|claude|anthropic|perplexity|mistralai|amzn|google-|googleother|meta-external|meta-webindexer|facebookexternalhit|bytespider|duckassist|oai-/i

export function looksAutomated(userAgent: string | null | undefined): boolean {
  return typeof userAgent === 'string' && userAgent !== '' && AUTOMATED.test(userAgent)
}

const STATIC_PATH =
  /^\/(_next\/|static\/|assets\/|favicon\.ico$)|\.(?:js|mjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|mp4|webm)$/i

/** Build output and static files: a crawler fetching them says nothing new. */
export function isStaticPath(path: string): boolean {
  return STATIC_PATH.test(path)
}

/**
 * The address the request came from, from the header your platform sets.
 * Cloudflare first, then the common proxy headers. Pass `info.ip` instead when
 * your runtime hands you the address directly.
 */
export function clientIpOf(request: Request): string | undefined {
  const headers = request.headers
  const direct = headers.get('cf-connecting-ip') ?? headers.get('x-real-ip')
  if (direct !== null && direct.trim() !== '') return direct.trim()
  const forwarded = headers.get('x-forwarded-for')
  if (forwarded === null) return undefined
  // The leftmost entry is the client as the first proxy saw it. That is the
  // one to verify: the collector does not trust it for anything else.
  const first = forwarded.split(',')[0]?.trim()
  return first === undefined || first === '' ? undefined : first
}

/** The collector's bound on `url`. */
const URL_MAX_LENGTH = 1024

function newId(): string {
  try {
    return crypto.randomUUID()
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  }
}

/**
 * The hit for a request, or `null` when there is nothing to report: a browser,
 * a static file, or a request the sample rate skipped.
 */
export function crawlerHitFrom(
  request: Request,
  info: CrawlerHitInfo = {},
  options: Pick<CrawlerReportOptions, 'sampleRate' | 'skipPath'> = {},
): CrawlerHitPayload | null {
  const userAgent = request.headers.get('user-agent')
  if (!looksAutomated(userAgent)) return null

  let page: URL
  try {
    page = new URL(request.url)
  } catch {
    return null
  }
  const path = page.pathname
  if ((options.skipPath ?? isStaticPath)(path)) return null

  const rate = options.sampleRate ?? 1
  if (rate < 1 && Math.random() >= rate) return null

  const ip = info.ip ?? clientIpOf(request)
  const status = info.status
  return {
    hit_id: newId(),
    occurred_at: new Date().toISOString(),
    // Origin and path only: the query string can carry tokens and is never
    // kept, so it is never sent. Bounded to the contract's 1024 characters.
    url: `${page.origin}${path.slice(0, Math.max(1, URL_MAX_LENGTH - page.origin.length))}`,
    user_agent: (userAgent as string).slice(0, 512),
    ...(ip === undefined ? {} : { ip }),
    ...(status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599
      ? { status }
      : {}),
  }
}

/**
 * Report one request. Resolves when done and **never rejects**.
 *
 * Do not `await` it on the response path. Hand it to your runtime:
 *
 *   event.waitUntil(reportCrawlerHit(request, {}, options))   // Next.js middleware
 *   ctx.waitUntil(reportCrawlerHit(request, { status }, options)) // Cloudflare
 */
export async function reportCrawlerHit(
  request: Request,
  info: CrawlerHitInfo,
  options: CrawlerReportOptions,
): Promise<void> {
  try {
    const hit = crawlerHitFrom(request, info, options)
    if (hit === null) return
    if (options.endpoint === '' || options.ingestKey === '') return

    const send = options.fetch ?? fetch
    await send(`${options.endpoint.replace(/\/+$/, '')}/v1/server/crawler-hits`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${options.ingestKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ hits: [hit] }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 2000),
    })
  } catch {
    // Deliberately empty. Analytics must never be the reason a page failed.
  }
}
