"use client";

import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  PinIcon,
  PinOffIcon,
  Tick02Icon,
} from "hugeicons-react";
import { AnimatePresence, motion } from "motion/react";
import { useParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { MoreVerticalCircleIcon } from "@/components/icons/hugeicons";
import {
  INTERVALS as ALL_INTERVALS,
  useAnalyticsInterval,
  type IntervalKey,
} from "@/components/dashboard/interval-context";
import { useSiteSummary } from "@/components/dashboard/site-summary-context";
import { LIVE_API } from "@/lib/api-config";
import { useSession } from "@/lib/auth-client";
import {
  arrangeRanges,
  movePin,
  NO_PINS,
  parsePinnedRanges,
  pinnedRangesKey,
  setCollapsed,
  togglePin,
  type PinnedRanges,
} from "@/lib/pinned-ranges";
import { cn } from "@/lib/utils";

const SPRING = { type: "spring", stiffness: 550, damping: 38 } as const;
/** Snappy glide for the hover highlight — near-instant, no lag. */
const HOVER_TRANSITION = { duration: 0.04, ease: "easeOut" } as const;

const itemClass =
  "group relative flex w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-3 py-2 text-left text-sm text-white/90 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-white/40";

/** The small pin / move buttons beside a range. Pointer affordances: the
 * keyboard does the same from the range itself (P, Alt+↑/↓), so these stay
 * out of the tab order and the menu's arrow-key order. */
const sideButtonClass =
  "relative flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/50 outline-none transition-[color,background-color,opacity] hover:bg-white/10 hover:text-white";

/** How a row's hidden pin / move controls come into view: under the
 * pointer, while the row holds keyboard focus (they say what P and Alt+↑/↓
 * will do), and always on a screen with no hover at all, where "under the
 * pointer" never happens and a touch is the only way to reach them. */
const revealClass =
  "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 [@media(hover:none)]:opacity-100";

/** Sliding hover highlight shared per panel via layoutId. */
function Highlight() {
  return (
    <motion.span
      layoutId="interval-select-hover"
      transition={HOVER_TRANSITION}
      aria-hidden="true"
      className="absolute inset-0 rounded-[10px] bg-white/10"
    />
  );
}

/* --------------------------------------------------------------------- */
/* Pinned ranges: per user, per site, this browser (`lib/pinned-ranges`)  */
/* --------------------------------------------------------------------- */

const KNOWN_KEYS: readonly string[] = ALL_INTERVALS.map((range) => range.key);

/** Every mounted picker re-reads on a write; another tab's write arrives as
 * a `storage` event. */
const pinListeners = new Set<() => void>();
/** Where pins live when the browser refuses storage: this page's lifetime. */
const pinMemory = new Map<string, string>();

function subscribePins(listener: () => void) {
  pinListeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    pinListeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

/**
 * The page's own copy wins while it exists: it is only there because the
 * last write was refused, so storage holds an older set (or none). A later
 * write that lands removes it, and storage is the copy again.
 */
function readPins(key: string): string | null {
  const unsaved = pinMemory.get(key);
  if (unsaved !== undefined) return unsaved;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writePins(key: string, prefs: PinnedRanges) {
  const raw = JSON.stringify(prefs);
  try {
    window.localStorage.setItem(key, raw);
    pinMemory.delete(key);
  } catch {
    pinMemory.set(key, raw);
  }
  for (const listener of pinListeners) listener();
}

type Pins = {
  enabled: boolean;
  prefs: PinnedRanges;
  update: (change: (current: PinnedRanges) => PinnedRanges) => void;
};

const NO_PINNING: Pins = { enabled: false, prefs: NO_PINS, update: () => {} };

/**
 * The signed-in person's pins for `siteId`. Keyed by the site's id, not its
 * address: a slug can be renamed, and the pins belong to the site. Disabled
 * while the session or the site is still being asked about; mock mode has
 * no session and pins as one stand-in user.
 */
function usePinnedRanges(siteId: string | null): Pins {
  const { data: session } = useSession();
  const userId = session?.user?.id ?? (LIVE_API ? null : "mock");
  const storageKey =
    userId === null || siteId === null
      ? null
      : pinnedRangesKey(userId, siteId);

  const raw = useSyncExternalStore(
    subscribePins,
    () => (storageKey === null ? null : readPins(storageKey)),
    () => null
  );
  const prefs = useMemo(() => parsePinnedRanges(raw, KNOWN_KEYS), [raw]);

  const update = useCallback(
    (change: (current: PinnedRanges) => PinnedRanges) => {
      if (storageKey === null) return;
      const current = parsePinnedRanges(readPins(storageKey), KNOWN_KEYS);
      const next = change(current);
      if (next !== current) writePins(storageKey, next);
    },
    [storageKey]
  );

  return useMemo(
    () => ({ enabled: storageKey !== null, prefs, update }),
    [storageKey, prefs, update]
  );
}

/* --------------------------------------------------------------------- */
/* The picker                                                             */
/* --------------------------------------------------------------------- */

/** Every focusable entry of the open menu, in order: the arrow keys' list. */
const MENU_ITEM_SELECTOR =
  '[role="menuitemradio"],[role="menuitem"],[role="menuitemcheckbox"]:not([aria-disabled="true"])';

/**
 * The screen's range picker. Pinning is a site dashboard's: the public share
 * board (no `site` segment) gets the plain menu, and never asks who is
 * signed in, because its reader is not this site's user and the share page
 * makes no session request of its own.
 */
export function IntervalSelect() {
  const site = useParams<{ site?: string }>()?.site;
  return site === undefined ? (
    <IntervalMenu pins={NO_PINNING} />
  ) : (
    <PinnableIntervalSelect />
  );
}

function PinnableIntervalSelect() {
  // The site summary the lifecycle gate reads for every site screen.
  const siteId = useSiteSummary().site?.site_id ?? null;
  return <IntervalMenu pins={usePinnedRanges(siteId)} />;
}

/**
 * Interval picker in the shared dropdown language: dark panel, spring
 * scale/fade, gliding hover highlight, tick on the active row. The value
 * lives in the screen's IntervalProvider — picking one refetches every
 * analytics panel on the page together.
 *
 * On a site's own dashboard the ranges can be pinned: the pinned ones lead
 * the menu in the person's own order, and "Pinned only" folds the rest
 * behind a "More". The keyboard does all of it from the range rows — the
 * arrow keys walk the menu, P pins or unpins, Alt+↑/↓ moves a pinned range —
 * and the hint line at the foot of the menu says so.
 */
function IntervalMenu({ pins }: { pins: Pins }) {
  const [open, setOpen] = useState(false);
  const {
    interval: value,
    setInterval: setValue,
    // The screen's own list, not every interval that exists: a surface may
    // withhold one it cannot serve.
    intervals: INTERVALS,
  } = useAnalyticsInterval();
  const [hovered, setHovered] = useState<string | null>(null);
  // "More" pressed on a collapsed menu: the rest shows until it closes.
  const [showMore, setShowMore] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  // The range to focus after the next render: pinning moves a row between
  // groups, and focus has to follow it there.
  const focusAfterRender = useRef<string | null>(null);
  // The entry that last held focus: the menu's one tab stop (roving
  // tabindex). Every other entry is -1, so Tab leaves the menu in one step
  // and cannot land on a row of a menu that is animating away.
  const [focusedEntry, setFocusedEntry] = useState<string | null>(null);
  // What the last pin edit did, for the polite live region: a row moving
  // between groups is otherwise silent to a screen reader.
  const [announcement, setAnnouncement] = useState("");

  const { pinned, rest } = useMemo(
    () => arrangeRanges(INTERVALS, pins.enabled ? pins.prefs : NO_PINS),
    [INTERVALS, pins.enabled, pins.prefs]
  );
  const collapsed = pins.enabled && pins.prefs.collapsed && pinned.length > 0;
  const restShown = !collapsed || showMore;

  const close = useCallback((returnFocus = false) => {
    setOpen(false);
    setHovered(null);
    setShowMore(false);
    setFocusedEntry(null);
    if (returnFocus) triggerRef.current?.focus();
  }, []);

  // Close on outside click or Escape
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close(true);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, close]);

  const focusRange = useCallback((range: string | null) => {
    const menu = menuRef.current;
    if (!menu) return;
    const row =
      (range === null
        ? null
        : menu.querySelector<HTMLElement>(`[data-range="${range}"]`)) ??
      menu.querySelector<HTMLElement>(MENU_ITEM_SELECTOR);
    if (row && document.activeElement !== row) row.focus();
  }, []);

  // Opening focuses the active range, or the menu's first entry when the
  // active one is folded away.
  useEffect(() => {
    if (open) focusRange(value);
    // Only on opening: `value` changing closes the menu anyway.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // After a keyboard pin edit or "More", focus follows the row it was on,
  // wherever the rows have moved to. A pointer edit leaves focus alone.
  useEffect(() => {
    if (!open || focusAfterRender.current === null) return;
    const target = focusAfterRender.current;
    focusAfterRender.current = null;
    focusRange(target);
  }, [open, pins.prefs, showMore, focusRange]);

  const labelOf = (range: string) =>
    ALL_INTERVALS.find((interval) => interval.key === range)?.label ?? range;

  /** One pin edit, and the sentence the live region says about it. */
  const edit = (
    change: (prefs: PinnedRanges) => PinnedRanges,
    describe: (before: PinnedRanges, after: PinnedRanges) => string
  ) => {
    pins.update((prefs) => {
      const next = change(prefs);
      setAnnouncement(describe(prefs, next));
      return next;
    });
  };

  /** Pin or unpin; unpinning in a collapsed menu shows the rest, so the
   * range does not vanish from under the pointer or the focus. */
  const toggle = (range: string) => {
    if (collapsed && pins.prefs.pinned.includes(range)) setShowMore(true);
    edit(
      (prefs) => togglePin(prefs, range),
      (_, after) =>
        `${labelOf(range)} ${after.pinned.includes(range) ? "pinned" : "unpinned"}.`
    );
  };

  const move = (range: string, delta: -1 | 1) => {
    edit(
      (prefs) => movePin(prefs, range, delta),
      (before, after) =>
        after === before
          ? `${labelOf(range)} is already ${delta < 0 ? "first" : "last"}.`
          : `${labelOf(range)} moved to position ${
              after.pinned.indexOf(range) + 1
            } of ${after.pinned.length}.`
    );
  };

  // The entries in menu order, for the one tab stop: the focused one while
  // it is still drawn, else the active range, else the first.
  const entries = [
    ...pinned.map((interval) => interval.key),
    ...(restShown
      ? rest.map((interval) => interval.key)
      : rest.length > 0
        ? ["more"]
        : []),
    ...(pins.enabled && pinned.length > 0 ? ["collapse"] : []),
  ];
  const tabStop =
    focusedEntry !== null && entries.includes(focusedEntry)
      ? focusedEntry
      : entries.includes(value)
        ? value
        : (entries[0] ?? null);
  const tabIndexOf = (entry: string) => (entry === tabStop ? 0 : -1);

  const current =
    INTERVALS.find((interval) => interval.key === value) ?? INTERVALS[0];

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const menu = menuRef.current;
    if (!menu) return;
    const items = [...menu.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR)];
    const index = items.indexOf(document.activeElement as HTMLElement);
    const range = (document.activeElement as HTMLElement | null)?.dataset
      .range as IntervalKey | undefined;

    if (pins.enabled && range !== undefined) {
      if (
        (event.key === "p" || event.key === "P") &&
        !event.altKey &&
        !event.metaKey &&
        !event.ctrlKey
      ) {
        event.preventDefault();
        focusAfterRender.current = range;
        toggle(range);
        return;
      }
      if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
        event.preventDefault();
        focusAfterRender.current = range;
        move(range, event.key === "ArrowUp" ? -1 : 1);
        return;
      }
    }

    let next: number | null = null;
    if (event.key === "ArrowDown") next = index < 0 ? 0 : (index + 1) % items.length;
    else if (event.key === "ArrowUp")
      next = index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    else if (event.key === "Tab") {
      // A menu is one stop in the page's tab order: Tab leaves it.
      close();
      return;
    }
    if (next !== null && items[next]) {
      event.preventDefault();
      items[next].focus();
    }
  };

  const renderRange = (interval: (typeof INTERVALS)[number], pinnedIndex: number) => {
    const isActive = interval.key === value;
    const isPinned = pinnedIndex >= 0;
    return (
      <div className="group/row relative flex items-center gap-0.5" key={interval.key} role="none">
        <button
          type="button"
          role="menuitemradio"
          aria-checked={isActive}
          aria-keyshortcuts={
            pins.enabled ? (isPinned ? "P Alt+ArrowUp Alt+ArrowDown" : "P") : undefined
          }
          data-range={interval.key}
          onClick={() => {
            setValue(interval.key);
            close(true);
          }}
          onFocus={() => {
            setHovered(interval.key);
            setFocusedEntry(interval.key);
          }}
          onMouseEnter={() => setHovered(interval.key)}
          className={itemClass}
          tabIndex={tabIndexOf(interval.key)}
        >
          {hovered === interval.key && <Highlight />}
          <span className="relative flex-1 font-medium">{interval.label}</span>
          {isActive && <Tick02Icon className="relative size-4 text-white/70" />}
        </button>
        {pins.enabled ? (
          <span
            className="flex shrink-0 items-center"
            onMouseEnter={() => setHovered(interval.key)}
          >
            {isPinned ? (
              <span
                className={cn("flex transition-opacity", revealClass)}
                data-reveal=""
              >
                <button
                  aria-label={`Move ${interval.label} up`}
                  className={cn(sideButtonClass, pinnedIndex === 0 && "invisible")}
                  onClick={() => move(interval.key, -1)}
                  tabIndex={-1}
                  type="button"
                >
                  <ArrowUp01Icon className="size-3.5" />
                </button>
                <button
                  aria-label={`Move ${interval.label} down`}
                  className={cn(
                    sideButtonClass,
                    pinnedIndex === pinned.length - 1 && "invisible"
                  )}
                  onClick={() => move(interval.key, 1)}
                  tabIndex={-1}
                  type="button"
                >
                  <ArrowDown01Icon className="size-3.5" />
                </button>
              </span>
            ) : null}
            <button
              aria-label={isPinned ? `Unpin ${interval.label}` : `Pin ${interval.label}`}
              aria-pressed={isPinned}
              className={cn(
                sideButtonClass,
                isPinned ? "text-white/70" : revealClass
              )}
              data-reveal={isPinned ? undefined : ""}
              onClick={() => toggle(interval.key)}
              tabIndex={-1}
              type="button"
            >
              {isPinned ? (
                <PinOffIcon className="hidden size-3.5 group-hover/row:block group-focus-within/row:block" />
              ) : null}
              <PinIcon
                className={cn(
                  "size-3.5",
                  isPinned &&
                    "group-hover/row:hidden group-focus-within/row:hidden"
                )}
              />
            </button>
          </span>
        ) : null}
      </div>
    );
  };

  return (
    <div ref={rootRef} className="relative z-20">
      {/* Outside the menu, so it is in the page before anything is said
          into it and outlives the menu closing. */}
      {pins.enabled ? (
        <p aria-live="polite" className="sr-only" role="status">
          {announcement}
        </p>
      ) : null}
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
        onKeyDown={(event) => {
          if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            setOpen(true);
          }
        }}
        className="flex h-8 cursor-pointer items-center gap-1 rounded-full border border-border bg-card pl-3 pr-2 text-sm shadow-xs outline-none transition-colors hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        {current.label}
        <MoreVerticalCircleIcon
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground"
        />
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            key="interval-select"
            ref={menuRef}
            role="menu"
            aria-label="Date range"
            initial={{ opacity: 0, scale: 0.94, y: -6 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: -4, transition: { duration: 0.12 } }}
            transition={SPRING}
            onKeyDown={onMenuKeyDown}
            onMouseLeave={() => setHovered(null)}
            className={cn(
              "absolute right-0 top-full mt-3 origin-top-right rounded-2xl bg-[#26262a] p-1.5 shadow-[0_1px_1px_rgba(0,0,0,0.2),0_16px_40px_rgba(0,0,0,0.28)] ring-1 ring-white/8",
              pins.enabled ? "w-60" : "w-48"
            )}
          >
            {pinned.length > 0 ? (
              <div aria-label="Pinned ranges" role="group">
                {pinned.map((interval, index) => renderRange(interval, index))}
              </div>
            ) : null}
            {pinned.length > 0 && rest.length > 0 && restShown ? (
              <div className="mx-3 my-1 h-px bg-white/8" role="separator" />
            ) : null}
            {restShown ? (
              rest.length > 0 ? (
                <div
                  aria-label={pinned.length > 0 ? "Other ranges" : undefined}
                  role="group"
                >
                  {rest.map((interval) => renderRange(interval, -1))}
                </div>
              ) : null
            ) : rest.length > 0 ? (
              <button
                type="button"
                role="menuitem"
                aria-expanded={false}
                onClick={() => {
                  focusAfterRender.current = rest[0]?.key ?? null;
                  setShowMore(true);
                }}
                onFocus={() => {
                  setHovered("more");
                  setFocusedEntry("more");
                }}
                onMouseEnter={() => setHovered("more")}
                className={cn(itemClass, "text-white/60")}
                tabIndex={tabIndexOf("more")}
              >
                {hovered === "more" && <Highlight />}
                <span className="relative flex-1">More</span>
                <ArrowDown01Icon className="relative size-4 text-white/50" />
              </button>
            ) : null}

            {pins.enabled ? (
              <>
                <div className="mx-3 my-1 h-px bg-white/8" role="separator" />
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={collapsed}
                  aria-disabled={pinned.length === 0}
                  onClick={() => {
                    if (pinned.length === 0) return;
                    setShowMore(false);
                    edit(
                      (prefs) => setCollapsed(prefs, !prefs.collapsed),
                      (_, after) =>
                        after.collapsed
                          ? "Showing pinned ranges only."
                          : "Showing all ranges."
                    );
                  }}
                  onFocus={() => {
                    setHovered("collapse");
                    setFocusedEntry("collapse");
                  }}
                  onMouseEnter={() => setHovered("collapse")}
                  tabIndex={tabIndexOf("collapse")}
                  className={cn(
                    itemClass,
                    "text-white/60",
                    pinned.length === 0 && "cursor-default opacity-50"
                  )}
                  title={pinned.length === 0 ? "Pin a range first" : undefined}
                >
                  {hovered === "collapse" && pinned.length > 0 && <Highlight />}
                  <span className="relative flex-1">Pinned only</span>
                  {collapsed && (
                    <Tick02Icon className="relative size-4 text-white/70" />
                  )}
                </button>
                <p aria-hidden="true" className="px-3 pb-1 pt-1.5 text-[11px] leading-4 text-white/35">
                  P to pin · Alt+↑↓ to reorder
                </p>
              </>
            ) : null}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
