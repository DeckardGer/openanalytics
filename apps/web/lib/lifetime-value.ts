import type {
  AnalyticsRange,
  LifetimeValueAcquisitionDimension,
  LifetimeValueExcluded,
  LifetimeValueTotals,
} from "@/lib/api";
import { formatMoney } from "@/lib/currencies";
import { CHANNEL_LABELS, referrerLabel } from "@/lib/source-rows";
import { countryLabel, deviceLabel } from "@/lib/revenue-segments";

/**
 * Customer lifetime value on the Revenue page: the words and numbers the card
 * prints, as pure functions, so they are tested without the API client.
 * Every figure is the server's (`/revenue/lifetime-value*`); nothing here
 * computes a metric, it only labels and formats one.
 */

export const LTV_DIMENSIONS: {
  id: LifetimeValueAcquisitionDimension;
  label: string;
  column: string;
}[] = [
  { id: "channel", label: "Channels", column: "Channel" },
  { id: "referrer_domain", label: "Referrers", column: "Referrer" },
  { id: "utm_campaign", label: "Campaigns", column: "Campaign" },
  { id: "utm_source", label: "UTM sources", column: "UTM source" },
  { id: "utm_medium", label: "UTM medium", column: "UTM medium" },
  { id: "entry_page", label: "Entry pages", column: "Entry page" },
  { id: "country", label: "Countries", column: "Country" },
  { id: "device", label: "Devices", column: "Device" },
];

/** What a row's value reads as, per dimension; the empty string is a real value. */
export function ltvValueLabel(
  dimension: LifetimeValueAcquisitionDimension,
  value: string
): string {
  switch (dimension) {
    case "channel":
      return CHANNEL_LABELS[value as keyof typeof CHANNEL_LABELS] ?? value;
    case "referrer_domain":
      return referrerLabel(value);
    case "utm_campaign":
      return value === "" ? "No campaign" : value;
    case "utm_source":
      return value === "" ? "No utm_source" : value;
    case "utm_medium":
      return value === "" ? "No utm_medium" : value;
    case "entry_page":
      return value === "" ? "Unknown page" : value;
    case "country":
      return countryLabel(value);
    case "device":
      return deviceLabel(value);
  }
}

/** "12 days", "1 day", "3.4 months" past 60 days; a dash with no customers. */
export function formatLifetime(days: number | null): string {
  if (days === null) return "—";
  if (days >= 60) return `${(days / 30.4375).toFixed(1)} months`;
  const rounded = Math.round(days);
  return `${rounded} ${rounded === 1 ? "day" : "days"}`;
}

/** "40%", "2.5%", or a dash. */
export function formatShare(share: number | null): string {
  if (share === null) return "—";
  const percent = share * 100;
  return `${percent.toFixed(percent > 0 && percent < 10 ? 1 : 0)}%`;
}

/** Money from an unrounded average, rounded to the currency's minor unit. */
export function formatAverageMoney(
  minor: number | null,
  currency: string
): string {
  return minor === null ? "—" : formatMoney(Math.round(minor), currency);
}

export interface LtvStat {
  label: string;
  value: string;
  hint: string;
}

/**
 * The secondary figures under the headline, in reading order. Subscription
 * figures only when the range acquired a subscriber, so a one-off shop is not
 * shown a row of dashes about churn.
 */
export function ltvStats(totals: LifetimeValueTotals, currency: string): LtvStat[] {
  const stats: LtvStat[] = [
    {
      label: "Median",
      value: formatAverageMoney(totals.median_ltv_minor, currency),
      hint: "Half the customers paid more than this, half less.",
    },
    {
      label: "Customers",
      value: totals.customers.toLocaleString("en-US"),
      hint: "Customers whose first payment fell in this range.",
    },
    {
      label: "Revenue to date",
      value: formatMoney(totals.revenue_minor, currency),
      hint: "Everything these customers have paid so far, minus refunds and disputes.",
    },
    {
      label: "Orders / customer",
      value:
        totals.average_orders === null ? "—" : totals.average_orders.toFixed(1),
      hint: "Paid charges per customer, renewals included.",
    },
    {
      label: "Lifetime",
      value: formatLifetime(totals.average_lifetime_days),
      hint: "First payment to last payment, to churn, or to now for a subscriber still paying.",
    },
  ];
  if (totals.subscribers > 0) {
    stats.push(
      {
        label: "Still paying",
        value: formatMoney(totals.mrr_minor, currency) + " MRR",
        hint: "Monthly recurring revenue these customers bring in today.",
      },
      {
        label: `Churned · ${totals.churned_subscribers} of ${totals.subscribers}`,
        value: formatShare(totals.churn_share),
        hint: "Share of the subscribers acquired in this range who have stopped paying.",
      }
    );
  }
  return stats;
}

/** The small print under the card: what the figures leave out, or nothing. */
export function ltvExcludedNote(
  excluded: LifetimeValueExcluded,
  currency: string
): string | null {
  const parts: string[] = [];
  if (excluded.payments_without_customer > 0) {
    const n = excluded.payments_without_customer;
    parts.push(
      `${n.toLocaleString("en-US")} ${n === 1 ? "payment" : "payments"} with no customer (${formatMoney(excluded.revenue_without_customer_minor, currency)}) ${n === 1 ? "is" : "are"} not counted`
    );
  }
  if (excluded.customers_before_history > 0) {
    const n = excluded.customers_before_history;
    parts.push(
      `${n.toLocaleString("en-US")} ${n === 1 ? "customer" : "customers"} first seen renewing ${n === 1 ? "was" : "were"} paying before the history we hold, and ${n === 1 ? "is" : "are"} left out`
    );
  }
  if (parts.length === 0) return null;
  const sentence = parts.join("; ");
  return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`;
}

/**
 * The cohort table's window: the last twelve months up to now, whatever the
 * page's range is, because a cohort table over one week is one cell. Sent
 * mid-month so the server's snap to the site's own months lands on exactly
 * twelve.
 */
export function cohortWindow(now: Date, timezone: string): AnalyticsRange {
  const from = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 15)
  );
  return { from: from.toISOString(), to: now.toISOString(), timezone };
}

/**
 * A cohort cell's tint, 0 to 1: its cumulative value per customer against the
 * largest in the table, so the eye reads growth along a row and comparison
 * down a column. Zero for an empty cell.
 */
export function cohortShade(value: number | null, max: number): number {
  if (value === null || value <= 0 || max <= 0) return 0;
  return Math.min(1, value / max);
}
