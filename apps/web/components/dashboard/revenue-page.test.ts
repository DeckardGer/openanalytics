// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const world = vi.hoisted(() => ({
  router: { replace: vi.fn() },
  role: "owner",
  state: vi.fn(async () => ({ status: "active" })),
  range: { from: "2026-11-01T00:00:00Z", to: "2026-12-01T00:00:00Z", timezone: "UTC" },
}));
vi.mock("next/navigation", () => ({
  useRouter: () => world.router,
  useParams: () => ({ site: "demo" }),
}));
vi.mock("@/lib/api", () => ({
  LIVE_API: true,
  revenue: { state: world.state },
  resolveSiteSlugCached: async () => ({ site_id: "id" }),
  getRecentVisitors: async () => ({ items: [] }),
  errorCodeOf: () => null,
}));
vi.mock("./site-summary-context", () => ({
  useSiteSummary: () => ({ phase: "settled", site: { site_id: "id", slug: "demo", role: world.role } }),
}));
vi.mock("./filter-context", () => ({ useAnalyticsFilters: () => ({ active: false }) }));
vi.mock("./interval-context", () => ({
  useAnalyticsInterval: () => ({ range: world.range }),
}));
vi.mock("./interval-select", () => ({ IntervalSelect: () => null }));
vi.mock("./overview-revenue-summary", () => ({
  useOverviewRevenueSummary: () => ({ resource: { status: "loading" } }),
}));
vi.mock("./revenue-overview", () => ({ RevenueOverview: () => "Money chart" }));
vi.mock("./subscription-overview", () => ({ SubscriptionOverview: () => "MRR" }));
vi.mock("./revenue-by-source", () => ({ RevenueBySource: () => "Source rows" }));
vi.mock("./revenue-segments", () => ({ RevenueSegments: () => "Segment rows" }));
vi.mock("./lifetime-value", () => ({ LifetimeValue: () => "Cohorts" }));
vi.mock("./revenue-transactions", () => ({ RevenueTransactions: () => "Payment rows" }));

const { default: RevenuePage } = await import("@/app/dashboard/[site]/revenue/page");
const { RevenueCard } = await import("./revenue-card");
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  world.role = "owner";
  world.state.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("links See all to the same site's report", async () => {
  await act(async () => root.render(createElement(RevenueCard)));
  expect(container.querySelector("a")?.getAttribute("href")).toBe("/dashboard/demo/revenue");
});

it("uses the shared interval and only mounts the selected detail report", async () => {
  await act(async () => root.render(createElement(RevenuePage)));
  expect(container.textContent).toContain("Source rows");
  expect(container.textContent).not.toContain("Payment rows");
  for (const [label, content] of [["Segments", "Segment rows"], ["Lifetime value", "Cohorts"], ["Transactions", "Payment rows"]]) {
    const button = [...container.querySelectorAll("button")].find((item) => item.textContent === label);
    await act(async () => button?.click());
    expect(container.textContent).toContain(content);
    expect(container.textContent).toContain("Money chart");
    expect(container.textContent).not.toContain("Source rows");
  }
});

it("offers setup instead of zero totals before a provider is connected", async () => {
  world.state.mockResolvedValueOnce({ status: "not_connected" });
  await act(async () => root.render(createElement(RevenuePage)));
  expect(container.querySelector("a")?.getAttribute("href")).toBe("/dashboard/demo/settings?tab=integrations");
  expect(container.textContent).not.toContain("Money chart");
});

it("never asks for revenue for a non-owner", async () => {
  world.role = "admin";
  await act(async () => root.render(createElement(RevenuePage)));
  expect(container.textContent).toContain("Only an owner");
  expect(world.state).not.toHaveBeenCalled();
});

it("opens recent payers outside the transaction card's clip path", async () => {
  await act(async () => root.render(createElement(RevenuePage)));
  const click = async (label: string) => {
    const button = [...container.querySelectorAll("button")].find((item) => item.textContent === label);
    await act(async () => button?.click());
  };
  await click("Transactions");
  await click("Paying visitors · 24h");
  const dialog = document.body.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain("Whole site, last 24 hours");
  expect(dialog?.closest("section")).toBeNull();
});
