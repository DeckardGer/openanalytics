import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import type { RevenueBucket } from "@/lib/chart-revenue"
import { MentionGlyph, NoteGlyph } from "./chart-marker-glyphs"
import { OverviewTooltipContent } from "./overview-chart-tooltip"

const bucket = (overrides: Partial<RevenueBucket> = {}): RevenueBucket => ({
  startMs: Date.parse("2026-07-11T00:00:00.000Z"),
  currency: "EUR",
  netMinor: 0,
  grossMinor: 0,
  recurringGrossMinor: 0,
  refundMinor: 0,
  feeMinor: 0,
  disputeMinor: 0,
  sales: 0,
  unconverted: 0,
  otherCurrencies: false,
  ...overrides,
})

const render = (props: Partial<Parameters<typeof OverviewTooltipContent>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(OverviewTooltipContent, {
      title: "Sat, Jul 11",
      visitors: 3165,
      pageviews: 6406,
      revenue: null,
      mentions: 0,
      ...props,
    })
  )

/** The markup's text, without tags. */
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .trim()

describe("the overview chart's day tooltip", () => {
  it("reads date, then traffic", () => {
    const out = text(render())
    expect(out).toBe("Sat, Jul 11 Visitors 3,165 Pageviews 6,406")
  })

  it("has no revenue section without revenue for the bucket", () => {
    expect(text(render())).not.toContain("Revenue")
  })

  it("shows net first, refunds negative, and leaves out zero lines", () => {
    const out = text(
      render({ revenue: bucket({ netMinor: 3800, refundMinor: 1200, sales: 2 }) })
    )
    expect(out).toContain("Revenue €38.00")
    expect(out).toContain("Refunded −€12.00")
    expect(out).not.toContain("Gross")
  })

  it("splits the day's money the way its bar does: new, recurring, refunded, then fees", () => {
    const html = render({
      revenue: bucket({
        grossMinor: 61_000,
        recurringGrossMinor: 19_000,
        refundMinor: 4_700,
        feeMinor: 1_800,
        netMinor: 54_500,
      }),
    })
    expect(text(html)).toContain(
      "Revenue €545.00 New €420.00 Recurring €190.00 Refunded −€47.00 Fees −€18.00"
    )
    // Each part's row is keyed by a swatch of its part of the bar; fees have
    // no part of the bar and no swatch.
    for (const part of ["new", "recurring", "refund"]) {
      expect(html).toContain(`data-revenue-part="${part}"`)
    }
    expect(html.match(/data-revenue-part=/g)).toHaveLength(3)
  })

  it("has no sales line: the chart marks no sales, its bars are the money", () => {
    // A caller still handing over a sale count draws nothing for it.
    const props = { sales: 3, mentions: 1, revenue: bucket({ netMinor: 3800, grossMinor: 3800, sales: 2 }) }
    const out = text(render(props as Partial<Parameters<typeof OverviewTooltipContent>[0]>))
    expect(out).not.toMatch(/\bsales?\b/i)
    expect(out).toContain("1 mention")
  })

  it("never says revenue isn't filtered: under a filter it is", () => {
    const out = text(
      render({ revenue: bucket({ netMinor: 3800, grossMinor: 3800, sales: 2 }) })
    )
    expect(out).toContain("Revenue €38.00")
    expect(out).toContain("Revenue per visitor")
    expect(out).not.toContain("isn't filtered")
  })

  it("has no revenue per visitor without visitors", () => {
    const out = text(
      render({ visitors: 0, revenue: bucket({ netMinor: 4900, grossMinor: 4900, sales: 1 }) })
    )
    expect(out).toContain("Revenue per visitor —")
  })

  it("keeps unconverted sales visible", () => {
    const out = text(render({ revenue: bucket({ unconverted: 2 }) }))
    expect(out).toContain("2 sales could not be converted")
  })

  it("summarises notes in a line of their own, after mentions", () => {
    const one = text(render({ mentions: 1, notes: 1 }))
    expect(one).toContain("1 note")
    expect(one.indexOf("1 mention")).toBeLessThan(one.indexOf("1 note"))
    expect(text(render({ notes: 2 }))).toContain("2 notes")
    expect(text(render())).not.toContain("note")
    // The flag in its dark variant: light ink, no white halo.
    const html = render({ notes: 1 })
    expect(html).toContain(renderToStaticMarkup(createElement(NoteGlyph, { tone: "dark" })))
    expect(html).not.toContain(renderToStaticMarkup(createElement(NoteGlyph)))
  })

  it("draws the chart's glyphs in their dark-surface variant, filled, not hollow", () => {
    const html = render({ mentions: 1 })
    expect(html).toContain(renderToStaticMarkup(createElement(MentionGlyph, { tone: "dark" })))
    // The light-surface glyph's dark fill disappears on the tooltip and leaves
    // only its white ring.
    expect(html).not.toContain(renderToStaticMarkup(createElement(MentionGlyph)))
    const dark = renderToStaticMarkup(createElement(MentionGlyph, { tone: "dark" }))
    expect(dark).not.toContain("bg-foreground")
    expect(dark).not.toContain("ring-white ")
  })

  it("puts up to three faces before the mention count", () => {
    const author = (handle: string) => ({
      handle,
      name: handle,
      followers: 1,
      url: `https://x.com/${handle}`,
      avatar_url: `/v1/sites/s/mentions/avatars/x/${handle}`,
    })
    const html = render({
      mentions: 5,
      mentionAuthors: ["a", "b", "c", "d"].map(author),
    })
    expect(html.match(/<img /g)?.length).toBe(3)
    expect(html).not.toContain("avatars/x/d")
    expect(html).toContain('width="16"')
    expect(html.indexOf("avatars/x/c")).toBeLessThan(html.indexOf("5 mentions"))
  })

  it("has no faces without authors", () => {
    expect(render({ mentions: 2 })).not.toContain("<img")
  })

  it("adds a Previous line under each series, named by the previous bucket's date", () => {
    const out = text(
      render({ previous: { label: "Sat, Jul 4", visitors: 2980, pageviews: 5102 } })
    )
    expect(out).toBe(
      "Sat, Jul 11 Visitors 3,165 Previous · Sat, Jul 4 2,980 Pageviews 6,406 Previous · Sat, Jul 4 5,102"
    )
  })

  it("has no Previous lines without a comparison", () => {
    expect(text(render({ previous: null }))).not.toContain("Previous")
  })

  it("shows only the charted series when one tile drives the chart", () => {
    const out = text(
      render({
        series: ["pageviews"],
        previous: { label: "Sat, Jul 4", visitors: 2980, pageviews: 5102 },
      })
    )
    expect(out).toBe("Sat, Jul 11 Pageviews 6,406 Previous · Sat, Jul 4 5,102")
  })

  it("drops the traffic section when revenue drives the chart", () => {
    const out = text(
      render({ series: [], revenue: bucket({ netMinor: 3800, grossMinor: 3800, sales: 2 }) })
    )
    expect(out).toMatch(/^Sat, Jul 11 Revenue €38.00/)
    expect(out).not.toContain("Pageviews")
  })

  it("shows one session metric, with its previous value, when that tile drives the chart", () => {
    const out = text(
      render({
        series: [],
        session: {
          label: "Bounce rate",
          color: "var(--chart-5)",
          value: "36%",
          previous: { label: "Sat, Jul 4", value: "41%" },
        },
      })
    )
    expect(out).toBe("Sat, Jul 11 Bounce rate 36% Previous · Sat, Jul 4 41%")
  })
})
