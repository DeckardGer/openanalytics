import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { RowBar } from "./row-bar"

const render = (segments: Parameters<typeof RowBar>[0]["segments"]) =>
  renderToStaticMarkup(createElement(RowBar, { segments }))

describe("the bar behind a breakdown row", () => {
  it("draws nothing for a row with no width", () => {
    expect(render([])).toBe("")
    expect(render([{ tone: "traffic", fraction: 0 }])).toBe("")
  })

  it("is as wide as its share, in the calm accent tint", () => {
    const html = render([{ tone: "traffic", fraction: 0.5 }])
    expect(html).toContain("width:50%")
    expect(html).toContain("bg-primary/30")
  })

  it("is a thin line under the row, not a fill behind it", () => {
    // A fill sat under the row's text and over the white hover glide: two
    // backgrounds on one row, and the glide sliding under every bar it
    // crossed. A line under the row leaves the glide the row's only fill.
    const html = render([{ tone: "traffic", fraction: 0.5 }])
    expect(html).toContain("h-[3px]")
    expect(html).toContain("bottom-[3px]")
    expect(html).not.toContain("inset-y-px")
  })

  it("deepens with the hover list's row, and only with it", () => {
    // Every bar is in a hover list now, the Custom events See all's too: a
    // bar that also deepened on CSS :hover could disagree with the glide.
    const html = render([{ tone: "traffic", fraction: 0.5 }])
    expect(html).toContain("group-data-[hovered]:bg-primary/70")
    expect(html).not.toContain("group-hover")
  })

  it("draws the revenue segment in the success green, in the order given", () => {
    const html = render([
      { tone: "revenue", fraction: 0.25 },
      { tone: "traffic", fraction: 0.5 },
    ])
    expect(html).toContain("width:75%")
    expect(html.indexOf("bg-success/40")).toBeLessThan(html.indexOf("bg-primary/30"))
  })
})
