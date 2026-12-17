"use client";

import { motion } from "motion/react";
import * as React from "react";
import { cn } from "@/lib/utils";

/** Same near-instant glide as the header logo menu's hover highlight. */
const HOVER_TRANSITION = { duration: 0.06, ease: "easeOut" } as const;

/**
 * How the white glide fades: in quickly so it lands with the pointer, out a
 * little slower so leaving the list doesn't blink. The row bar's tint change
 * (`RowBar`) runs on the same clock, so the two never disagree mid-way.
 */
const FADE_IN = { duration: 0.08, ease: "easeOut" } as const;
const FADE_OUT = { duration: 0.16, ease: "easeOut" } as const;

type HoverListContextValue = {
  /** The row under the pointer, or null once the pointer left the list. */
  hovered: string | null;
  enter: (key: string, row: HTMLElement) => void;
};

const HoverListContext = React.createContext<HoverListContextValue | null>(null);

/** Where the glide sits: the row it is on, in the list's own coordinates. */
type GlideSpot = { top: number; height: number };

/**
 * A row's top in the list's coordinates. Most rows are the list's own
 * children, measured from it directly; an expanded row's detail rows sit
 * inside the detail block under it, so the offsets are added up the chain to
 * the list. Offsets, not bounding boxes: a See all modal pops in scaled, and
 * a box measured mid-pop would put the glide off its row.
 */
function topInList(row: HTMLElement, list: HTMLElement): number {
  let top = 0;
  let el: HTMLElement | null = row;
  while (el && el !== list) {
    top += el.offsetTop;
    const parent = el.offsetParent as HTMLElement | null;
    if (parent && parent !== list) top += parent.clientTop;
    el = parent;
  }
  return top;
}

/**
 * List whose rows share a single hover highlight: a rounded, inset pill that
 * glides between rows (logo-menu style) instead of each row lighting up on
 * its own.
 *
 * The highlight is one element, the list's first child, under every row. It
 * used to live inside the hovered row and travel there from the last one: a
 * row later in the list paints over the rows before it, so gliding down drew
 * the white over the row being left, on top of its text, for the length of
 * the glide. Under the rows it can only ever be behind them.
 *
 * It is an `<li>` holding a `<span>`, like a row's own layers, so a list that
 * rounds its rows (`[&>li>span]:rounded-…`) rounds the highlight too.
 *
 * A row need not be the list's own child: a `HoverRow` anywhere inside joins
 * it, so an expanded row's detail rows (a See all list's referring pages) are
 * rows the one glide slides down into, not a second highlight of their own.
 */
export function HoverList({
  className,
  glideClassName,
  children,
}: {
  className?: string;
  /**
   * The glide's fill, for a list on the white page (the Visitors, Realtime
   * and Funnels lists), where the white the cards and modals use would not
   * show: `bg-accent/60`, the grey those rows lit up in on their own.
   */
  glideClassName?: string;
  children: React.ReactNode;
}) {
  const [hovered, setHovered] = React.useState<string | null>(null);
  // Where the glide rests: the hovered row, or the last one while it fades.
  const [spot, setSpot] = React.useState<GlideSpot | null>(null);
  const listRef = React.useRef<HTMLUListElement | null>(null);
  const restingRow = React.useRef<HTMLElement | null>(null);
  const measure = React.useCallback(() => {
    const row = restingRow.current;
    const list = listRef.current;
    if (!row || !list || !row.isConnected) return;
    setSpot((current) => {
      const next = { top: topInList(row, list), height: row.offsetHeight };
      return current && current.top === next.top && current.height === next.height
        ? current
        : next;
    });
  }, []);
  const enter = React.useCallback(
    (key: string, row: HTMLElement) => {
      setHovered(key);
      restingRow.current = row;
      measure();
    },
    [measure]
  );
  // The rows move under the glide when one expands, collapses or loads more
  // (a See all list's detail rows, "Load more"): the glide follows the row it
  // rests on rather than staying where that row was when it was entered.
  React.useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    return () => observer.disconnect();
  }, [measure]);
  // A list can re-order without changing size (the Realtime board's
  // visitors as events arrive), which the observer never sees: every render
  // checks the row the glide rests on, and keeps the spot when it is unmoved.
  React.useLayoutEffect(() => {
    measure();
  });
  const value = React.useMemo(() => ({ hovered, enter }), [hovered, enter]);
  const lit = hovered !== null;
  return (
    <ul
      className={cn("relative", className)}
      onMouseLeave={() => setHovered(null)}
      ref={listRef}
    >
      {spot ? (
        <motion.li
          animate={{ y: spot.top, height: spot.height, opacity: lit ? 1 : 0 }}
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0"
          data-hover-glide=""
          initial={{ y: spot.top, height: spot.height, opacity: 0 }}
          transition={{
            y: HOVER_TRANSITION,
            height: HOVER_TRANSITION,
            opacity: lit ? FADE_IN : FADE_OUT,
          }}
        >
          <span
            className={cn("absolute inset-x-0 inset-y-px bg-white/90", glideClassName)}
          />
        </motion.li>
      ) : null}
      <HoverListContext.Provider value={value}>{children}</HoverListContext.Provider>
    </ul>
  );
}

/** Row inside a HoverList; marks itself hovered for the shared highlight. */
export function HoverRow({
  className,
  backdrop,
  children,
}: {
  className?: string;
  /**
   * Drawn behind the row's content, as a direct child of the `<li>` so a
   * list's row rounding reaches it: the breakdown rows' bar (`RowBar`).
   */
  backdrop?: React.ReactNode;
  children: React.ReactNode;
}) {
  const key = React.useId();
  const context = React.useContext(HoverListContext);
  if (!context) throw new Error("HoverRow must be used inside a HoverList");
  const { hovered, enter } = context;
  const isHovered = hovered === key;

  // One source of truth for "hovered": this state, not CSS `:hover`. The glide
  // follows the state (it stays on a row while the pointer crosses the 1px
  // gap to the next), so anything that reacts to hover inside the row reads
  // `data-hovered` (`group-data-[hovered]:`) and changes with the glide.
  return (
    <li
      data-hovered={isHovered || undefined}
      onMouseEnter={(event) => enter(key, event.currentTarget)}
      className={cn("group relative cursor-default select-none", className)}
    >
      {backdrop}
      <div className="relative">{children}</div>
    </li>
  );
}
