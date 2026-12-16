/**
 * The screens the session filter describes: the overview, the funnels and
 * Revenue.
 *
 * The filter is one set for the whole site (its provider sits in the site
 * layout), but only these screens read through it. Every other screen's reads
 * either cannot take one (realtime, mentions) or are not about visits at all
 * (settings), so on those the chips would claim a slice the numbers below do
 * not show. The tab bar draws its filter tray only here, and the provider
 * keeps the URL's `filters` only here.
 *
 * Revenue reads follow the filter by each payment's last-touch visit, and its
 * page shows the chips like the overview: a filter in force with no chip in
 * sight was how Revenue used to read. The Visitors tab is not one of these: it
 * narrows its list by the overview's filters only while its own note says so,
 * with a switch to show everyone, and draws that note itself.
 *
 * `pathname` is the router's (no query string), `base` the site's root
 * (`/dashboard/<slug>`).
 */
const FILTERED_SEGMENTS = ["", "/funnels", "/revenue"] as const;

export function screenTakesFilters(pathname: string, base: string): boolean {
  const trimmed =
    pathname.length > base.length && pathname.endsWith("/")
      ? pathname.slice(0, -1)
      : pathname;
  return FILTERED_SEGMENTS.some((segment) => trimmed === `${base}${segment}`);
}
