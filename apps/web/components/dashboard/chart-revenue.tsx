"use client";

import { useAnalyticsFilters } from "@/components/dashboard/filter-context";
import { scaleLinear } from "@visx/scale";
import { motion } from "motion/react";
import * as React from "react";
import { useChartStable, useYScale } from "@/components/charts/chart-context";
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
  type ChartGrain,
  type ChartRevenueDeps,
  type RevenueModel,
} from "@/lib/chart-revenue";
import { formatMoneyCompact } from "@/lib/currencies";
import { MOCK_REVENUE_TIMESERIES } from "@/lib/mock";

/**
 * Revenue bars behind the overview chart's traffic: one bar per bucket, its
 * height the bucket's net on a scale of its own, read off a right-hand axis.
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
 * The bar's weight behind the traffic, and as the chart's main series (the
 * Revenue tile pressed), where it carries the weight a traffic area does:
 * the kept revenue's fill, the refunded part's lighter tint of the same
 * green, and that part's dashed outline.
 */
const BAR_TONE = {
  secondary: { fill: 0.22, refundFill: 0.07, refundStroke: 0.6 },
  primary: { fill: 0.55, refundFill: 0.14, refundStroke: 0.85 },
} as const;
/** At most this wide, and never more than 60% of a bucket. */
const MAX_BAR_WIDTH = 24;
/** The bar's outer top corners. */
const BAR_RADIUS = 2;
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
 * One bucket's bar as one shape in two parts: the kept (net) revenue as the
 * solid bottom, standing on the baseline, and the refunded part continuing
 * straight up from it. Only the bar's outer top corners are round, so the
 * joint is square and the two read as one bar. A part that is not there is
 * null: a day without refunds is all solid, a day refunded in full all
 * refund. `netTop` at `baseline` means nothing was kept, `refundTop` at
 * `netTop` nothing refunded.
 */
export function revenueBarShape({
  x,
  width,
  baseline,
  netTop,
  refundTop,
}: {
  x: number;
  width: number;
  baseline: number;
  netTop: number;
  refundTop: number;
}): { net: string | null; refund: string | null } {
  const hasNet = netTop < baseline;
  const hasRefund = refundTop < netTop;
  const top = hasRefund ? Math.min(refundTop, netTop - MIN_REFUND_HEIGHT) : netTop;
  return {
    net: hasNet ? barOutline(x, width, netTop, baseline, hasRefund ? 0 : BAR_RADIUS) : null,
    refund: hasRefund ? barOutline(x, width, top, netTop, BAR_RADIUS) : null,
  };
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
}: {
  model: RevenueModel;
  visible: boolean;
  placement?: RevenueAxisPlacement;
}) {
  const { data, xAccessor, xScale, innerWidth, columnWidth, chartPhase } =
    useChartStable();
  const yScale = useRevenueScale(model, placement);
  const tone = BAR_TONE[placement];
  if (!SERIES_PHASES.has(chartPhase) || model.buckets.size === 0) return null;

  const slot = columnWidth > 0 ? columnWidth : innerWidth;
  const barWidth = Math.max(2, Math.min(slot * 0.6, MAX_BAR_WIDTH));
  const baseline = yScale(0) ?? 0;

  return (
    <motion.g
      animate={{ opacity: visible ? 1 : 0 }}
      initial={{ opacity: 0 }}
      pointerEvents="none"
      transition={{ duration: 0.2, ease: "easeOut" }}
    >
      {data.map((point) => {
        const date = xAccessor(point);
        const bucket = model.buckets.get(date.getTime());
        if (!bucket) return null;
        // Negative net (refunds over charges) clamps at zero; the refunded
        // part still shows what went back.
        const net = Math.max(0, bucket.netMinor);
        const refund = Math.max(0, bucket.refundMinor);
        if (net === 0 && refund === 0) return null;
        const centre = xScale(date) ?? 0;
        // The plot runs edge to edge: keep the first and last bars whole.
        const x = Math.min(Math.max(centre - barWidth / 2, 0), innerWidth - barWidth);
        // A kept amount too small for a pixel still shows as one.
        const netTop = net > 0 ? Math.min(yScale(net) ?? baseline, baseline - 1) : baseline;
        // A refund under a pixel still gets its dashed top.
        const refundTop =
          refund > 0 ? Math.min(yScale(net + refund) ?? netTop, netTop - MIN_REFUND_HEIGHT) : netTop;
        const shape = revenueBarShape({ x, width: barWidth, baseline, netTop, refundTop });
        return (
          <g data-revenue-bar="" key={bucket.startMs}>
            {shape.net ? (
              <path d={shape.net} fill={BAR_FILL} fillOpacity={tone.fill} />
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
      })}
    </motion.g>
  );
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
