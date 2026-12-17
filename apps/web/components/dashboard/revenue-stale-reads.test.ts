// @vitest-environment happy-dom
import { act, createElement, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The revenue page's own reads never show one selection's answer under
 * another selection.
 *
 * - The money and subscription cards used to swallow a failed read for a new
 *   range or filter and keep painting the previous selection's figures, which
 *   then read as the answer for the new one. Now the figures go, and the card
 *   says the read failed.
 * - The transaction list cancelled its deferred start on a filter change but
 *   not the requests already in flight: a slow answer for the old filter
 *   replaced the new list, and a "Load more" for the old filter appended its
 *   rows to it.
 *
 * `@/lib/api` is mocked whole; each call is a promise the test settles, so
 * the order answers arrive in is the test's to choose.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Call = {
  kind: string;
  options: { touch?: string; filters?: string; cursor?: string; signal?: AbortSignal } | undefined;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};

const world = vi.hoisted(() => ({
  calls: [] as Call[],
  range: { from: "2026-11-01T00:00:00.000Z", to: "2026-12-01T00:00:00.000Z", timezone: "UTC" },
  filtersParam: undefined as string | undefined,
}));

vi.mock("@/lib/api", async () => {
  const { ApiError } = await import("@openanalytics/contracts");
  const call =
    (kind: string) =>
    (_site: string, _range: unknown, options?: Call["options"]) =>
      new Promise((resolve, reject) => {
        world.calls.push({ kind, options, resolve, reject });
      });
  return {
    ApiError,
    LIVE_API: true,
    isUnauthenticated: () => false,
    // Not retryable, so a failure shows at once: the subscriptions card asks
    // a retryable one again by itself first (card-read-failures.test.ts).
    presentError: () => ({
      kind: "unknown",
      title: "Revenue did not load.",
      body: "Try again in a moment.",
      retryable: false,
    }),
    revenue: {
      attribution: call("attribution"),
      summary: call("summary"),
      timeseries: call("timeseries"),
      subscriptionSummary: call("subscriptionSummary"),
      subscriptionTimeseries: call("subscriptionTimeseries"),
      transactions: call("transactions"),
      journey: call("journey"),
    },
  };
});

vi.mock("@/components/dashboard/interval-context", () => ({
  useAnalyticsInterval: () => ({ range: world.range, rangePending: false }),
}));

vi.mock("@/components/dashboard/filter-context", () => ({
  useAnalyticsFilters: () => ({
    filtersParam: world.filtersParam,
    active: world.filtersParam !== undefined,
  }),
  FilteredRangePanel: () => null,
  UnfilteredBadge: () => null,
}));

// The charts draw SVG off measured layout; nothing here is about them.
vi.mock("@/components/charts/area-chart", () => ({ AreaChart: () => null, Area: () => null }));
vi.mock("@/components/charts/background", () => ({ Background: () => null }));

const NAVIGATION = vi.hoisted(() => ({
  params: { site: "demo" },
  router: { replace: () => {}, push: () => {} },
}));
vi.mock("next/navigation", () => ({
  useParams: () => NAVIGATION.params,
  useRouter: () => NAVIGATION.router,
}));

const { RevenueBySource } = await import("./revenue-by-source");
const { RevenueOverview } = await import("./revenue-overview");
const { SubscriptionOverview } = await import("./subscription-overview");
const { RevenueTransactions } = await import("./revenue-transactions");

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  world.calls = [];
  world.filtersParam = undefined;
  world.range = { from: "2026-11-01T00:00:00.000Z", to: "2026-12-01T00:00:00.000Z", timezone: "UTC" };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
}

async function render(component: ComponentType<{ siteId: string }>): Promise<void> {
  await act(async () => {
    root.render(createElement(component, { siteId: "site-1" }));
  });
  await flush();
}

const pending = (kind: string) => world.calls.filter((call) => call.kind === kind);
const last = (kind: string) => {
  const calls = pending(kind);
  const call = calls[calls.length - 1];
  if (!call) throw new Error(`no ${kind} call`);
  return call;
};

async function settle(call: Call, value: unknown): Promise<void> {
  await act(async () => {
    call.resolve(value);
  });
  await flush();
}

async function fail(call: Call): Promise<void> {
  await act(async () => {
    call.reject(new Error("503"));
  });
  await flush();
}

const totals = (netMinor: number) => ({
  currency: "EUR",
  net_minor: netMinor,
  charge_gross_minor: netMinor,
  charge_count: 1,
  refund_minor: 0,
  refund_count: 0,
  dispute_count: 0,
  dispute_withdrawn_minor: 0,
  dispute_reinstated_minor: 0,
  fee_minor: 0,
  unconverted_count: 0,
});

const summary = (netMinor: number) => ({
  meta: {},
  totals: totals(netMinor),
  comparison: null,
  unconverted: [],
});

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
  },
  purchase_kinds: [],
});

const transaction = (id: string) => ({
  object_id: id,
  object_kind: "charge",
  status: "succeeded",
  livemode: true,
  occurred_at: "2026-11-15T10:00:00.000Z",
  product_name: `product ${id}`,
  confidence: "none",
  gross: { amount_minor: 1000, currency: "EUR" },
  refund: { amount_minor: 0, currency: "EUR" },
  net: { amount_minor: 1000, currency: "EUR" },
  reporting: { amount_minor: 1000, currency: "EUR" },
  visitor: null,
});

const page = (ids: string[], hasMore = false) => ({
  meta: {},
  items: ids.map(transaction),
  next_cursor: hasMore ? `after-${ids[ids.length - 1]}` : null,
  has_more: hasMore,
});

async function changeRange(): Promise<void> {
  world.range = { from: "2026-10-01T00:00:00.000Z", to: "2026-11-01T00:00:00.000Z", timezone: "UTC" };
}

describe("the money card", () => {
  it("shows a reinstated dispute as a credit even when raised outside this range", async () => {
    await render(RevenueOverview);
    await settle(last("summary"), {
      ...summary(12_000),
      totals: { ...totals(12_000), charge_gross_minor: 10_000, dispute_reinstated_minor: 2_000 },
    });
    await settle(last("timeseries"), { series: [] });
    expect(container.textContent).toContain("+€20.00");
  });

  it("splits gross only when all buckets have a known recurring amount", async () => {
    await render(RevenueOverview);
    await settle(last("summary"), summary(12_000));
    const meta = { effective_range: world.range, resolution: "day", timezone: "UTC" };
    const bucket = { ...totals(12_000), bucket: world.range.from, recurring_gross_minor: 3000 };
    await settle(last("timeseries"), { meta, series: [bucket] });
    expect(container.textContent).toContain("€90.00 new");
    expect(container.textContent).toContain("€30.00 recurring");
    await changeRange();
    await render(RevenueOverview);
    await settle(last("summary"), summary(12_000));
    await settle(last("timeseries"), { meta, series: [{ ...bucket, recurring_gross_minor: null }] });
    expect(container.textContent).not.toContain("recurring");
  });

  it("never declares a quiet range while the revenue pipeline is stale", async () => {
    await render(RevenueOverview);
    await settle(last("summary"), {
      ...summary(0),
      totals: { ...totals(0), charge_count: 0 },
      meta: { freshness: { state: "stale", watermark: null } },
    });
    await settle(last("timeseries"), { series: [] });
    expect(container.textContent).toContain("Catching up");
    expect(container.textContent).not.toContain("€0.00");
  });

  it("distinguishes a quiet range from a failed read", async () => {
    await render(RevenueOverview);
    await settle(last("summary"), { ...summary(0), totals: { ...totals(0), charge_count: 0 } });
    await settle(last("timeseries"), { series: [] });
    expect(container.textContent).toContain("No payments or adjustments");
  });

  it("drops the previous range's figures when the new range's read fails", async () => {
    await render(RevenueOverview);
    await settle(last("summary"), summary(123_456));
    await settle(last("timeseries"), { series: [] });
    expect(container.textContent).toContain("1,234.56");

    await changeRange();
    await render(RevenueOverview);
    await fail(last("summary"));
    await settle(last("timeseries"), { series: [] });

    expect(container.textContent).not.toContain("1,234.56");
    expect(container.textContent).toContain("Revenue did not load.");
  });
});

describe("the subscriptions card", () => {
  it("drops the previous range's MRR when the new range's read fails", async () => {
    await render(SubscriptionOverview);
    await settle(last("subscriptionSummary"), subscriptionSummary(98_765));
    await settle(last("subscriptionTimeseries"), { series: [] });
    expect(container.textContent).toContain("987.65");

    await changeRange();
    await render(SubscriptionOverview);
    await fail(last("subscriptionSummary"));
    await settle(last("subscriptionTimeseries"), { series: [] });

    expect(container.textContent).not.toContain("987.65");
    expect(container.textContent).toContain("Revenue did not load.");
  });
});

describe("the transaction list", () => {
  it("keeps the newer filter's list when the older filter's answer arrives last", async () => {
    world.filtersParam = "country==NL";
    await render(RevenueTransactions);
    const older = last("transactions");

    world.filtersParam = "country==DE";
    await render(RevenueTransactions);
    const newer = last("transactions");
    expect(newer).not.toBe(older);

    await settle(newer, page(["ch_de"]));
    await settle(older, page(["ch_nl"]));

    expect(container.textContent).toContain("product ch_de");
    expect(container.textContent).not.toContain("product ch_nl");
  });

  it("never appends an older filter's next page to the newer filter's list", async () => {
    world.filtersParam = "country==NL";
    await render(RevenueTransactions);
    await settle(last("transactions"), page(["ch_nl_1"], true));

    const more = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Load more"
    );
    expect(more).toBeDefined();
    await act(async () => {
      more?.click();
    });
    const olderPage = last("transactions");
    expect(olderPage.options?.cursor).toBe("after-ch_nl_1");

    world.filtersParam = "country==DE";
    await render(RevenueTransactions);
    await settle(last("transactions"), page(["ch_de_1"]));
    await settle(olderPage, page(["ch_nl_2"]));

    expect(container.textContent).toContain("product ch_de_1");
    expect(container.textContent).not.toContain("product ch_nl_2");
    expect(container.textContent).not.toContain("product ch_nl_1");
  });
});

describe("source attribution", () => {
  it("opens on the overview's last touch with the same filters", async () => {
    world.filtersParam = "country==US";
    await render(RevenueBySource);
    expect(last("attribution").options).toMatchObject({ filters: "country==US", touch: "last" });
  });

  it("explains the 400-day limit before making a refused request", async () => {
    world.range = { ...world.range, from: "2024-11-01T00:00:00Z" };
    await render(RevenueBySource);
    expect(pending("attribution")).toHaveLength(0);
    expect(container.textContent).toContain("400 days");
  });
});
