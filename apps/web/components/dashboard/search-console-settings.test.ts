import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import type { SearchConsoleConnection, SearchConsoleConnectionState, SearchConsoleProperties } from "@/lib/api"
import { SearchConsoleSettingsForm } from "./search-console-settings-form"

const connected = (overrides: Partial<SearchConsoleConnection> = {}): SearchConsoleConnection => ({
  status: "active",
  property: "sc-domain:example.com",
  permission_level: "siteOwner",
  connected_at: "2026-12-01T10:00:00.000Z",
  last_attempted_at: "2026-12-15T10:00:00.000Z",
  last_synced_at: "2026-12-15T10:00:00.000Z",
  next_sync_at: "2026-12-15T16:00:00.000Z",
  synced_through: "2026-12-12",
  history_from: "2025-08-15",
  history_complete: true,
  last_error: null,
  authorized_by_you: true,
  ...overrides,
})

const properties: SearchConsoleProperties = {
  properties: [
    { site_url: "https://www.example.com/", kind: "url_prefix", permission_level: "siteFullUser", matches_site: true },
    { site_url: "sc-domain:example.com", kind: "domain", permission_level: "siteOwner", matches_site: true },
  ],
  suggested: "sc-domain:example.com",
  selected: null,
}

const render = (
  state: SearchConsoleConnectionState,
  options: { canManage?: boolean; properties?: SearchConsoleProperties | null; outcome?: "denied" | null } = {}
) =>
  renderToStaticMarkup(
    createElement(SearchConsoleSettingsForm, {
      state,
      canManage: options.canManage ?? true,
      busy: false,
      error: null,
      outcome: options.outcome ?? null,
      properties: options.properties ?? null,
      onConnect: () => {},
      onLoadProperties: () => {},
      onSelectProperty: () => {},
      onDisconnect: () => {},
    })
  )

describe("the settings panel", () => {
  it("offers one button to Google and says what is sent where", () => {
    const html = render({ status: "not_connected" })
    expect(html).toContain("Connect with Google")
    expect(html).toContain("googleapis.com")
    expect(html).toContain("read-only")
  })

  it("tells anyone but the owner that there is nothing for them to do", () => {
    expect(render({ status: "not_connected" }, { canManage: false })).toContain(
      "Only the site’s owner can connect Google Search Console."
    )
    expect(render(connected(), { canManage: false })).not.toContain("Disconnect")
  })

  it("preselects the property that matches the site", () => {
    const html = render(
      connected({ status: "needs_property", property: null, permission_level: null }),
      { properties }
    )
    expect(html).toContain("example.com (Domain)")
    expect(html).toMatch(/<input[^>]*checked=""[^>]*value="sc-domain:example.com"/)
    expect(html).toContain("Use this property")
  })

  it("shows the stored history and the sync status of a connected property", () => {
    const html = render(connected())
    expect(html).toContain("Data from 2025-08-15 to 2026-12-12")
    expect(html).toContain("Change property")
  })

  it("gives another owner's Google account no property picker, only a way to replace or remove it", () => {
    const html = render(connected({ authorized_by_you: false }))
    expect(html).toContain("Connected with another owner’s Google account")
    expect(html).not.toContain("Change property")
    expect(html).toContain("Use my Google account")
    expect(html).toContain("Disconnect")

    // Waiting for a pick that is not theirs to make: no list is asked for or drawn.
    const waiting = render(
      connected({ authorized_by_you: false, status: "needs_property", property: null, permission_level: null }),
      { properties }
    )
    expect(waiting).not.toContain("Use this property")
    expect(waiting).not.toContain("Asking Google")
    expect(waiting).toContain("has not picked a property yet")
    expect(waiting).toContain("Use my Google account")
  })

  it("prompts a reconnect, naming the seven-day Testing expiry when that is what happened", () => {
    const html = render(
      connected({
        status: "needs_reconnect",
        last_error: "unauthorized",
        connected_at: "2026-12-01T10:00:00.000Z",
        last_attempted_at: "2026-12-08T10:30:00.000Z",
      })
    )
    expect(html).toContain("Reconnect with Google")
    expect(html).toContain("seven days")
    expect(html).toContain("Testing")
  })

  it("says what happened on the way back from Google", () => {
    expect(render({ status: "not_connected" }, { outcome: "denied" })).toContain(
      "Google access was not granted"
    )
  })
})
