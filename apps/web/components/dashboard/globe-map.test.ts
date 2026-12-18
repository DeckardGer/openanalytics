// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { GlobeMap } from "./globe-map";

const push = vi.fn();
const snapshot = { present: [{ visitor: "v_visitor123", country: "AU" }] };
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

it("opens the selected live visitor's profile from a keyboard-accessible globe marker", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", () => 1);
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(GlobeMap, { slug: "my site" })));
    const marker = document.querySelector("button[aria-label]");
    expect(marker).toBeInstanceOf(HTMLButtonElement);
    await act(async () => (marker as HTMLButtonElement).click());
    expect(push).toHaveBeenCalledWith("/dashboard/my%20site/visitors/v_visitor123");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
