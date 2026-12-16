"use client";

import { motion } from "motion/react";
import * as React from "react";
import { cn } from "@/lib/utils";

/** Same near-instant glide as the header logo menu's hover highlight. */
const HOVER_TRANSITION = { duration: 0.04, ease: "easeOut" } as const;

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
  /** The row the glide sits on: the hovered one, or the last one while it fades out. */
  resting: string | null;
  enter: (key: string) => void;
  layoutId: string;
};

const HoverListContext = React.createContext<HoverListContextValue | null>(null);

/**
 * List whose rows share a single hover highlight: a rounded, inset pill that
 * glides between rows (logo-menu style) instead of each row lighting up on
 * its own.
 */
export function HoverList({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  const [hovered, setHovered] = React.useState<string | null>(null);
  const [resting, setResting] = React.useState<string | null>(null);
  const layoutId = React.useId();
  const enter = React.useCallback((key: string) => {
    setHovered(key);
    setResting(key);
  }, []);
  const value = React.useMemo(
    () => ({ hovered, resting, enter, layoutId }),
    [hovered, resting, enter, layoutId]
  );
  return (
    <ul className={className} onMouseLeave={() => setHovered(null)}>
      <HoverListContext.Provider value={value}>
        {children}
      </HoverListContext.Provider>
    </ul>
  );
}

/** Row inside a HoverList; renders the shared highlight when hovered. */
export function HoverRow({
  className,
  backdrop,
  children,
}: {
  className?: string;
  /**
   * Drawn behind the row's content and above the hover glide, as a direct
   * child of the `<li>` so a list's row rounding reaches it: the breakdown
   * rows' bar (`RowBar`).
   */
  backdrop?: React.ReactNode;
  children: React.ReactNode;
}) {
  const key = React.useId();
  const context = React.useContext(HoverListContext);
  if (!context) throw new Error("HoverRow must be used inside a HoverList");
  const { hovered, resting, enter, layoutId } = context;
  const isHovered = hovered === key;

  // One source of truth for "hovered": this state, not CSS `:hover`. The glide
  // follows the state (it stays on a row while the pointer crosses the 1px
  // gap to the next), so anything that reacts to hover inside the row reads
  // `data-hovered` (`group-data-[hovered]:`) and changes with the glide.
  return (
    <li
      data-hovered={isHovered || undefined}
      onMouseEnter={() => enter(key)}
      className={cn("group relative cursor-default select-none", className)}
    >
      {resting === key && (
        <motion.span
          layoutId={layoutId}
          initial={false}
          animate={{ opacity: isHovered ? 1 : 0 }}
          transition={{ layout: HOVER_TRANSITION, opacity: isHovered ? FADE_IN : FADE_OUT }}
          aria-hidden="true"
          className="absolute inset-x-0 inset-y-px bg-white/90"
        />
      )}
      {backdrop}
      <div className="relative">{children}</div>
    </li>
  );
}
