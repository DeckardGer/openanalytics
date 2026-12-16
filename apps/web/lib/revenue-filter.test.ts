import { describe, expect, it } from "vitest"

import type { RevenueFilterMeta } from "./api"
import {
  FILTERED_REVENUE_MAX_SPAN_DAYS,
  revenueFilterTooWide,
  revenueLeftOutNote,
} from "./revenue-filter"

const meta = (over: Partial<RevenueFilterMeta> = {}): RevenueFilterMeta => ({
  basis: "last_touch_visit",
  left_out: 0,
  left_out_unit: "payments",
  adjustments_left_out: 0,
  ...over,
})

describe("what a filtered revenue card says it left out", () => {
  it("says nothing on an unfiltered read", () => {
    expect(revenueLeftOutNote(null)).toBeNull()
    expect(revenueLeftOutNote(undefined)).toBeNull()
  })

  it("says nothing when every payment had a visit to check", () => {
    expect(revenueLeftOutNote(meta())).toBeNull()
  })

  it("counts the payments that are tied to no visit", () => {
    expect(revenueLeftOutNote(meta({ left_out: 3 }))?.text).toBe(
      "3 payments not attributed, left out"
    )
    expect(revenueLeftOutNote(meta({ left_out: 1 }))?.text).toBe(
      "1 payment not attributed, left out"
    )
    expect(revenueLeftOutNote(meta({ left_out: 12_345 }))?.text).toBe(
      "12,345 payments not attributed, left out"
    )
  })

  it("counts customers on the lifetime-value cards", () => {
    expect(
      revenueLeftOutNote(meta({ left_out: 2, left_out_unit: "customers" }))?.text
    ).toBe("2 customers not attributed, left out")
    expect(
      revenueLeftOutNote(meta({ left_out: 1, left_out_unit: "customers" }))?.text
    ).toBe("1 customer not attributed, left out")
  })

  it("mentions refunds and disputes that went with them, and stands alone when only those did", () => {
    expect(revenueLeftOutNote(meta({ left_out: 3, adjustments_left_out: 2 }))?.text).toBe(
      "3 payments not attributed, left out (and 2 refunds or disputes)"
    )
    expect(revenueLeftOutNote(meta({ adjustments_left_out: 1 }))?.text).toBe(
      "1 refund or dispute not attributed, left out"
    )
  })

  it("explains why, in the hover: a filter can only check a payment through a visit", () => {
    const note = revenueLeftOutNote(meta({ left_out: 3 }))
    expect(note?.why).toContain("visit")
    expect(note?.why).toContain("neither")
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
