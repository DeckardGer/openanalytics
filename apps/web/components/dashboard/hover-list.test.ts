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

/**
 * Fakes the layout happy-dom does not do: where an element sits in its
 * offset parent. A See all list's detail rows sit inside the detail row
 * under the row that expanded, so their offsets are counted from there.
 */
function place(el: HTMLElement, offsetParent: HTMLElement, offsetTop: number, offsetHeight = 20) {
  Object.defineProperty(el, "offsetParent", { configurable: true, get: () => offsetParent })
  Object.defineProperty(el, "offsetTop", { configurable: true, get: () => offsetTop })
  Object.defineProperty(el, "offsetHeight", { configurable: true, get: () => offsetHeight })
}

describe("a hover list's nested rows", () => {
  it("glide to a row inside another element of the list, at its place in the list", () => {
    // An expanded row's detail rows are rows of the list they expanded in:
    // the one glide slides down into them, measured from the list's top
    // rather than from the detail block they sit in.
    host = document.createElement("div")
    document.body.append(host)
    root = createRoot(host)
    act(() =>
      root!.render(
        createElement(
          HoverList,
          null,
          createElement(Row, { key: "a" }, createElement("span", null, "example.com")),
          createElement(
            "li",
            { key: "details", "data-details": "" },
            createElement(
              "ul",
              null,
              createElement(Row, { key: "b" }, createElement("span", null, "/pricing"))
            )
          )
        )
      )
    )
    const list = host.querySelector("ul")!
    const details = host.querySelector<HTMLElement>("[data-details]")!
    const nested = details.querySelector<HTMLElement>("li")!
    place(details, list, 40)
    place(nested, details, 8, 24)
    enter(nested)
    expect(nested.getAttribute("data-hovered")).toBe("true")
    const glideEl = list.querySelector<HTMLElement>(":scope > [data-hover-glide]")!
    expect(glideEl.style.transform).toContain("translateY(48px)")
    expect(glideEl.style.height).toBe("24px")
  })
})

describe("a hover list's glide colour", () => {
  it("is white by default, for the grey cards and modals", () => {
    const { list, second } = mount()
    enter(second)
    expect(list.querySelector("[data-hover-glide] > span")!.className).toContain("bg-white/90")
  })

  it("takes the list's own fill on a white page, where white would not show", () => {
    host = document.createElement("div")
    document.body.append(host)
    root = createRoot(host)
    act(() =>
      root!.render(
        createElement(
          HoverList as FC<{ glideClassName?: string; children?: ReactNode }>,
          { glideClassName: "bg-accent/60" },
          createElement(Row, { key: "a" }, createElement("span", null, "Ada"))
        )
      )
    )
    enter(host.querySelector("li")!)
    const fill = host.querySelector("[data-hover-glide] > span")!.className
    expect(fill).toContain("bg-accent/60")
    expect(fill).not.toContain("bg-white/90")
  })
})

describe("a hover list whose rows re-order", () => {
  it("keeps the glide on the hovered row when it moves without the list changing size", async () => {
    // The Realtime board re-orders its visitors as events arrive: the same
    // rows, the same height, and no resize for the observer to see.
    host = document.createElement("div")
    document.body.append(host)
    root = createRoot(host)
    const render = (order: string[]) =>
      act(() =>
        root!.render(
          createElement(
            HoverList,
            null,
            ...order.map((label) =>
              createElement(Row, { key: label }, createElement("span", null, label))
            )
          )
        )
      )
    render(["ada", "bob"])
    const list = host.querySelector("ul")!
    const [ada, bob] = [...list.querySelectorAll<HTMLElement>(":scope > li:not([data-hover-glide])")]
    place(ada!, list, 0)
    place(bob!, list, 20)
    enter(bob!)
    place(bob!, list, 0)
    place(ada!, list, 20)
    render(["bob", "ada"])
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200))
    })
    const glideEl = list.querySelector<HTMLElement>(":scope > [data-hover-glide]")!
    expect(glideEl.style.transform).toMatch(/^(none|translateY\(0px\))$/)
  })
})

describe("a hover list whose rows expand", () => {
  it("moves the glide with its row when the row above collapses as it expands", async () => {
    // A See all list: etsy.com is open, then en.wikipedia.org is opened under
    // it. The one click closes etsy's pages and opens wikipedia's, the list
    // keeps its height, and wikipedia's row moves up out of the glide.
    host = document.createElement("div")
    document.body.append(host)
    root = createRoot(host)
    const render = (open: "etsy" | "wiki") =>
      act(() =>
        root!.render(
          createElement(
            HoverList,
            null,
            createElement(Row, { key: "etsy" }, createElement("span", null, "etsy.com")),
            open === "etsy" ? createElement("li", { key: "etsy-pages" }, "/shop") : null,
            createElement(Row, { key: "wiki" }, createElement("span", null, "en.wikipedia.org")),
            open === "wiki" ? createElement("li", { key: "wiki-pages" }, "/wiki") : null
          )
        )
      )
    render("etsy")
    const list = host.querySelector("ul")!
    const rows = () => [...list.querySelectorAll<HTMLElement>(":scope > li[data-hovered], :scope > li.group")]
    const [etsy, wiki] = rows()
    place(etsy!, list, 0, 32)
    place(wiki!, list, 66, 32)
    enter(wiki!)
    place(wiki!, list, 32, 32)
    render("wiki")
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200))
    })
    const glideEl = list.querySelector<HTMLElement>(":scope > [data-hover-glide]")!
    expect(glideEl.style.transform).toBe("translateY(32px)")
  })
})
