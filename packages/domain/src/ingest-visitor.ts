import { CLIENT_VISITOR_TOKEN_PATTERN } from '@openanalytics/contracts'
import {
  deriveVisitorContext,
  type IdentityKey,
  type VisitorContext,
} from './anonymous-identity.ts'

/**
 * THE SEAM between a forwarded visitor id and identity derivation.
 *
 * Server-side events (`POST /v1/server/events`) may carry an opaque
 * `visitor_id` the site read from its own browser cookie. Every such value
 * reaches identity through this one function and nowhere else.
 *
 * **A site in cookie mode, and a cookie-mode token** (`visitorIdentity ===
 * 'cookie'` and a `visitorId` of exactly the tracker's token shape, 32
 * lowercase hex digits, the value of the `oa_v_<tracking key>` cookie): the
 * token is the identity, through the same purpose-separated, site-scoped HMAC
 * the browser route applies to `client_visitor_id`. So a server event carrying
 * the token the visitor's browser holds is stored under the SAME visitor as
 * that browser's events — across days, addresses and device classes, as on
 * the browser path — and the address, when forwarded, only feeds geo and the
 * device class. The token itself is an HMAC input and nothing more.
 *
 * **Everything else is the cookieless derivation, unchanged** (D-102): a
 * site-scoped HMAC over the address, the user-agent class and the UTC day,
 * rotating daily. That covers a cookieless site (a token it receives is
 * ignored, as the browser route ignores a stale tracker's), and, in cookie
 * mode, any `visitor_id` that is not a token: an id of the site's own choosing
 * never becomes a persistent pseudonym. Concretely:
 *
 * - With a forwarded address, `visitorId` is **not read**. The address and
 *   user agent decide the identity, exactly as on the browser path, so a
 *   server event and a tracker event from the same person on the same day are
 *   the same visitor.
 * - With no address — a webhook, a queue consumer, any event with no request
 *   behind it — `visitorId` stands in for the address *inside the same
 *   derivation*. It is still keyed, still site-scoped and still rotates at UTC
 *   midnight; it only stops every address-less event of a site collapsing into
 *   one "unknown" visitor.
 * - With neither, the event belongs to the shared `unknown` bucket, as an
 *   address-less browser event always has.
 *
 * Nothing here persists the id, and the raw address goes in and does not come
 * out: the returned structure has no field that could hold either.
 */
export function resolveIngestVisitor(input: {
  /** The site-forwarded opaque visitor id, when the event carried one. */
  readonly visitorId: string | null
  /** The forwarded client address, when the event carried one. */
  readonly ip: string | null
  readonly userAgent: string | null
  readonly siteId: string
  /** The site's visitor identity mode (`site_ingest_settings.visitor_identity`). */
  readonly visitorIdentity: 'cookieless' | 'cookie'
  readonly occurredAt: Date | string
  readonly key: IdentityKey
  readonly geo?: { country?: string | null; city?: string | null }
}): VisitorContext {
  const geo = input.geo === undefined ? {} : { geo: input.geo }

  if (
    input.visitorIdentity === 'cookie' &&
    input.visitorId !== null &&
    CLIENT_VISITOR_TOKEN_PATTERN.test(input.visitorId)
  ) {
    return deriveVisitorContext({
      visitorId: input.visitorId,
      ip: input.ip ?? 'unknown',
      userAgent: input.userAgent,
      siteId: input.siteId,
      occurredAt: input.occurredAt,
      key: input.key,
      ...geo,
    })
  }

  const addressMaterial =
    input.ip ?? (input.visitorId === null ? 'unknown' : `visitor:${input.visitorId}`)

  return deriveVisitorContext({
    ip: addressMaterial,
    userAgent: input.userAgent,
    siteId: input.siteId,
    occurredAt: input.occurredAt,
    key: input.key,
    ...geo,
  })
}
