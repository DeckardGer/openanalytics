// @vitest-environment happy-dom
import { createElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { SiteSummary, Widget } from "@/lib/api"
import { allByRole, byRole, click, mount, unmountAll } from "@/lib/testing/dom"

/*
 * The widget editor's "What it shows" and "Window" are the house select,
 * inside the editor's z-[60] flow modal: each names itself, shows the hint
 * or zone beside it as before, and the pick reaches the create body as the
 * same surface and range keys.
 */

const create = vi.fn(async (_siteId: string, body: object) => ({ id: "w1", ...body }) as unknown as Widget)
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  LIVE_API: true,
  widgets: { create: (...args: [string, object]) => create(...args), update: vi.fn(), remove: vi.fn() },
}))

const { WidgetEditor } = await import("./widgets-section")

afterEach(() => {
  unmountAll()
  create.mockClear()
})

const site = { site_id: "site_1", domain: "example.com" } as unknown as SiteSummary

const open = () =>
  mount(
    createElement(WidgetEditor, {
      def: null,
      site,
      reportingZone: "Europe/Amsterdam",
      onClose: () => {},
      onCommitted: () => {},
    })
  )

const surface = () => byRole("combobox", "What it shows")
const windowPicker = () => byRole("combobox", "Window")

describe("the widget editor's pickers", () => {
  it("are the house select, showing the defaults", () => {
    open()
    expect(document.querySelector("select")).toBeNull()
    expect(surface().textContent).toContain("Overview")
    expect(windowPicker().textContent).toContain("Last 7 days")
    expect(document.body.textContent).toContain("Visitors, views and session stats")
  })

  it("send the surface and window picked", async () => {
    open()
    await click(surface())
    expect(allByRole("option")).toHaveLength(8)
    await click(byRole("option", "Top pages"))
    expect(document.body.textContent).toContain("The most viewed pages.")

    await click(windowPicker())
    await click(byRole("option", "Last 30 days"))
    expect(windowPicker().textContent).toContain("Last 30 days")

    await click(byRole("button", "Create widget"))
    expect(create).toHaveBeenCalledWith(
      "site_1",
      expect.objectContaining({ surface: "pages", range: "30d", limit: 10 })
    )
  })

  it("drops the window for a realtime widget, which takes none", async () => {
    open()
    await click(surface())
    await click(byRole("option", "Realtime"))
    expect(allByRole("combobox", "Window")).toHaveLength(0)
    await click(byRole("button", "Create widget"))
    const body = create.mock.calls[0]?.[1] as Record<string, unknown>
    expect(body.surface).toBe("realtime")
    expect("range" in body).toBe(false)
  })
})
