import { describe, expect, it } from "vitest";

import type { LifetimeValueTotals } from "@/lib/api";
import {
  cohortShade,
  cohortWindow,
  formatLifetime,
  formatShare,
  LTV_DIMENSIONS,
  ltvExcludedNote,
  ltvStats,
  ltvValueLabel,
} from "@/lib/lifetime-value";

/**
 * The Revenue page's lifetime value card: labels and formatting only. The
 * metrics are the server's; these pin what the card prints from them.
 */

function totals(over: Partial<LifetimeValueTotals>): LifetimeValueTotals {
  return {
    customers: 4,
    revenue_minor: 30_000,
    average_ltv_minor: 7_500,
    median_ltv_minor: 8_500,
    orders: 8,
    average_orders: 2,
    repeat_customers: 3,
    average_lifetime_days: 63,
    subscribers: 0,
    active_subscribers: 0,
    churned_subscribers: 0,
    churn_share: null,
    mrr_minor: 0,
    unconverted_payments: 0,
    ...over,
  };
}

describe("ltvValueLabel", () => {
  it("names channels the way the Sources card does", () => {
    expect(ltvValueLabel("channel", "organic_search")).toBe("Organic search");
    expect(ltvValueLabel("channel", "direct")).toBe("Direct");
  });

  it("reads the empty string as the dimension's own 'none'", () => {
    expect(ltvValueLabel("referrer_domain", "")).toBe("Direct / none");
    expect(ltvValueLabel("utm_campaign", "")).toBe("No campaign");
    expect(ltvValueLabel("entry_page", "")).toBe("Unknown page");
    expect(ltvValueLabel("country", "")).toBe("Unknown country");
    expect(ltvValueLabel("device", "")).toBe("Unknown device");
  });

  it("names countries and devices", () => {
    expect(ltvValueLabel("country", "DE")).toBe("Germany");
    expect(ltvValueLabel("device", "mobile")).toBe("Mobile");
    expect(ltvValueLabel("utm_campaign", "spring")).toBe("spring");
  });

  it("offers every dimension the API serves, channel first", () => {
    expect(LTV_DIMENSIONS.map((d) => d.id)).toEqual([
      "channel",
      "referrer_domain",
      "utm_campaign",
      "utm_source",
      "utm_medium",
      "entry_page",
      "country",
      "device",
    ]);
  });
});

describe("formatting", () => {
  it("prints a lifetime in days, then in months past sixty", () => {
    expect(formatLifetime(null)).toBe("—");
    expect(formatLifetime(0.4)).toBe("0 days");
    expect(formatLifetime(1)).toBe("1 day");
    expect(formatLifetime(45.6)).toBe("46 days");
    expect(formatLifetime(91.3125)).toBe("3.0 months");
  });

  it("prints a share with one decimal under 10%", () => {
    expect(formatShare(null)).toBe("—");
    expect(formatShare(0)).toBe("0%");
    expect(formatShare(0.025)).toBe("2.5%");
    expect(formatShare(0.5)).toBe("50%");
  });
});

describe("ltvStats", () => {
  it("leaves the subscription figures off when nobody subscribed", () => {
    const labels = ltvStats(totals({}), "EUR").map((stat) => stat.label);
    expect(labels).toEqual([
      "Median",
      "Customers",
      "Revenue to date",
      "Orders / customer",
      "Lifetime",
    ]);
  });

  it("adds MRR still coming in and the churned share for subscribers", () => {
    const stats = ltvStats(
      totals({
        subscribers: 2,
        active_subscribers: 1,
        churned_subscribers: 1,
        churn_share: 0.5,
        mrr_minor: 5_000,
      }),
      "EUR"
    );
    const byLabel = Object.fromEntries(stats.map((stat) => [stat.label, stat.value]));
    expect(byLabel["Churned · 1 of 2"]).toBe("50%");
    expect(byLabel["Still paying"]).toContain("MRR");
    expect(byLabel["Orders / customer"]).toBe("2.0");
    expect(byLabel["Lifetime"]).toBe("2.1 months");
  });
});

describe("ltvExcludedNote", () => {
  it("is nothing when nothing was left out", () => {
    expect(
      ltvExcludedNote(
        {
          customers_before_history: 0,
          payments_without_customer: 0,
          revenue_without_customer_minor: 0,
        },
        "EUR"
      )
    ).toBeNull();
  });

  it("says what was left out, in one sentence", () => {
    const note = ltvExcludedNote(
      {
        customers_before_history: 2,
        payments_without_customer: 1,
        revenue_without_customer_minor: 7_000,
      },
      "EUR"
    );
    expect(note).toMatch(/^1 payment with no customer \(.+70.+\) is not counted; 2 customers first seen renewing were paying before the history we hold, and are left out\.$/);
  });
});

describe("cohorts", () => {
  it("asks for the last twelve months from mid-month", () => {
    expect(cohortWindow(new Date("2026-12-15T10:00:00.000Z"), "UTC")).toEqual({
      from: "2026-01-15T00:00:00.000Z",
      to: "2026-12-15T10:00:00.000Z",
      timezone: "UTC",
    });
    // Across a year end.
    expect(cohortWindow(new Date("2026-03-01T00:00:00.000Z"), "UTC").from).toBe(
      "2025-04-15T00:00:00.000Z"
    );
  });

  it("shades a cell against the table's largest, empty cells blank", () => {
    expect(cohortShade(null, 100)).toBe(0);
    expect(cohortShade(-5, 100)).toBe(0);
    expect(cohortShade(50, 100)).toBe(0.5);
    expect(cohortShade(150, 100)).toBe(1);
    expect(cohortShade(10, 0)).toBe(0);
  });
});
