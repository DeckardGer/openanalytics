import { describe, expect, it } from "vitest"

import { fadeGradientStops, resolveFadeSides } from "./fade-edges"

describe("the chart edge fade", () => {
  it("fades a narrow band and never to nothing, so the newest day stays readable", () => {
    const stops = fadeGradientStops(resolveFadeSides(true))
    expect(stops).toEqual([
      { offset: "0%", opacity: 0.25 },
      { offset: "8%", opacity: 1 },
      { offset: "92%", opacity: 1 },
      { offset: "100%", opacity: 0.25 },
    ])
  })

  it("leaves an unfaded side at full strength", () => {
    const stops = fadeGradientStops(resolveFadeSides("left"))
    expect(stops[0]?.opacity).toBe(0.25)
    expect(stops.at(-1)?.opacity).toBe(1)
  })
})
