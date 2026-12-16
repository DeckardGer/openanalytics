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
 * **The same key vouches for a first-party proxy.** A site that serves the
 * tracker through its own origin forwards each visitor's address to the
 * browser routes in `X-OA-Client-IP`, and the collector believes it only with
 * one of the site's `server_ingest` keys in `X-OA-Proxy-Key`
 * (`apps/collector/src/proxy.ts`). That is no new grant: it is this key's one
 * power — stating a visitor's address for this site — used on the request the
 * proxy relays. The key never stands in for the tracking key there; the body's
 * tracking key still decides the site, and the proxy key must match it.
 *
 * The scope is stored on the row so the row states its own grant, the same
 * reason migration 0034 backfilled `site:read`. There is one ingest scope:
 * splitting events from crawler hits would be two credentials to install in
 * the one place both are sent from.
 */

export const SERVER_INGEST_KEY_TYPE = 'server_ingest'

export const INGEST_SCOPE = 'ingest:write'

export type IngestScope = typeof INGEST_SCOPE

export const INGEST_SCOPES: readonly IngestScope[] = Object.freeze([INGEST_SCOPE])

/** Whether a stored grant confers server ingest. `NULL` confers nothing. */
export function hasIngestScope(stored: readonly string[] | null | undefined): boolean {
  return stored !== null && stored !== undefined && stored.includes(INGEST_SCOPE)
}
