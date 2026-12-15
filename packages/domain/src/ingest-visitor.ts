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
 * reaches identity through this one function and nowhere else, so whoever
 * owns persistent visitor identity (cookie mode) has exactly one body to
 * change and no call site to hunt for.
 *
 * **Today's behaviour is the cookieless derivation, unchanged** (D-102): a
 * site-scoped HMAC over the address, the user-agent class and the UTC day,
 * rotating daily. Concretely:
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
  readonly occurredAt: Date | string
  readonly key: IdentityKey
  readonly geo?: { country?: string | null; city?: string | null }
}): VisitorContext {
  const addressMaterial =
    input.ip ?? (input.visitorId === null ? 'unknown' : `visitor:${input.visitorId}`)

  return deriveVisitorContext({
    ip: addressMaterial,
    userAgent: input.userAgent,
    siteId: input.siteId,
    occurredAt: input.occurredAt,
    key: input.key,
    ...(input.geo === undefined ? {} : { geo: input.geo }),
  })
}
