import { describe, expect, it, vi } from "vitest"

import type { ChartNote, Mention, RevenueConnectionState } from "./api"
import * as chartMarkers from "./chart-markers"
import {
  canReadRevenue,
  loadChartMarkers,
  loadChartNotes,
  parseHiddenLayers,
  sharedRevenueState,
  type ChartMarkerDeps,
} from "./chart-markers"
import { loadChartRevenue } from "./chart-revenue"

const RANGE = {
  from: "2026-06-20T00:00:00.000Z",
  to: "2026-07-20T00:00:00.000Z",
  timezone: "UTC",
}

function deps(mentions: Mention[] | Error = []) {
  const listMentions = vi.fn(async () => {
    if (mentions instanceof Error) throw mentions
    return { items: mentions, next_cursor: null, has_more: false }
  })
  return { listMentions } satisfies ChartMarkerDeps
}

const ACTIVE = { status: "active" } as RevenueConnectionState

describe("what the chart marks", () => {
  it("reads mentions only: no sale markers, so no transactions read", async () => {
    const d = deps([{ id: "m" } as Mention])
    const result = await loadChartMarkers({ siteId: "s", range: RANGE }, d)
    expect(result).toEqual({ mentions: [{ id: "m" }] })
    // Nothing left to tell a sale from anything else.
    expect(Object.keys(chartMarkers)).not.toContain("isSale")
    expect(Object.keys(chartMarkers)).not.toContain("saleTotals")
  })

  it("asks for mentions in the chart range with a limit of 200", async () => {
    const d = deps()
    await loadChartMarkers({ siteId: "s", range: RANGE }, d)
    expect(d.listMentions).toHaveBeenCalledWith(
      "s",
      RANGE,
      expect.objectContaining({ limit: 200 })
    )
  })

  it("turns a failed mentions read into no markers", async () => {
    const result = await loadChartMarkers(
      { siteId: "s", range: RANGE },
      deps(new Error("404"))
    )
    expect(result).toEqual({ mentions: [] })
  })
})

describe("who may read revenue", () => {
  it("only the owner", () => {
    expect(canReadRevenue("owner")).toBe(true)
    expect(canReadRevenue("admin")).toBe(false)
    expect(canReadRevenue("viewer")).toBe(false)
  })
})

describe("one connection read per site", () => {
  it("serves every revenue layer from one revenue.state read", async () => {
    const read = vi.fn(async () => ACTIVE)
    const revenueState = sharedRevenueState(read)
    await Promise.all([
      loadChartRevenue(
        { siteId: "s", role: "owner", range: RANGE, grain: "hour" },
        { revenueState, revenueTimeseries: async () => ({ series: [] }) }
      ),
      loadChartRevenue(
        { siteId: "s", role: "owner", range: RANGE, grain: "day" },
        { revenueState, revenueTimeseries: async () => ({ series: [] }) }
      ),
    ])
    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledWith("s", {})
  })

  it("reads each site on its own", async () => {
    const read = vi.fn(async () => ACTIVE)
    const revenueState = sharedRevenueState(read)
    await revenueState("a", {})
    await revenueState("b", {})
    expect(read).toHaveBeenCalledTimes(2)
  })

  it("does not keep a failed read", async () => {
    const read = vi
      .fn<() => Promise<RevenueConnectionState>>()
      .mockRejectedValueOnce(new Error("503"))
      .mockResolvedValue(ACTIVE)
    const revenueState = sharedRevenueState(read)
    await expect(revenueState("s", {})).rejects.toThrow("503")
    await expect(revenueState("s", {})).resolves.toEqual(ACTIVE)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it("reads again once the answer is a minute old, so a new connection shows up", async () => {
    let now = 0
    const read = vi.fn(async () => ACTIVE)
    const revenueState = sharedRevenueState(read, { ttlMs: 60_000, now: () => now })
    await revenueState("s", {})
    now = 59_999
    await revenueState("s", {})
    expect(read).toHaveBeenCalledTimes(1)
    now = 60_000
    await revenueState("s", {})
    expect(read).toHaveBeenCalledTimes(2)
  })
})

describe("the remembered legend choice", () => {
  it("reads a choice saved while sales were a layer, without them", () => {
    expect(parseHiddenLayers('["sale"]')).toEqual([])
    expect(parseHiddenLayers('["sale","mention","revenue"]')).toEqual(["mention", "revenue"])
  })

  it("remembers notes hidden", () => {
    expect(parseHiddenLayers('["note","revenue"]')).toEqual(["note", "revenue"])
  })

  it("keeps the layers it knows and drops the rest", () => {
    expect(parseHiddenLayers('["revenue","x"]')).toEqual(["revenue"])
  })

  it("treats a broken value as nothing hidden", () => {
    expect(parseHiddenLayers("{not json")).toEqual([])
    expect(parseHiddenLayers('{"sale":true}')).toEqual([])
  })
})

describe("the notes on the chart", () => {
  const note = { id: "n1", at: "2026-07-01T10:00:00.000Z", text: "Launch" } as ChartNote

  it("are read in the chart range, with no role to gate on: every member reads", async () => {
    const listNotes = vi.fn(async () => ({ items: [note] }))
    const notes = await loadChartNotes({ siteId: "s", range: RANGE }, { listNotes })
    expect(listNotes).toHaveBeenCalledWith("s", RANGE, expect.objectContaining({}))
    expect(notes).toEqual([note])
  })

  it("turn a failed read into no notes, never a broken chart", async () => {
    const listNotes = vi.fn(async () => {
      throw new Error("500")
    })
    expect(await loadChartNotes({ siteId: "s", range: RANGE }, { listNotes })).toEqual(
      []
    )
  })
})
