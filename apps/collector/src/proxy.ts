import { FIRST_PARTY_PROXY } from '@openanalytics/contracts'
import { createIpRangeMatcher } from '@openanalytics/domain'
import type { Context } from 'hono'
import { trustForwardedAddress } from './client-identity.ts'
import type { CollectorDeps } from './deps.ts'
import type { IngestEndpoint } from './ingest-gate.ts'
import { COLLECTOR_METRICS } from './metrics.ts'

/**
 * The first-party proxy's forwarded address, and when to believe it.
 *
 * A site that serves the tracker from its own origin (`first-party-proxy.ts` in
 * the contracts) forwards every tracker request to us, so the connection we see
 * is the proxy's. Its address would make every visitor one visitor: one
 * rate-limit bucket, one cookieless identity per user agent, one country, and
 * an IP exclusion that either drops all traffic or none.
 *
 * So the proxy states the visitor's address in `X-OA-Client-IP`, and proves it
 * is the site's own by sending one of the site's `server_ingest` keys in
 * `X-OA-Proxy-Key`. The address is believed when, and only when:
 *
 * 1. the key resolves as a live `server_ingest` key — unrevoked, unexpired,
 *    through the same cached resolver `/v1/server/*` authenticates with;
 * 2. it belongs to the site the request's tracking key resolved to — a key for
 *    site A vouches for nothing on site B;
 * 3. the address parses as one IPv4 or IPv6 address — not a list, not a
 *    hostname.
 *
 * Anything less and the request is judged exactly as it would be without the
 * headers: by the connecting address. That is the fail-safe direction. A proxy
 * with a wrong or missing key puts all of its visitors in its own one bucket,
 * so the per-address ceiling throttles it rather than letting it flood, and
 * nobody who lacks the key can choose an address — the per-address limiter,
 * the visitor hash and the exclusions stay as hard to steer as they were.
 *
 * The key confers no more than a `server_ingest` key already does: that key
 * may post events for any visitor address on `/v1/server/events`. Holding it
 * here lets a site state, for a browser request it relays, the one fact the
 * relay hides. A trusted proxy is still judged by the site-wide per-minute
 * ceiling and the daily ceiling, which no forwarded address can move.
 *
 * Neither the key nor the address is logged, labelled or returned. The metric
 * below says only which way the decision went.
 */

/**
 * `trusted` — the forwarded address is used.
 * `rejected` — a forwarded address without a key that vouches for this site.
 * `invalid_address` — a valid key with an address that does not parse.
 * `unverifiable` — this collector cannot resolve server keys at all.
 */
export type ProxyOutcome = 'trusted' | 'rejected' | 'invalid_address' | 'unverifiable'

const KEY_HEADER = FIRST_PARTY_PROXY.keyHeader.toLowerCase()
const CLIENT_IP_HEADER = FIRST_PARTY_PROXY.clientIpHeader.toLowerCase()

/**
 * The shape a `server_ingest` key can have. Checked before the resolver runs,
 * so a header full of noise costs a regex rather than a cache slot and a
 * Postgres read.
 */
const PROXY_KEY_SHAPE = /^oa_ik_[A-Za-z0-9_-]{16,128}$/

/** The longest textual IPv6 address, with room for a zone id. */
const ADDRESS_MAX_LENGTH = 64

const addressProbe = createIpRangeMatcher([])

function usableAddress(value: string): string | null {
  if (value.length === 0 || value.length > ADDRESS_MAX_LENGTH) return null
  return addressProbe.matches(value) === null ? null : value
}

/**
 * Decide whether this request's visitor address is the one its proxy
 * forwarded, and if so make it the address every later read returns.
 *
 * Called by the ingest gate after the site is known and admitted, before the
 * address is first read. A request with neither header is the ordinary browser
 * request and returns `null` without touching anything.
 */
export async function vouchForwardedAddress(
  c: Context,
  deps: CollectorDeps,
  input: { readonly siteId: string; readonly endpoint: IngestEndpoint; readonly now: Date },
): Promise<ProxyOutcome | null> {
  const key = c.req.header(KEY_HEADER)?.trim()
  const forwarded = c.req.header(CLIENT_IP_HEADER)?.trim()
  if (!key && !forwarded) return null

  const outcome = await decide(deps, input, key, forwarded)
  if (outcome === 'trusted' && forwarded) {
    trustForwardedAddress(c, forwarded)
  }

  deps.metrics.increment(COLLECTOR_METRICS.proxyForwarded, {
    site_id: input.siteId,
    endpoint: input.endpoint,
    outcome,
  })
  return outcome
}

async function decide(
  deps: CollectorDeps,
  input: { readonly siteId: string; readonly now: Date },
  key: string | undefined,
  forwarded: string | undefined,
): Promise<ProxyOutcome> {
  const keyStore = deps.server?.keyStore
  if (!keyStore) return 'unverifiable'
  if (!key || !PROXY_KEY_SHAPE.test(key)) return 'rejected'

  let resolved
  try {
    resolved = await keyStore.resolve(key)
  } catch {
    // The resolver's store is down. The request is still a valid browser
    // request, judged by its connecting address like one.
    return 'unverifiable'
  }
  if (resolved === null || resolved.config.siteId !== input.siteId) return 'rejected'
  // A cache may hold a key past its expiry for the length of its TTL; the
  // expiry itself travels with the entry, so it is checked here, every time.
  const expiresAt = resolved.config.keyExpiresAt
  if (expiresAt !== null && expiresAt.getTime() <= input.now.getTime()) return 'rejected'

  if (!forwarded || usableAddress(forwarded) === null) return 'invalid_address'
  return 'trusted'
}
