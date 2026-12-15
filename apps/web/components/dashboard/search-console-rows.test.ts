import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import type { SearchConsoleLandingPagesResponse, SearchConsoleReportResponse } from "@/lib/api"
import {
  SearchConsoleLandingList,
  SearchConsoleReportList,
  searchConsoleTitleFigure,
  searchConsoleVisibility,
} from "./search-console-rows"

const connection = {
  status: "active" as const,
  property: "sc-domain:example.com",
  synced_through: "2026-12-12",
  history_from: "2025-08-15",
  history_complete: true,
  last_error: null,
}

const report = (overrides: Partial<SearchConsoleReportResponse> = {}): SearchConsoleReportResponse => ({
  connection,
  dimension: "query",
  page: null,
  from_day: "2026-12-01",
  to_day: "2026-12-07",
  totals: { clicks: 1200, impressions: 30000, ctr: 0.04, position: 6.2 },
  timeseries: [],
  rows: [
    {
      key: "open analytics",
      clicks: 412,
      impressions: 3900,
      ctr: 0.1056,
      position: 2.14,
      previous: { clicks: 300, impressions: 3500, ctr: 0.0857, position: 2.9 },
    },
  ],
  comparison: {
    from_day: "2026-11-24",
    to_day: "2026-11-30",
    totals: { clicks: 1000, impressions: 28000, ctr: 0.0357, position: 6.8 },
  },
  ...overrides,
})

const landing = (revenue: boolean): SearchConsoleLandingPagesResponse => ({
  connection,
  from_day: "2026-12-01",
  to_day: "2026-12-07",
  currency: "EUR",
  visitors_available: true,
  revenue_available: revenue,
  rows: [
    {
      path: "/pricing",
      top_url: "https://www.example.com/pricing",
      urls: 2,
      clicks: 40,
      impressions: 400,
      ctr: 0.1,
      position: 3.5,
      visitors: 120,
      revenue_minor: revenue ? 4500 : null,
      orders: revenue ? 3 : null,
    },
  ],
})

describe("whether the card is drawn", () => {
  it("is hidden until a read says the site reads a property, and on a deployment without Search Console", () => {
    expect(searchConsoleVisibility({ status: "loading" })).toBe("hidden")
    expect(searchConsoleVisibility({ status: "loading" }, true)).toBe("shown")
    expect(searchConsoleVisibility({ status: "ready", data: { connection: null } })).toBe("hidden")
    expect(searchConsoleVisibility({ status: "ready", data: { connection } })).toBe("shown")
    const error = (kind: "not_found" | "unavailable") => ({
      status: "error" as const,
      error: { kind, title: "", body: "", retryable: false },
      retry: () => {},
    })
    expect(searchConsoleVisibility(error("not_found"))).toBe("hidden")
    expect(searchConsoleVisibility(error("unavailable"))).toBe("shown")
  })
})

describe("the rows", () => {
  it("shows clicks and position, and the change against the comparison beside the title", () => {
    const html = renderToStaticMarkup(createElement(SearchConsoleReportList, { data: report() }))
    expect(html).toContain("open analytics")
    expect(html).toContain(">412<")
    expect(html).toContain("2.1")
    expect(searchConsoleTitleFigure(report())).toBe("1,200 clicks · +20%")
    expect(searchConsoleTitleFigure(report({ comparison: null }))).toBe("1,200 clicks")
  })

  it("says how far the data reaches when the range is empty", () => {
    const html = renderToStaticMarkup(
      createElement(SearchConsoleReportList, { data: report({ rows: [] }) })
    )
    expect(html).toContain("Google’s data runs to 2026-12-12")
  })

  it("puts revenue beside a landing page for the owner, and nothing for anyone else", () => {
    const owner = renderToStaticMarkup(createElement(SearchConsoleLandingList, { data: landing(true) }))
    expect(owner).toContain("/pricing")
    expect(owner).toContain("€45")
    expect(owner).toContain(">120<")
    const viewer = renderToStaticMarkup(createElement(SearchConsoleLandingList, { data: landing(false) }))
    expect(viewer).not.toContain("€45")
    expect(viewer).not.toContain("revenue ")
  })
})
