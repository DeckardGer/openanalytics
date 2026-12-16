// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * The range menu driven the way a keyboard user drives it. The screen's
 * interval provider, the router and the session are stood in for, so the
 * picker renders without the api client behind them.
 */

const site: { current: string | undefined } = { current: "example.com" };
const useSession = vi.fn(() => ({ data: { user: { id: "user_1" } } }));
const interval = { current: "7d" };
// The site behind the address: pins are keyed by its id, which a rename of
// the address does not change. `null` while the summary is still loading.
const summary: { current: { site_id: string } | null } = {
  current: { site_id: "site_1" },
};

vi.mock("next/navigation", () => ({
  useParams: () => ({ site: site.current }),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => useSession(),
}));
vi.mock("@/components/dashboard/site-summary-context", () => ({
  useSiteSummary: () =>
    summary.current === null
      ? { phase: "loading", site: null, reload: () => {} }
      : { phase: "settled", site: summary.current, reload: () => {} },
}));
vi.mock("@/components/dashboard/interval-context", () => {
  const INTERVALS = [
    { key: "today", label: "Today" },
    { key: "yesterday", label: "Yesterday" },
    { key: "24h", label: "Last 24 hours" },
    { key: "7d", label: "Last 7 days" },
    { key: "30d", label: "Last 30 days" },
    { key: "90d", label: "Last 90 days" },
    { key: "6mo", label: "Last 6 months" },
    { key: "12mo", label: "Last 12 months" },
    { key: "all", label: "All time" },
  ];
  return {
    INTERVALS,
    useAnalyticsInterval: () => ({
      interval: interval.current,
      setInterval: (key: string) => {
        interval.current = key;
      },
      intervals: INTERVALS,
    }),
  };
});

const { IntervalSelect } = await import("./interval-select");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function mount() {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root.render(createElement(IntervalSelect)));
}

beforeEach(() => {
  window.localStorage.clear();
  useSession.mockClear();
  site.current = "example.com";
  summary.current = { site_id: "site_1" };
  interval.current = "7d";
  mount();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const trigger = () =>
  container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
const menu = () => container.querySelector<HTMLElement>('[role="menu"]');
const range = (key: string) =>
  container.querySelector<HTMLElement>(`[role="menuitemradio"][data-range="${key}"]`);
const pinnedKeys = () =>
  [
    ...container.querySelectorAll<HTMLElement>(
      '[role="group"][aria-label="Pinned ranges"] [role="menuitemradio"]'
    ),
  ].map((item) => item.dataset.range);
const visibleKeys = () =>
  [...container.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].map(
    (item) => item.dataset.range
  );
const stored = () =>
  JSON.parse(
    window.localStorage.getItem("oa:pinned-ranges:v1:user_1:site_1") ?? "null"
  ) as { pinned: string[]; collapsed: boolean } | null;

const status = () => container.querySelector<HTMLElement>('[role="status"]');
const tabbable = () =>
  [...(menu()?.querySelectorAll<HTMLElement>("button") ?? [])].filter(
    (item) => item.tabIndex >= 0
  );

function remount() {
  act(() => root.unmount());
  container.remove();
  mount();
}

function open() {
  act(() => trigger().click());
}

function press(key: string, init: KeyboardEventInit = {}) {
  const target = document.activeElement as HTMLElement;
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })
    );
  });
}

describe("the date range menu", () => {
  it("opens on the active range and walks the ranges with the arrow keys", () => {
    open();
    expect(menu()).not.toBeNull();
    expect(document.activeElement).toBe(range("7d"));
    press("ArrowDown");
    expect(document.activeElement).toBe(range("30d"));
    press("Home");
    expect(document.activeElement).toBe(range("today"));
  });

  it("pins the focused range with P, first in the menu, remembered for this user and site", () => {
    open();
    press("p");
    expect(pinnedKeys()).toEqual(["7d"]);
    expect(visibleKeys()[0]).toBe("7d");
    expect(stored()).toEqual({ pinned: ["7d"], collapsed: false });
    // Focus follows the range to where it now is.
    expect(document.activeElement).toBe(range("7d"));

    // Another site of the same person starts with nothing pinned.
    expect(
      window.localStorage.getItem("oa:pinned-ranges:v1:user_1:site_2")
    ).toBeNull();
  });

  it("keeps the pinned ranges in the order chosen, reordered with Alt+arrows", () => {
    open();
    press("p"); // 7d
    act(() => range("today")!.focus());
    press("p"); // today, after 7d
    expect(pinnedKeys()).toEqual(["7d", "today"]);
    press("ArrowUp", { altKey: true });
    expect(pinnedKeys()).toEqual(["today", "7d"]);
    expect(document.activeElement).toBe(range("today"));
    expect(stored()?.pinned).toEqual(["today", "7d"]);

    // P again unpins.
    press("p");
    expect(pinnedKeys()).toEqual(["7d"]);
  });

  it("collapses to the pinned ranges, with More for the rest", () => {
    open();
    press("p"); // 7d
    act(() => range("30d")!.focus());
    press("p"); // 30d
    const collapse = container.querySelector<HTMLElement>(
      '[role="menuitemcheckbox"]'
    )!;
    expect(collapse.getAttribute("aria-checked")).toBe("false");
    act(() => collapse.click());
    expect(stored()?.collapsed).toBe(true);
    expect(visibleKeys()).toEqual(["7d", "30d"]);

    const more = [
      ...container.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((item) => item.textContent?.includes("More"))!;
    expect(more).toBeDefined();
    act(() => more.click());
    expect(visibleKeys()).toEqual([
      "7d",
      "30d",
      "today",
      "yesterday",
      "24h",
      "90d",
      "6mo",
      "12mo",
      "all",
    ]);
    expect(document.activeElement).toBe(range("today"));
  });

  it("cannot collapse with nothing pinned", () => {
    open();
    const collapse = container.querySelector<HTMLElement>(
      '[role="menuitemcheckbox"]'
    )!;
    expect(collapse.getAttribute("aria-disabled")).toBe("true");
    act(() => collapse.click());
    expect(stored()).toBeNull();
    expect(visibleKeys()).toHaveLength(9);
  });

  it("closes on Escape and gives focus back to the button", () => {
    open();
    press("Escape");
    expect(document.activeElement).toBe(trigger());
  });

  it("offers no pinning on a public share, and never asks who is signed in there", () => {
    act(() => root.unmount());
    container.remove();
    useSession.mockClear();
    site.current = undefined;
    mount();
    open();
    expect(visibleKeys()).toHaveLength(9);
    expect(container.querySelector('[aria-label^="Pin "]')).toBeNull();
    expect(container.querySelector('[role="menuitemcheckbox"]')).toBeNull();
    press("p");
    expect(window.localStorage.length).toBe(0);
    expect(useSession).not.toHaveBeenCalled();
  });

  it("keeps pins that could not be stored, over what storage still holds", () => {
    open();
    press("p"); // 7d, stored
    const refuse = vi
      .spyOn(window.localStorage, "setItem")
      .mockImplementation(() => {
        throw new Error("QuotaExceededError");
      });
    try {
      act(() => range("today")!.focus());
      press("p"); // today, kept in memory only
      expect(pinnedKeys()).toEqual(["7d", "today"]);
      expect(stored()?.pinned).toEqual(["7d"]);
    } finally {
      refuse.mockRestore();
    }
    // Once a write lands, storage is the copy again.
    act(() => range("30d")!.focus());
    press("p");
    expect(pinnedKeys()).toEqual(["7d", "today", "30d"]);
    expect(stored()?.pinned).toEqual(["7d", "today", "30d"]);
  });

  it("is one stop in the tab order: only the focused entry is tabbable", () => {
    open();
    expect(tabbable()).toEqual([range("7d")]);
    press("ArrowDown");
    expect(tabbable()).toEqual([range("30d")]);
    press("p");
    expect(tabbable()).toEqual([range("30d")]);
  });

  it("shows the pin and move controls on keyboard focus and on touch, not only on hover", () => {
    open();
    press("p"); // 7d pinned: it has move controls
    for (const label of ["Pin Today", "Unpin Last 7 days", "Move Last 7 days up"]) {
      const control = container.querySelector<HTMLElement>(
        `[aria-label="${label}"]`
      )!;
      const shown = control.closest<HTMLElement>("[data-reveal]") ?? control;
      // Hidden until the row is pointed at, focused, or there is no hover.
      if (shown.className.includes("opacity-0")) {
        expect(shown.className).toContain("group-focus-within/row:opacity-100");
        expect(shown.className).toContain("[@media(hover:none)]:opacity-100");
      }
    }
  });

  it("says what a pin, a move and Pinned only did, in a polite live region", () => {
    expect(status()?.getAttribute("aria-live")).toBe("polite");
    open();
    press("p");
    expect(status()?.textContent).toBe("Last 7 days pinned.");
    act(() => range("today")!.focus());
    press("p");
    expect(status()?.textContent).toBe("Today pinned.");
    press("ArrowUp", { altKey: true });
    expect(status()?.textContent).toBe("Today moved to position 1 of 2.");
    press("p");
    expect(status()?.textContent).toBe("Today unpinned.");
    const collapse = container.querySelector<HTMLElement>(
      '[role="menuitemcheckbox"]'
    )!;
    act(() => collapse.click());
    expect(status()?.textContent).toBe("Showing pinned ranges only.");
  });

  it("keeps a site's pins when its address changes, and waits for the site to be known", () => {
    open();
    press("p");
    expect(pinnedKeys()).toEqual(["7d"]);

    site.current = "renamed.example";
    remount();
    open();
    expect(pinnedKeys()).toEqual(["7d"]);

    summary.current = null;
    remount();
    open();
    expect(pinnedKeys()).toEqual([]);
    expect(container.querySelector('[aria-label^="Pin "]')).toBeNull();
  });
});
