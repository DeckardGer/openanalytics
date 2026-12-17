// @vitest-environment happy-dom
import { act, createElement, type FC, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it } from "vitest"

import { HoverList, HoverRow } from "./hover-list"
import { RowBar } from "./row-bar"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/**
 * The breakdown rows' hover: a white glide under the row and a bar that
 * deepens on it. Both used to answer different questions — the glide React
 * state, the bar CSS `:hover` — so crossing the 1px gap between rows, or
 * leaving the list, showed one without the other for a frame. And leaving
 * the list unmounted the glide outright, so it blinked off instead of fading.
 */

// `HoverRow` types `children` as required; createElement passes them after the props.
const Row = HoverRow as FC<{ backdrop?: ReactNode; children?: ReactNode }>

let root: Root | null = null
let host: HTMLElement | null = null

afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  root = null
  host = null
})

function mount() {
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  const row = (label: string) =>
    createElement(
      Row,
      {
        key: label,
        backdrop: createElement(RowBar, { segments: [{ tone: "traffic", fraction: 0.5 }] }),
      },
      createElement("span", null, label)
    )
  act(() => root!.render(createElement(HoverList, null, row("/"), row("/pricing"))))
  const [first, second] = [...host.querySelectorAll("li")]
  return { list: host.querySelector("ul")!, first: first!, second: second! }
}

// The list's one highlight: its first child, under every row.
const glide = (li: Element) => li.parentElement!.querySelector(":scope > [data-hover-glide]")

const enter = (el: Element) =>
  act(() => {
    el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body }))
  })
const leave = (el: Element) =>
  act(() => {
    el.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }))
  })

describe("a hover list's rows", () => {
  it("mark the hovered row in the DOM, the one thing its bar and text react to", () => {
    const { second } = mount()
    enter(second)
    expect(second.getAttribute("data-hovered")).toBe("true")
  })

  it("deepen the bar from that mark, not from CSS :hover", () => {
    const { first } = mount()
    const bar = first.querySelector("[aria-hidden] > span > span")!
    expect(bar.className).toContain("group-data-[hovered]:")
    expect(bar.className).not.toContain("group-hover:")
  })

  it("keep one highlight under every row, and keep it after the pointer leaves, to fade it out", () => {
    // A highlight inside the hovered row was painted over the rows before
    // it while it glided down to it. As the list's first child it is under
    // them all.
    const { list, second } = mount()
    enter(second)
    expect(list.firstElementChild).toBe(glide(second))
    leave(list)
    expect(second.getAttribute("data-hovered")).toBeNull()
    expect(glide(second)).not.toBeNull()
  })
})
