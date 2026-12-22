"use client";

import type { RealtimePresentVisitor } from "@openanalytics/contracts";
import maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import * as React from "react";
import { createPortal } from "react-dom";
import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { anonNames } from "@/components/dashboard/anon-identity";
import {
  ActivityLabel,
  GlobeActivity,
} from "@/components/dashboard/globe-activity";
import { GlobeVisitorPreview } from "@/components/dashboard/globe-visitor-preview";
import { UserAvatar } from "@/components/ui/user-avatar";
import { useRealtime } from "@/hooks/use-realtime";
import { countryCentroid } from "@/lib/country-centroids";
import { countryName } from "@/lib/exclusions";
import {
  liveActivity,
  newActivity,
  type LiveActivity,
} from "@/lib/live-activity";

/**
 * OpenFreeMap globe (MapLibre GL, no API key). The canvas is transparent
 * outside the planet, so the globe floats directly on the page background.
 *
 * Pins use the approximate location from the GeoIP database, rounded to
 * 0.1° (about 10 km), or fall back to the country centroid. The
 * markers are `snapshot.present` — the visitors presence itself says are
 * here (ADR-0035, frontend_tasks §28) — so the globe and the realtime board
 * can never disagree about who is online. The old model derived markers from
 * the page-view feed under a client-side 60-second window, which dropped a
 * long reader off the planet while they were heartbeating perfectly; the
 * server owns the window now, and everyone drawn here is online by
 * definition.
 *
 * A `present` row can carry `country: null` (a heartbeat with no geo, a
 * GeoLite2 miss) — there is no honest place on a planet to pin that, so
 * those visitors are neither dropped silently nor pinned somewhere invented:
 * they are counted on a ledge at the globe's edge instead.
 *
 * Clicking a marker opens a preview of that visitor over the globe; the full
 * profile is one click further in. The activity feed beside the planet opens
 * the same preview, and a marker answers with a ripple and a word when its
 * visitor does something.
 */
/**
 * The style pass that turns the stock Liberty style into our globe: English
 * labels, our palette, no terrain raster. Exported because the landing's
 * globe plate must be the *same* globe — a marketing page drawing its own
 * version of a screen the product already ships is how the two drift apart.
 */
export function applyGlobeStyle(map: maplibregl.Map) {
  // The stock style renders "Latin name \n native name" — rewrite every
  // label to English only (falling back to latin/local where missing).
  const englishOnly = [
    "coalesce",
    ["get", "name:en"],
    ["get", "name:latin"],
    ["get", "name"],
  ];
  for (const layer of map.getStyle().layers) {
    if (
      layer.type === "symbol" &&
      map.getLayoutProperty(layer.id, "text-field")
    ) {
      map.setLayoutProperty(layer.id, "text-field", englishOnly);
    }
    // Country names ship in Noto Sans Bold — soften them to Regular
    if (layer.id.startsWith("label_country")) {
      map.setLayoutProperty(layer.id, "text-font", ["Noto Sans Regular"]);
    }
  }

  // Palette sampled from the reference shot: the land base itself is the
  // light green (#d8efc9) — not white — and the ocean is a cyan-leaning
  // sky blue (#81c9f9); vegetation is only a slightly deeper green.
  const recolor: Array<[string, string, string]> = [
    ["background", "background-color", "#d8efc9"],
    ["water", "fill-color", "#81c9f9"],
    ["waterway_river", "line-color", "#81c9f9"],
    ["waterway_other", "line-color", "#81c9f9"],
    ["landcover_wood", "fill-color", "hsla(102, 48%, 78%, 0.85)"],
    ["landcover_grass", "fill-color", "#cdeab8"],
    ["park", "fill-color", "#cdeab8"],
    ["landcover_ice", "fill-color", "#f4f9f6"],
    ["landcover_sand", "fill-color", "#fbf9f8"],
    ["boundary_2", "line-color", "#e9a1a5"],
    ["boundary_3", "line-color", "#f0c3c6"],
    ["boundary_disputed", "line-color", "#e9a1a5"],
  ];
  for (const [id, prop, color] of recolor) {
    if (map.getLayer(id)) map.setPaintProperty(id, prop, color);
  }
  // The terrain-shaded raster fights the flat look — hide it
  if (map.getLayer("natural_earth")) {
    map.setLayoutProperty("natural_earth", "visibility", "none");
  }
}

/**
 * Eastward auto-spin that yields to gestures, and the click-to-pause it
 * carries. Returns its own teardown.
 *
 * Only a TRUE click (press without drag) toggles the spin — a release at the
 * end of a manual rotation must not. While spinning, drags rotate the globe
 * by hand and wheel-zooms run their animation; the spin yields for exactly
 * that gesture, then continues eastward from wherever it ended.
 */
export function startGlobeSpin(
  map: maplibregl.Map,
  {
    speed = 0.1,
    pausable = true,
    held = () => false,
  }: {
    speed?: number;
    /**
     * Whether the pointer can stop the planet. False for a decorative globe:
     * `interactive: false` disables MapLibre's *handlers*, but the map still
     * emits `click` and `mousedown`, so without this a stray click on the
     * landing would freeze a scene nobody asked to control.
     */
    pausable?: boolean;
    /**
     * Whether something else needs the planet still, asked every frame. It
     * overrides the spin without changing whether the reader paused it.
     */
    held?: () => boolean;
  } = {}
): () => void {
  let spinEnabled = true;
  let pointerDown = false;
  let dragging = false;
  let dragged = false;
  let frame = 0;

  if (!pausable) {
    const spinOnly = () => {
      const center = map.getCenter();
      center.lng += speed;
      map.jumpTo({ center });
      frame = requestAnimationFrame(spinOnly);
    };
    frame = requestAnimationFrame(spinOnly);
    return () => cancelAnimationFrame(frame);
  }
  // The spin's per-frame jumpTo cancels a gesture that is still forming
  // (press → first move), so it must hold off while the pointer is down —
  // otherwise dragging is only possible with the spin paused.
  map.on("mousedown", () => {
    pointerDown = true;
    dragged = false;
  });
  map.on("touchstart", () => {
    pointerDown = true;
    dragged = false;
  });
  const onPointerUp = () => {
    pointerDown = false;
  };
  window.addEventListener("pointerup", onPointerUp);
  map.on("dragstart", () => {
    dragging = true;
    dragged = true;
  });
  map.on("dragend", () => {
    dragging = false;
    // Cancel the release-momentum glide — a westward flick would read as
    // the globe spinning backwards
    map.stop();
  });
  map.on("click", () => {
    if (!dragged && !held()) spinEnabled = !spinEnabled;
  });
  const spin = () => {
    if (spinEnabled && !pointerDown && !dragging && !held()) {
      if (map.isMoving()) {
        // A zoom animation is running — jumpTo would cancel it (that read
        // as a hiccup), so rotate by writing straight to the transform,
        // which composes with the easing instead of killing it.
        const center = map.transform.center;
        map.transform.setCenter(
          new maplibregl.LngLat(center.lng + speed, center.lat),
        );
        map.triggerRepaint();
      } else {
        const center = map.getCenter();
        center.lng += speed;
        map.jumpTo({ center });
      }
    }
    frame = requestAnimationFrame(spin);
  };
  frame = requestAnimationFrame(spin);

  return () => {
    cancelAnimationFrame(frame);
    window.removeEventListener("pointerup", onPointerUp);
  };
}

export function GlobeMap({ slug }: { slug: string }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [map, setMap] = useState<maplibregl.Map | null>(null);
  const { snapshot, status } = useRealtime(slug);
  const [selected, setSelected] = useState<string | null>(null);
  /** The spin runs outside React and asks this each frame. */
  const selectedRef = useRef<string | null>(null);
  useEffect(() => {
    selectedRef.current = selected;
  }, [selected]);

  const present = React.useMemo(() => snapshot?.present ?? [], [snapshot]);
  const activity = React.useMemo(() => liveActivity(snapshot), [snapshot]);
  // One name per person across the planet, the feed and the preview. The feed
  // holds people who have left, so both lists are named together.
  const names = React.useMemo(
    () =>
      anonNames([
        ...present.map((row) => row.visitor),
        ...activity.map((item) => item.visitor),
        ...(selected === null ? [] : [selected]),
      ]),
    [present, activity, selected]
  );
  const { visitors, unplottable } = React.useMemo(
    () => placeVisitors(present, names),
    [present, names]
  );
  const announced = useAnnouncements(activity, snapshot !== null);

  const close = React.useCallback(() => setSelected(null), []);
  useEffect(() => {
    if (selected === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSelected(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected]);

  const select = (visitor: string) => {
    if (visitor === selected) {
      close();
      return;
    }
    setSelected(visitor);
    const pin = visitors.find((entry) => entry.hash === visitor);
    // Low enough that the preview, which opens above the marker, clears the
    // header.
    if (pin) map?.easeTo({ center: pin.lngLat, duration: 700, offset: [0, 140] });
  };

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const map = new maplibregl.Map({
      container,
      style: "https://tiles.openfreemap.org/styles/liberty",
      // Centered on the equator: at lat 0 the globe's latitude compensation
      // is zero, so the zoom-out floor below is exact — no dip possible
      center: [15, 0],
      // minZoom equals the starting zoom, so the default view IS the
      // zoom-out floor — the globe can only be zoomed in from here
      zoom: 2.4,
      minZoom: 2.4,
      maxZoom: 8,
      attributionControl: false,
    });

    // Globe projection's latitude compensation lets the camera slip below
    // minZoom (by log2(1/cos(lat))) — clamp it back by hand
    // Async event callback, so the setState-in-effect rule stays satisfied —
    // and markers only ever attach to a fully styled map.
    map.on("style.load", () => {
      setMap(map);
      map.setProjection({ type: "globe" });
      applyGlobeStyle(map);
    });

    const stopSpin = startGlobeSpin(map, {
      held: () => selectedRef.current !== null,
    });
    // After the spin's own listener, which still sees the preview open and so
    // leaves the spin as it was: this click closes the preview and nothing else.
    map.on("click", () => setSelected(null));

    return () => {
      stopSpin();
      map.remove();
      setMap(null);
    };
  }, []);

  const selectedPin = visitors.some((visitor) => visitor.hash === selected);
  const preview =
    selected === null ? null : (
      <GlobeVisitorPreview
        activity={activity}
        key={selected}
        name={names.get(selected) ?? ""}
        onClose={close}
        present={present.find((row) => row.visitor === selected) ?? null}
        slug={slug}
        visitor={selected}
      />
    );

  return (
    // Relative, so the unknown-location ledge can sit over the planet's edge.
    <div className="relative size-full">
      <div ref={containerRef} className="size-full" />
      {map ? (
        <VisitorMarkers
          announced={announced}
          map={map}
          onSelect={select}
          preview={selectedPin ? preview : null}
          selected={selected}
          visitors={visitors}
        />
      ) : null}

      {snapshot !== null ? (
        <GlobeActivity
          activity={activity}
          names={names}
          onSelect={select}
          online={snapshot.active_visitors}
          selected={selected}
          status={status}
        />
      ) : null}

      {/* Someone with no pin: they left, or their location is unknown. */}
      {selected !== null && !selectedPin ? (
        <div className="absolute bottom-24 left-1/2 z-30 -translate-x-1/2">
          {preview}
        </div>
      ) : null}

      {/* The ledge: present visitors whose row carries no country — a VPN, a
          GeoLite2 miss — have no honest pin, so they are stated at the edge
          of the map rather than dropped or invented (frontend_tasks §28). */}
      {unplottable > 0 && selected === null ? (
        <div className="pointer-events-none absolute bottom-20 left-1/2 z-10 -translate-x-1/2">
          <span className="flex items-center gap-1.5 whitespace-nowrap rounded-full bg-card/90 px-3 py-1.5 text-xs text-muted-foreground shadow-[0_1px_2px_rgba(0,0,0,0.08)] ring-1 ring-border backdrop-blur">
            <span
              aria-hidden="true"
              className="bp-pulse size-1.5 rounded-full bg-primary"
            />
            {unplottable} online · location unknown
          </span>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Live visitors as avatar markers                                     */
/* ------------------------------------------------------------------ */

type PinnedVisitor = {
  hash: string;
  name: string;
  location: string;
  lngLat: [number, number];
};

type GlobeVisitor = Pick<
  RealtimePresentVisitor,
  "visitor" | "country" | "city" | "lat" | "lng"
>;

export function placeVisitors(
  present: readonly GlobeVisitor[],
  // Two different visitors on the globe never wear one name.
  names: ReadonlyMap<string, string> = anonNames(present.map((row) => row.visitor))
) {
  const perLocation = new Map<string, number>();
  const pinned: PinnedVisitor[] = [];
  let unplottable = 0;
  for (const row of present) {
    const { country, city, lat, lng } = row;
    if (!country || country === "unknown") {
      unplottable += 1;
      continue;
    }
    const geoPoint: [number, number] | null =
      city && lat != null && lng != null ? [lng, lat] : null;
    const center = geoPoint ?? countryCentroid(country);
    if (!center) {
      unplottable += 1;
      continue;
    }

    // Each rounded GeoIP location has its own tighter sunflower spiral. Visitors
    // awaiting their first GeoIP fix keep the original country spread.
    const key = geoPoint ? geoPoint.join(",") : country;
    const index = perLocation.get(key) ?? 0;
    perLocation.set(key, index + 1);
    const angle = index * 2.39996;
    const radius = (geoPoint ? 0.15 : 1.5) * Math.sqrt(index);
    const region = countryName(country);
    pinned.push({
      hash: row.visitor,
      name: names.get(row.visitor) ?? "",
      location: geoPoint ? `${city}, ${region}` : region,
      lngLat: [
        center[0] + radius * Math.cos(angle),
        Math.max(-90, Math.min(90, center[1] + radius * Math.sin(angle))),
      ],
    });
  }
  return { visitors: pinned, unplottable };
}

/**
 * One marker per present visitor, portal-rendered so the avatar stays a React
 * component inside MapLibre's DOM marker.
 *
 * No client-side clock and no online arithmetic: `present` is the online set,
 * server-owned (ADR-0035). A visitor leaves the globe when the next snapshot
 * no longer lists them, and not a moment before.
 */
function VisitorMarkers({
  announced,
  map,
  onSelect,
  preview,
  selected,
  visitors,
}: {
  /** What each visitor just did, while it is still news. */
  announced: ReadonlyMap<string, LiveActivity>;
  map: maplibregl.Map;
  onSelect: (visitor: string) => void;
  /** Drawn over the selected marker, so it stays with its place on the planet. */
  preview: React.ReactNode;
  selected: string | null;
  visitors: readonly PinnedVisitor[];
}) {
  /**
   * MapLibre owns the marker containers; React owns their contents. The
   * effect reconciles markers to the visitor list, then a microtask-hopped
   * state write hands the live containers to the portal render below.
   */
  const markersRef = useRef(
    new Map<string, { marker: maplibregl.Marker; el: HTMLDivElement }>()
  );
  const [portalTargets, setPortalTargets] = useState<
    Array<{ hash: string; el: HTMLDivElement }>
  >([]);

  useEffect(() => {
    const markers = markersRef.current;
    const alive = new Set(visitors.map((visitor) => visitor.hash));

    for (const [hash, entry] of markers) {
      if (!alive.has(hash)) {
        entry.marker.remove();
        markers.delete(hash);
      }
    }
    for (const visitor of visitors) {
      const existing = markers.get(visitor.hash);
      if (existing) {
        existing.marker.setLngLat(visitor.lngLat);
        continue;
      }
      const el = document.createElement("div");
      // Fully hidden on the planet's far side — the default keeps covered
      // markers faintly visible, which reads as a ghost. The transition
      // makes the horizon crossing a fade, not a pop.
      el.style.transition = "opacity 0.3s ease";
      const marker = new maplibregl.Marker({
        element: el,
        opacity: "1",
        opacityWhenCovered: "0",
      })
        .setLngLat(visitor.lngLat)
        .addTo(map);
      markers.set(visitor.hash, { marker, el });
    }

    const next = visitors
      .map((visitor) => {
        const entry = markers.get(visitor.hash);
        return entry ? { hash: visitor.hash, el: entry.el } : null;
      })
      .filter((entry): entry is { hash: string; el: HTMLDivElement } =>
        Boolean(entry)
      );
    void Promise.resolve().then(() => setPortalTargets(next));
  }, [map, visitors]);

  useEffect(() => {
    const markers = markersRef.current;
    return () => {
      for (const entry of markers.values()) entry.marker.remove();
      markers.clear();
    };
  }, []);

  const byHash = new Map(visitors.map((visitor) => [visitor.hash, visitor]));

  return (
    <>
      {portalTargets.map(({ hash, el }) => {
        const visitor = byHash.get(hash);
        if (!visitor) return null;
        const news = announced.get(hash);
        return createPortal(
          // Everything here is the marker's: a press, a scroll or a click on it
          // is not a gesture on the planet underneath.
          <div
            className="relative"
            // MapLibre stacks markers in the order they were added; the open
            // preview and a marker with something to say belong on top.
            ref={(node) => {
              const layer = hash === selected ? "2" : news ? "1" : "";
              node?.parentElement?.style.setProperty("z-index", layer);
            }}
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.stopPropagation()}
            onTouchStart={(event) => event.stopPropagation()}
            onWheel={(event) => event.stopPropagation()}
          >
          <button
            aria-expanded={hash === selected}
            aria-label={`${visitor.name} in ${visitor.location}`}
            title={visitor.location}
            className="group relative block cursor-pointer rounded-full outline-none transition-transform hover:scale-110 focus-visible:ring-2 focus-visible:ring-ring active:scale-95"
            onClick={() => onSelect(hash)}
            type="button"
          >
            {news ? <Ripple key={news.id} /> : null}
            <span className="block rounded-full border-2 border-white bg-white shadow-[0_2px_8px_rgba(0,0,0,0.25)]">
              <UserAvatar seed={visitor.hash} size={30} />
            </span>
            {/* Everyone on the planet is online by construction now — the
                dot is the live affordance, not a distinction. */}
            <span
              aria-hidden="true"
              className="absolute -right-0.5 -top-0.5 size-2.5 rounded-full border-2 border-white bg-primary"
            />
          </button>
            <AnimatePresence>
              {news && hash !== selected ? (
                <motion.span
                  animate={{ opacity: 1, x: "-50%", y: 0 }}
                  className="pointer-events-none absolute left-1/2 top-full mt-1.5 flex max-w-40 rounded-full bg-card px-2 py-1 shadow-[0_2px_8px_rgba(0,0,0,0.18)] ring-1 ring-border"
                  exit={{ opacity: 0, x: "-50%", y: 4 }}
                  initial={{ opacity: 0, x: "-50%", y: -4 }}
                  key={news.id}
                >
                  <ActivityLabel item={news} />
                </motion.span>
              ) : null}
            </AnimatePresence>
            {hash === selected && preview ? (
              <div className="absolute bottom-full left-1/2 mb-2.5 -translate-x-1/2">
                {preview}
              </div>
            ) : null}
          </div>,
          el,
          hash
        );
      })}
    </>
  );
}

/** One ring out from a marker whose visitor just did something. */
function Ripple() {
  return (
    <motion.span
      animate={{ opacity: 0, scale: 2.4 }}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 rounded-full border-2 border-primary"
      initial={{ opacity: 0.8, scale: 1 }}
      transition={{ duration: 1.1, ease: "easeOut" }}
    />
  );
}

/** How long a marker says what its visitor just did. */
const ANNOUNCE_MS = 5_000;

/**
 * What each visitor did since the last snapshot, dropped again after a moment.
 * Whatever was already on the feed when the globe opened is not announced.
 */
function useAnnouncements(
  activity: readonly LiveActivity[],
  loaded: boolean
): ReadonlyMap<string, LiveActivity> {
  const [announced, setAnnounced] = useState<ReadonlyMap<string, LiveActivity>>(
    () => new Map()
  );
  const seenRef = useRef<ReadonlySet<string> | null>(null);
  const timersRef = useRef(new Set<ReturnType<typeof setTimeout>>());

  useEffect(() => {
    if (!loaded) return;
    const fresh = newActivity(activity, seenRef.current);
    seenRef.current = new Set(activity.map((item) => item.id));
    if (fresh.size === 0) return;

    const timers = timersRef.current;
    const after = (ms: number, run: () => void) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        run();
      }, ms);
      timers.add(timer);
    };
    after(0, () => setAnnounced((current) => new Map([...current, ...fresh])));
    after(ANNOUNCE_MS, () =>
      setAnnounced((current) => {
        const next = new Map(current);
        for (const [visitor, item] of fresh) {
          if (next.get(visitor)?.id === item.id) next.delete(visitor);
        }
        return next;
      })
    );
  }, [activity, loaded]);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  return announced;
}
