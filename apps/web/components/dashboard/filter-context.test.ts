// @vitest-environment happy-dom
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * The filter chips and the address agree, including after Back and Forward.
 * An edit is written into the URL with `replaceState`, so every history entry
 * carries the filters its screen was showing; walking the history back to an
 * entry must bring its filters back with it, not keep the chips of the entry
 * the person left.
 *
 * The router is stood in for: `navigate` does what a tab link does (a push
 * and a new pathname), `back` what the browser does (the entry's URL, then
 * `popstate`).
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const nav = vi.hoisted(() => ({
  pathname: "/dashboard/example.com",
  params: { site: "example.com" } as { site?: string },
}));

vi.mock("next/navigation", () => ({
  useParams: () => nav.params,
  usePathname: () => nav.pathname,
}));
vi.mock("@/components/dashboard/interval-context", () => ({
  useAnalyticsInterval: () => ({ setInterval: () => {} }),
}));

const { FilterProvider, useAnalyticsFilters } = await import("./filter-context");

const handle: { filters: ReturnType<typeof useAnalyticsFilters> | null } = {
  filters: null,
};
// Hands the provider's value to the test after each commit.
function Probe() {
  const filters = useAnalyticsFilters();
  useEffect(() => {
    handle.filters = filters;
  });
  return null;
}

const DE = '[{"dimension":"country","operator":"is","values":["DE"]}]';
const FR = '[{"dimension":"country","operator":"is","values":["FR"]}]';
const at = (path: string, filters?: string) =>
  filters === undefined ? path : `${path}?filters=${encodeURIComponent(filters)}`;
const urlFilters = () =>
  new URLSearchParams(window.location.search).get("filters");
const chips = () => handle.filters?.filtersParam;

let container: HTMLDivElement;
let root: Root;

function render() {
  act(() => root.render(createElement(FilterProvider, null, createElement(Probe))));
}

function navigate(path: string) {
  window.history.pushState(null, "", path);
  nav.pathname = path.split("?")[0];
  render();
}

function back(url: string) {
  // happy-dom's history does not walk entries; the browser's Back lands on
  // the entry's URL and then fires `popstate`, before the router re-renders.
  window.history.replaceState(null, "", url);
  act(() => {
    window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
  });
  nav.pathname = url.split("?")[0];
  render();
}

beforeEach(() => {
  nav.pathname = "/dashboard/example.com";
  nav.params = { site: "example.com" };
  handle.filters = null;
  window.history.replaceState(null, "", at("/dashboard/example.com", DE));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  render();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("the filter chips and browser history", () => {
  it("start from the address", () => {
    expect(chips()).toBe(DE);
  });

  it("follow Back to an entry that has other filters", () => {
    navigate("/dashboard/example.com/funnels");
    // Arriving carries the chips into the funnels' address.
    expect(urlFilters()).toBe(DE);

    act(() => handle.filters!.clearFilters());
    act(() =>
      handle.filters!.addClause({ dimension: "country", operator: "is", values: ["FR"] })
    );
    expect(urlFilters()).toBe(FR);

    back(at("/dashboard/example.com", DE));
    expect(chips()).toBe(DE);
    expect(urlFilters()).toBe(DE);

    // And Forward again.
    back(at("/dashboard/example.com/funnels", FR));
    expect(chips()).toBe(FR);
  });

  it("clear on Back to a filtered screen's entry that had none", () => {
    navigate("/dashboard/example.com/funnels");
    back("/dashboard/example.com");
    expect(chips()).toBeUndefined();
    expect(urlFilters()).toBeNull();
  });

  it("stay through Back to a screen the filter does not describe", () => {
    navigate("/dashboard/example.com/settings");
    navigate("/dashboard/example.com/revenue");
    back("/dashboard/example.com/settings");
    expect(chips()).toBe(DE);
  });
});
