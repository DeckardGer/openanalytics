import {
  CHECKOUT_RETURN_EVENT,
  OUTBOUND_LINK_EVENT,
  type EventProperties,
} from '@openanalytics/contracts'
import { LINKING_QUERY_KEYS, sanitizeProperties } from './event-sanitize.ts'
import { canonicalReferrerHost, referrerPathForDisplay } from './referrer.ts'

/**
 * Outbound-link destinations, as the collector stores them.
 *
 * The tracker records a click on a link to another site as the reserved custom
 * event `oa:outbound_link` with one property, `url`: the link's host and path,
 * query string and fragment never read, email- and number-shaped text already
 * redacted in the browser (`apps/tracker/src/outbound.ts`). Everything else is
 * decided here, because the browser is the one participant we cannot
 * re-deploy and a client that is not the tracker may send anything at all:
 *
 * - **The host is a grouping key**, spelled exactly as `referrer_domain` is
 *   (`canonicalReferrerHost`: lowercase, no port, one leading `www.` dropped),
 *   so `www.github.com` and `github.com:443` are one destination as they are one
 *   referrer. It is stored as its own `host` property, which is the key the
 *   Outbound links breakdown groups by.
 * - **The path is the referring-page rule** (`referrerPathForDisplay`): cut at
 *   the first `?`, `#` or `;`, and any segment shaped like a token, an email
 *   address (stored or percent-decoded) or a long number replaced whole by
 *   `[redacted]`. A trailing slash is dropped, so a bare origin is its host.
 * - **The generic property pass does not run on it**, and that is the reason
 *   this module exists. `sanitizeProperties` redacts any whole value that is
 *   long, spaceless and mixes letters with digits — the shape of an opaque
 *   token, and also the shape of `github.com/openlabs/openanalytics2`. Run over
 *   a destination it would store `[redacted]` for most of the web. The
 *   per-segment pass above is the same protection at the grain a URL has.
 * - **Exactly two properties are stored**, whatever was sent: the event's
 *   meaning is the tracker's, not the client's, and a `host` a client supplied
 *   would let it file a click under a destination it did not go to.
 *
 * The destination is cut to `OUTBOUND_URL_MAX_LENGTH` characters, the length the
 * custom-event property rollup keeps (ClickHouse migration 0030): a longer value
 * would be one row in the rollup read and several in the filtered raw read.
 */

/** Characters of `host + path` stored; the property rollup's value length. */
export const OUTBOUND_URL_MAX_LENGTH = 100

/** How many destinations, or URLs under one destination, a read may return. */
export const OUTBOUND_LINKS_MAX_ROWS = 100

/** A hostname, or a bracketed IPv6 literal, after canonicalisation. */
const HOST_PATTERN = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])$/

/** The stored `{ host, url }` for a sent `url`, or `null` when it names no host. */
export function outboundDestination(value: unknown): { host: string; url: string } | null {
  if (typeof value !== 'string') return null
  const text = value.trim().replace(/[?#].*$/s, '')
  const slash = text.indexOf('/')
  const host = canonicalReferrerHost(slash === -1 ? text : text.slice(0, slash))
  if (host === '' || !HOST_PATTERN.test(host)) return null

  const path = slash === -1 ? '' : referrerPathForDisplay(text.slice(slash)).replace(/\/+$/, '')
  return {
    host,
    url: Array.from(host + path)
      .slice(0, OUTBOUND_URL_MAX_LENGTH)
      .join(''),
  }
}

/** The outbound event's stored properties: `{ host, url }`, or none. */
export function normalizeOutboundProperties(
  properties: Readonly<Record<string, unknown>>,
): EventProperties {
  const destination = outboundDestination(properties['url'])
  return destination ? { host: destination.host, url: destination.url } : {}
}

/**
 * One event's properties as the collector stores them: the outbound event's own
 * pass for `oa:outbound_link`, the generic `sanitizeProperties` for every other
 * name (and for an event with none).
 */
export function sanitizeEventProperties(
  name: string | null | undefined,
  properties: Readonly<Record<string, unknown>>,
  options: { redactQueryKeys?: readonly string[] } = {},
): EventProperties {
  if (name === OUTBOUND_LINK_EVENT) return normalizeOutboundProperties(properties)
  const sanitized = sanitizeProperties(properties, options).properties
  // The success-page link carries a query value (`checkout_id`) as its
  // `order_id`. A site that redacts that key has said the value is not to be
  // stored, under any name. The tracker already holds it back; this is the
  // half that holds when the client is an older bundle or not the tracker.
  if (
    name === CHECKOUT_RETURN_EVENT &&
    (options.redactQueryKeys ?? []).some((key) =>
      LINKING_QUERY_KEYS.includes(key.trim().toLowerCase()),
    )
  ) {
    const { order_id: _dropped, ...rest } = sanitized
    return rest
  }
  return sanitized
}
