import { isHostAllowed } from './origin.ts'
import { redactText } from './sanitize.ts'

/**
 * Outbound-link clicks: a click on a link to another site, recorded as the
 * reserved custom event `oa:outbound_link` with one property, `url` — the
 * destination's host and path.
 *
 * **Where the link goes, never what it carried.** The query string and the
 * fragment are not read at all (they are where a magic link, a reset token or a
 * referral code sits), and the path goes through `redactText` — the same pass
 * an event property gets here — before it leaves. The host is sent whole: it
 * holds no email, and a digit run in it (an IP, a numeric label) is the
 * destination, not a secret. The rest is the collector's, which is
 * authoritative anyway and is where the bytes are free: it drops `www.` and a
 * trailing slash, replaces any path segment shaped like an email, a long
 * number or an opaque token with `[redacted]` the way `referrerPathForDisplay`
 * does, and derives the `host` property the breakdown groups by
 * (`normalizeOutboundProperties`, `packages/domain`).
 *
 * **What "another site" means.** Not this page's host, nor a subdomain or a
 * parent of it — which also makes `www.` on either side the same site — and not
 * a host on the site's own allowlist, the list the collector itself uses to
 * decide which hosts are this site. Two sibling subdomains that no allowlist
 * entry covers are two sites, which is what a visitor crossing between them
 * did. Only `http(s):` links count: `mailto:`, `tel:` and `javascript:` go
 * nowhere a breakdown of destinations could name.
 *
 * **Every way of following a link counts.** A plain click, a modified click
 * (ctrl/cmd/shift open a tab or window but dispatch `click` all the same), a
 * `target="_blank"` link and a keyboard Enter all dispatch `click`; a middle
 * click dispatches only `auxclick` — button 1 exactly, because the right button
 * dispatches it too and opens a menu, not a page.
 *
 * **Sent inside the click.** The caller emits with `immediate`, so the event
 * leaves on the transport's `keepalive` request before the navigation it
 * describes tears the page down, rather than waiting in a batch window that
 * will never close.
 *
 * Written for bytes, against a budget with almost none left: the anchor's own
 * `protocol`/`hostname`/`pathname` are already the parsed, absolute URL, so
 * nothing is parsed twice, and an SVG `<a>` (whose `protocol` is undefined)
 * falls out of the protocol test.
 */

export const OUTBOUND_EVENT = 'oa:outbound_link'

export interface OutboundDeps {
  readonly document: Pick<Document, 'addEventListener' | 'removeEventListener'>
  readonly pageHost: () => string
  readonly allowedDomains: () => readonly string[]
  readonly emit: (properties: { url: string }) => void
}

export function createOutbound(deps: OutboundDeps) {
  const onClick = (event: Event): void => {
    const link = (event.target as Element).closest?.('a[href]') as HTMLAnchorElement | null
    if (
      !link ||
      // `auxclick`: the middle button only, see the header.
      (event.type[0] === 'a' && (event as MouseEvent).button !== 1) ||
      !/^https?:$/.test(link.protocol)
    ) {
      return
    }
    const host = link.hostname
    const page = deps.pageHost()
    // The same site: this host or under it, a host on the allowlist (the
    // page's own host joins it, so the list is never the empty "allow all"),
    // or a parent of this host. `isHostAllowed` is exact-or-under-a-dot.
    if (!isHostAllowed(host, [page, ...deps.allowedDomains()]) && !isHostAllowed(page, [host])) {
      // 256 is the contract's property-value ceiling (`LIMITS`): one value
      // over it would fail the whole batch it travels in. Only the path is
      // redacted: a host has no email in it, and a digit run in one (an IP, a
      // numeric label) is the destination itself — the collector re-reads the
      // host from this value and drops a click whose host is `[redacted]`.
      deps.emit({ url: (host + redactText(link.pathname)).slice(0, 256) })
    }
  }

  // Capture phase and passive, as the rule runtime listens: a site handler that
  // stops propagation must not hide the click, and we must never delay it.
  const options = { capture: true, passive: true }
  const types = ['click', 'auxclick']

  return {
    start(): void {
      for (const type of types) deps.document.addEventListener(type, onClick, options)
    },
    stop(): void {
      for (const type of types) deps.document.removeEventListener(type, onClick, options)
    },
  }
}
