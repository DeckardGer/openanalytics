import { describe, expect, it } from "vitest"

import {
  NEW_VS_RETURNING_CAVEAT,
  newVsReturningSpanTooLong,
  VISITOR_TYPE_LABEL,
  visitorTypeDetail,
  visitorTypeNote,
  visitorTypeRows,
  type VisitorTypesResponse,
} from "./new-vs-returning"

/**
 * What the New vs returning card makes of the read: which rows it draws, what
 * a row's tooltip says, and the one line under the rows that explains an
 * `unknown` row instead of leaving it to be read as a bug.
 */

const counts = (visitors: number, sessions = visitors, engaged = 0, pageviews = sessions) => ({
  visitors,
  sessions,
  engaged_sessions: engaged,
  pageviews,
})

function response(
  identity: "cookie" | "cookieless",
  types: { new?: number; returning?: number; unknown?: number }
): Pick<VisitorTypesResponse, "visitor_identity" | "types"> {
  return {
    visitor_identity: identity,
    types: {
      new: counts(types.new ?? 0),
      returning: counts(types.returning ?? 0),
      unknown: counts(types.unknown ?? 0),
    },
  }
}

describe("the rows", () => {
  it("are new, returning and unknown, in that order, each with its visitors", () => {
    expect(visitorTypeRows(response("cookie", { new: 30, returning: 12, unknown: 7 }))).toEqual([
      { type: "new", label: "New", visitors: 30 },
      { type: "returning", label: "Returning", visitors: 12 },
      { type: "unknown", label: "Unknown", visitors: 7 },
    ])
  })

  it("keep new and returning at zero once anyone is recognised, so the pair reads as a pair", () => {
    expect(visitorTypeRows(response("cookie", { new: 5 })).map((row) => row.type)).toEqual([
      "new",
      "returning",
    ])
  })

  it("drop the unknown row when nobody is unknown", () => {
    expect(
      visitorTypeRows(response("cookie", { new: 5, returning: 2 })).some(
        (row) => row.type === "unknown"
      )
    ).toBe(false)
  })

  it("are the unknown row alone on a site where nobody can be recognised", () => {
    expect(visitorTypeRows(response("cookieless", { unknown: 40 }))).toEqual([
      { type: "unknown", label: "Unknown", visitors: 40 },
    ])
  })

  it("are empty for a range with no visits", () => {
    expect(visitorTypeRows(response("cookie", {}))).toEqual([])
  })

  it("name the types as the filter chips do", () => {
    expect(VISITOR_TYPE_LABEL).toEqual({ new: "New", returning: "Returning", unknown: "Unknown" })
  })
})

describe("the note under the rows", () => {
  it("says a cookieless site cannot tell, and that cookie mode is what would", () => {
    expect(visitorTypeNote(response("cookieless", { unknown: 40 }))).toBe("cookieless")
    // Identified users are recognised even there, and the note still holds.
    expect(visitorTypeNote(response("cookieless", { new: 3, unknown: 40 }))).toBe("cookieless")
  })

  it("explains the unknown rest on a cookie site: no cookie, no recognition", () => {
    expect(visitorTypeNote(response("cookie", { new: 30, returning: 12, unknown: 7 }))).toBe(
      "partial"
    )
  })

  it("says nothing when everyone is recognised, or nobody came", () => {
    expect(visitorTypeNote(response("cookie", { new: 30, returning: 12 }))).toBeNull()
    expect(visitorTypeNote(response("cookieless", {}))).toBeNull()
  })
})

describe("a row's tooltip", () => {
  it("gives the visits, how many were engaged and the pages per visit", () => {
    expect(visitorTypeDetail(counts(30, 36, 20, 90))).toBe(
      "36 visits · 56% engaged · 2.5 pages per visit"
    )
  })

  it("is one visit in the singular, and no ratios over nothing", () => {
    expect(visitorTypeDetail(counts(1, 1, 1, 1))).toBe("1 visit · 100% engaged · 1 page per visit")
    expect(visitorTypeDetail(counts(0, 0, 0, 0))).toBe("0 visits")
  })
})

describe("the 92-day cap", () => {
  const range = (from: string, to: string) => ({ from, to })

  it("allows exactly 92 days and holds 93, so a refused read is never sent", () => {
    expect(
      newVsReturningSpanTooLong(range("2026-04-22T00:00:00.000Z", "2026-07-23T00:00:00.000Z"))
    ).toBe(false)
    expect(
      newVsReturningSpanTooLong(range("2026-04-21T00:00:00.000Z", "2026-07-23T00:00:00.000Z"))
    ).toBe(true)
  })

  it("holds a range it cannot read", () => {
    expect(newVsReturningSpanTooLong(range("", "2026-07-23T00:00:00.000Z"))).toBe(true)
  })
})

describe("the definition beside the title", () => {
  // The card counts visitors with a visit starting in the range, a visit with
  // no page view included; the Visitors figure counts visitors who viewed a
  // page. Under "Visitor type is Returning" the two can differ by the few
  // visitors whose visits had no page view, and the card says so.
  it("says it counts visits without a page view, which the Visitors figure does not", () => {
    expect(NEW_VS_RETURNING_CAVEAT).toMatch(/page view/i)
    expect(NEW_VS_RETURNING_CAVEAT).toMatch(/Visitors/)
  })
})
