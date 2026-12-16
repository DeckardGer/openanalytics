import { FIRST_PARTY_PROXY } from '@openanalytics/contracts'
import { INGEST_SCOPES, canVouchForProxy, canonicalIpAddress } from '@openanalytics/domain'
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
 *    through the same cached resolver `/v1/server/*` authenticates with —
 *    whose grant is `ingest:proxy` (minted for exactly this, and refused on
 *    `/v1/server/*`) or `ingest:write`;
 * 2. it belongs to the site the request's tracking key resolved to — a key for
 *    site A vouches for nothing on site B;
 * 3. the address parses as one bare IPv4 or IPv6 address — not a list, not a
 *    hostname, not an address with a port, brackets or a zone id.
 *
 * A believed address is used in its canonical spelling (`canonicalIpAddress`):
 * IPv4 for an IPv4-mapped IPv6 address, RFC 5952 for any other IPv6. One
 * visitor sent as `::ffff:203.0.113.7` by one hop and `203.0.113.7` by another
 * is one visitor, one rate-limit bucket and one exclusion match, not two.
 *
 * Anything less and the request is judged exactly as it would be without the
 * headers: by the connecting address. That is the fail-safe direction. A proxy
 * with a wrong or missing key puts all of its visitors in its own one bucket,
 * so the per-address ceiling throttles it rather than letting it flood, and
 * nobody who lacks the key can choose an address — the per-address limiter,
 * the visitor hash and the exclusions stay as hard to steer as they were.
 *
 * The key confers no more than an `ingest:write` key already does: that key
 * may post events for any visitor address on `/v1/server/events`. A proxy's
 * own key is minted with less — `ingest:proxy` — so the credential installed
 * at the edge can state, for a browser request it relays, the one fact the
 * relay hides, and cannot post a single event of its own. A trusted proxy is still judged by the site-wide per-minute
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

  const { outcome, address } = await decide(deps, input, key, forwarded)
  if (outcome === 'trusted' && address !== null) {
    trustForwardedAddress(c, address)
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
): Promise<{ outcome: ProxyOutcome; address: string | null }> {
  const outcome = (value: ProxyOutcome) => ({ outcome: value, address: null })
  const keyStore = deps.server?.keyStore
  if (!keyStore) return outcome('unverifiable')
  if (!key || !PROXY_KEY_SHAPE.test(key)) return outcome('rejected')

  let resolved
  try {
    resolved = await keyStore.resolve(key)
  } catch {
    // The resolver's store is down. The request is still a valid browser
    // request, judged by its connecting address like one.
    return outcome('unverifiable')
  }
  if (resolved === null || resolved.config.siteId !== input.siteId) return outcome('rejected')
  // `ingest:proxy` is the grant minted for this; `ingest:write` vouches too,
  // since it can already state any address on `/v1/server/*`.
  // A store that reports no grant is read as `ingest:write`, the one every key
  // had before `ingest:proxy` existed; the Postgres store always reports it.
  if (!canVouchForProxy(resolved.keyScopes ?? INGEST_SCOPES)) return outcome('rejected')
  // A cache may hold a key past its expiry for the length of its TTL; the
  // expiry itself travels with the entry, so it is checked here, every time.
  const expiresAt = resolved.config.keyExpiresAt
  if (expiresAt !== null && expiresAt.getTime() <= input.now.getTime()) {
    return outcome('rejected')
  }

  const address = forwarded ? canonicalIpAddress(forwarded) : null
  if (address === null) return outcome('invalid_address')
  return { outcome: 'trusted', address }
}
