// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GlobeMap, placeVisitors } from "./globe-map";

const perth = {
  visitor: "v_visitor123",
  country: "AU",
  city: "Perth",
  lat: -32,
  lng: 115.9,
};
const { mapEvents, stream } = vi.hoisted(() => ({
  mapEvents: new Map<string, (() => void)[]>(),
  stream: { snapshot: null as unknown as Record<string, unknown> },
}));
vi.mock("@/hooks/use-realtime", () => ({
  useRealtime: () => ({ snapshot: stream.snapshot, status: "live" }),
}));
// The stats come from the profile the mock API would answer with.
vi.mock("@/lib/api", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  LIVE_API: false,
}));

// Let the real portal render into a marker without starting WebGL or fetching tiles.
vi.mock("maplibre-gl", () => ({
  default: {
    Map: class {
      on(event: string, callback: () => void) {
        mapEvents.set(event, [...(mapEvents.get(event) ?? []), callback]);
        if (event === "style.load") callback();
      }
      setProjection() {}
      getStyle() { return { layers: [] }; }
      getLayer() { return null; }
      easeTo() {}
      remove() { mapEvents.clear(); }
    },
    Marker: class {
      constructor(private options: { element: HTMLElement }) {}
      setLngLat() { return this; }
      addTo() {
        document.body.append(this.options.element);
        return this;
      }
      remove() { this.options.element.remove(); }
    },
  },
}));

it("pins each city independently and spreads a shared city less than a country", () => {
  const fallback = { country: "AU", city: null, lat: null, lng: null };
  const { visitors, unplottable } = placeVisitors([
    perth,
    { ...perth, visitor: "two" },
    { visitor: "three", country: "AU", city: "Sydney", lat: -33.9, lng: 151.2 },
    { ...fallback, visitor: "four", city: "Perth" },
    { ...fallback, visitor: "five" },
    { ...perth, visitor: "six", country: null },
    { visitor: "seven", country: "GB", city: "London", lat: 51.5, lng: 0 },
  ]);
  expect(unplottable).toBe(1);
  const points = visitors.map((visitor) => visitor.lngLat);
  expect(points).toHaveLength(6);
  expect(points[0]).toEqual([115.9, -32]);
  expect(points[2]).toEqual([151.2, -33.9]);
  expect(points[3]).toEqual([147, -32]);
  expect(visitors[3]).toMatchObject({ hash: "four", location: "Australia" });
  expect(points[5]).toEqual([0, 51.5]);
  const cityRadius = Math.hypot(points[1][0] - 115.9, points[1][1] + 32);
  const countryRadius = Math.hypot(points[4][0] - 147, points[4][1] + 32);
  expect(countryRadius).toBeCloseTo(1.5);
  expect(cityRadius).toBeGreaterThan(0);
  expect(cityRadius).toBeLessThan(countryRadius);
});

const text = () => document.body.textContent ?? "";
const button = (name: string) =>
  [...document.querySelectorAll("button")].find((node) =>
    (node.getAttribute("aria-label") ?? node.textContent ?? "").includes(name)
  ) as HTMLButtonElement;
const dialog = () => document.querySelector('[role="dialog"]');
const at = (secondsAgo: number) =>
  new Date(Date.now() - secondsAgo * 1000).toISOString();

describe("the live globe", () => {
  let root: Root;
  const draw = () =>
    act(async () => root.render(createElement(GlobeMap, { slug: "my site" })));

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 1);
    stream.snapshot = {
      active_visitors: 1,
      present: [perth],
      events: [
        { event_id: "e1", visitor: perth.visitor, occurred_at: at(5), path: "/pricing" },
        { event_id: "e0", visitor: "v_gone", occurred_at: at(300), path: "/blog" },
      ],
      actions: [],
    };
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await draw();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.replaceChildren();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("previews a person over their marker, with the profile one click further in", async () => {
    const marker = button("Perth, Australia");
    expect(marker.getAttribute("aria-expanded")).toBe("false");
    await act(async () => marker.click());

    expect(marker.getAttribute("aria-expanded")).toBe("true");
    const card = dialog();
    expect(marker.parentElement?.contains(card)).toBe(true);
    expect(card?.textContent).toContain("On now/pricing");
    // From the profile read.
    expect(card?.textContent).toContain("Visits6");
    const links = [...(card?.querySelectorAll("a") ?? [])];
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link.getAttribute("href")).toBe("/dashboard/my%20site/visitors/v_visitor123");
    }
  });

  it("closes on the same marker, on Escape, on its button and on the map", async () => {
    const closers = [
      () => button("Perth, Australia").click(),
      () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })),
      () => button("Close").click(),
      () => mapEvents.get("click")?.forEach((callback) => callback()),
    ];
    for (const closer of closers) {
      await act(async () => button("Perth, Australia").click());
      expect(dialog()).not.toBeNull();
      await act(async () => closer());
      expect(dialog()).toBeNull();
    }
  });

  it("lists what people did, and previews someone who has no marker", async () => {
    expect(text()).toContain("1 online");
    expect(text()).toContain("/blog");
    await act(async () => button("/blog").click());
    expect(dialog()?.textContent).toContain("Left the site/blog");
  });

  it("says over the marker what someone just did", async () => {
    vi.useFakeTimers();
    const marker = () => button("Perth, Australia").parentElement?.textContent;
    expect(marker()).not.toContain("signup");

    stream.snapshot = {
      ...stream.snapshot,
      actions: [
        { event_id: "a1", visitor: perth.visitor, occurred_at: at(0), name: "signup", path: null },
      ],
    };
    await draw();
    await act(async () => vi.advanceTimersByTime(10));
    expect(marker()).toContain("signup");
  });
});
