"use client";

import { useAnalyticsFilters } from "@/components/dashboard/filter-context";
import { scaleLinear } from "@visx/scale";
import { motion } from "motion/react";
import * as React from "react";
import { useChartHover, useChartStable, useYScale } from "@/components/charts/chart-context";
import {
  fadeGradientStops,
  resolveFadeSides,
  viewportFadeGradientAttrs,
} from "@/components/charts/fade-edges";
import { useAxisWidth } from "@/components/dashboard/use-axis-width";
import { RIGHT_AXIS_GAP } from "@/lib/chart-axis";
import { liveRevenueState } from "@/components/dashboard/chart-markers";
import { useSiteSummary } from "@/components/dashboard/site-summary-context";
import { useApiResource } from "@/hooks/use-api-resource";
import {
  LIVE_API,
  revenue,
  type AnalyticsRange,
  type RevenueConnectionState,
  type RevenueTimeseriesPoint,
} from "@/lib/api";
import {
  loadChartRevenue,
  revenueBarMax,
  revenueBarParts,
  type ChartGrain,
  type ChartRevenueDeps,
  type RevenueModel,
} from "@/lib/chart-revenue";
import { formatMoneyCompact } from "@/lib/currencies";
import { MOCK_REVENUE_TIMESERIES } from "@/lib/mock";

/**
 * Revenue bars behind the overview chart's traffic: one bar per bucket, its
 * height the bucket's net and refunds on a scale of its own, read off a
 * right-hand axis. Bottom up it is new revenue, recurring revenue and the
 * refunded part (`revenueBarParts` says how a day is shared between them).
 *
 * The rules (who may read, which grain, how days become weeks, which currency)
 * live in `lib/chart-revenue.ts`; this file is the read and the drawing.
 */

/* ------------------------------------------------------------------ */
/* The read                                                            */
/* ------------------------------------------------------------------ */

const LIVE_DEPS: ChartRevenueDeps = {
  // Shared with the breakdown cards: one connection read per site, not one each.
  revenueState: liveRevenueState,
  revenueTimeseries: (siteId, range, options) =>
    revenue.timeseries(siteId, range, options),
};

/** Mock mode: connected, like the revenue card's mock story; the role gate still applies. */
const MOCK_DEPS: ChartRevenueDeps = {
  revenueState: async () => ({ status: "active" }) as RevenueConnectionState,
  revenueTimeseries: async () => MOCK_REVENUE_TIMESERIES,
};

/**
 * The revenue points for the chart's range at `grain`, or `null` for "no
 * bars", and whether that answer is in yet. Reads nothing while `hold` is set
 * ("all time" still finding its start, or the public share board) and waits
 * for the site summary, whose role decides whether revenue is asked for at
 * all.
 *
 * `settled` lets a chart that has been asked to draw revenue as its main
 * series hold its skeleton until it knows, instead of drawing traffic and
 * then swapping.
 */
export function useOverviewRevenue(
  range: AnalyticsRange,
  grain: ChartGrain,
  hold: boolean
): { points: RevenueTimeseriesPoint[] | null; settled: boolean } {
  const summary = useSiteSummary();
  const site = summary.site;
  // The bars follow the screen's filter, like the line they sit behind.
  const { filtersParam } = useAnalyticsFilters();
  const load = React.useCallback(
    async (signal: AbortSignal): Promise<RevenueTimeseriesPoint[] | null> => {
      if (!site || hold) return new Promise<RevenueTimeseriesPoint[] | null>(() => {});
      return loadChartRevenue(
        {
          siteId: site.site_id,
          role: site.role,
          range,
          grain,
          signal,
          ...(filtersParam !== undefined ? { filters: filtersParam } : {}),
        },
        LIVE_API ? LIVE_DEPS : MOCK_DEPS
      );
    },
    [site, range, grain, hold, filtersParam]
  );
  const resource = useApiResource(load);
  return {
    points: resource.status === "ready" ? resource.data : null,
    settled: resource.status !== "loading",
  };
}

/* ------------------------------------------------------------------ */
/* The drawing                                                         */
/* ------------------------------------------------------------------ */

/**
 * Where the bars sit. `secondary` is their own scale behind the traffic,
 * read off a right-hand axis; `primary` is the chart's own y-axis, used when
 * revenue is the series the chart is drawing (the Revenue tile is pressed).
 */
export type RevenueAxisPlacement = "secondary" | "primary";

/**
 * The bars' scale. Secondary: from 0 to a nice value above the tallest bar
 * (net plus its refund); the headroom keeps the tallest bar below the
 * traffic peaks and its axis label clear of the chips above the plot.
 * Primary: the chart's own scale, which the chart sizes to the bars.
 */
function useRevenueScale(model: RevenueModel, placement: RevenueAxisPlacement) {
  const { innerHeight } = useChartStable();
  const primary = useYScale();
  const max = revenueBarMax(model);
  const secondary = React.useMemo(
    () =>
      scaleLinear<number>({
        domain: [0, Math.max(1, max * 1.35)],
        range: [innerHeight, 0],
        nice: 3,
      }),
    [innerHeight, max]
  );
  return placement === "primary" ? primary : secondary;
}

const BAR_FILL = "var(--success)";
/**
 * The bar's weight, the same behind the traffic and as the chart's main series
 * (the Revenue tile pressed): new revenue's fill, recurring revenue's lighter
 * fill of the same green, the refunded part's lighter tint still, and that
 * part's dashed outline.
 */
const BAR_TONE = { fill: 0.3, recurringFill: 0.13, refundFill: 0.06, refundStroke: 0.6 } as const;
/** Every bar's corners, top and bottom, whatever parts it stacks. */
const BAR_CORNER = 3;
/** How a bar brightens or dims as the cursor reaches or leaves its day. */
const BAR_HOVER_TRANSITION = "opacity 200ms ease-out";
/** At most this wide, and never more than 60% of a bucket. */
const MAX_BAR_WIDTH = 24;
/** The bar's outer top corners. */
const BAR_RADIUS = 2;
/** A new or recurring part never shrinks below this, so a sliver still shows. */
const MIN_PART_HEIGHT = 2;
/** A refunded part never shrinks below this, so its dashed top still shows. */
const MIN_REFUND_HEIGHT = 3;

const round = (value: number) => Math.round(value * 100) / 100;

/**
 * A bar's outline from `bottom` up to `top`, with only its top corners
 * rounded, and left open along the bottom: a fill closes it, a stroke
 * draws the sides and the top and never a line across the bar.
 */
function barOutline(x: number, width: number, top: number, bottom: number, radius: number): string {
  const r = round(Math.max(0, Math.min(radius, width / 2, bottom - top)));
  const [l, rt, t, b] = [round(x), round(x + width), round(top), round(bottom)];
  if (r === 0) return `M${l},${b} V${t} H${rt} V${b}`;
  return (
    `M${l},${b} V${round(top + r)} A${r},${r} 0 0 1 ${round(x + r)},${t} ` +
    `H${round(x + width - r)} A${r},${r} 0 0 1 ${rt},${round(top + r)} V${b}`
  );
}

/**
 * One bucket's bar as one shape in up to three parts, stacked from the
 * baseline: new revenue, recurring revenue straight on top of it, and the
 * refunded part on top of that. Heights are in pixels; a part of height 0 is
 * not there and is null. Only the topmost part's outer corners are round, so
 * every joint is square and the parts read as one bar. A part that is there
 * but under a pixel or two keeps a minimum height (the refund a little more,
 * for its dashed top), and the parts above it still stand on it.
 */
export function revenueBarShape({
  x,
  width,
  baseline,
  newHeight,
  recurringHeight,
  refundHeight,
}: {
  x: number;
  width: number;
  baseline: number;
  newHeight: number;
  recurringHeight: number;
  refundHeight: number;
}): { new: string | null; recurring: string | null; refund: string | null } {
  const heights = [
    newHeight > 0 ? Math.max(newHeight, MIN_PART_HEIGHT) : 0,
    recurringHeight > 0 ? Math.max(recurringHeight, MIN_PART_HEIGHT) : 0,
    refundHeight > 0 ? Math.max(refundHeight, MIN_REFUND_HEIGHT) : 0,
  ];
  const topmost = heights.findLastIndex((height) => height > 0);
  let bottom = baseline;
  const [fresh, recurring, refund] = heights.map((height, index) => {
    if (height === 0) return null;
    const top = bottom - height;
    const path = barOutline(x, width, top, bottom, index === topmost ? BAR_RADIUS : 0);
    bottom = top;
    return path;
  });
  return { new: fresh ?? null, recurring: recurring ?? null, refund: refund ?? null };
}

/** The height a bar's parts stack to, minimums included, as `revenueBarShape` draws them. */
export function barStackHeight({
  newHeight,
  recurringHeight,
  refundHeight,
}: {
  newHeight: number;
  recurringHeight: number;
  refundHeight: number;
}): number {
  return (
    (newHeight > 0 ? Math.max(newHeight, MIN_PART_HEIGHT) : 0) +
    (recurringHeight > 0 ? Math.max(recurringHeight, MIN_PART_HEIGHT) : 0) +
    (refundHeight > 0 ? Math.max(refundHeight, MIN_REFUND_HEIGHT) : 0)
  );
}

/**
 * A bar's opacity on each of its two layers. Every bar is drawn twice: once
 * under the plot's edge fade, and once outside it. At rest the faded copy
 * shows. While the chart is hovered the hovered day crossfades to its unfaded
 * copy at full strength, so it stands out even at the plot's faded ends; the
 * days either side crossfade to theirs too, halfway between full and the dim;
 * and the rest dim the way the lines do.
 *
 * `distance` is how many days this bar is from the hovered one, or null when
 * nothing is hovered.
 */
export function barLayerOpacity(
  layer: "faded" | "lit",
  distance: number | null,
  hoverDimOpacity: number
): number {
  // The hovered day and the days either side come off the edge fade
  // together, so at the plot's ends they read as they do in the middle.
  const lifted = distance !== null && distance <= 1;
  if (layer === "lit") {
    if (!lifted) return 0;
    return distance === 0 ? 1 : (1 + hoverDimOpacity) / 2;
  }
  if (distance === null) return 1;
  return lifted ? 0 : hoverDimOpacity;
}

const SERIES_PHASES = new Set(["revealing", "ready", "exitingReady"]);

/**
 * The bars. Drawn as a series layer, so they ride the chart's left-to-right
 * reveal and its scrub dim; put them before the areas to sit behind them.
 * Bars that arrive after the reveal fade in instead of popping.
 */
export function RevenueBars({
  model,
  visible,
  placement = "secondary",
  hoverDimOpacity = 1,
}: {
  model: RevenueModel;
  visible: boolean;
  placement?: RevenueAxisPlacement;
  /** What the other days' bars fade to while the chart is hovered, as the series do. */
  hoverDimOpacity?: number;
}) {
  const { data, xAccessor, xScale, innerWidth, columnWidth, chartPhase } =
    useChartStable();
  const yScale = useRevenueScale(model, placement);
  const tone = BAR_TONE;
  const uid = React.useId().replace(/:/g, "");
  const { tooltipData } = useChartHover();
  if (!SERIES_PHASES.has(chartPhase) || model.buckets.size === 0) return null;
  const fadeMaskId = `${uid}-bars-fade`;

  const slot = columnWidth > 0 ? columnWidth : innerWidth;
  const barWidth = Math.max(2, Math.min(slot * 0.6, MAX_BAR_WIDTH));
  const baseline = yScale(0) ?? 0;
  const hoveredIndex = tooltipData ? tooltipData.index : null;

  return (
    <motion.g
      animate={{ opacity: visible ? 1 : 0 }}
      initial={{ opacity: 0 }}
      pointerEvents="none"
      transition={{ duration: 0.2, ease: "easeOut" }}
    >
      {/* The same edge fade the traffic lines and areas have (`fadeEdges`):
          the bars thin out over the plot's first and last 15% with them. */}
      <defs>
        <linearGradient id={`${fadeMaskId}-g`} {...viewportFadeGradientAttrs(innerWidth)}>
          {fadeGradientStops(resolveFadeSides(true)).map((stop) => (
            <stop
              key={stop.offset}
              offset={stop.offset}
              stopColor="white"
              stopOpacity={stop.opacity}
            />
          ))}
        </linearGradient>
        <mask
          height={20_000}
          id={fadeMaskId}
          maskUnits="userSpaceOnUse"
          width={innerWidth}
          x={0}
          y={-10_000}
        >
          <rect
            fill={`url(#${fadeMaskId}-g)`}
            height={20_000}
            width={innerWidth}
            x={0}
            y={-10_000}
          />
        </mask>
      </defs>
      <g mask={`url(#${fadeMaskId})`}>
        {data.map((point, index) => bar(point, index, "faded"))}
      </g>
      <g>{data.map((point, index) => bar(point, index, "lit"))}</g>
    </motion.g>
  );

  function bar(point: (typeof data)[number], index: number, layer: "faded" | "lit") {
        const date = xAccessor(point);
        const bucket = model.buckets.get(date.getTime());
        if (!bucket) return null;
        // Negative net (refunds over charges) has no kept part; the refunded
        // part still shows what went back.
        const parts = revenueBarParts(bucket);
        const kept = parts.newMinor + parts.recurringMinor;
        if (kept + parts.refundMinor <= 0) return null;
        const centre = xScale(date) ?? 0;
        // The plot runs edge to edge: keep the first and last bars whole.
        const x = Math.min(Math.max(centre - barWidth / 2, 0), innerWidth - barWidth);
        const at = (minor: number) => yScale(minor) ?? baseline;
        const heights = {
          newHeight: parts.newMinor > 0 ? baseline - at(parts.newMinor) : 0,
          recurringHeight: parts.recurringMinor > 0 ? at(parts.newMinor) - at(kept) : 0,
          refundHeight: parts.refundMinor > 0 ? at(kept) - at(kept + parts.refundMinor) : 0,
        };
        const shape = revenueBarShape({ x, width: barWidth, baseline, ...heights });
        const stackHeight = barStackHeight(heights);
        const clipId = `${uid}-${layer}-${bucket.startMs}`;
        const opacity = barLayerOpacity(
          layer,
          hoveredIndex === null ? null : Math.abs(index - hoveredIndex),
          hoverDimOpacity
        );
        return (
          <g
            clipPath={`url(#${clipId})`}
            data-revenue-bar={layer === "faded" ? "" : undefined}
            data-revenue-bar-lit={layer === "lit" ? "" : undefined}
            key={bucket.startMs}
            style={{ opacity, transition: BAR_HOVER_TRANSITION }}
          >
            {/* The whole bar's rounding, whatever its parts: a thin part on
                top no longer squares the corners off. */}
            <clipPath id={clipId}>
              <rect
                height={stackHeight}
                rx={BAR_CORNER}
                width={barWidth}
                x={x}
                y={baseline - stackHeight}
              />
            </clipPath>
            {shape.new ? (
              <path d={shape.new} fill={BAR_FILL} fillOpacity={tone.fill} />
            ) : null}
            {shape.recurring ? (
              // Renewals and plan changes: the same bar continuing up in a
              // lighter green, solid, since it is money kept.
              <path
                d={shape.recurring}
                data-revenue-recurring=""
                fill={BAR_FILL}
                fillOpacity={tone.recurringFill}
              />
            ) : null}
            {shape.refund ? (
              // Money that went back: the same bar continuing up, in a light
              // tint of its green behind a dashed outline, so it can't be
              // read as income kept.
              <path
                d={shape.refund}
                data-revenue-refund=""
                fill={BAR_FILL}
                fillOpacity={tone.refundFill}
                stroke={BAR_FILL}
                strokeDasharray="3 2"
                strokeOpacity={tone.refundStroke}
                strokeWidth={1}
              />
            ) : null}
          </g>
        );
  }
}

/**
 * The bars' axis, right of the plot in the room the chart leaves for it: a
 * few compact amounts in the reporting currency. Outside the series clip,
 * like the x-axis, and only there while the bars are.
 */
export function RevenueAxis({
  model,
  visible,
  placement = "secondary",
  onWidth,
}: {
  model: RevenueModel;
  visible: boolean;
  placement?: RevenueAxisPlacement;
  /** The widest label's width in px, measured once drawn: the chart leaves
   * that much room on its right (`rightAxisMargin`). */
  onWidth?: (px: number) => void;
}) {
  const { innerWidth, chartPhase } = useChartStable();
  const yScale = useRevenueScale(model, placement);
  const currency = model.currency;
  // Zero needs no label, and a tick at the very top would sit in the chips' row.
  const ticks = yScale
    .ticks(3)
    .filter((tick) => tick > 0 && (yScale(tick) ?? 0) >= 16);
  const drawn = Boolean(visible && currency) && SERIES_PHASES.has(chartPhase);
  const ref = useAxisWidth(
    drawn && currency
      ? ticks.map((tick) => formatMoneyCompact(tick, currency)).join("|")
      : "",
    onWidth
  );
  if (!(drawn && currency)) return null;
  return (
    <motion.g
      ref={ref}
      animate={{ opacity: 1 }}
      initial={{ opacity: 0 }}
      pointerEvents="none"
      transition={{ duration: 0.2, ease: "easeOut" }}
    >
      {ticks.map((tick) => (
        <text
          className="tabular-nums"
          fill="var(--muted-foreground)"
          fillOpacity={0.8}
          fontSize={10}
          key={tick}
          textAnchor="start"
          x={innerWidth + RIGHT_AXIS_GAP}
          y={(yScale(tick) ?? 0) - 4}
        >
          {formatMoneyCompact(tick, currency)}
        </text>
      ))}
    </motion.g>
  );
}
RevenueAxis.__isClipExcluded = true;
