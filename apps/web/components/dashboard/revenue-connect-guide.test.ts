import { describe, expect, it } from "vitest"

import { revenueConnectGuide } from "./revenue-connect-guide"

describe("revenueConnectGuide", () => {
  it("gives Polar its own scopes, not Stripe's resources", () => {
    const polar = revenueConnectGuide("polar")
    expect(polar?.permissions.map(([scope]) => scope)).toEqual([
      "orders:read",
      "refunds:read",
      "subscriptions:read",
    ])
    expect(polar?.credentialLabel).toBe("Organization Access Token")
    // Stripe's list must not leak into another provider's panel.
    expect(polar?.permissions.map(([scope]) => scope)).not.toContain("Charges")
  })

  it("lists every Polar event the lifecycle needs, for a narrow subscription", () => {
    const events = revenueConnectGuide("polar")?.webhookEvents ?? []
    // Money, with the order's own billing reason.
    for (const event of ["order.paid", "order.updated", "order.refunded", "refund.created"]) {
      expect(events).toContain(event)
    }
    // `updated` fires for every change; the rest are the specific ones.
    for (const event of [
      "subscription.created",
      "subscription.updated",
      "subscription.active",
      "subscription.canceled",
      "subscription.uncanceled",
      "subscription.revoked",
    ]) {
      expect(events).toContain(event)
    }
    expect(new Set(events).size).toBe(events.length)
  })

  it("keeps Stripe's lists as they were", () => {
    const stripe = revenueConnectGuide("stripe")
    expect(stripe?.permissions).toHaveLength(11)
    expect(stripe?.webhookEvents).toContain("invoice_payment.paid")
    expect(stripe?.createCredentialUrl).toBe("https://dashboard.stripe.com/apikeys/create")
  })

  it("has nothing to say about a provider it does not know", () => {
    expect(revenueConnectGuide("paddle")).toBeNull()
  })
})
