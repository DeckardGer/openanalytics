// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Visitors list's "Load more" belongs to the selection it was pressed
 * for. Its rows were already tagged with that selection; its in-flight flag
 * and its failure were not, so a Load more still pending for 30 days left the
 * 7-day list's button disabled and saying "Loading…", and its late failure
 * replaced the 7-day list's own error.
 *
 * `@/lib/api` is mocked whole; each search is a promise the test settles.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Search = {
  body: { days?: number; cursor?: string };
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};

const world = vi.hoisted(() => ({ searches: [] as Search[] }));

vi.mock("@/lib/api", () => ({
  LIVE_API: true,
  isUnauthenticated: () => false,
  presentError: (raised: unknown) => ({
    kind: "unavailable",
    title: raised instanceof Error ? raised.message : "Error",
    body: "",
    retryable: true,
  }),
  resolveSiteSlugCached: async () => ({ site_id: "site-1" }),
  sites: { get: async () => ({ site_id: "site-1", role: "admin" }) },
  searchVisitors: (_site: string, body: Search["body"]) =>
    new Promise((resolve, reject) => {
      world.searches.push({ body, resolve, reject });
    }),
}));

vi.mock("@/lib/mock", () => ({ mockSiteBySlug: () => ({ site_id: "site-1", role: "admin" }) }));

const NAVIGATION = vi.hoisted(() => ({
  params: { site: "demo" },
  router: { replace: () => {}, push: () => {} },
}));
vi.mock("next/navigation", () => ({
  useParams: () => NAVIGATION.params,
  useRouter: () => NAVIGATION.router,
}));

vi.mock("@/components/dashboard/filter-context", () => ({
  useAnalyticsFilters: () => ({ active: false, clauses: [], filtersParam: undefined }),
}));

const { VisitorsBoard } = await import("./visitors-board");

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  world.searches = [];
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

const button = (label: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);

const latest = () => {
  const search = world.searches[world.searches.length - 1];
  if (!search) throw new Error("no search");
  return search;
};

async function click(label: string): Promise<void> {
  const target = button(label);
  if (!target) throw new Error(`no ${label} button`);
  await act(async () => {
    target.click();
  });
  await flush();
}

async function answer(search: Search, cursor: string | null): Promise<void> {
  await act(async () => {
    search.resolve({ meta: {}, items: [], next_cursor: cursor });
  });
  await flush();
}

async function fail(search: Search, message: string): Promise<void> {
  await act(async () => {
    search.reject(new Error(message));
  });
  await flush();
}

/** The 30-day list with a Load more pending, then the 7-day selection. */
async function pendingLoadMoreThenSevenDays(): Promise<Search> {
  await act(async () => {
    root.render(createElement(VisitorsBoard));
  });
  await flush();
  await answer(latest(), "after-30");
  await click("Load more");
  const olderMore = latest();
  expect(olderMore.body.cursor).toBe("after-30");
  await click("7d");
  return olderMore;
}

describe("Visitors: Load more belongs to its selection", () => {
  it("does not leave the newer list's button busy while the older Load more is in flight", async () => {
    await pendingLoadMoreThenSevenDays();
    await answer(latest(), "after-7");

    const more = button("Load more");
    expect(more).toBeDefined();
    expect(more?.disabled).toBe(false);
  });

  it("does not let the older Load more's failure replace the newer list's own error", async () => {
    const olderMore = await pendingLoadMoreThenSevenDays();
    await fail(latest(), "seven-day read failed");
    expect(container.textContent).toContain("seven-day read failed");

    await fail(olderMore, "thirty-day load more failed");
    expect(container.textContent).toContain("seven-day read failed");
    expect(container.textContent).not.toContain("thirty-day load more failed");
  });
});

const visitor = (id: string) => ({
  visitor: id,
  id_kind: "anonymous",
  identified: false,
  country: "NL",
  device_type: "desktop",
  browser: "Chrome",
  os: "macOS",
  first_seen: "2026-12-01T10:00:00Z",
  last_seen: "2026-12-16T10:00:00Z",
  pageviews: 3,
  sessions: 1,
  events: 0,
  conversions: 0,
});

/**
 * The list's rows used to light up on their own, an instant grey per row,
 * where the dashboard's other lists share one glide that slides between rows
 * and fades. On the white page it is the same grey, gliding; each row is
 * still the link to the visitor's profile, and a Load more's rows join the
 * same list.
 */
describe("Visitors: the rows share one gliding highlight", () => {
  it("draws one grey glide under the rows, and marks the row under the pointer", async () => {
    await act(async () => {
      root.render(createElement(VisitorsBoard));
    });
    await flush();
    await act(async () => {
      latest().resolve({ meta: {}, items: [visitor("a1"), visitor("b2")], next_cursor: "next" });
    });
    await flush();

    const links = [...container.querySelectorAll<HTMLAnchorElement>("ul a[href]")];
    expect(links).toHaveLength(2);
    for (const link of links) expect(link.className).not.toContain("hover:bg-");
    const list = links[0]!.closest("ul")!;
    act(() => {
      links[1]!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body }));
    });
    expect(links[1]!.closest("li")?.getAttribute("data-hovered")).toBe("true");
    const glide = list.firstElementChild!;
    expect(glide.hasAttribute("data-hover-glide")).toBe(true);
    expect(glide.querySelector("span")?.className).toContain("bg-accent/60");

    await click("Load more");
    await act(async () => {
      latest().resolve({ meta: {}, items: [visitor("c3")], next_cursor: null });
    });
    await flush();
    expect(list.querySelectorAll(":scope > li[data-hover-glide]")).toHaveLength(1);
    expect(list.querySelectorAll("a[href]")).toHaveLength(3);
  });
});
