import { describe, expect, it } from "vitest"

import { barLayerOpacity, barStackHeight, revenueBarShape } from "./chart-revenue"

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
/** The leftmost and rightmost x a path reaches. */
function xExtent(d: string): { left: number; right: number } {
  const xs: number[] = []
  for (const command of commands(d)) {
    const numbers = command.slice(1).trim().split(/[\s,]+/).map(Number)
    if (command[0] === "M" || command[0] === "L") xs.push(numbers[0]!)
    if (command[0] === "H") xs.push(numbers[0]!)
    if (command[0] === "A") xs.push(numbers[5]!)
  }
  return { left: Math.min(...xs), right: Math.max(...xs) }
}

const BAR = { x: 10, width: 14, baseline: 200 }

describe("a revenue bar in three parts", () => {
  it("is one bar: new at the bottom, recurring on it, the refund on top", () => {
    const shape = revenueBarShape({ ...BAR, newHeight: 60, recurringHeight: 30, refundHeight: 20 })
    const parts = [shape.new, shape.recurring, shape.refund]
    expect(parts.every((part) => part !== null)).toBe(true)
    const [fresh, recurring, refund] = parts.map((part) => yExtent(part!))
    // Each part starts where the one under it ends: no gap, no overlap.
    expect(fresh).toEqual({ top: 140, bottom: BAR.baseline })
    expect(recurring).toEqual({ top: 110, bottom: 140 })
    expect(refund!.bottom).toBe(110)
    expect(refund!.top).toBeCloseTo(90, 0)
    // The same width all the way up: one continuous shape.
    for (const part of parts) expect(xExtent(part!)).toEqual({ left: 10, right: 24 })
    // Only the bar's outer top corners are round: both joints are square.
    expect(arcs(shape.new!)).toHaveLength(0)
    expect(arcs(shape.recurring!)).toHaveLength(0)
    expect(arcs(shape.refund!)).toHaveLength(2)
    // The refund's dashed outline is open at its joint: no line across the bar.
    expect(shape.refund).not.toMatch(/Z/i)
  })

  it("rounds the recurring part's top when nothing was refunded", () => {
    const shape = revenueBarShape({ ...BAR, newHeight: 60, recurringHeight: 30, refundHeight: 0 })
    expect(shape.refund).toBeNull()
    expect(arcs(shape.new!)).toHaveLength(0)
    expect(arcs(shape.recurring!)).toHaveLength(2)
    expect(yExtent(shape.recurring!)).toEqual({ top: 110, bottom: 140 })
  })

  it("draws a renewals-only day as one recurring bar from the baseline", () => {
    const shape = revenueBarShape({ ...BAR, newHeight: 0, recurringHeight: 50, refundHeight: 0 })
    expect(shape.new).toBeNull()
    expect(shape.refund).toBeNull()
    expect(yExtent(shape.recurring!)).toEqual({ top: 150, bottom: BAR.baseline })
    expect(arcs(shape.recurring!)).toHaveLength(2)
  })

  it("draws a day of new revenue alone exactly as before: one solid bar, its top round", () => {
    const shape = revenueBarShape({ ...BAR, newHeight: 80, recurringHeight: 0, refundHeight: 0 })
    expect(shape.recurring).toBeNull()
    expect(shape.refund).toBeNull()
    expect(yExtent(shape.new!)).toEqual({ top: 120, bottom: BAR.baseline })
    expect(arcs(shape.new!)).toHaveLength(2)
  })

  it("draws a day refunded in full as one dashed bar from the baseline", () => {
    const shape = revenueBarShape({ ...BAR, newHeight: 0, recurringHeight: 0, refundHeight: 50 })
    expect(shape.new).toBeNull()
    expect(shape.recurring).toBeNull()
    expect(yExtent(shape.refund!)).toEqual({ top: expect.closeTo(150, 0), bottom: BAR.baseline })
    expect(arcs(shape.refund!)).toHaveLength(2)
  })

  it("keeps a tiny part visible, and the parts above it still stacked on it", () => {
    const shape = revenueBarShape({ ...BAR, newHeight: 80, recurringHeight: 0.2, refundHeight: 0.1 })
    const recurring = yExtent(shape.recurring!)
    const refund = yExtent(shape.refund!)
    expect(recurring.bottom - recurring.top).toBeGreaterThanOrEqual(2)
    // A refund keeps room for its dashed top.
    expect(refund.bottom - refund.top).toBeGreaterThanOrEqual(3)
    expect(recurring.bottom).toBe(yExtent(shape.new!).top)
    expect(refund.bottom).toBe(recurring.top)
    // A sliver of new revenue under a tall recurring part shows too.
    const sliver = revenueBarShape({ ...BAR, newHeight: 0.3, recurringHeight: 80, refundHeight: 0 })
    const fresh = yExtent(sliver.new!)
    expect(fresh.bottom - fresh.top).toBeGreaterThanOrEqual(2)
    expect(yExtent(sliver.recurring!).bottom).toBe(fresh.top)
  })

  it("draws nothing for a day with nothing", () => {
    expect(revenueBarShape({ ...BAR, newHeight: 0, recurringHeight: 0, refundHeight: 0 })).toEqual({
      new: null,
      recurring: null,
      refund: null,
    })
  })
})

describe("a revenue bar under the hover", () => {
  const DIM = 0.28

  it("shows its edge-faded copy at rest", () => {
    expect(barLayerOpacity("faded", null, DIM)).toBe(1)
    expect(barLayerOpacity("lit", null, DIM)).toBe(0)
  })

  it("lifts the hovered day out of the edge fade at full strength", () => {
    expect(barLayerOpacity("lit", 0, DIM)).toBe(1)
    expect(barLayerOpacity("faded", 0, DIM)).toBe(0)
  })

  it("lifts the days either side too, halfway between full and the dim", () => {
    expect(barLayerOpacity("lit", 1, DIM)).toBeCloseTo(0.64)
    expect(barLayerOpacity("faded", 1, DIM)).toBe(0)
  })

  it("dims every other day the way the lines dim", () => {
    expect(barLayerOpacity("faded", 2, DIM)).toBe(DIM)
    expect(barLayerOpacity("lit", 5, DIM)).toBe(0)
  })
})

describe("a revenue bar's stacked height", () => {
  it("is its parts' heights, each at least its minimum, so the rounding covers them all", () => {
    expect(barStackHeight({ newHeight: 40, recurringHeight: 0.5, refundHeight: 0 })).toBe(42)
    expect(barStackHeight({ newHeight: 0, recurringHeight: 0, refundHeight: 1 })).toBe(3)
    expect(barStackHeight({ newHeight: 0, recurringHeight: 0, refundHeight: 0 })).toBe(0)
  })
})
