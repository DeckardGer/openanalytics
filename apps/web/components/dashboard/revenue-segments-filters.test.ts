// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RevenueSegmentsResponse } from "@/lib/api";

/**
 * "Most valuable traffic" on the Revenue page follows the dashboard's chips,
 * as the page promises and as every other filterable card on it does. It
 * used to read the whole site under any filter, with no badge saying so, and
 * a filter change never re-read it.
 *
 * `@/lib/api` is mocked whole, so this test takes no runtime value from it.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const world = vi.hoisted(() => ({
  filtersParam: undefined as string | undefined,
  calls: [] as { filters?: string }[],
}));

vi.mock("@/lib/api", () => ({
  LIVE_API: true,
  resolveSiteSlugCached: async () => ({ site_id: "site-1" }),
  revenue: {
    segments: async (_site: string, _range: unknown, options: { filters?: string }) => {
      world.calls.push({ ...(options.filters === undefined ? {} : { filters: options.filters }) });
      await Promise.resolve();
      return SEGMENTS;
    },
  },
  isUnauthenticated: () => false,
  presentError: () => ({ kind: "unknown", title: "Error", body: "", retryable: false }),
}));

vi.mock("@/lib/mock", () => ({
  MOCK_REVENUE_SEGMENTS: {},
  MOCK_REVENUE_SEGMENTS_INSUFFICIENT: {},
}));

const NAVIGATION = vi.hoisted(() => ({
  params: { site: "demo" },
  router: { replace: () => {}, push: () => {} },
}));

vi.mock("next/navigation", () => ({
  useParams: () => NAVIGATION.params,
  useRouter: () => NAVIGATION.router,
}));

vi.mock("@/components/dashboard/overview-revenue-summary", () => ({
  useOverviewRevenueSummary: () => ({ resource: { status: "loading" }, refreshing: false }),
}));

const INTERVAL = vi.hoisted(() => ({
  range: {
    from: "2026-06-23T00:00:00.000Z",
    to: "2026-07-23T00:00:00.000Z",
    timezone: "UTC",
  },
  rangePending: false,
}));

vi.mock("@/components/dashboard/interval-context", () => ({
  useAnalyticsInterval: () => INTERVAL,
}));

vi.mock("@/components/dashboard/filter-context", () => ({
  useAnalyticsFilters: () => ({
    filtersParam: world.filtersParam,
    active: world.filtersParam !== undefined,
  }),
  FilteredRangePanel: () => null,
}));

const SEGMENTS = {
  meta: { truncated: false, data_sources: ["live"] },
  status: "ok",
  currency: "USD",
  site: {
    visitors: 2_000,
    buyers: 40,
    orders: 44,
    revenue_minor: 100_000,
    unconverted_orders: 0,
    buyers_last_visit_before_range: 0,
    buyers_last_visit_missing: 0,
    conversion_rate: 0.02,
    value_per_visitor_minor: 50,
  },
  segments: [],
  hidden_segments: 0,
  thresholds: {
    min_buyers: 10,
    min_segment_visitors: 20,
    confidence: { low_visitors: 100, low_buyers: 3, high_visitors: 1_000, high_buyers: 10 },
  },
  prior: { k: 200 },
} as unknown as RevenueSegmentsResponse;

const { RevenueSegments } = await import("./revenue-segments");

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  world.calls = [];
  world.filtersParam = undefined;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render(): Promise<void> {
  await act(async () => {
    root.render(createElement(RevenueSegments, { siteId: "site-1" }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("Most valuable traffic on the Revenue page", () => {
  it("reads the segments of the visits the chips select, and re-reads on a change", async () => {
    world.filtersParam = "country==NL";
    await render();
    expect(world.calls).toEqual([{ filters: "country==NL" }]);

    world.filtersParam = "country==DE";
    await render();
    expect(world.calls.at(-1)).toEqual({ filters: "country==DE" });
  });

  it("gives the selection's raw rates as a baseline for the smoothed rows", async () => {
    await render();
    expect(container.textContent).toContain("40 buyers");
    expect(container.textContent).toContain("2.0%");
    expect(container.textContent).toContain("$0.50");
  });

  it("reads the whole site with no chips", async () => {
    await render();
    expect(world.calls).toEqual([{}]);
  });
});
