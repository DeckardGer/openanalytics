import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import type { SubscriptionTotals } from "@/lib/api"
import { UnconvertedSubscriptionsNote } from "./subscription-overview"

/**
 * MRR is an understatement by a knowable count when a subscription's currency
 * had no usable rate, and the card says so, as the money card does for
 * charges — never a quiet low figure.
 */

const totals = (unconverted: number) =>
  ({ currency: "EUR", unconverted_subscriptions: unconverted }) as unknown as SubscriptionTotals

const render = (unconverted: number) =>
  renderToStaticMarkup(createElement(UnconvertedSubscriptionsNote, { totals: totals(unconverted) }))

describe("the subscriptions card's conversion note", () => {
  it("names how many subscriptions are left out of MRR, and the currency", () => {
    expect(render(3)).toContain("3 subscriptions we could not convert to EUR")
    expect(render(1)).toContain("1 subscription we could not convert to EUR")
  })

  it("says nothing when every subscription converted", () => {
    expect(render(0)).toBe("")
  })
})
