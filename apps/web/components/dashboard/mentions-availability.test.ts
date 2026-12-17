import { afterEach, describe, expect, it } from "vitest";
import {
  readMentionsAvailable,
  setMentionsAvailable,
  visibleTabs,
} from "@/components/dashboard/mentions-availability-store";

const TABS = [
  { segment: "", label: "Overview" },
  { segment: "/funnels", label: "Funnels" },
  { segment: "/mentions", label: "Mentions" },
  { segment: "/settings", label: "Settings" },
];

afterEach(() => setMentionsAvailable(null));

describe("visibleTabs", () => {
  it("shows Revenue only for an owner, independently of Mentions", () => {
    const tabs = [...TABS, { segment: "/revenue", label: "Revenue" }];
    for (const owner of [false, true]) {
      expect(visibleTabs(tabs, false, owner).some((tab) => tab.label === "Revenue")).toBe(owner);
    }
  });

  it("drops the Mentions tab only when the install says mentions are off", () => {
    expect(visibleTabs(TABS, false).map((t) => t.label)).toEqual([
      "Overview",
      "Funnels",
      "Settings",
    ]);
  });

  it("keeps it while availability is unknown or on, so the bar never jumps", () => {
    expect(visibleTabs(TABS, null)).toBe(TABS);
    expect(visibleTabs(TABS, true)).toBe(TABS);
  });
});

describe("the availability store", () => {
  it("starts unknown and reports what the probe wrote", () => {
    expect(readMentionsAvailable()).toBeNull();
    setMentionsAvailable(false);
    expect(readMentionsAvailable()).toBe(false);
  });
});
