import { describe, expect, it } from "vitest";

import { screenTakesFilters } from "./filter-screens";

describe("the screens the session filter describes", () => {
  const base = "/dashboard/example.com";

  it("are the overview and the funnels", () => {
    expect(screenTakesFilters(base, base)).toBe(true);
    expect(screenTakesFilters(`${base}/funnels`, base)).toBe(true);
    expect(screenTakesFilters(`${base}/funnels/`, base)).toBe(true);
  });

  it("are not the screens whose reads cannot take one", () => {
    for (const segment of ["/realtime", "/revenue", "/mentions", "/globe", "/settings"]) {
      expect(screenTakesFilters(`${base}${segment}`, base)).toBe(false);
    }
    // A prefix of the funnels segment is not the funnels screen.
    expect(screenTakesFilters(`${base}/funnelsx`, base)).toBe(false);
    expect(screenTakesFilters("/dashboard/other.org/funnels", base)).toBe(false);
  });
});
