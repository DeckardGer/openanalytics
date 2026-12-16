/**
 * The server-side ingest credential.
 *
 * A site's backend, edge worker or middleware sends events and crawler hits to
 * `POST /v1/server/*` on the collector with a key of its own: type
 * `server_ingest`, scheme `oa_ik_`, scope `ingest:write`.
 *
 * **Why a third key type rather than a scope on a `private_read` key.** A key's
 * type is what each resolver checks first (`resolveReadApiKey` accepts
 * `private_read` and nothing else; the tracker path accepts `tracking_write`
 * and nothing else). Making write access a scope on a read key would leave a
 * credential installed in an edge worker able to read `GET /v1/read/site`,
 * because `site:read` is implied by every read grant — and would make the
 * question "can this key write?" depend on a string in an array instead of on
 * the row's type. With its own type, an ingest key resolves on no read
 * endpoint and a read key resolves on no ingest endpoint, each by the check
 * that already exists.
 *
 * **Why not the public tracking key.** That one ships in every page's HTML.
 * The browser path survives it being public because what it accepts is
 * bounded by the request it arrives on: the visitor's own address, user agent
 * and origin. The server path accepts *forwarded* addresses and user agents —
 * it lets the caller say who the visitor was — so the caller has to be
 * somebody the site trusts.
 *
 * **A first-party proxy holds one too, with less in it.** A site that serves
 * the tracker through its own origin forwards each visitor's address to the
 * browser routes in `X-OA-Client-IP`, and the collector believes it only with
 * one of the site's `server_ingest` keys in `X-OA-Proxy-Key`
 * (`apps/collector/src/proxy.ts`). The proxy needs exactly that — stating a
 * visitor's address for this site, on a request it relays — and not the rest
 * of `ingest:write`: posting events of its own making or crawler hits. So a
 * proxy's key is minted with `ingest:proxy` instead, which vouches on the
 * browser routes and is refused on `/v1/server/*`. A key the proxy holds is
 * exposed wherever the proxy runs, often an edge platform; with this grant,
 * a leaked one cannot fabricate a single event. An `ingest:write` key still
 * vouches too: it can already state any address, so that is no wider grant.
 * Neither stands in for the tracking key there; the body's tracking key still
 * decides the site, and the proxy key must match it.
 *
 * The scope is stored on the row so the row states its own grant, the same
 * reason migration 0034 backfilled `site:read`. A row holds exactly one of the
 * two. Events and crawler hits stay one scope: splitting them would be two
 * credentials to install in the one place both are sent from.
 */

export const SERVER_INGEST_KEY_TYPE = 'server_ingest'

/** Post events and crawler hits to `/v1/server/*`, and vouch for a proxy. */
export const INGEST_SCOPE = 'ingest:write'

/** Vouch for a first-party proxy's forwarded address, and nothing else. */
export const PROXY_INGEST_SCOPE = 'ingest:proxy'

export type IngestScope = typeof INGEST_SCOPE | typeof PROXY_INGEST_SCOPE

/** The grant a `server_ingest` key is minted with when none is asked for. */
export const INGEST_SCOPES: readonly IngestScope[] = Object.freeze([INGEST_SCOPE])

/** Every grant a `server_ingest` key may hold, one per key. */
export const SERVER_INGEST_SCOPES: readonly IngestScope[] = Object.freeze([
  INGEST_SCOPE,
  PROXY_INGEST_SCOPE,
])

export function isIngestScope(value: unknown): value is IngestScope {
  return value === INGEST_SCOPE || value === PROXY_INGEST_SCOPE
}

/**
 * Whether a stored grant confers server ingest on `/v1/server/*`. `NULL`
 * confers nothing, and neither does `ingest:proxy`.
 */
export function hasIngestScope(stored: readonly string[] | null | undefined): boolean {
  return stored !== null && stored !== undefined && stored.includes(INGEST_SCOPE)
}

/** Whether a stored grant may vouch for a first-party proxy's address. */
export function canVouchForProxy(stored: readonly string[] | null | undefined): boolean {
  return (
    stored !== null &&
    stored !== undefined &&
    (stored.includes(INGEST_SCOPE) || stored.includes(PROXY_INGEST_SCOPE))
  )
}

/**
 * The one grant a stored `server_ingest` row states: `ingest:proxy` when it
 * says so, `ingest:write` otherwise — every row before `ingest:proxy` existed
 * was minted with it (migration 0054).
 */
export function ingestScopesFrom(stored: readonly string[] | null | undefined): IngestScope[] {
  return stored?.includes(PROXY_INGEST_SCOPE) && !stored.includes(INGEST_SCOPE)
    ? [PROXY_INGEST_SCOPE]
    : [INGEST_SCOPE]
}
