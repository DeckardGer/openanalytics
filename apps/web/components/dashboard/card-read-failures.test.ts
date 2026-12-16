// @vitest-environment happy-dom
import { act, createElement, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ApiResource } from "@/hooks/use-api-resource";
import type { RevenueSummaryResponse } from "@/lib/api";

/**
 * A transient failure never makes a card disappear.
 *
 * The Subscriptions card used to hide itself on a failed read unless it had
 * already been drawn this session, and "Most valuable traffic" folded away on
 * any failure of the overview's revenue summary. A gateway shedding one read
 * under load then looked exactly like a site with no subscriptions, or no
 * provider: the card was simply gone. Now the card keeps its frame and says
 * the read failed, with a way to ask again, and a retryable failure is asked
 * again once by itself before the reader sees anything.
 *
 * "Not available" is not a transient failure: a 403 or a 404 still means
 * there is no card for this reader, and that is kept.
 *
 * `@/lib/api` is mocked whole; each call is a promise the test settles.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Call = {
  kind: string;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};

/** What a rejected read carries here: the presentation `presentError` returns. */
type Failure = { kind: string; retryable: boolean };

const world = vi.hoisted(() => ({
  calls: [] as Call[],
  summary: { status: "loading" } as unknown,
}));

vi.mock("@/lib/api", async () => {
  const { ApiError } = await import("@openanalytics/contracts");
  const call = (kind: string) => () =>
    new Promise((resolve, reject) => {
      world.calls.push({ kind, resolve, reject });
    });
  return {
    ApiError,
    LIVE_API: true,
    isUnauthenticated: () => false,
    resolveSiteSlugCached: async () => ({ site_id: "site-1" }),
    presentError: (error: Failure) => ({
      kind: error.kind,
      title: "Revenue did not load.",
      body: "Try again in a moment.",
      retryable: error.retryable,
    }),
    revenue: {
      subscriptionSummary: call("subscriptionSummary"),
      subscriptionTimeseries: call("subscriptionTimeseries"),
      segments: call("segments"),
    },
  };
});

vi.mock("@/lib/mock", () => ({
  MOCK_REVENUE_SEGMENTS: {},
  MOCK_REVENUE_SEGMENTS_INSUFFICIENT: {},
}));

const INTERVAL = vi.hoisted(() => ({
  range: { from: "2026-11-01T00:00:00.000Z", to: "2026-12-01T00:00:00.000Z", timezone: "UTC" },
  rangePending: false,
}));
vi.mock("@/components/dashboard/interval-context", () => ({
  useAnalyticsInterval: () => INTERVAL,
}));

vi.mock("@/components/dashboard/filter-context", () => ({
  useAnalyticsFilters: () => ({ filtersParam: undefined, active: false }),
  FilteredRangePanel: () => null,
  UnfilteredBadge: () => null,
}));

vi.mock("@/components/dashboard/overview-revenue-summary", () => ({
  useOverviewRevenueSummary: () => ({ resource: world.summary, refreshing: false }),
}));

vi.mock("@/components/charts/area-chart", () => ({ AreaChart: () => null, Area: () => null }));

const NAVIGATION = vi.hoisted(() => ({
  params: { site: "demo" },
  router: { replace: () => {}, push: () => {} },
}));
vi.mock("next/navigation", () => ({
  useParams: () => NAVIGATION.params,
  useRouter: () => NAVIGATION.router,
}));

const { SubscriptionOverview } = await import("./subscription-overview");
const { MostValuableTrafficCard } = await import("./revenue-segments");
const { AUTO_RETRY_DELAY_MS } = await import("@/hooks/use-api-resource");

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  world.calls = [];
  world.summary = { status: "loading" };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function render(component: ComponentType<{ siteId: string }>): Promise<void> {
  await act(async () => {
    root.render(createElement(component, { siteId: "site-1" }));
  });
  await advance(1);
}

const calls = (kind: string) => world.calls.filter((call) => call.kind === kind);
const last = (kind: string) => {
  const all = calls(kind);
  const call = all[all.length - 1];
  if (!call) throw new Error(`no ${kind} call`);
  return call;
};

async function settle(call: Call, value: unknown): Promise<void> {
  await act(async () => {
    call.resolve(value);
  });
  await advance(1);
}

async function fail(call: Call, failure: Failure): Promise<void> {
  await act(async () => {
    call.reject(failure);
  });
  await advance(1);
}

const SHED: Failure = { kind: "unavailable", retryable: true };
const BROKEN: Failure = { kind: "unknown", retryable: false };

const subscriptionSummary = (mrrMinor: number) => ({
  meta: {},
  totals: {
    currency: "EUR",
    mrr_start_minor: mrrMinor,
    mrr_end_minor: mrrMinor,
    active_start: 3,
    active_end: 3,
    trialing_start: 0,
    trialing_end: 0,
    new_subscriptions: 0,
    churned_subscriptions: 0,
    trials_started: 0,
    new_mrr_minor: 0,
    churned_mrr_minor: 0,
    contraction_mrr_minor: 0,
    unconverted_subscriptions: 0,
  },
  purchase_kinds: [],
});

const button = (label: string) =>
  [...container.querySelectorAll("button")].find((element) => element.textContent === label);

describe("the Subscriptions card on a failed read", () => {
  it("keeps its frame and says the read failed, on a site it has not been drawn for yet", async () => {
    await render(SubscriptionOverview);
    await fail(last("subscriptionSummary"), BROKEN);

    expect(container.textContent).toContain("Subscriptions");
    expect(container.textContent).toContain("Revenue did not load.");
  });

  it("asks again once by itself on a retryable failure, and shows the answer", async () => {
    await render(SubscriptionOverview);
    await fail(last("subscriptionSummary"), SHED);
    expect(calls("subscriptionSummary")).toHaveLength(1);

    await advance(AUTO_RETRY_DELAY_MS);
    expect(calls("subscriptionSummary")).toHaveLength(2);
    await settle(last("subscriptionSummary"), subscriptionSummary(98_765));
    await settle(last("subscriptionTimeseries"), { series: [] });

    expect(container.textContent).toContain("987.65");
    expect(container.textContent).not.toContain("Revenue did not load.");
  });

  it("asks only once by itself, then offers Try again", async () => {
    await render(SubscriptionOverview);
    await fail(last("subscriptionSummary"), SHED);
    await advance(AUTO_RETRY_DELAY_MS);
    await fail(last("subscriptionSummary"), SHED);
    await advance(AUTO_RETRY_DELAY_MS * 4);

    expect(calls("subscriptionSummary")).toHaveLength(2);
    expect(container.textContent).toContain("Subscriptions");
    expect(container.textContent).toContain("Revenue did not load.");

    const again = button("Try again");
    expect(again).toBeDefined();
    await act(async () => {
      again?.click();
    });
    await advance(1);
    expect(calls("subscriptionSummary")).toHaveLength(3);
  });

  it("stays out of the way when the read says it is not available here", async () => {
    await render(SubscriptionOverview);
    await fail(last("subscriptionSummary"), { kind: "not_found", retryable: false });
    expect(container.textContent).toBe("");
  });
});

describe("Most valuable traffic on a failed revenue summary", () => {
  const failed = (failure: Failure): ApiResource<RevenueSummaryResponse> => ({
    status: "error",
    error: { ...failure, title: "Revenue did not load.", body: "" } as never,
    retry: () => {},
  });
  const connected: ApiResource<RevenueSummaryResponse> = {
    status: "ready",
    data: { meta: { revenue: { connection_status: "connected" } } } as never,
  };

  async function show(summary: unknown): Promise<void> {
    world.summary = summary;
    await act(async () => {
      root.render(createElement(MostValuableTrafficCard));
    });
    await advance(1);
  }

  it("keeps its frame and says the read failed, rather than folding away", async () => {
    await show(failed(SHED));
    expect(container.textContent).toContain("Most valuable traffic");
    expect(container.textContent).toContain("Revenue did not load.");
    expect(calls("segments")).toHaveLength(0);
  });

  it("keeps the card it already drew when a later summary fails", async () => {
    await show(connected);
    expect(container.textContent).toContain("Most valuable traffic");
    await show(failed(SHED));
    expect(container.textContent).toContain("Most valuable traffic");
  });

  it("still hides for a reader the summary refuses", async () => {
    await show(failed({ kind: "forbidden", retryable: false }));
    expect(container.textContent).toBe("");
  });
});
