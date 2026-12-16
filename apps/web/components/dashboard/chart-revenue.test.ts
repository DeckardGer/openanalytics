import { describe, expect, it } from "vitest"

import { revenueBarShape } from "./chart-revenue"

/** The path's points, in order: every coordinate pair after a command letter. */
const commands = (d: string) => d.match(/[MVHAL][^MVHAL]*/g) ?? []
const arcs = (d: string) => commands(d).filter((command) => command.startsWith("A"))
/** The lowest and highest y a path reaches (y grows downward). */
function yExtent(d: string): { top: number; bottom: number } {
  const ys: number[] = []
  for (const command of commands(d)) {
    const numbers = command.slice(1).trim().split(/[\s,]+/).map(Number)
    if (command[0] === "M" || command[0] === "L") ys.push(numbers[1]!)
    if (command[0] === "V") ys.push(numbers[0]!)
    if (command[0] === "A") ys.push(numbers[6]!)
  }
  return { top: Math.min(...ys), bottom: Math.max(...ys) }
}

const BAR = { x: 10, width: 14, baseline: 200 }

describe("a revenue bar with refunds", () => {
  it("is one bar: the kept revenue solid at the bottom, the refund straight on top of it", () => {
    const shape = revenueBarShape({ ...BAR, netTop: 120, refundTop: 80 })
    expect(shape.net).not.toBeNull()
    expect(shape.refund).not.toBeNull()
    const net = yExtent(shape.net!)
    const refund = yExtent(shape.refund!)
    // The kept part stands on the baseline and the refund starts where it
    // ends: no gap, no overlap.
    expect(net.bottom).toBe(BAR.baseline)
    expect(net.top).toBe(120)
    expect(refund.bottom).toBe(120)
    expect(refund.top).toBeCloseTo(80, 0)
    // Only the bar's outer top corners are round: the joint is square.
    expect(arcs(shape.net!)).toHaveLength(0)
    expect(arcs(shape.refund!)).toHaveLength(2)
    // The refund's outline is open at the joint: its stroke draws the sides
    // and the top, never a line across the bar between the two parts.
    expect(shape.refund).not.toMatch(/Z/i)
  })

  it("rounds the kept revenue's top when nothing was refunded", () => {
    const shape = revenueBarShape({ ...BAR, netTop: 120, refundTop: 120 })
    expect(shape.refund).toBeNull()
    expect(arcs(shape.net!)).toHaveLength(2)
    expect(yExtent(shape.net!)).toEqual({ top: 120, bottom: 200 })
  })

  it("draws a day refunded in full as one dashed bar from the baseline", () => {
    const shape = revenueBarShape({ ...BAR, netTop: 200, refundTop: 150 })
    expect(shape.net).toBeNull()
    expect(yExtent(shape.refund!)).toEqual({ top: expect.closeTo(150, 0), bottom: 200 })
    expect(arcs(shape.refund!)).toHaveLength(2)
  })

  it("keeps a tiny refund visible above the kept revenue", () => {
    const shape = revenueBarShape({ ...BAR, netTop: 120, refundTop: 119.8 })
    const refund = yExtent(shape.refund!)
    expect(refund.bottom - refund.top).toBeGreaterThanOrEqual(3)
    // Its corners fit inside its own height, so they never bite the solid part.
    expect(yExtent(shape.net!).top).toBe(refund.bottom)
  })
})
