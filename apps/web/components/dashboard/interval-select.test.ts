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

vi.mock("next/navigation", () => ({
  useParams: () => ({ site: site.current }),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => useSession(),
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
    window.localStorage.getItem("oa:pinned-ranges:v1:user_1:example.com") ?? "null"
  ) as { pinned: string[]; collapsed: boolean } | null;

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
      window.localStorage.getItem("oa:pinned-ranges:v1:user_1:other.org")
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
});
