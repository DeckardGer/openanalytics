import { describe, expect, it } from "vitest"

import type { RevenueFilterMeta } from "./api"
import {
  FILTERED_REVENUE_MAX_SPAN_DAYS,
  PAYING_VISITORS_SCOPE,
  revenueFilterTooWide,
  revenueLeftOutNote,
  showsFilterTray,
} from "./revenue-filter"

const meta = (over: Partial<RevenueFilterMeta> = {}): RevenueFilterMeta => ({
  basis: "last_touch_visit",
  left_out: 0,
  left_out_unit: "payments",
  adjustments_left_out: 0,
  outside_reach: 0,
  adjustments_outside_reach: 0,
  ...over,
})

describe("what a filtered revenue card says it could not cover", () => {
  it("says nothing on an unfiltered read", () => {
    expect(revenueLeftOutNote(null)).toBeNull()
    expect(revenueLeftOutNote(undefined)).toBeNull()
  })

  it("says nothing when every payment had a visit to check", () => {
    expect(revenueLeftOutNote(meta())).toBeNull()
  })

  it("counts the payments that are tied to no visit", () => {
    expect(revenueLeftOutNote(meta({ left_out: 3 }))?.text).toBe(
      "Incomplete: 3 payments not attributed, left out"
    )
    expect(revenueLeftOutNote(meta({ left_out: 1 }))?.text).toBe(
      "Incomplete: 1 payment not attributed, left out"
    )
    expect(revenueLeftOutNote(meta({ left_out: 12_345 }))?.text).toBe(
      "Incomplete: 12,345 payments not attributed, left out"
    )
  })

  it("counts customers on the lifetime-value cards", () => {
    expect(
      revenueLeftOutNote(meta({ left_out: 2, left_out_unit: "customers" }))?.text
    ).toBe("Incomplete: 2 customers not attributed, left out")
    expect(
      revenueLeftOutNote(meta({ left_out: 1, left_out_unit: "customers" }))?.text
    ).toBe("Incomplete: 1 customer not attributed, left out")
  })

  it("shows refunds and disputes as their own item, never folded into the payments", () => {
    // They pull the figure the OTHER way, so one number for both would be a
    // number that means nothing.
    expect(revenueLeftOutNote(meta({ left_out: 3, adjustments_left_out: 2 }))?.text).toBe(
      "Incomplete: 3 payments not attributed, left out · 2 refunds or disputes left out"
    )
    expect(revenueLeftOutNote(meta({ adjustments_left_out: 1 }))?.text).toBe(
      "Incomplete: 1 refund or dispute left out"
    )
  })

  it("tells attributed-but-beyond-the-lookup apart from unattributed", () => {
    expect(
      revenueLeftOutNote(meta({ outside_reach: 4, adjustments_outside_reach: 1 }))?.text
    ).toBe(
      "Incomplete: 4 payments beyond the 31-day lookup · 1 refund or dispute beyond the 31-day lookup"
    )
    const all = revenueLeftOutNote(
      meta({ left_out: 3, adjustments_left_out: 1, outside_reach: 1 })
    )
    expect(all?.text).toBe(
      "Incomplete: 3 payments not attributed, left out · 1 refund or dispute left out · 1 payment beyond the 31-day lookup"
    )
    expect(all?.why).toContain("31 days")
  })

  it("never calls the filtered figure a minimum", () => {
    const note = revenueLeftOutNote(meta({ left_out: 3, adjustments_left_out: 2 }))
    expect(note?.why).toContain("visit")
    expect(note?.why).toContain("neither")
    expect(note?.why).toContain("incomplete, not a minimum")
    expect(note?.why).not.toContain("at least")
    expect(note?.text).not.toMatch(/floor|at least/i)
  })
})

describe("the range a filtered revenue card can ask for", () => {
  const days = (n: number) => ({
    from: "2025-01-01T00:00:00.000Z",
    to: new Date(Date.parse("2025-01-01T00:00:00.000Z") + n * 86_400_000).toISOString(),
    timezone: "UTC",
  })

  it("is the filtered reads' 92 days", () => {
    expect(FILTERED_REVENUE_MAX_SPAN_DAYS).toBe(92)
    expect(revenueFilterTooWide(days(92), true)).toBe(false)
    expect(revenueFilterTooWide(days(93), true)).toBe(true)
  })

  it("never limits an unfiltered card", () => {
    expect(revenueFilterTooWide(days(3000), false)).toBe(false)
  })
})

describe("where the filter chips are shown", () => {
  const base = "/dashboard/acme"

  it("is the overview and the Revenue page, the two screens whose reads follow them", () => {
    expect(showsFilterTray(base, base)).toBe(true)
    expect(showsFilterTray(`${base}?filters=x`, base)).toBe(true)
    expect(showsFilterTray(`${base}/revenue`, base)).toBe(true)
  })

  it("is not the screens that never filter", () => {
    for (const segment of ["realtime", "funnels", "settings", "revenue/other"]) {
      expect(showsFilterTray(`${base}/${segment}`, base)).toBe(false)
    }
    expect(showsFilterTray("/dashboard/acme-two", base)).toBe(false)
  })
})

describe("the overview Revenue card's See all", () => {
  it("says it is the whole site and not the view's range or filters", () => {
    expect(PAYING_VISITORS_SCOPE).toMatch(/^Whole site, last 24 hours\./)
    expect(PAYING_VISITORS_SCOPE).toContain("does not follow the range or the filters")
  })
})
