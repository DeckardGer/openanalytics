// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { GlobeMap, placeVisitors } from "./globe-map";

const push = vi.fn();
const perth = {
  visitor: "v_visitor123",
  country: "AU",
  city: "Perth",
  lat: -32,
  lng: 115.9,
};
const snapshot = { present: [perth] };
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("@/hooks/use-realtime", () => ({ useRealtime: () => ({ snapshot }) }));

// Let the real portal render into a marker without starting WebGL or fetching tiles.
vi.mock("maplibre-gl", () => ({
  default: {
    Map: class {
      on(event: string, callback: () => void) {
        if (event === "style.load") callback();
      }
      setProjection() {}
      getStyle() { return { layers: [] }; }
      getLayer() { return null; }
      remove() {}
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

it("opens the selected live visitor's profile from a keyboard-accessible globe marker", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", () => 1);
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(GlobeMap, { slug: "my site" })));
    const marker = document.querySelector("button[aria-label]");
    expect(marker).toBeInstanceOf(HTMLButtonElement);
    expect(marker?.getAttribute("title")).toBe("Perth, Australia");
    expect(marker?.getAttribute("aria-label")).toContain("Perth, Australia");
    await act(async () => (marker as HTMLButtonElement).click());
    expect(push).toHaveBeenCalledWith("/dashboard/my%20site/visitors/v_visitor123");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
