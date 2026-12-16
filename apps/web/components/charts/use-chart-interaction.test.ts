// @vitest-environment happy-dom
import { scaleLinear, scaleTime } from "@visx/scale"
import { bisector } from "d3-array"
import { act, createElement } from "react"
import { createPortal } from "react-dom"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeAll, describe, expect, it } from "vitest"

import type { TooltipData } from "./chart-context"
import { type ChartSelection, useChartInteraction } from "./use-chart-interaction"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const DAY = 86_400_000
const START = Date.parse("2026-11-20T00:00:00.000Z")
const WIDTH = 450
const data = Array.from({ length: 10 }, (_, index) => ({
  date: new Date(START + index * DAY),
  visitors: 10 + index,
}))
const xAccessor = (point: Record<string, unknown>) => point.date as Date
const xScale = scaleTime({ domain: [data[0]!.date, data[9]!.date], range: [0, WIDTH] })
const yScale = scaleLinear({ domain: [0, 100], range: [200, 0] })
const bisectDate = bisector<Record<string, unknown>, Date>(xAccessor).left

// happy-dom's SVG points cannot `matrixTransform`: without a screen matrix
// visx measures from the element's box, which here is the page's origin (and
// its SVG elements have no `clientLeft`, which visx subtracts).
beforeAll(() => {
  SVGSVGElement.prototype.getScreenCTM = () => null
  for (const edge of ["clientLeft", "clientTop"]) {
    Object.defineProperty(SVGElement.prototype, edge, { configurable: true, get: () => 0 })
  }
})

let root: Root | null = null
let seen: { tooltip: TooltipData | null; selection: ChartSelection | null } = {
  tooltip: null,
  selection: null,
}

/**
 * The plot's interaction `<g>`, as the chart shell draws it, with a child
 * that portals out of it the way a marker's popover does: in the `<g>`'s
 * React tree, in `<body>` in the DOM.
 */
function Plot() {
  const { tooltipData, selection, interactionHandlers } = useChartInteraction({
    xScale,
    yScale,
    yScales: { left: yScale },
    data,
    lines: [{ dataKey: "visitors", stroke: "black", strokeWidth: 2 }],
    margin: { top: 0, right: 0, bottom: 0, left: 0 },
    xAccessor,
    bisectDate,
    canInteract: true,
  })
  seen = { tooltip: tooltipData, selection }
  return createElement(
    "svg",
    { width: WIDTH, height: 200 },
    createElement(
      "g",
      interactionHandlers,
      createElement("rect", { "data-plot": "", width: WIDTH, height: 200 }),
      createPortal(
        createElement("div", { "data-popover": "", style: { width: 288, height: 160 } }, "1 sale"),
        document.body
      )
    )
  )
}

async function render() {
  const host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root!.render(createElement(Plot)))
}

/** A frame for the scheduled tooltip to land. */
const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(null)))

async function pointer(type: string, target: Element, clientX: number) {
  await act(async () => {
    target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX, clientY: 50 }))
    await frame()
  })
}

const plot = () => document.querySelector("[data-plot]")!
const popover = () => document.querySelector("[data-popover]")!

afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ""
})

describe("the chart's pointer, beside a portaled popover", () => {
  it("keeps the hovered day when the pointer moves over a marker's popover", async () => {
    await render()
    const day = 6
    await pointer("mousemove", plot(), xScale(data[day]!.date))
    expect(seen.tooltip?.index).toBe(day)

    // The popover sits in <body>; measured from its own box the pointer is
    // near x=0, which read as the chart's first day.
    await pointer("mousemove", popover(), 12)
    expect(seen.tooltip?.index).toBe(day)
  })

  it("starts no selection from a press inside the popover", async () => {
    await render()
    await pointer("mousedown", popover(), 12)
    await pointer("mousemove", plot(), xScale(data[5]!.date))
    expect(seen.selection).toBeNull()
    expect(seen.tooltip?.index).toBe(5)
  })
})
