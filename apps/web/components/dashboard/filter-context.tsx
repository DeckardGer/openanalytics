"use client";

import { useParams, usePathname } from "next/navigation";
import * as React from "react";
import { useAnalyticsInterval } from "@/components/dashboard/interval-context";
import { Button } from "@/components/ui/button";
import {
  FILTER_DIMENSIONS,
  hasFilterValue,
  parseFilters,
  restrictClauses,
  serializeFilters,
  withClause,
  withFilterValue,
  withoutClause,
  withoutFilterValues,
  type FilterClause,
  type FilterDimension,
  type FilterOperator,
} from "@/lib/analytics-filters";
import { screenTakesFilters } from "@/lib/filter-screens";
import { cn } from "@/lib/utils";

/**
 * A screen's active session filter: one provider per screen, the same shape
 * as the interval: every filtered card reads the same clauses, so adding a
 * chip refetches them together.
 *
 * **The URL is the durable copy.** The serialized `filters` value is written
 * into the page URL verbatim, so a filtered view survives a reload and can
 * be pasted to a teammate; the server normalizes clause and value order
 * internally, so two orders of the same chips are one cache entry and the
 * shared link is cheap for its second reader. The write goes through
 * `history.replaceState` rather than the router: nothing about the route
 * changes, no server component needs to re-render, and reading the initial
 * value straight off `location.search` keeps `useSearchParams`, and the
 * Suspense boundary it demands, out of the tree entirely.
 *
 * The chips themselves render in the tab bar's filter tray (`TabBar`),
 * which is why the provider sits in the site layout: the cards and the bar
 * are different trees, and this is the one ancestor both share. The screens
 * that read through it are the overview, the funnels and Revenue
 * (`screenTakesFilters`).
 *
 * A clause is added two ways. A row press (`addFilter`) says "this one too":
 * the value joins the chip its dimension already has, and with the exclude
 * modifier it joins the "is not" chip instead. The builder (`addClause`)
 * states a whole clause, which is the only way to say `contains` and the
 * only way to require two pages of one visit.
 *
 * `dimensions` is what the screen may filter by. The dashboard takes the
 * whole vocabulary; a public share takes only the dimensions of the surfaces
 * it publishes, and a clause outside them is dropped on the way in rather
 * than sent to be refused.
 *
 * Screens without the provider get the inert fallback: no chips, `addFilter`
 * refuses, and the rows that would add one render as plain rows. Filtering is
 * a capability the screen declares, not a default every list inherits.
 */

type FilterContextValue = {
  clauses: readonly FilterClause[];
  /** The wire value for the filtered reads; `undefined` = unfiltered. */
  filtersParam: string | undefined;
  /** Whether anything is active: the empty-state and chip-row switch. */
  active: boolean;
  /** Whether this screen filters at all; rows read it to become clickable. */
  enabled: boolean;
  /** The dimensions this screen may filter by. */
  dimensions: readonly FilterDimension[];
  /** Whether rows of `dimension` are filter doors on this screen. */
  filters: (dimension: FilterDimension) => boolean;
  /**
   * Whether a value is already in its dimension's chip. A row asks before
   * offering itself: adding what is already there is a no-op, and a row that
   * underlines and takes the press anyway claims to do something it will not.
   * Under an active filter the card is redrawn from the filtered read, so the
   * rows still standing are largely the ones already selected, which is
   * exactly where the empty press would land.
   */
  hasValue: (
    dimension: FilterDimension,
    value: string,
    operator?: FilterOperator
  ) => boolean;
  /** A row press: the value joins its dimension's chip. */
  addFilter: (
    dimension: FilterDimension,
    value: string,
    operator?: FilterOperator
  ) => void;
  /** The builder's add: one whole clause. */
  addClause: (clause: FilterClause) => void;
  /** One chip's remove: the values it stands for, the clause kept. */
  removeValues: (index: number, values: readonly string[]) => void;
  removeClause: (index: number) => void;
  clearFilters: () => void;
};

const INERT: FilterContextValue = {
  clauses: [],
  filtersParam: undefined,
  active: false,
  enabled: false,
  dimensions: [],
  filters: () => false,
  hasValue: () => false,
  addFilter: () => {},
  addClause: () => {},
  removeValues: () => {},
  removeClause: () => {},
  clearFilters: () => {},
};

const FilterContext = React.createContext<FilterContextValue>(INERT);

export function useAnalyticsFilters(): FilterContextValue {
  return React.useContext(FilterContext);
}

/**
 * A row's press handler for `dimension`, or `undefined` when the row is not
 * a filter door: the screen does not filter by it, or the value is already
 * in both chips it could join. The modifier (`exclude`) is the Alt key on
 * the press, and it puts the value in the "is not" chip.
 */
export function useRowFilter(): (
  dimension: FilterDimension,
  value: string
) => ((modifiers: { exclude: boolean }) => void) | undefined {
  const { filters, hasValue, addFilter } = useAnalyticsFilters();
  return React.useCallback(
    (dimension, value) => {
      if (!filters(dimension)) return undefined;
      if (hasValue(dimension, value, "is")) return undefined;
      return ({ exclude }) =>
        addFilter(dimension, value, exclude ? "is_not" : "is");
    },
    [filters, hasValue, addFilter]
  );
}

const subscribeNever = () => () => {};

export function FilterProvider({
  children,
  dimensions = FILTER_DIMENSIONS,
}: {
  children: React.ReactNode;
  dimensions?: readonly FilterDimension[];
}) {
  /**
   * The URL's filters, read once on arrival; Back and Forward are followed
   * by the `popstate` listener below rather than by this snapshot. Cached in
   * a ref so the snapshot stays identical across renders, because our own
   * `replaceState` writes would otherwise change it mid-life and trip
   * React's snapshot-consistency check. The server snapshot is `null` (no URL to read), and the
   * post-hydration pass picks the real value up, the same pattern the
   * interval's storage read uses: no mismatch, no flash of someone else's
   * filters.
   */
  const initialRef = React.useRef<string | null>(null);
  const initialSearch = React.useSyncExternalStore(
    subscribeNever,
    () => {
      if (initialRef.current === null) {
        initialRef.current = window.location.search;
      }
      return initialRef.current;
    },
    () => null
  );
  const fromUrl = React.useMemo(
    () =>
      initialSearch === null
        ? []
        : parseFilters(new URLSearchParams(initialSearch).get("filters")),
    [initialSearch]
  );

  // `null` = never edited this visit: the URL's value applies. Edits take
  // over from the first one and the URL follows them from then on.
  const [edited, setEdited] = React.useState<readonly FilterClause[] | null>(
    null
  );
  // Restricted on every read rather than once: a share's published surfaces
  // arrive after the first render, and a clause they do not cover must stop
  // being sent the moment that is known.
  const clauses = React.useMemo(
    () => restrictClauses(edited ?? fromUrl, dimensions),
    [edited, fromUrl, dimensions]
  );
  const filtersParam = React.useMemo(
    () => serializeFilters(clauses),
    [clauses]
  );

  const writeUrl = React.useCallback((next: readonly FilterClause[]) => {
    const url = new URL(window.location.href);
    const serialized = serializeFilters(next);
    if (serialized === undefined) url.searchParams.delete("filters");
    else url.searchParams.set("filters", serialized);
    window.history.replaceState(window.history.state, "", url);
  }, []);

  /**
   * One edit: the next set from the current one, mirrored into the URL.
   *
   * "Current" is read from a ref rather than from the render's closure,
   * because one press can be several edits: a Sources row folds every host
   * it stands for, and adds them one after another before React has rendered
   * the first. From the closure each would start from the same set and only
   * the last host would survive.
   */
  const latest = React.useRef(clauses);
  React.useEffect(() => {
    latest.current = clauses;
  }, [clauses]);
  /**
   * The set survives moving between screens (this provider sits in the site
   * layout), but the URL does not: a tab is a plain link, so arriving on the
   * funnels from a filtered overview, or coming back, lands on a URL with no
   * `filters` in it while the chips are still on. Written back on arrival at
   * a screen the filter describes, so a reload there, or the link pasted to
   * a teammate, keeps the slice the screen is showing. A public share has no
   * `site` segment and no second screen, and is left alone.
   */
  const pathname = usePathname();
  const site = useParams<{ site?: string }>()?.site;
  React.useEffect(() => {
    if (site === undefined || latest.current.length === 0) return;
    if (!screenTakesFilters(pathname, `/dashboard/${site}`)) return;
    if (new URLSearchParams(window.location.search).has("filters")) return;
    writeUrl(latest.current);
  }, [pathname, site, writeUrl]);

  /**
   * Back and Forward. Every edit is written into the entry it was made on,
   * so each history entry carries the filters its screen was showing, and
   * walking back to one brings its filters back: the chips never keep the
   * set of the entry the person left while the address says another.
   *
   * Only on the screens the filter describes. An entry of any other screen
   * (settings, realtime) never carries `filters`, which says nothing about
   * the chips, so they stay as they are for the next filtered screen. On a
   * filtered screen an entry without `filters` was showing none, and the
   * chips clear. A public share has no `site` segment and one screen, and
   * always follows its address.
   */
  React.useEffect(() => {
    const decode = (value: string) => {
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    };
    const onPopState = () => {
      if (
        site !== undefined &&
        !screenTakesFilters(
          decode(window.location.pathname),
          `/dashboard/${decode(site)}`
        )
      ) {
        return;
      }
      const next = parseFilters(
        new URLSearchParams(window.location.search).get("filters")
      );
      latest.current = restrictClauses(next, dimensions);
      setEdited(next);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [site, dimensions]);

  const edit = React.useCallback(
    (change: (current: readonly FilterClause[]) => readonly FilterClause[]) => {
      const current = latest.current;
      const next = change(current);
      if (next === current) return;
      latest.current = next;
      writeUrl(next);
      setEdited(next);
    },
    [writeUrl]
  );

  const filters = React.useCallback(
    (dimension: FilterDimension) => dimensions.includes(dimension),
    [dimensions]
  );

  const hasValue = React.useCallback(
    (dimension: FilterDimension, value: string, operator: FilterOperator = "is") =>
      hasFilterValue(clauses, dimension, value, operator),
    [clauses]
  );

  const addFilter = React.useCallback(
    (dimension: FilterDimension, value: string, operator: FilterOperator = "is") => {
      if (!dimensions.includes(dimension)) return;
      edit((current) => withFilterValue(current, dimension, value, operator));
    },
    [dimensions, edit]
  );

  const addClause = React.useCallback(
    (clause: FilterClause) => {
      if (!dimensions.includes(clause.dimension)) return;
      edit((current) => withClause(current, clause));
    },
    [dimensions, edit]
  );

  const removeValues = React.useCallback(
    (index: number, values: readonly string[]) => {
      edit((current) => withoutFilterValues(current, index, values));
    },
    [edit]
  );

  const removeClause = React.useCallback(
    (index: number) => {
      edit((current) => withoutClause(current, index));
    },
    [edit]
  );

  const clearFilters = React.useCallback(() => {
    edit(() => []);
  }, [edit]);

  const value = React.useMemo(
    () => ({
      clauses,
      filtersParam,
      active: clauses.length > 0,
      enabled: dimensions.length > 0,
      dimensions,
      filters,
      hasValue,
      addFilter,
      addClause,
      removeValues,
      removeClause,
      clearFilters,
    }),
    [
      clauses,
      filtersParam,
      dimensions,
      filters,
      hasValue,
      addFilter,
      addClause,
      removeValues,
      removeClause,
      clearFilters,
    ]
  );

  return (
    <FilterContext.Provider value={value}>{children}</FilterContext.Provider>
  );
}

/* --------------------------------------------------------------------- */
/* The cards a filter cannot reach                                       */
/* --------------------------------------------------------------------- */

/**
 * The mark a card wears while the screen is filtered and the card is not.
 *
 * A filter is never ignored silently: the reads that cannot apply one
 * (web vitals, ad spend, subscriptions, the realtime feed) refuse it on the
 * server, and their cards never send it. Revenue is not one of them: it
 * follows the filter, and `RevenueFilterNote` says what that left out. That leaves a card showing the
 * whole site beside cards showing a slice of it, which is honest only if it
 * says so. `why` is the one-line reason, on hover.
 */
export function UnfilteredBadge({
  why,
  label = "not filtered",
}: {
  why: string;
  /** What the mark reads. "whole site" where the card says what it IS. */
  label?: string;
}) {
  const { active } = useAnalyticsFilters();
  if (!active) return null;
  return (
    <span
      className="cursor-help whitespace-nowrap rounded-full bg-secondary px-1.5 py-0.5 text-[11px] font-normal leading-4 text-muted-foreground"
      title={why}
    >
      {label}
    </span>
  );
}

/**
 * Greys an unfiltered card's body while a filter is on, so the eye reads it
 * as a different statement from the filtered cards around it before it reads
 * the badge. The content stays live and readable: it is still true, it is
 * just about everybody.
 */
export function UnfilteredBody({ children }: { children: React.ReactNode }) {
  const { active } = useAnalyticsFilters();
  return (
    <div
      className={cn(
        "h-full transition-[opacity,filter] duration-200",
        active && "opacity-55 grayscale"
      )}
    >
      {children}
    </div>
  );
}

/* --------------------------------------------------------------------- */
/* The RANGE_TOO_LARGE recovery                                          */
/* --------------------------------------------------------------------- */

/**
 * What a filtered card shows for `400 RANGE_TOO_LARGE`, in place of the
 * generic error panel. A filtered read is answered from the event and
 * session facts rather than a rollup, so it covers at most 92 days while
 * the unfiltered report answers a year. Which means there are exactly two
 * honest ways out, and both are buttons: narrow to the last 90 days with
 * the chips kept, or clear the chips and keep the range. Neither is "try
 * again", because the same request would refuse the same way.
 */
export function FilteredRangePanel({ className }: { className?: string }) {
  const { setInterval } = useAnalyticsInterval();
  const { clearFilters } = useAnalyticsFilters();

  return (
    <div
      className={cn(
        "flex h-full flex-col items-center justify-center gap-2 px-6 py-8 text-center",
        className
      )}
      role="alert"
    >
      <p className="text-sm font-medium">Too long for a filtered view</p>
      <p className="max-w-72 text-sm leading-6 text-muted-foreground">
        A filtered view covers at most 92 days. The full range is still there
        without the filters.
      </p>
      <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
        <Button
          onClick={() => setInterval("90d")}
          size="sm"
          variant="secondary"
        >
          Show the last 90 days
        </Button>
        <Button onClick={clearFilters} size="sm" variant="ghost">
          Clear filters
        </Button>
      </div>
    </div>
  );
}
