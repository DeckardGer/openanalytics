import type { AnalyticsRange, RevenueFilterMeta } from "./api";
import { FILTERED_REVENUE_MAX_SPAN_DAYS, snappedSpanDays } from "./row-revenue";

/**
 * Revenue under the dashboard's filter: the two things every revenue card
 * needs to say about it, as pure rules.
 *
 * The rule itself lives on the server. A payment belongs to the visit it is
 * attributed to at last touch, and a filtered revenue read answers for the
 * payments of the visits the filter selects. A payment the filter cannot check
 * is in neither side of it, so the server leaves it out and counts it in
 * `meta.revenue.filter`; the card repeats those counts rather than let a
 * filtered total read as the whole truth.
 *
 * It is **incomplete coverage, not a floor**. The payments left out would add
 * to the figure and the refunds and disputes left out would take from it, so
 * the true figure can be higher or lower. That is why the two are never
 * folded into one number here.
 */

export { FILTERED_REVENUE_MAX_SPAN_DAYS };

const LOCALE = "en-US";

function counted(n: number, one: string, many: string): string {
  return `${n.toLocaleString(LOCALE)} ${n === 1 ? one : many}`;
}

export type RevenueLeftOutNote = {
  /** The line under the card's figures. */
  text: string;
  /** The reason, for the hover. */
  why: string;
};

/**
 * "Incomplete: 3 payments left out · 1 refund or dispute left out", or `null`
 * when the read was not filtered or covered everything. Payments and
 * adjustments are separate items, and so is what is attributed but beyond the
 * filter's 31-day lookup. Lifetime value counts customers.
 */
export function revenueLeftOutNote(
  filter: RevenueFilterMeta | null | undefined
): RevenueLeftOutNote | null {
  if (!filter) return null;
  const leftOut = filter.left_out;
  const adjustments = filter.adjustments_left_out;
  const outside = filter.outside_reach ?? 0;
  const adjustmentsOutside = filter.adjustments_outside_reach ?? 0;
  if (leftOut + adjustments + outside + adjustmentsOutside === 0) return null;

  const customers = filter.left_out_unit === "customers";
  const reversal = (n: number) => counted(n, "refund or dispute", "refunds or disputes");
  const items: string[] = [];
  if (leftOut > 0) {
    items.push(
      `${customers ? counted(leftOut, "customer", "customers") : counted(leftOut, "payment", "payments")} not attributed, left out`
    );
  }
  if (adjustments > 0) items.push(`${reversal(adjustments)} left out`);
  if (outside > 0) {
    items.push(`${counted(outside, "payment", "payments")} beyond the 31-day lookup`);
  }
  if (adjustmentsOutside > 0) {
    items.push(`${reversal(adjustmentsOutside)} beyond the 31-day lookup`);
  }

  const reach =
    outside + adjustmentsOutside > 0
      ? " Others are attributed to a visit that began more than 31 days before this range: a page, event or channel filter is answered from the range and the 31 days before it, so it cannot be checked for an older visit."
      : "";
  const why = customers
    ? "A filter selects visits, and a customer is checked through the visit of their first payment. These customers' first payments are tied to no visit, so they can be in neither side of the filter. They are in no figure on this card."
    : `A filter selects visits, and a payment is checked through the visit it is attributed to. Some payments are tied to no visit, so they can be in neither side of the filter.${reach} None of them is in any figure on this card. The figure is incomplete, not a minimum: a payment left out would raise it, and a refund or dispute left out would lower it.`;
  return { text: `Incomplete: ${items.join(" · ")}`, why };
}

/**
 * Whether a revenue card should show the "too long for a filtered view"
 * recovery instead of asking: filtered, and longer than the 92 days a
 * filtered read serves. The span is measured the way the api measures it.
 */
export function revenueFilterTooWide(
  range: AnalyticsRange,
  filtered: boolean
): boolean {
  if (!filtered) return false;
  const days = snappedSpanDays(range);
  return days !== null && days > FILTERED_REVENUE_MAX_SPAN_DAYS;
}

/**
 * Whether the dashboard's filter chips are shown on a route: the overview
 * (`base`, with or without a query) and the Revenue page under it.
 *
 * The provider lives in the site layout, so a filter set on the overview is
 * still in force on every screen below it. The two screens whose reads
 * follow it are the two that show it. Before, Revenue read some of its cards
 * through the filter while showing no chip at all.
 */
export function showsFilterTray(pathname: string, base: string): boolean {
  return (
    pathname === base ||
    pathname.startsWith(`${base}?`) ||
    pathname === `${base}/revenue`
  );
}

/**
 * The overview Revenue card's "See all" list is not a drill-down of the card:
 * it is the realtime board's paying visitors, the whole site over the last 24
 * hours, whatever range and filters the overview is on. It says so.
 */
export const PAYING_VISITORS_SCOPE =
  "Whole site, last 24 hours. This list does not follow the range or the filters above.";
