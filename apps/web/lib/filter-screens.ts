/**
 * The screens the session filter describes: the overview and the funnels.
 *
 * The filter is one set for the whole site (its provider sits in the site
 * layout), but only these screens read through it. Every other screen's reads
 * either cannot take one (revenue, realtime, mentions) or are not about
 * visits at all (settings), so on those the chips would claim a slice the
 * numbers below do not show. The tab bar draws its filter tray only here, and
 * the provider keeps the URL's `filters` only here.
 *
 * `pathname` is the router's (no query string), `base` the site's root
 * (`/dashboard/<slug>`).
 */
const FILTERED_SEGMENTS = ["", "/funnels"] as const;

export function screenTakesFilters(pathname: string, base: string): boolean {
  const trimmed =
    pathname.length > base.length && pathname.endsWith("/")
      ? pathname.slice(0, -1)
      : pathname;
  return FILTERED_SEGMENTS.some((segment) => trimmed === `${base}${segment}`);
}
