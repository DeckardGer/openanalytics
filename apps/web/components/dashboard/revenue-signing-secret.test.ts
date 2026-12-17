// @vitest-environment happy-dom
import { createElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { byRole, click, mount, typeInto, unmountAll } from "@/lib/testing/dom"
import type { RevenueConnection } from "@/lib/api"

const rotate = vi.fn(async () => ({}))
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  revenue: { rotate, disconnect: vi.fn(async () => {}) },
}))

const { ConnectedPanel } = await import("./integrations-section")

const connection = {
  provider: "polar",
  status: "active",
  webhook_secret_set: true,
  webhook_url: "https://api.analytics.example/v1/revenue/webhooks/polar/token",
  last_webhook_at: null,
} as unknown as RevenueConnection

afterEach(() => {
  unmountAll()
  rotate.mockClear()
})

describe("a stored webhook signing secret", () => {
  it("can be replaced by an owner without reconnecting", async () => {
    mount(
      createElement(ConnectedPanel, {
        connection,
        providers: [],
        siteId: "site",
        canManage: true,
        onChanged: () => {},
      })
    )
    await click(byRole("button", "Replace signing secret"))
    const field = document.querySelector<HTMLInputElement>('input[type="password"]')
    expect(field).not.toBeNull()
    await typeInto(field!, "whsec_new")
    // The save button also renders hidden copies of its states to hold its width.
    const save = [...field!.closest("label")!.parentElement!.querySelectorAll("button")].find(
      (button) => !button.closest('[aria-hidden="true"]') && button.textContent === "Save"
    )
    await click(save!)
    expect(rotate).toHaveBeenCalledWith("site", { webhook_secret: "whsec_new" })
  })

  it("is not offered to someone who cannot manage the connection", () => {
    mount(
      createElement(ConnectedPanel, {
        connection,
        providers: [],
        siteId: "site",
        canManage: false,
        onChanged: () => {},
      })
    )
    expect(document.body.textContent).not.toContain("Replace signing secret")
  })
})
