/**
 * The first-party proxy: a site serves the tracker and forwards its requests
 * through its own origin, under neutral paths, instead of loading both from the
 * collector's host.
 *
 * Why it exists: content blockers stop analytics by the host a request goes to
 * (a list of known tracker domains) and by generic patterns on hosts, paths and
 * script names. A request to the page's own origin under a path the site chose
 * matches neither, and `$third-party` rules — EasyPrivacy's `*$ping,third-party`
 * drops every cross-site `sendBeacon` today — stop applying at all.
 * `scripts/blocklist-check.mjs` smoke-tests this against the real lists.
 *
 * The proxy forwards exactly four requests, each with its one method, and
 * nothing else:
 *
 *   GET  {prefix}/{script}              → GET  /oa.js
 *   POST {prefix}/v1/events             → POST /v1/events               (vouched)
 *   POST {prefix}/v1/realtime/heartbeat → POST /v1/realtime/heartbeat   (vouched)
 *   GET  {prefix}/v1/tracker/config     → GET  /v1/tracker/config
 *
 * **It must not forward anything else.** The proxy adds the site's secret key
 * to the two *vouched* routes — the only two that read a visitor's address —
 * and to nothing else: the script and the config are public, and a key on
 * them is a key exposed for nothing. A catch-all forwarder would hand that
 * credential to every visitor who asked for some other path. The key travels
 * in its own header, never `Authorization`, so even a catch-all that reached
 * `/v1/server/*` would not authenticate there — but the allowlist is the rule.
 *
 * **It must not follow a redirect.** A redirect would carry the key to wherever
 * it pointed, so every proxy talks only to the collector origin it was
 * configured with: TLS-verified, with a 3xx (other than 304) treated as an
 * error rather than a place to go.
 *
 * Dependency-free on purpose: `scripts/blocklist-check.mjs` imports this file
 * directly under Node's type stripping, so the paths it checks are the paths
 * the snippets print.
 */

/** The collector paths the browser tracker requests. Mirrored by the tracker. */
export const TRACKER_ENDPOINTS = {
  script: '/oa.js',
  events: '/v1/events',
  heartbeat: '/v1/realtime/heartbeat',
  config: '/v1/tracker/config',
} as const

export const FIRST_PARTY_PROXY = {
  /**
   * The default path prefix on the site's own origin. Short, and made of
   * nothing a generic rule keys on: no `analytics`, `track`, `collect`,
   * `event`, `stats`, `pixel` or `beacon`. A site may choose its own; the
   * tracker learns it from `data-collector`.
   */
  defaultPrefix: '/_o',
  /** The tracker's file name under the prefix. */
  scriptName: 's.js',
  /**
   * Carries the site's `server_ingest` key (`oa_ik_…`) from the proxy to the
   * collector. Its presence is what makes `clientIpHeader` believable.
   */
  keyHeader: 'X-OA-Proxy-Key',
  /**
   * The visitor's address, as the proxy saw the connection: one bare IPv4 or
   * IPv6 address, without a port, brackets or a zone id. Anything else is not
   * believed. The collector reads it in its canonical spelling.
   */
  clientIpHeader: 'X-OA-Client-IP',
} as const

/**
 * The largest request body a proxy reads before refusing with 413: the
 * collector's own `EVENT_LIMITS.maxBatchBytes`, so nothing the collector would
 * accept is refused and nothing larger is buffered. A literal here because this
 * file imports nothing; a unit test holds the two equal.
 */
export const FIRST_PARTY_PROXY_MAX_BODY_BYTES = 262_144

/**
 * Request headers the proxy passes from the browser to the collector, and the
 * only ones. Cookies in particular never travel: the proxy runs on the site's
 * origin, so the browser sends it the site's own cookies, and the collector has
 * no business receiving them.
 *
 * `Accept-Encoding` is left out on purpose. The `fetch` in Node and in workers
 * decompresses what it receives, so a proxy that asked for gzip and passed the
 * `Content-Encoding` back would label plain bytes as gzip. The proxy's own
 * server compresses its responses as it does every other.
 */
export const FIRST_PARTY_PROXY_FORWARDED_HEADERS = [
  'content-type',
  'content-encoding',
  'user-agent',
  'origin',
  'sec-gpc',
  'if-none-match',
] as const

/** Response headers the proxy passes back to the browser, and the only ones. */
export const FIRST_PARTY_PROXY_RETURNED_HEADERS = [
  'content-type',
  'cache-control',
  'etag',
  'vary',
  'retry-after',
] as const

export interface FirstPartyProxyRoute {
  /** The collector path. */
  readonly target: string
  /** The one method the route answers. Anything else is a 405. */
  readonly method: 'GET' | 'POST'
  /**
   * Whether the proxy sends the visitor's address and its key with this route.
   * True only for the two ingest routes, the only ones that read an address.
   */
  readonly vouched: boolean
}

/** The proxied path (under the prefix, with its leading slash) → its route. */
export function firstPartyProxyRoutes(
  scriptName: string = FIRST_PARTY_PROXY.scriptName,
): Readonly<Record<string, FirstPartyProxyRoute>> {
  return {
    [`/${scriptName}`]: { target: TRACKER_ENDPOINTS.script, method: 'GET', vouched: false },
    [TRACKER_ENDPOINTS.events]: {
      target: TRACKER_ENDPOINTS.events,
      method: 'POST',
      vouched: true,
    },
    [TRACKER_ENDPOINTS.heartbeat]: {
      target: TRACKER_ENDPOINTS.heartbeat,
      method: 'POST',
      vouched: true,
    },
    [TRACKER_ENDPOINTS.config]: {
      target: TRACKER_ENDPOINTS.config,
      method: 'GET',
      vouched: false,
    },
  }
}
