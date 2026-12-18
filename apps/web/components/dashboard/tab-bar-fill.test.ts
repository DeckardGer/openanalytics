import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { BAR_GROUND, BAR_LIFT } from "./tab-bar"

/**
 * The bar's round buttons sit edge to edge, and the active one grows a
 * touch, so a lit circle overlaps its neighbour's. A translucent fill
 * (`bg-white/10`) is painted twice where two meet, and the overlap shows as
 * a brighter sliver. The fill is the colour 10% white makes on the bar,
 * solid, so an overlap is the same colour as either circle.
 */
const source = readFileSync(join(__dirname, "tab-bar.tsx"), "utf8")

const hex = (value: string) => value.match(/[0-9a-f]{2}/gi)!.map((pair) => parseInt(pair, 16))

describe("the tab bar's button fills", () => {
  it("is the colour 10% white makes on the bar", () => {
    const lift = hex(BAR_LIFT)
    hex(BAR_GROUND).forEach((channel, index) => {
      expect(Math.abs(lift[index]! - (channel + (255 - channel) * 0.1))).toBeLessThanOrEqual(0.5)
    })
  })

  it("never fills a round bar button with a translucent colour", () => {
    const buttons = [...source.matchAll(/"[^"]*rounded-full p-\[9px\][^"]*"/g)].map(([match]) => match)
    expect(buttons.length).toBeGreaterThanOrEqual(5)
    for (const button of buttons) expect(button).not.toMatch(/bg-white\//)
    const tab = source.slice(source.indexOf('"relative flex items-center rounded-full p-[9px] outline-none"'))
    expect(tab.slice(0, 600)).not.toMatch(/bg-white\//)
  })
})
