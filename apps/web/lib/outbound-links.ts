/**
 * Small pure helpers for the tracker's own events on the dashboard: the
 * Outbound links card and the reserved `oa:` names in the custom-events list.
 *
 * The names are restated here rather than imported: `apps/web` reads the
 * contract's *types*, and importing the runtime list would pull the contract's
 * schema library into the dashboard bundle for five strings. They are the
 * contract's `TRACKER_EVENT_NAMES`, and an unknown `oa:` name simply keeps its
 * raw spelling, so a drift costs a label and never a row.
 */

const SCROLL_DEPTH = /^oa:scroll_(25|50|75|100)$/;

/** Words for a tracker event name, or `null` for anyone else's event. */
export function trackerEventLabel(name: string): string | null {
  if (name === "oa:outbound_link") return "Outbound link click";
  const depth = SCROLL_DEPTH.exec(name);
  return depth ? `Scrolled ${depth[1]}%` : null;
}

/**
 * The part of a stored outbound URL worth printing under its host row:
 * `github.com/openlabs` under `github.com` reads `/openlabs`, the bare origin
 * reads `/`. A URL that is not under the host (which the read never returns,
 * but a row is not the place to assume it) is printed whole.
 */
export function outboundPathOf(url: string, host: string): string {
  if (url === host) return "/";
  return url.startsWith(`${host}/`) ? url.slice(host.length) : url;
}
