// @vitest-environment happy-dom
import { createElement, useState } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"

import { allByRole, byRole, click, mount, typeInto, unmountAll } from "@/lib/testing/dom"

import { EXCLUSION_LIMITS, exclusionCountryOptions, type ExclusionLists } from "@/lib/exclusions"
import { ExclusionsForm, ExclusionsViewerNotice } from "./exclusions-form"

const lists = (overrides: Partial<ExclusionLists> = {}): ExclusionLists => ({
  ip_ranges: ["203.0.113.0/24"],
  paths: ["/admin/*"],
  countries: ["DE"],
  hostnames: ["staging.example.com"],
  ...overrides,
})

const render = (canEdit: boolean, value = lists(), countryActive: boolean | null = true) =>
  renderToStaticMarkup(
    createElement(ExclusionsForm, {
      busy: false,
      canEdit,
      countryActive,
      error: null,
      exclusions: value,
      onChange: () => {},
    })
  )

describe("the exclusions block", () => {
  it("gives an owner or admin an editor for each list", () => {
    const html = render(true)
    for (const kind of ["ip_ranges", "paths", "hostnames", "countries"]) {
      expect(html).toContain(`id="exclusions-${kind}-input"`)
    }
    expect(html).toContain('aria-label="Remove 203.0.113.0/24"')
    expect(html).toContain('aria-label="Remove /admin/*"')
    expect(html).toContain('aria-label="Remove staging.example.com"')
    // A country reads as its name, and the picker will not offer it twice.
    expect(html).toContain('aria-label="Remove Germany"')
    // Countries are picked from the app's own searchable list, not typed.
    expect(html).toMatch(/<button[^>]*id="exclusions-countries-input"/)
    expect(html).toContain("Add a country…")
    expect(html).toContain(
      "Visits from these addresses aren&#x27;t counted. Use it for your office or your own devices."
    )
  })

  it("shows the lists to a reader without any way to change them", () => {
    const html = render(false)
    expect(html).toContain("203.0.113.0/24")
    expect(html).not.toContain("exclusions-ip_ranges-input")
    expect(html).not.toContain("<select")
    expect(html).not.toContain("Remove ")
    expect(html).toContain("Only an owner or admin can change this.")
  })

  it("says when country rules cannot match, and only then", () => {
    expect(render(true, lists(), false)).toContain("These may have no effect")
    expect(render(true, lists(), true)).not.toContain("These may have no effect")
    // Unknown is not "off".
    expect(render(true, lists(), null)).not.toContain("These may have no effect")
    // Nothing to warn about with no country listed.
    expect(render(true, lists({ countries: [] }), false)).not.toContain("These may have no effect")
  })

  it("stops offering a field once a list is full", () => {
    const full = Array.from({ length: 20 }, (_, i) => `h${i}.example.com`)
    const html = render(true, lists({ hostnames: full }))
    expect(html).toMatch(/<input[^>]*disabled=""[^>]*id="exclusions-hostnames-input"[^>]*placeholder="20 of 20"/)
  })

  it("tells a viewer the lists exist and who can see them", () => {
    const html = renderToStaticMarkup(createElement(ExclusionsViewerNotice))
    expect(html).toContain("Only an owner or admin can see and change the lists.")
    expect(html).not.toContain("<input")
  })
})

describe("the country picker", () => {
  afterEach(() => unmountAll())

  function Harness({
    onChange,
    initial = ["DE"],
  }: {
    onChange: (next: ExclusionLists) => void
    initial?: string[]
  }) {
    const [value, setValue] = useState(lists({ countries: initial }))
    return createElement(ExclusionsForm, {
      busy: false,
      canEdit: true,
      countryActive: true,
      error: null,
      exclusions: value,
      onChange: (next: ExclusionLists) => {
        setValue(next)
        onChange(next)
      },
    })
  }

  const picker = () => byRole("combobox", "Countries")
  const search = () => byRole("combobox", "Search countries") as HTMLInputElement

  it("is the app's own list, named by its block, with no native select", () => {
    mount(createElement(Harness, { onChange: () => {} }))
    expect(document.querySelector("select")).toBeNull()
    expect(picker().tagName).toBe("BUTTON")
    expect(picker().textContent).toContain("Add a country…")
  })

  it("finds a country by what is typed and adds it", async () => {
    const onChange = vi.fn()
    mount(createElement(Harness, { onChange }))
    await click(picker())
    await typeInto(search(), "nether")
    // Anywhere in the name, not only its start.
    expect(allByRole("option").map((option) => option.textContent?.trim())).toEqual([
      "Caribbean Netherlands",
      "Netherlands",
    ])
    await click(byRole("option", "Netherlands"))
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ countries: ["DE", "NL"] }))
    // The picker is an "add" button: it does not hold what was added.
    expect(picker().textContent).toContain("Add a country…")
    expect(byRole("button", "Remove Netherlands")).toBeTruthy()
  })

  it("offers a country already on the list, but not to pick again", async () => {
    const onChange = vi.fn()
    mount(createElement(Harness, { onChange }))
    await click(picker())
    await typeInto(search(), "germ")
    const germany = byRole("option", "Germany")
    expect(germany.getAttribute("aria-disabled")).toBe("true")
    await click(germany)
    expect(onChange).not.toHaveBeenCalled()
  })

  it("closes once the list is full, and says so", () => {
    const limit = EXCLUSION_LIMITS.countries
    const codes = exclusionCountryOptions()
      .slice(0, limit)
      .map((option) => option.code)
    mount(createElement(Harness, { onChange: () => {}, initial: codes }))
    expect(picker().textContent).toContain(`${limit} of ${limit}`)
    const closed =
      picker().hasAttribute("disabled") || picker().getAttribute("aria-disabled") === "true"
    expect(closed).toBe(true)
  })
})
