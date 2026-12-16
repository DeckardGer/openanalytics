// @vitest-environment happy-dom
import { createElement, useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { allByRole, byRole, click, mount, press, unmountAll } from "@/lib/testing/dom"
import { ADDITIONAL_REPORTING_CURRENCIES, ECB_REFERENCE_CURRENCIES } from "@/lib/currencies"
import { ReportingCurrencySelect } from "./reporting-currency-select"

/*
 * Settings → General's reporting currency is the house select: its two
 * groups keep their headings, a pick hands the bare ISO code to the form, and
 * a viewer gets the field shown but closed.
 */

afterEach(() => unmountAll())

function Harness({ onChange, disabled = false }: { onChange: (code: string) => void; disabled?: boolean }) {
  const [value, setValue] = useState("EUR")
  return createElement(ReportingCurrencySelect, {
    disabled,
    onChange: (code: string) => {
      setValue(code)
      onChange(code)
    },
    value,
  })
}

describe("the reporting currency picker", () => {
  it("is the house select, named and showing the code and its name", () => {
    mount(createElement(Harness, { onChange: () => {} }))
    expect(document.querySelector("select")).toBeNull()
    expect(byRole("combobox", "Reporting currency").textContent).toContain("EUR - Euro")
  })

  it("lists every currency under its two headings", async () => {
    mount(createElement(Harness, { onChange: () => {} }))
    await click(byRole("combobox", "Reporting currency"))
    expect(allByRole("option")).toHaveLength(
      ECB_REFERENCE_CURRENCIES.length + ADDITIONAL_REPORTING_CURRENCIES.length
    )
    const headings = [...document.querySelectorAll('[data-slot="select-group-label"]')].map(
      (label) => label.textContent
    )
    expect(headings).toEqual(["Converted daily", "Settlement only (no conversion)"])
  })

  it("hands the form the code picked", async () => {
    const onChange = vi.fn()
    mount(createElement(Harness, { onChange }))
    await click(byRole("combobox", "Reporting currency"))
    await click(byRole("option", /^USD - /))
    expect(onChange).toHaveBeenCalledWith("USD")
    expect(byRole("combobox", "Reporting currency").textContent).toContain("USD - ")
  })

  it("jumps to a code from the keyboard, as the native list did", async () => {
    const onChange = vi.fn()
    mount(createElement(Harness, { onChange }))
    await click(byRole("combobox", "Reporting currency"))
    await press(byRole("listbox"), { key: "U" })
    await press(byRole("listbox"), { key: "S" })
    const highlighted = document.querySelector('[role="option"][data-highlighted]')
    expect(highlighted?.textContent).toContain("USD - ")
    await press(highlighted as Element, { key: "Enter" })
    expect(onChange).toHaveBeenCalledWith("USD")
  })

  it("does not open for someone who cannot change it", async () => {
    mount(createElement(Harness, { onChange: () => {}, disabled: true }))
    const picker = byRole("combobox", "Reporting currency")
    expect(picker.hasAttribute("disabled") || picker.getAttribute("aria-disabled") === "true").toBe(
      true
    )
    await click(picker)
    expect(allByRole("option")).toHaveLength(0)
  })
})
