import { describe, expect, it } from "vitest";

import { funnelReadInput, funnelReadKey } from "./funnel-read";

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
    expect(funnelReadKey("site_1", def.id, undefined)).not.toBe(
      funnelReadKey("site_1", def.id, '[{"dimension":"country","operator":"is","values":["DE"]}]')
    );
    expect(funnelReadKey("site_1", def.id, '[{"dimension":"country","operator":"is","values":["DE"]}]')).not.toBe(
      funnelReadKey("site_1", def.id, '[{"dimension":"country","operator":"is","values":["FR"]}]')
    );
  });
});
