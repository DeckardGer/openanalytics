// @vitest-environment happy-dom
import { createElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { AlertRule } from "@/lib/api"
import { allByRole, byRole, click, mount, unmountAll } from "@/lib/testing/dom"

/*
 * An alert rule's two pickers, Sensitivity and the summary's hour, are the
 * house select: named for a screen reader, showing the stored setting, and
 * saving the one picked in the same shape as before (a word and a number).
 */

const { RuleEditor } = await import("./alerts-section")

const rule = (kind: AlertRule["kind"], settings: Record<string, unknown>): AlertRule =>
  ({
    id: `rule_${kind}`,
    kind,
    enabled: true,
    settings,
    channel_ids: null,
  }) as unknown as AlertRule

afterEach(() => unmountAll())

const edit = (subject: AlertRule) => {
  const onSave = vi.fn()
  mount(createElement(RuleEditor, { rule: subject, channels: [], busy: false, onSave }))
  return onSave
}

describe("an alert rule's pickers", () => {
  it("sets a traffic alert's sensitivity", async () => {
    const onSave = edit(rule("traffic_anomaly", { spikes: true, drops: true, sensitivity: "medium" }))
    expect(document.querySelector("select")).toBeNull()
    const picker = byRole("combobox", "Sensitivity")
    expect(picker.textContent).toContain("Medium — 2× or half")
    await click(picker)
    expect(allByRole("option").map((option) => option.textContent?.trim())).toEqual([
      "Low — 3× or a third",
      "Medium — 2× or half",
      "High — 1.5× or 60%",
    ])
    await click(byRole("option", "High — 1.5× or 60%"))
    await click(byRole("button", "Save"))
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ sensitivity: "high" }),
      null
    )
  })

  it("sets the hour a summary goes out, as a number", async () => {
    const onSave = edit(rule("summary", { daily: true, weekly: false, hour: 8 }))
    const picker = byRole("combobox", "At")
    expect(picker.textContent).toContain("08:00")
    await click(picker)
    expect(allByRole("option")).toHaveLength(24)
    await click(byRole("option", "17:00"))
    expect(picker.textContent).toContain("17:00")
    await click(byRole("button", "Save"))
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ hour: 17 }), null)
  })

  it("starts a summary with no hour stored at 08:00, as it always did", () => {
    edit(rule("summary", { daily: true }))
    expect(byRole("combobox", "At").textContent).toContain("08:00")
  })
})
