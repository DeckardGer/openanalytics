import { describe, expect, it } from "vitest";

import {
  funnelPeriodPhrase,
  funnelRangeTooLong,
  funnelReadInput,
  funnelReadKey,
} from "./funnel-read";

const week = {
  from: "2026-12-10T00:00:00.000Z",
  to: "2026-12-17T00:00:00.000Z",
  timezone: "UTC",
};

const def = {
  id: "fn_signup",
  steps: ["/", "/pricing", "signup"],
  window_ms: 604_800_000,
  scope: "visitor" as const,
};

describe("a funnel read", () => {
  it("carries the screen's filters", () => {
    const filters = '[{"dimension":"referrer_domain","operator":"is","values":["google.com"]}]';
    expect(funnelReadInput(def, filters)).toEqual({
      steps: ["/", "/pricing", "signup"],
      window_ms: 604_800_000,
      scope: "visitor",
      filters,
    });
  });

  it("sends no filters when the screen has none", () => {
    expect(funnelReadInput(def, undefined)).not.toHaveProperty("filters");
  });

  it("is a different request for a different filter set", () => {
    expect(funnelReadKey("site_1", def.id, week, undefined)).not.toBe(
      funnelReadKey("site_1", def.id, week, '[{"dimension":"country","operator":"is","values":["DE"]}]')
    );
    expect(funnelReadKey("site_1", def.id, week, '[{"dimension":"country","operator":"is","values":["DE"]}]')).not.toBe(
      funnelReadKey("site_1", def.id, week, '[{"dimension":"country","operator":"is","values":["FR"]}]')
    );
  });

  it("is a different request for a different range or timezone", () => {
    const key = funnelReadKey("site_1", def.id, week, undefined);
    expect(
      funnelReadKey("site_1", def.id, { ...week, from: "2026-11-18T00:00:00.000Z" }, undefined)
    ).not.toBe(key);
    expect(
      funnelReadKey("site_1", def.id, { ...week, timezone: "Asia/Tokyo" }, undefined)
    ).not.toBe(key);
  });
});

describe("the funnel read's range cap", () => {
  it("takes 92 days and refuses 93", () => {
    const from = "2026-01-01T00:00:00.000Z";
    const days = (count: number) =>
      new Date(Date.parse(from) + count * 86_400_000).toISOString();
    expect(funnelRangeTooLong({ from, to: days(92) })).toBe(false);
    expect(funnelRangeTooLong({ from, to: days(93) })).toBe(true);
  });

  it("names the period a funnel was read over", () => {
    expect(funnelPeriodPhrase("today")).toBe("today");
    expect(funnelPeriodPhrase("7d")).toBe("in the last 7 days");
    expect(funnelPeriodPhrase("nope")).toBe("in this period");
  });
});
