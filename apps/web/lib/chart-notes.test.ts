import { describe, expect, it } from "vitest"

import type { ChartNote } from "@/lib/api"
import {
  canWriteNotes,
  createMockNoteStore,
  defaultNoteTime,
  fromZonedInput,
  noteLandingView,
  NOTE_TEXT_MAX,
  presetHolding,
  noteTextLength,
  noteTextProblem,
  toZonedInput,
} from "./chart-notes"

describe("a note's draft text", () => {
  it("is fine from 1 to 280 characters after trimming", () => {
    expect(noteTextProblem("Launched v2")).toBeNull()
    expect(noteTextProblem("x".repeat(NOTE_TEXT_MAX))).toBeNull()
    expect(noteTextProblem("x".repeat(281))).toBe("too_long")
    expect(noteTextProblem("   \n ")).toBe("empty")
  })

  it("counts like the server: trimmed, an emoji is one", () => {
    expect(noteTextLength("  ab  ")).toBe(2)
    expect(noteTextLength("🚀🚀")).toBe(2)
    expect(noteTextProblem("🚀".repeat(280))).toBeNull()
  })

  it("keeps newlines and refuses other control characters", () => {
    expect(noteTextProblem("two\nlines")).toBeNull()
    expect(noteTextProblem("a\tb")).toBe("control_characters")
    expect(noteTextProblem("a\u0007b")).toBe("control_characters")
  })
})

describe("the time field, on the chart's own clock", () => {
  const instant = Date.parse("2026-11-10T12:34:56.000Z")

  it("shows an instant as wall-clock time in the zone, to the minute", () => {
    expect(toZonedInput(instant, "UTC")).toBe("2026-11-10T12:34")
    expect(toZonedInput(instant, "Europe/Istanbul")).toBe("2026-11-10T15:34")
    expect(toZonedInput(instant, "America/Los_Angeles")).toBe("2026-11-10T04:34")
    expect(toZonedInput(instant, "Asia/Kathmandu")).toBe("2026-11-10T18:19")
  })

  it("reads wall-clock time back to the same instant", () => {
    for (const zone of ["UTC", "Europe/Istanbul", "America/Los_Angeles", "Asia/Kathmandu"]) {
      const value = toZonedInput(instant, zone)
      expect(fromZonedInput(value, zone), zone).toBe(Date.parse("2026-11-10T12:34:00.000Z"))
    }
  })

  it("lands on the right side of a clock change", () => {
    // Berlin, 2026-03-29: 02:00 does not exist and 01:59 is still winter time.
    expect(fromZonedInput("2026-03-29T01:59", "Europe/Berlin")).toBe(
      Date.parse("2026-03-29T00:59:00.000Z")
    )
    expect(fromZonedInput("2026-03-29T03:00", "Europe/Berlin")).toBe(
      Date.parse("2026-03-29T01:00:00.000Z")
    )
    // Summer time, either side of the change in the autumn.
    expect(fromZonedInput("2026-07-01T12:00", "Europe/Berlin")).toBe(
      Date.parse("2026-07-01T10:00:00.000Z")
    )
  })

  it("refuses a value that is not a time", () => {
    expect(fromZonedInput("", "UTC")).toBeNull()
    expect(fromZonedInput("tomorrow", "UTC")).toBeNull()
  })

  it("starts a new note at the bucket it came from, or now, on a whole minute", () => {
    expect(defaultNoteTime(instant)).toBe(Date.parse("2026-11-10T12:34:00.000Z"))
    const bucket = Date.parse("2026-11-09T00:00:00.000Z")
    expect(defaultNoteTime(instant, bucket)).toBe(bucket)
  })
})

describe("who writes notes", () => {
  it("is owners and admins; a viewer only reads", () => {
    expect(canWriteNotes("owner")).toBe(true)
    expect(canWriteNotes("admin")).toBe(true)
    expect(canWriteNotes("viewer")).toBe(false)
  })
})

describe("the mock-mode note store", () => {
  const seed: ChartNote = {
    id: "n1",
    at: "2026-07-11T09:00:00.000Z",
    text: "Launch",
    created_by: { name: "Ada Lovelace" },
    created_at: "2026-07-11T09:00:00.000Z",
    updated_at: "2026-07-11T09:00:00.000Z",
  }

  it("stores text the way the server does: line breaks folded, then trimmed", async () => {
    const store = createMockNoteStore([seed], "Grace Hopper")
    const created = await store.create({ at: seed.at, text: "  one\r\ntwo\rthree \r\n" })
    expect(created.text).toBe("one\ntwo\nthree")
    expect(created.created_by).toEqual({ name: "Grace Hopper" })
    const updated = await store.update("n1", { text: "a\r\nb " })
    expect(updated.text).toBe("a\nb")
    expect(updated.at).toBe(seed.at)
  })

  it("lists newest first and forgets a removed note", async () => {
    const store = createMockNoteStore([seed], "Grace Hopper")
    await store.create({ at: "2026-07-12T09:00:00.000Z", text: "Later" })
    expect((await store.list()).items.map((entry) => entry.text)).toEqual(["Later", "Launch"])
    await store.remove("n1")
    expect((await store.list()).items.map((entry) => entry.text)).toEqual(["Later"])
    await expect(store.update("n1", { text: "x" })).rejects.toThrow()
  })
})

describe("where a saved note landed", () => {
  const DAY = 86_400_000
  // The chart draws Dec 10 to the end of Dec 16, UTC.
  const window = {
    startMs: Date.parse("2026-12-10T00:00:00.000Z"),
    endMs: Date.parse("2026-12-17T00:00:00.000Z"),
  }
  const presets = [
    { key: "today", label: "Today", fromMs: Date.parse("2026-12-16T00:00:00.000Z"), toMs: window.endMs },
    { key: "30d", label: "Last 30 days", fromMs: window.endMs - 30 * DAY, toMs: window.endMs },
    { key: "90d", label: "Last 90 days", fromMs: window.endMs - 90 * DAY, toMs: window.endMs },
    { key: "all", label: "All time", fromMs: Number.NEGATIVE_INFINITY, toMs: window.endMs },
  ]
  const view = (
    atIso: string,
    options: { inRange?: boolean; widen?: { key: string; label: string } | null; hidden?: boolean } = {}
  ) =>
    noteLandingView(
      {
        atMs: Date.parse(atIso),
        inRange: options.inRange ?? false,
        rangeKey: "r",
        widen: options.widen ?? null,
      },
      { window, notesHidden: options.hidden ?? false, timeZone: "UTC" }
    )

  it("picks the smallest preset that holds the note's day", () => {
    expect(presetHolding(Date.parse("2026-12-16T09:00:00.000Z"), presets)?.key).toBe("today")
    expect(presetHolding(Date.parse("2026-11-18T09:00:00.000Z"), presets)?.key).toBe("30d")
    expect(presetHolding(Date.parse("2026-10-01T09:00:00.000Z"), presets)?.key).toBe("90d")
    expect(presetHolding(Date.parse("2024-01-01T09:00:00.000Z"), presets)?.key).toBe("all")
    // Every preset ends today: a note for next week fits none of them.
    expect(presetHolding(Date.parse("2026-12-24T09:00:00.000Z"), presets)).toBeNull()
  })

  it("is shown when the chart draws its moment, and says so to a screen reader", () => {
    expect(view("2026-12-12T09:00:00.000Z")).toEqual({
      kind: "shown",
      message: "Note saved for Dec 12",
    })
  })

  it("says a note outside the range was saved, and offers a range that shows it", () => {
    expect(view("2026-11-18T09:00:00.000Z", { widen: { key: "30d", label: "Last 30 days" } })).toEqual({
      kind: "notice",
      message: "Saved for Nov 18, outside this range",
      action: { kind: "range", key: "30d", label: "Show last 30 days" },
    })
  })

  it("says so plainly when no range offered can show it", () => {
    expect(view("2026-12-24T09:00:00.000Z")).toEqual({
      kind: "notice",
      message: "Saved for Dec 24, outside this range",
      action: null,
    })
  })

  it("names the year of a day in another year", () => {
    expect(view("2025-11-18T09:00:00.000Z")).toMatchObject({
      message: "Saved for Nov 18, 2025, outside this range",
    })
  })

  it("names the day in the chart's zone, not UTC's", () => {
    const late = noteLandingView(
      { atMs: Date.parse("2026-11-19T02:00:00.000Z"), inRange: false, rangeKey: "r", widen: null },
      { window, notesHidden: false, timeZone: "America/Los_Angeles" }
    )
    expect(late).toMatchObject({ message: "Saved for Nov 18, outside this range" })
  })

  it("tells apart a note in the range but past the chart's latest data", () => {
    expect(view("2026-12-17T09:30:00.000Z", { inRange: true })).toEqual({
      kind: "notice",
      message: "Saved for Dec 17, 09:30, after the chart's latest data",
      action: null,
    })
  })

  it("offers to show the notes when they are hidden on the chart", () => {
    expect(view("2026-12-12T09:00:00.000Z", { hidden: true })).toEqual({
      kind: "notice",
      message: "Saved for Dec 12. Notes are hidden on this chart",
      action: { kind: "show-notes", label: "Show notes" },
    })
  })

  it("waits while the chart has nothing drawn", () => {
    expect(
      noteLandingView(
        { atMs: 0, inRange: true, rangeKey: "r", widen: null },
        { window: null, notesHidden: false, timeZone: "UTC" }
      )
    ).toEqual({ kind: "waiting" })
  })
})
