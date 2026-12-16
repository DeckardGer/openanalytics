// @vitest-environment happy-dom
import { createElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { FunnelDefinition } from "@/lib/api"
import { allByRole, byRole, click, mount, press, unmountAll } from "@/lib/testing/dom"

/*
 * The funnel editor's Window is the house select, inside the editor's own
 * z-[60] modal: it opens over the modal, saves the window picked, and its
 * Escape closes the list and not the editor around it.
 */

const update = vi.fn(async (_siteId: string, _id: string, body: object) => ({ ...def(), ...body }))
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  LIVE_API: true,
  funnels: { create: vi.fn(), update: (...args: [string, string, object]) => update(...args) },
  getAnalyticsPages: async () => ({ items: [] }),
  getAnalyticsCustomEvents: async () => ({ items: [] }),
}))
vi.mock("@nivo/funnel", () => ({ Funnel: () => null }))

const { FunnelEditor } = await import("./funnels-board")

function def(overrides: Partial<FunnelDefinition> = {}): FunnelDefinition {
  return {
    id: "funnel_1",
    name: "Signup",
    steps: ["/", "/pricing"],
    window_ms: 86_400_000,
    scope: "visitor",
    created_by_user_id: null,
    created_at: "2026-07-01T00:00:00.000Z",
    updated_at: "2026-07-01T00:00:00.000Z",
    archived_at: null,
    ...overrides,
  } as FunnelDefinition
}

afterEach(() => {
  unmountAll()
  update.mockClear()
})

const open = async (definition = def()) => {
  const onClose = vi.fn()
  const onSaved = vi.fn()
  mount(createElement(FunnelEditor, { def: definition, siteId: "site_1", onClose, onSaved }))
  await click(byRole("button", "Continue"))
  return { onClose, onSaved }
}

const windowPicker = () => byRole("combobox", "Window")

describe("the funnel editor's window", () => {
  it("is the house select, showing the funnel's window", async () => {
    await open()
    expect(document.querySelector("select")).toBeNull()
    expect(windowPicker().textContent).toContain("24 hours")
  })

  it("saves the window picked from its list", async () => {
    const { onSaved } = await open()
    await click(windowPicker())
    expect(allByRole("option").map((option) => option.textContent?.trim())).toEqual([
      "30 minutes",
      "1 hour",
      "6 hours",
      "24 hours",
      "3 days",
      "7 days",
      "30 days",
    ])
    await click(byRole("option", "7 days"))
    expect(windowPicker().textContent).toContain("7 days")
    await click(byRole("button", "Save changes"))
    expect(update).toHaveBeenCalledWith(
      "site_1",
      "funnel_1",
      expect.objectContaining({ window_ms: 604_800_000 })
    )
    expect(onSaved).toHaveBeenCalled()
  })

  it("keeps a stored window the list does not offer", async () => {
    await open(def({ window_ms: 7_200_000 }))
    expect(windowPicker().textContent).toContain("2 hours")
    await click(byRole("button", "Save changes"))
    expect(update).toHaveBeenCalledWith(
      "site_1",
      "funnel_1",
      expect.objectContaining({ window_ms: 7_200_000 })
    )
  })

  it("closes only its list on Escape, never the editor", async () => {
    const { onClose } = await open()
    await click(windowPicker())
    expect(windowPicker().getAttribute("aria-expanded")).toBe("true")
    await press(byRole("listbox"), { key: "Escape" })
    expect(windowPicker().getAttribute("aria-expanded")).toBe("false")
    expect(onClose).not.toHaveBeenCalled()
  })
})
