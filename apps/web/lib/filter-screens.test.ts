import { describe, expect, it } from "vitest";

import { screenTakesFilters } from "./filter-screens";

describe("the screens the session filter describes", () => {
  const base = "/dashboard/example.com";

  it("are the overview, the funnels and Revenue", () => {
    expect(screenTakesFilters(base, base)).toBe(true);
    expect(screenTakesFilters(`${base}/funnels`, base)).toBe(true);
    expect(screenTakesFilters(`${base}/funnels/`, base)).toBe(true);
    expect(screenTakesFilters(`${base}/revenue`, base)).toBe(true);
    expect(screenTakesFilters(`${base}/revenue/`, base)).toBe(true);
  });

  it("are not the screens whose reads cannot take one", () => {
    for (const segment of [
      "/realtime",
      "/mentions",
      "/globe",
      "/settings",
      "/visitors",
      "/revenue/other",
    ]) {
      expect(screenTakesFilters(`${base}${segment}`, base)).toBe(false);
    }
    // A prefix of a filtered segment is not that screen.
    expect(screenTakesFilters(`${base}/funnelsx`, base)).toBe(false);
    expect(screenTakesFilters(`${base}/revenuex`, base)).toBe(false);
    expect(screenTakesFilters("/dashboard/other.org/funnels", base)).toBe(false);
    expect(screenTakesFilters("/dashboard/example.com-two", base)).toBe(false);
  });
});
