"use client";

import * as React from "react";
import { Area, AreaChart } from "@/components/charts/area-chart";
import { Background } from "@/components/charts/background";
import { ChartTooltip } from "@/components/charts/tooltip";
import { XAxis } from "@/components/charts/x-axis";
import { dataStateOf, DataStatePanel, FreshnessChip } from "@/components/dashboard/data-state";
import { ChartValueAxis } from "@/components/dashboard/chart-value-axis";
import { useAnalyticsFilters } from "@/components/dashboard/filter-context";
import { useAnalyticsInterval } from "@/components/dashboard/interval-context";
import { RevenueFilterNote, RevenueReadError } from "@/components/dashboard/revenue-filter-note";
import { SquircleSurface } from "@/components/ui/squircle-card";
import { useApiResource } from "@/hooks/use-api-resource";
import {
  LIVE_API,
  revenue,
  type RevenueSummaryResponse,
  type RevenueTimeseriesResponse,
  type RevenueTotals,
} from "@/lib/api";
import { formatMoney, formatMoneyCompact } from "@/lib/currencies";
import { mockRevenueReport } from "@/lib/mock";
import { revenueDateFormat, revenueReportResolution, revenueTrend } from "@/lib/revenue-trend";
import { cn } from "@/lib/utils";

const NET = "#296FF0";
const GROSS = "#94a3b8";

export function RevenueOverview({ siteId }: { siteId: string }) {
  const { range, rangePending } = useAnalyticsInterval();
  const { filtersParam } = useAnalyticsFilters();
  const load = React.useCallback(
    async (signal: AbortSignal): Promise<[RevenueSummaryResponse, RevenueTimeseriesResponse]> => {
      if (rangePending) return new Promise(() => {});
      if (!LIVE_API) {
        const { summary, trend } = mockRevenueReport(range, filtersParam);
        return [summary, trend];
      }
      const options = { signal, ...(filtersParam !== undefined ? { filters: filtersParam } : {}) };
      return Promise.all([
        revenue.summary(siteId, range, { ...options, compare: true }),
        revenue.timeseries(siteId, range, { ...options, resolution: revenueReportResolution(range) }),
      ]);
    },
    [siteId, range, rangePending, filtersParam]
  );
  const resource = useApiResource(load);
  const summary = resource.status === "ready" ? resource.data[0] : null;
  const series = resource.status === "ready" ? resource.data[1] : null;
  const points = React.useMemo(() => series ? revenueTrend(series) : [], [series]);
  const dates = revenueDateFormat(range.timezone, series?.meta?.resolution === "hour");
  const totals = summary?.totals;
  const money = (value: number) => formatMoney(value, totals?.currency ?? "USD");
  // Only reconcile independent reads when they cover the same charges.
  // A missing invoice split (or a truncated series) is never zero recurring.
  const recurring = series?.series.length && !series.meta.truncated &&
    series.series.every((row) => row.recurring_gross_minor != null) &&
    series.series.reduce((sum, row) => sum + row.charge_gross_minor, 0) === totals?.charge_gross_minor
    ? series.series.reduce((sum, row) => sum + (row.recurring_gross_minor ?? 0), 0)
    : null;
  const empty = !!totals && !totals.charge_count && !totals.refund_count &&
    !totals.dispute_count && !totals.unconverted_count && !totals.net_minor;
  const state = dataStateOf(summary?.meta, empty);
  const delayed = state.kind === "stale" || state.kind === "degraded";

  return (
    <SquircleSurface className="border border-border p-1 shadow-sm" render={<section />}>
      <SquircleSurface className="overflow-hidden rounded-[22px] border border-border bg-[#f6f6f6] shadow-sm [--card-clip-radius:12px] sm:rounded-[44px] sm:[--card-clip-radius:17px]">
        <div className="flex flex-col gap-3 px-4 py-4 sm:px-6 sm:py-5">
          {resource.status === "error" ? (
            <RevenueReadError error={resource.error} onRetry={resource.retry} />
          ) : empty && delayed ? (
            <DataStatePanel className="py-6" state={state} />
          ) : summary && totals ? (
            <>
              {delayed ? <FreshnessChip className="self-start" state={state} /> : null}
              <Headline previous={summary.comparison?.totals} totals={totals} />
              {recurring !== null && recurring > 0 ? (
                <p className="text-xs tabular-nums text-muted-foreground">
                  Gross includes {money(totals.charge_gross_minor - recurring)} new and {money(recurring)} recurring revenue.
                </p>
              ) : null}
              {empty ? (
                <p className="text-sm text-muted-foreground">
                  No payments or adjustments {filtersParam ? "match these filters" : "in this range"}.
                </p>
              ) : null}
              <RevenueFilterNote filter={summary.meta.revenue?.filter} />
            </>
          ) : (
            <div className="h-56 animate-pulse rounded-xl bg-black/5" />
          )}
        </div>

        {totals && points.length > 1 && !empty ? (
          <div className="px-2">
            <AreaChart
              animationDuration={450}
              aspectRatio="auto"
              className="h-48 sm:h-60"
              data={points}
              insetEdges
              margin={{ bottom: 40, left: 4, right: 58, top: 8 }}
              xLabelFormat={dates.axis}
            >
              <Background opacity={0.4} pattern="dots" />
              <ChartValueAxis format={(value) => formatMoneyCompact(value, totals.currency)} />
              <Area dataKey="gross" dashArray="4,4" fadeEdges fill={GROSS} fillOpacity={0.06} strokeWidth={1.5} />
              <Area dataKey="net" fadeEdges fill={NET} fillOpacity={0.14} strokeWidth={2} />
              <XAxis numTicks={7} />
              <ChartTooltip
                datePillFormat={dates.axis}
                titleFormat={dates.title}
                rows={(point) => [
                  { color: GROSS, label: "Gross", value: money(Number(point.gross)) },
                  { color: NET, label: "Net", value: money(Number(point.net)) },
                  { color: "#71717a", label: "Payments", value: Number(point.payments) },
                  ...(typeof point.recurring === "number" && point.recurring > 0
                    ? [{ color: "#16a34a", label: "Recurring gross", value: money(point.recurring) }] : []),
                  ...(point.refunds ? [{ color: "#dc2626", label: "Refunds", value: money(Number(point.refunds)) }] : []),
                  ...(point.incomplete ? [{ color: "#d97706", label: "Missing exchange rate", value: "" }] : []),
                ]}
              />
            </AreaChart>
          </div>
        ) : null}
      </SquircleSurface>
      {totals && totals.unconverted_count > 0 && summary ? (
        <p className="px-4 pb-1 pt-2 text-xs leading-5 text-muted-foreground">
          {totals.unconverted_count} {totals.unconverted_count === 1 ? "transaction" : "transactions"} excluded
          from {totals.currency} totals and chart due to missing exchange rates.
          {summary.unconverted.map((entry) => (
            <span key={entry.currency}> {entry.currency} gross {formatMoney(entry.charge_gross_minor, entry.currency)}.</span>
          ))}
        </p>
      ) : null}
      {series?.meta?.truncated ? (
        <p className="px-4 py-1 text-xs text-muted-foreground">Chart truncated. Choose a shorter range to see all buckets.</p>
      ) : null}
    </SquircleSurface>
  );
}

function Headline({ totals, previous }: { totals: RevenueTotals; previous?: RevenueTotals }) {
  const money = (minor: number) => formatMoney(minor, totals.currency);
  const delta = previous?.net_minor
    ? (totals.net_minor - previous.net_minor) / Math.abs(previous.net_minor)
    : null;
  const disputes = totals.dispute_reinstated_minor - totals.dispute_withdrawn_minor;
  const stats = [
    { label: "Gross revenue", value: money(totals.charge_gross_minor), color: GROSS },
    { label: "Payments", value: totals.charge_count.toLocaleString("en-US") },
    { label: "Avg. payment", value: totals.charge_count ? money(Math.round(totals.charge_gross_minor / totals.charge_count)) : "—" },
    { label: `Refunds · ${totals.refund_count}`, value: money(totals.refund_minor) },
    { label: "Fees", value: money(totals.fee_minor) },
  ];
  if (totals.dispute_count || disputes) {
    stats.push({
      label: totals.dispute_count ? `Disputes · ${totals.dispute_count}` : "Disputes",
      value: `${disputes > 0 ? "+" : disputes < 0 ? "−" : ""}${money(Math.abs(disputes))}`,
    });
  }

  return (
    <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:gap-8">
      <div className="shrink-0">
        <h2 className="flex items-center gap-1.5 text-sm font-medium text-foreground/80">
          <span className="size-2 rounded-full" style={{ background: NET }} /> Net revenue
        </h2>
        <p className="mt-1 flex flex-wrap items-baseline gap-2 text-3xl font-medium tabular-nums tracking-tight sm:text-4xl">
          {money(totals.net_minor)}
          {delta !== null ? (
            <span className={cn("text-sm tracking-normal", delta < 0 ? "text-destructive-foreground" : "text-success-foreground")}>
              {delta > 0 ? "+" : ""}{(delta * 100).toFixed(1)}%
            </span>
          ) : null}
        </p>
        {previous ? (
          <p className="mt-1 text-xs text-muted-foreground">
            {formatMoney(previous.net_minor, previous.currency)} previous period
          </p>
        ) : null}
      </div>
      <dl className="grid flex-1 grid-cols-2 gap-x-2 gap-y-3 border-t border-border pt-3 min-[380px]:grid-cols-3 sm:flex sm:flex-wrap sm:justify-between sm:gap-x-4 lg:border-l lg:border-t-0 lg:pl-7 lg:pt-0">
        {stats.map(({ label, value, color }) => (
          <div key={label}>
            <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
              {color ? <span className="size-2 rounded-full" style={{ background: color }} /> : null}
              {label}
            </dt>
            <dd className="mt-1 font-medium tabular-nums tracking-tight [overflow-wrap:anywhere] sm:text-lg">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
