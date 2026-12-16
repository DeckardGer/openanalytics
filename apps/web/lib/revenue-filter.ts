import type { AnalyticsRange, RevenueFilterMeta } from "./api";
import { FILTERED_REVENUE_MAX_SPAN_DAYS, snappedSpanDays } from "./row-revenue";

/**
 * Revenue under the dashboard's filter: the two things every revenue card
 * needs to say about it, as pure rules.
 *
 * The rule itself lives on the server. A payment belongs to the visit it is
 * attributed to at last touch, and a filtered revenue read answers for the
 * payments of the visits the filter selects. A payment tied to no visit can
 * be in neither side of a filter, so the server leaves it out and counts it
 * in `meta.revenue.filter`; the card repeats that count rather than let a
 * filtered total read as the whole truth.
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
 * "3 payments not attributed, left out", or `null` when the read was not
 * filtered or left nothing out. Lifetime value counts customers.
 */
export function revenueLeftOutNote(
  filter: RevenueFilterMeta | null | undefined
): RevenueLeftOutNote | null {
  if (!filter) return null;
  const { left_out: leftOut, adjustments_left_out: adjustments } = filter;
  if (leftOut === 0 && adjustments === 0) return null;

  const customers = filter.left_out_unit === "customers";
  const what = customers
    ? counted(leftOut, "customer", "customers")
    : counted(leftOut, "payment", "payments");
  const reversals = counted(adjustments, "refund or dispute", "refunds or disputes");
  const text =
    leftOut === 0
      ? `${reversals} not attributed, left out`
      : adjustments === 0
        ? `${what} not attributed, left out`
        : `${what} not attributed, left out (and ${reversals})`;

  const why = customers
    ? "A filter selects visits, and a customer is checked through the visit of their first payment. These customers' first payments are tied to no visit, so they can be in neither side of the filter. They are in no figure on this card."
    : "A filter selects visits, and a payment is checked through the visit it is attributed to. These payments are tied to no visit, so they can be in neither side of the filter. They are in no figure on this card, and the filtered total is at least what is shown.";
  return { text, why };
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
