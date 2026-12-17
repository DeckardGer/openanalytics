// @vitest-environment happy-dom
import { act, createElement, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * The funnels screen reads the date range the person picked, the way the
 * overview does: the same provider in the site layout, so a pick survives
 * moving between the two screens, a timezone change re-cuts it, a reload
 * keeps it, and clearing the filters keeps it too.
 *
 * The real site layout renders here, with its lifecycle gate, tab bar and
 * mentions probe stood in for. A route change in the app router swaps the
 * layout's `children` under a layout that stays mounted, which is what
 * `navigate` does. `@/lib/api` is mocked whole.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Range = { from: string; to: string; timezone: string };
type Call = { siteId: string; range: Range; input: { filters?: string } };

const world = vi.hoisted(() => {
  const site = {
    site_id: "site_1",
    domain: "example.com",
    reporting_timezone: "UTC",
    role: "owner",
  };
  return {
    calls: [] as { siteId: string; range: unknown; input: unknown }[],
    pathname: "/dashboard/example.com",
    params: { site: "example.com" },
    respond: null as null | (() => Promise<unknown>),
    refusal: { kind: "unknown", title: "Error", body: "", retryable: false },
    settled: { phase: "settled", site, reload: () => {} } as unknown,
    loading: { phase: "loading", site: null, reload: () => {} } as unknown,
    summary: null as unknown,
  };
});

vi.mock("@/lib/api", () => ({
  LIVE_API: true,
  API_BASE_URL: "",
  getAnalyticsFunnel: (siteId: string, range: unknown, input: unknown) => {
    world.calls.push({ siteId, range, input });
    return world.respond
      ? world.respond()
      : Promise.resolve({
          steps: [
            { key: "/", count: 10 },
            { key: "/pricing", count: 4 },
          ],
        });
  },
  presentError: () => world.refusal,
  resolveSiteSlugCached: async () => ({ site_id: "site_1" }),
  sites: {
    get: async () => ({
      created_at: "2026-01-01T12:00:00Z",
      first_event_at: null,
      imported_from: "2025-07-01",
    }),
  },
  funnels: { list: async () => ({ items: [] }) },
  getAnalyticsPages: async () => ({ items: [] }),
  getAnalyticsCustomEvents: async () => ({ items: [] }),
  lastDaysUtc: () => ({ from: "", to: "", timezone: "UTC" }),
}));
vi.mock("@/lib/mock", () => ({
  MOCK_CUSTOM_EVENTS: { items: [] },
  MOCK_PAGES: { items: [] },
  mockSiteBySlug: () => null,
}));
vi.mock("@nivo/funnel", () => ({ Funnel: () => null }));
vi.mock("next/navigation", () => ({
  useParams: () => world.params,
  usePathname: () => world.pathname,
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "user_1" } } }),
}));
vi.mock("@/components/dashboard/tab-bar", () => ({ TabBar: () => null }));
vi.mock("@/components/dashboard/mentions-availability", () => ({
  MentionsAvailabilityProbe: () => null,
}));
vi.mock("@/components/dashboard/awaiting-events", () => ({
  FirstEventGate: () => null,
}));
vi.mock("@/components/dashboard/filter-builder", () => ({
  FilterButton: () => null,
}));
vi.mock("@/components/dashboard/site-lifecycle-gate", async () => {
  const { createElement: h } = await import("react");
  const { SiteSummaryProvider } = await import("./site-summary-context");
  return {
    SiteLifecycleGate: ({ children }: { children: ReactNode }) =>
      h(SiteSummaryProvider, { value: world.summary as never, children }),
  };
});

const { default: SiteLayout } = await import("@/app/dashboard/[site]/layout");
const { default: FunnelsPage } = await import("@/app/dashboard/[site]/funnels/page");
const { FunnelDetailModal } = await import("./funnels-board");
const { rangeForInterval, useAnalyticsInterval } = await import("./interval-context");
const { useAnalyticsFilters } = await import("./filter-context");

const handle: {
  interval: ReturnType<typeof useAnalyticsInterval> | null;
  filters: ReturnType<typeof useAnalyticsFilters> | null;
} = { interval: null, filters: null };

// Hands the screen's two contexts to the test after each commit.
function Probe() {
  const interval = useAnalyticsInterval();
  const filters = useAnalyticsFilters();
  useEffect(() => {
    handle.interval = interval;
    handle.filters = filters;
  });
  return null;
}

const DEF = {
  id: "fn_signup",
  site_id: "site_1",
  name: "Signup",
  steps: ["/", "/pricing"],
  window_ms: 604_800_000,
  scope: "visitor" as const,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  archived_at: null,
};

const overview = () => createElement(Probe);
const funnels = () =>
  createElement(
    "div",
    null,
    createElement(Probe),
    createElement(FunnelDetailModal, {
      def: DEF as never,
      siteId: "site_1",
      onClose: () => {},
    })
  );

let container: HTMLDivElement;
let root: Root;

function boot() {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
}

async function navigate(path: string, screen: () => ReactNode) {
  world.pathname = path;
  await act(async () => {
    root.render(createElement(SiteLayout, null, screen()));
  });
}

async function flush() {
  await act(async () => {});
}

const lastCall = () => world.calls.at(-1) as Call | undefined;
const span = (range: Range) =>
  (Date.parse(range.to) - Date.parse(range.from)) / 86_400_000;
const expectRange = (range: Range | undefined, key: string, zone: string) => {
  const expected = rangeForInterval(key as never, zone);
  expect(range).toEqual(expected);
};
const text = () => container.textContent ?? "";
const button = (label: string) =>
  [...container.querySelectorAll("button")].find(
    (entry) => entry.textContent?.trim() === label
  );

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/dashboard/example.com");
  world.calls.length = 0;
  world.respond = null;
  world.refusal = { kind: "unknown", title: "Error", body: "", retryable: false };
  world.summary = world.settled;
  handle.interval = null;
  handle.filters = null;
  boot();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("a funnel's date range", () => {
  it("includes earlier published history in All time on the viewing calendar", async () => {
    await navigate("/dashboard/example.com", overview);
    act(() => {
      handle.interval!.setTimezone("America/Los_Angeles");
      handle.interval!.setInterval("all");
    });
    await flush();
    expect(handle.interval!.range.from).toBe("2025-07-01T07:00:00.000Z");
  });

  it("is the range picked on the overview, after moving to the funnels", async () => {
    await navigate("/dashboard/example.com", overview);
    act(() => handle.interval!.setInterval("7d"));
    await navigate("/dashboard/example.com/funnels", funnels);
    await flush();

    expectRange(lastCall()?.range, "7d", "UTC");
    expect(text()).toContain("Last 7 days");
    expect(text()).not.toContain("Last 30 days");
  });

  it("offers the range picker on the funnels screen, showing the picked range", async () => {
    await navigate("/dashboard/example.com", overview);
    act(() => handle.interval!.setInterval("7d"));
    await navigate("/dashboard/example.com/funnels", () =>
      createElement(FunnelsPage)
    );
    const picker = container.querySelector('button[aria-haspopup="menu"]');
    expect(picker?.textContent).toContain("Last 7 days");
  });

  it("is re-cut when the timezone changes", async () => {
    await navigate("/dashboard/example.com", overview);
    act(() => handle.interval!.setInterval("7d"));
    await navigate("/dashboard/example.com/funnels", funnels);
    await flush();
    const before = world.calls.length;

    act(() => handle.interval!.setTimezone("Asia/Tokyo"));
    await flush();

    expect(world.calls.length).toBe(before + 1);
    expectRange(lastCall()?.range, "7d", "Asia/Tokyo");
  });

  it("survives a reload", async () => {
    await navigate("/dashboard/example.com/funnels", funnels);
    act(() => handle.interval!.setInterval("7d"));
    await flush();

    act(() => root.unmount());
    container.remove();
    world.calls.length = 0;
    boot();
    await navigate("/dashboard/example.com/funnels", funnels);
    await flush();

    expectRange(lastCall()?.range, "7d", "UTC");
  });

  it("is kept when the filters are cleared, which is a new read", async () => {
    window.history.replaceState(
      null,
      "",
      `/dashboard/example.com/funnels?filters=${encodeURIComponent(
        '[{"dimension":"country","operator":"is","values":["DE"]}]'
      )}`
    );
    await navigate("/dashboard/example.com/funnels", funnels);
    act(() => handle.interval!.setInterval("7d"));
    await flush();
    expect(lastCall()?.input.filters).toBeDefined();
    expectRange(lastCall()?.range, "7d", "UTC");

    act(() => handle.filters!.clearFilters());
    await flush();

    expect(lastCall()?.input).not.toHaveProperty("filters");
    expectRange(lastCall()?.range, "7d", "UTC");
  });

  it("waits for the site's own clock before reading", async () => {
    world.summary = world.loading;
    await navigate("/dashboard/example.com/funnels", funnels);
    await flush();
    expect(world.calls).toHaveLength(0);

    world.summary = world.settled;
    await navigate("/dashboard/example.com/funnels", funnels);
    await flush();
    expect(world.calls).toHaveLength(1);
  });

  it("is never sent past the 92-day cap, and offers the last 90 days instead", async () => {
    await navigate("/dashboard/example.com", overview);
    act(() => handle.interval!.setInterval("6mo"));
    await navigate("/dashboard/example.com/funnels", funnels);
    await flush();

    expect(world.calls.filter((call) => span(call.range as Range) > 92)).toHaveLength(0);
    const narrow = button("Show the last 90 days");
    expect(narrow).toBeDefined();

    await act(async () => narrow!.click());
    await flush();
    expectRange(lastCall()?.range, "90d", "UTC");
  });

  it("offers the last 90 days for a filtered funnel past the cap too", async () => {
    window.history.replaceState(
      null,
      "",
      `/dashboard/example.com/funnels?filters=${encodeURIComponent(
        '[{"dimension":"country","operator":"is","values":["DE"]}]'
      )}`
    );
    await navigate("/dashboard/example.com/funnels", funnels);
    act(() => handle.interval!.setInterval("12mo"));
    await flush();

    expect(world.calls.filter((call) => span(call.range as Range) > 92)).toHaveLength(0);
    expect(button("Show the last 90 days")).toBeDefined();
    // The cap is the funnel read's, filtered or not: clearing the chips
    // would be refused the same way, so it is not offered as a way out.
    expect(button("Clear filters")).toBeUndefined();
  });

  it("offers the last 90 days when the server refuses the range", async () => {
    world.respond = () => Promise.reject(new Error("refused"));
    world.refusal = {
      kind: "filtered_range",
      title: "Too long for a filtered view",
      body: "",
      retryable: false,
    };
    await navigate("/dashboard/example.com/funnels", funnels);
    act(() => handle.interval!.setInterval("30d"));
    await flush();

    expect(button("Show the last 90 days")).toBeDefined();
  });

  it("names the period in its empty state", async () => {
    world.respond = () =>
      Promise.resolve({ steps: [{ key: "/", count: 0 }, { key: "/pricing", count: 0 }] });
    await navigate("/dashboard/example.com/funnels", funnels);
    act(() => handle.interval!.setInterval("yesterday"));
    await flush();

    expect(text()).toContain("Nothing entered this funnel yesterday");
  });
});
