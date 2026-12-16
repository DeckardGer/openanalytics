import { describe, expect, it } from "vitest"

import {
  dateToDay,
  dayLabel,
  dayToDate,
  parseDay,
  parseTime,
  stepTime,
  todayIn,
  weekStartFor,
} from "./date-time-field"

describe("a calendar day as text", () => {
  it("reads a real YYYY-MM-DD day and nothing else", () => {
    expect(parseDay("2026-07-11")).toEqual({ year: 2026, month: 7, day: 11 })
    expect(parseDay("2028-02-29")).toEqual({ year: 2028, month: 2, day: 29 })
    expect(parseDay("2026-02-29")).toBeNull()
    expect(parseDay("2026-13-01")).toBeNull()
    expect(parseDay("2026-7-11")).toBeNull()
    expect(parseDay("")).toBeNull()
  })

  it("goes to the calendar's date and back without moving a day, whatever the clock", () => {
    const date = dayToDate("2026-03-29")
    expect(date).toBeInstanceOf(Date)
    expect(dateToDay(date as Date)).toBe("2026-03-29")
    expect(dayToDate("not a day")).toBeUndefined()
  })

  it("names a day the way the dashboard writes dates", () => {
    expect(dayLabel("2026-07-11")).toBe("Sat, Jul 11, 2026")
    expect(dayLabel("2026-07-11", "long")).toBe("Saturday, July 11, 2026")
  })

  it("knows which day it is in a zone, not on the machine's clock", () => {
    // 22:30 UTC on the 10th is already the 11th in Istanbul (UTC+3).
    const ms = Date.parse("2026-07-10T22:30:00.000Z")
    expect(todayIn(ms, "Europe/Istanbul")).toBe("2026-07-11")
    expect(todayIn(ms, "UTC")).toBe("2026-07-10")
    expect(todayIn(ms, "America/New_York")).toBe("2026-07-10")
  })
})

describe("the week's first day", () => {
  it("follows the locale the way the browser's own picker does", () => {
    expect(weekStartFor("en-US")).toBe(0)
    expect(weekStartFor("nl-NL")).toBe(1)
    expect(weekStartFor("en-GB")).toBe(1)
    expect(weekStartFor("de")).toBe(1)
  })

  it("falls back to Monday for a locale it cannot read", () => {
    expect(weekStartFor("not a locale!")).toBe(1)
    expect(weekStartFor(undefined)).toBeTypeOf("number")
  })
})

describe("a time of day as text", () => {
  it("reads the ways a person types a time, on a 24-hour clock", () => {
    expect(parseTime("09:05")).toBe("09:05")
    expect(parseTime("9:05")).toBe("09:05")
    expect(parseTime("905")).toBe("09:05")
    expect(parseTime("1430")).toBe("14:30")
    expect(parseTime("14")).toBe("14:00")
    expect(parseTime("7")).toBe("07:00")
    expect(parseTime(" 23:59 ")).toBe("23:59")
    expect(parseTime("14.30")).toBe("14:30")
  })

  it("takes a 12-hour time too", () => {
    expect(parseTime("2:30 pm")).toBe("14:30")
    expect(parseTime("2pm")).toBe("14:00")
    expect(parseTime("12:15 am")).toBe("00:15")
    expect(parseTime("12 PM")).toBe("12:00")
  })

  it("refuses what is not a time", () => {
    expect(parseTime("")).toBeNull()
    expect(parseTime("24:00")).toBeNull()
    expect(parseTime("12:60")).toBeNull()
    expect(parseTime("13 pm")).toBeNull()
    expect(parseTime("noon")).toBeNull()
    expect(parseTime("1:2:3")).toBeNull()
  })

  it("steps the hour or the minute and wraps around the day", () => {
    expect(stepTime("09:05", "hour", 1)).toBe("10:05")
    expect(stepTime("23:05", "hour", 1)).toBe("00:05")
    expect(stepTime("00:00", "minute", -1)).toBe("00:59")
    expect(stepTime("09:59", "minute", 1)).toBe("09:00")
    // Something half-typed steps from what it can read, or from midnight.
    expect(stepTime("9", "hour", 1)).toBe("10:00")
    expect(stepTime("", "minute", 1)).toBe("00:01")
  })
})
