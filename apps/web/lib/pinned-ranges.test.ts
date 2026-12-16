import { describe, expect, it } from "vitest";

import {
  arrangeRanges,
  movePin,
  NO_PINS,
  parsePinnedRanges,
  pinnedRangesKey,
  setCollapsed,
  togglePin,
} from "./pinned-ranges";

const RANGES = [
  { key: "today", label: "Today" },
  { key: "yesterday", label: "Yesterday" },
  { key: "24h", label: "Last 24 hours" },
  { key: "7d", label: "Last 7 days" },
  { key: "30d", label: "Last 30 days" },
  { key: "all", label: "All time" },
] as const;
const KEYS = RANGES.map((range) => range.key);

describe("pinned date ranges", () => {
  it("are remembered per user and per site", () => {
    expect(pinnedRangesKey("user_1", "example.com")).not.toBe(
      pinnedRangesKey("user_2", "example.com")
    );
    expect(pinnedRangesKey("user_1", "example.com")).not.toBe(
      pinnedRangesKey("user_1", "other.org")
    );
  });

  it("pins in the order they were pinned, and unpins", () => {
    let prefs = togglePin(NO_PINS, "30d");
    prefs = togglePin(prefs, "today");
    expect(prefs.pinned).toEqual(["30d", "today"]);
    prefs = togglePin(prefs, "30d");
    expect(prefs.pinned).toEqual(["today"]);
  });

  it("moves a pinned range within the pinned order, and nowhere past its ends", () => {
    const prefs = { pinned: ["today", "7d", "all"], collapsed: false };
    expect(movePin(prefs, "all", -1).pinned).toEqual(["today", "all", "7d"]);
    expect(movePin(prefs, "today", 1).pinned).toEqual(["7d", "today", "all"]);
    // Already at an end, or not pinned: the same object, so a store write
    // can be skipped.
    expect(movePin(prefs, "today", -1)).toBe(prefs);
    expect(movePin(prefs, "all", 1)).toBe(prefs);
    expect(movePin(prefs, "30d", 1)).toBe(prefs);
  });

  it("shows pinned ranges first in their order and the rest in the menu's own order", () => {
    const { pinned, rest } = arrangeRanges(RANGES, {
      pinned: ["all", "7d"],
      collapsed: false,
    });
    expect(pinned.map((range) => range.key)).toEqual(["all", "7d"]);
    expect(rest.map((range) => range.key)).toEqual([
      "today",
      "yesterday",
      "24h",
      "30d",
    ]);
  });

  it("drops a pin the screen does not offer", () => {
    // The public board withholds "All time": a pin for it shows nothing
    // rather than a row that cannot be served.
    const offered = RANGES.filter((range) => range.key !== "all");
    const { pinned } = arrangeRanges(offered, {
      pinned: ["all", "7d"],
      collapsed: true,
    });
    expect(pinned.map((range) => range.key)).toEqual(["7d"]);
  });

  it("collapses only while something is pinned", () => {
    expect(setCollapsed(NO_PINS, true).collapsed).toBe(false);
    const pinned = setCollapsed(togglePin(NO_PINS, "7d"), true);
    expect(pinned.collapsed).toBe(true);
    // Unpinning the last one cannot leave an empty collapsed menu behind.
    expect(togglePin(pinned, "7d")).toEqual({ pinned: [], collapsed: false });
  });

  it("reads back what it wrote, and survives a corrupt or foreign entry", () => {
    const prefs = setCollapsed(togglePin(togglePin(NO_PINS, "30d"), "today"), true);
    expect(parsePinnedRanges(JSON.stringify(prefs), KEYS)).toEqual(prefs);
    expect(parsePinnedRanges(null, KEYS)).toEqual(NO_PINS);
    expect(parsePinnedRanges("{not json", KEYS)).toEqual(NO_PINS);
    expect(parsePinnedRanges('"7d"', KEYS)).toEqual(NO_PINS);
    expect(
      parsePinnedRanges(
        JSON.stringify({ pinned: ["7d", "7d", "1y", 3], collapsed: "yes" }),
        KEYS
      )
    ).toEqual({ pinned: ["7d"], collapsed: false });
    expect(
      parsePinnedRanges(JSON.stringify({ pinned: [], collapsed: true }), KEYS)
    ).toEqual(NO_PINS);
  });
});
