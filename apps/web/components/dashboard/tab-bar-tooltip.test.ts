import { describe, expect, it } from "vitest"

import { CHAT_KEY_HINT, LABEL_EXIT_PX } from "./tab-bar"

/**
 * The bar's hover pill swaps labels by sliding the old one out of a mask
 * the width of the new one. Gone means moved further than either label is
 * wide: short of the old label's width its tail stays in view, and short of
 * the new pill's width it slides into it instead of out. "Add an OpenAI key
 * in Settings" (the AI button's label on an install with no key) is about
 * 196px at the pill's 13px; the exit was 130px, so moving to More left
 * "…n Settings" over "More", and moving back left "More" inside the wide
 * pill.
 */

/** A generous width for a label in the pill: 7px a character at 13px, plus its 12px sides. */
const widthAtMost = (label: string) => label.length * 7 + 24

describe("the tab bar's label pill", () => {
  it("slides the old label further than the widest label it can show", () => {
    for (const label of ["Overview", "Realtime", "Visitors", "Funnels", "Revenue", "Mentions", "Live Globe", "Settings", "AI Chat", "More", CHAT_KEY_HINT]) {
      expect(LABEL_EXIT_PX, label).toBeGreaterThanOrEqual(widthAtMost(label))
    }
  })
})
