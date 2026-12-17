// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What a transaction row says it is.
 *
 * - A trial's start is the zero-value order a provider writes when a trial
 *   begins (`purchase_kind: "trial"`). It is not money and not a sale, and it
 *   used to read "$0.00 Charge · paid". It reads "Trial started".
 * - A refund carries no product of its own, and its row used to fall back to
 *   the provider's object id, a raw UUID. It names what was refunded when the
 *   refunded charge is in the list, and says "Refund" when it is not; never
 *   the id.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const world = vi.hoisted(() => ({ page: null as unknown }));

vi.mock("@/lib/api", async () => {
  const { ApiError } = await import("@openanalytics/contracts");
  return {
    ApiError,
    LIVE_API: true,
    isUnauthenticated: () => false,
    presentError: () => ({ kind: "unknown", title: "x", body: "y", retryable: false }),
    revenue: {
      transactions: async () => world.page,
      journey: () => new Promise(() => {}),
    },
  };
});

vi.mock("@/components/dashboard/interval-context", () => ({
  useAnalyticsInterval: () => ({
    range: { from: "2026-11-01T00:00:00.000Z", to: "2026-12-01T00:00:00.000Z", timezone: "UTC" },
    rangePending: false,
  }),
}));

vi.mock("@/components/dashboard/filter-context", () => ({
  useAnalyticsFilters: () => ({ filtersParam: undefined, active: false }),
  FilteredRangePanel: () => null,
  UnfilteredBadge: () => null,
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ site: "demo" }),
  useRouter: () => ({ replace: () => {}, push: () => {} }),
}));

const { RevenueTransactions } = await import("./revenue-transactions");

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const money = (minor: number) => ({ amount_minor: minor, currency: "EUR" });

type Row = Record<string, unknown>;

const charge = (id: string, overrides: Row = {}): Row => ({
  object_id: id,
  provider: "polar",
  object_kind: "charge",
  occurred_at: "2026-11-15T10:00:00.000Z",
  status: "paid",
  livemode: true,
  gross: money(8_900),
  refund: money(0),
  fee: money(0),
  net: money(8_900),
  reporting: money(8_900),
  conversion: null,
  parent_object_id: null,
  order_id: null,
  product_name: "Nordic Wool Throw",
  matched_via: "none",
  confidence: "none",
  purchase_kind: "one_off",
  visitor: null,
  ...overrides,
});

const refund = (id: string, parent: string): Row =>
  charge(id, {
    object_kind: "refund",
    status: "succeeded",
    gross: money(0),
    refund: money(8_900),
    parent_object_id: parent,
    product_name: null,
    purchase_kind: null,
  });

async function show(items: Row[]): Promise<HTMLLIElement[]> {
  world.page = { meta: {}, items, next_cursor: null, has_more: false };
  await act(async () => {
    root.render(createElement(RevenueTransactions, { siteId: "site-1" }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  return [...container.querySelectorAll("li")];
}

describe("a trial's start in the transaction list", () => {
  it("reads as a trial started, not as a paid charge of nothing", async () => {
    const [row] = await show([
      charge("order-trial", {
        purchase_kind: "trial",
        gross: money(0),
        net: money(0),
        reporting: money(0),
        product_name: "Pro plan",
      }),
    ]);
    expect(row?.textContent).toContain("Trial started");
    expect(row?.textContent).toContain("Pro plan");
    expect(row?.textContent).not.toContain("0.00");
    expect(row?.textContent).not.toContain("Charge");
    expect(row?.textContent?.toLowerCase()).not.toContain("paid");
  });

  it("distinguishes a renewal from a new purchase", async () => {
    const [row] = await show([charge("renewal", { purchase_kind: "renewal" })]);
    expect(row?.textContent).toContain("Renewal");
  });

  it("leaves a paid charge as it was", async () => {
    const [row] = await show([charge("order-1")]);
    expect(row?.textContent).toContain("89.00");
    expect(row?.textContent).toContain("Charge");
  });
});

describe("a refund's label", () => {
  const uuid = "856ed534-1f0c-4c7e-9a1e-3a8d1c1a2b3c";

  it("names what was refunded when the refunded charge is in the list", async () => {
    const rows = await show([refund(uuid, "order-1"), charge("order-1")]);
    expect(rows[0]?.textContent).toContain("Refund of Nordic Wool Throw");
    expect(rows[0]?.textContent).not.toContain(uuid);
  });

  it("says Refund, never the provider's id, when the charge is not in the list", async () => {
    const [row] = await show([refund(uuid, "order-elsewhere")]);
    expect(row?.textContent).toContain("Refund");
    expect(row?.textContent).not.toContain(uuid);
  });
});
