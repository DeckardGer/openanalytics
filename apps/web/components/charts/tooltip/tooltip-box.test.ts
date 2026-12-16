// @vitest-environment happy-dom
import { act, createElement, createRef, type FC, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it } from "vitest"

import { TooltipBox, type TooltipBoxProps } from "./tooltip-box"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/**
 * The chart tooltip sits right of the cursor until it would run off the
 * chart, then left of it. It used to be re-keyed on that switch: the panel
 * was thrown away and drawn again from 85% and transparent, so crossing the
 * middle of the chart made it blink out and back. One panel now slides to
 * its new side.
 */

let root: Root | null = null
let host: HTMLDivElement | null = null

afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  root = null
  host = null
})

// `children` is required by the props type; createElement passes it after.
const Box = TooltipBox as FC<Omit<TooltipBoxProps, "children"> & { children?: ReactNode }>

function render(x: number) {
  const containerRef = createRef<HTMLDivElement>()
  const tree = (at: number) =>
    createElement(
      "div",
      { ref: containerRef },
      createElement(
        Box,
        { x: at, y: 40, visible: true, containerRef, containerWidth: 300, containerHeight: 200 },
        createElement("span", null, "Sat, Nov 28")
      )
    )
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  act(() => root!.render(tree(x)))
  // A second pass: the box portals into the container once it has mounted.
  act(() => root!.render(tree(x)))
  return (at: number) => act(() => root!.render(tree(at)))
}

const panel = () => host!.querySelector("span")!.parentElement!

describe("the chart tooltip switching sides of the cursor", () => {
  it("keeps the same panel rather than drawing a new one", () => {
    const move = render(40)
    const before = panel()
    expect(before.textContent).toBe("Sat, Nov 28")
    // 290 + 180 (default width) + 16 runs past 300: the box flips left.
    move(290)
    expect(panel()).toBe(before)
  })
})
