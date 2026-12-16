// @vitest-environment happy-dom
import { createElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  allByRole,
  byRole,
  click,
  mount,
  optionNames,
  press,
  typeInto,
  unmountAll,
} from "@/lib/testing/dom"

/*
 * The filter builder's two pickers are the app's own: "Filter by" is a
 * searchable list of the nineteen dimensions under their three headings, and
 * "Condition" the house select. Driven by role and name, as a screen reader
 * would, and checked by the clause they add.
 */

const ALL = [
  "referrer_domain",
  "channel",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "visitor_type",
  "country",
  "city",
  "device_type",
  "browser",
  "os",
  "entry_page",
  "exit_page",
  "page",
  "hostname",
  "event",
]
const addClause = vi.fn()
vi.mock("@/components/dashboard/filter-context", () => ({
  useAnalyticsFilters: () => ({
    enabled: true,
    active: false,
    clauses: [],
    dimensions: ALL,
    addClause,
    removeClause: () => {},
    clearFilters: () => {},
  }),
}))

const { FilterButton } = await import("./filter-builder")

beforeEach(async () => {
  addClause.mockClear()
  mount(createElement(FilterButton))
  await click(byRole("button", /^Filter/))
})

afterEach(() => unmountAll())

const dimension = () => byRole("combobox", "Filter by")
const condition = () => byRole("combobox", "Condition")
const search = () => byRole("combobox", "Search filters")

describe("the filter builder's dimension picker", () => {
  it("is the app's own list, named Filter by, showing the dimension picked", () => {
    expect(document.querySelector("select")).toBeNull()
    expect(dimension().tagName).toBe("BUTTON")
    expect(dimension().textContent).toContain("Source")
  })

  it("lists all nineteen dimensions under their three headings", async () => {
    await click(dimension())
    expect(optionNames()).toHaveLength(ALL.length)
    const headings = [...document.querySelectorAll('[data-slot="combobox-group-label"]')].map(
      (label) => label.textContent
    )
    expect(headings).toEqual(["Acquisition", "Visitor", "Behaviour"])
  })

  it("narrows the list to what is typed, keeping the heading over what is left", async () => {
    await click(dimension())
    await typeInto(search() as HTMLInputElement, "utm")
    expect(optionNames()).toEqual([
      "UTM source",
      "UTM medium",
      "UTM campaign",
      "UTM term",
      "UTM content",
    ])
    const headings = [...document.querySelectorAll('[data-slot="combobox-group-label"]')].map(
      (label) => label.textContent
    )
    expect(headings).toEqual(["Acquisition"])

    await typeInto(search() as HTMLInputElement, "exit")
    expect(optionNames()).toEqual(["Exit page"])

    await typeInto(search() as HTMLInputElement, "zzz")
    expect(optionNames()).toEqual([])
    expect(document.body.textContent).toContain("No filter matches")
  })

  it("picks from the keyboard: type, arrow, Enter", async () => {
    await click(dimension())
    await typeInto(search() as HTMLInputElement, "count")
    await press(search(), { key: "ArrowDown" })
    await press(search(), { key: "Enter" })
    expect(dimension().textContent).toContain("Country")
    expect(allByRole("listbox")).toHaveLength(0)
  })

  it("adds the clause the two pickers and the value describe", async () => {
    await click(dimension())
    await click(byRole("option", "UTM campaign"))
    expect(dimension().textContent).toContain("UTM campaign")

    await click(condition())
    await click(byRole("option", "contains"))
    expect(condition().textContent).toContain("contains")

    await typeInto(byRole("textbox", /^Text/) as HTMLInputElement, "spring")
    await click(byRole("button", "Add filter"))
    expect(addClause).toHaveBeenCalledWith({
      dimension: "utm_campaign",
      operator: "contains",
      values: ["spring"],
    })
  })

  it("drops a condition the new dimension does not take", async () => {
    await click(condition())
    await click(byRole("option", "contains"))
    await click(dimension())
    await click(byRole("option", "Channel"))
    expect(condition().textContent).toContain("is")
    expect(condition().textContent).not.toContain("contains")
  })
})
