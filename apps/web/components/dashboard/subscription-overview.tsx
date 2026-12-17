"use client";

import { ApiErrorPanel } from "@/components/dashboard/api-error";
import { UnfilteredBadge } from "@/components/dashboard/filter-context";
import * as React from "react";
import { Area, AreaChart } from "@/components/charts/area-chart";
import { useAnalyticsInterval } from "@/components/dashboard/interval-context";
import { SquircleSurface } from "@/components/ui/squircle-card";
import { useApiResource } from "@/hooks/use-api-resource";
import {
  LIVE_API,
  revenue,
  type SubscriptionSummaryResponse,
  type SubscriptionTimeseriesResponse,
  type SubscriptionTotals,
} from "@/lib/api";
import { formatMoney } from "@/lib/currencies";
import { mockSubscriptions } from "@/lib/mock";
import { revenueDateFormat } from "@/lib/revenue-trend";
import { ChartTooltip } from "@/components/charts/tooltip";
import { XAxis } from "@/components/charts/x-axis";
import { cn } from "@/lib/utils";

/**
 * Subscriptions: MRR and churn over the selected range (Perier fork, gap 7).
 *
 * A small card between the money and the transaction list. It answers the one
 * question the revenue totals cannot: of what came in, how much will come
 * again next month, and how much walked away. MRR is list price normalized to
 * a month, so it is a different number from net revenue on purpose.
 *
 * **Hidden on a site that has never had a subscription.** A shop that only
 * sells one-off passes would otherwise get a card of zeros under its revenue.
 * Its renewal and new-charge split still lives in the transaction list. That
 * takes an answer to know, so a failed read shows the card and its error
 * rather than guessing "none".
 */

const MRR = "#296FF0";

export function SubscriptionOverview({ siteId }: { siteId: string }) {
  const { range, rangePending } = useAnalyticsInterval();
  // Keyed on the selection, so a failed read for a new range is that range's
  // error rather than the previous range's MRR left standing as its answer.
  const load = React.useCallback(
    (signal: AbortSignal) =>
      rangePending
        ? new Promise<[SubscriptionSummaryResponse, SubscriptionTimeseriesResponse]>(() => {})
        : !LIVE_API ? Promise.resolve(mockSubscriptions(range)) : Promise.all([
            revenue.subscriptionSummary(siteId, range, { signal }),
            revenue.subscriptionTimeseries(siteId, range, { signal }),
          ]),
    [siteId, range, rangePending]
  );
  // A shed read is asked again once before anyone sees it failed.
  const resource = useApiResource(load, { autoRetry: true });
  const summary = resource.status === "ready" ? resource.data[0] : null;
  const series = resource.status === "ready" ? resource.data[1] : null;

  const points = React.useMemo(
    () =>
      (series?.series ?? []).map((point) => ({
        date: new Date(point.bucket),
        mrr: point.mrr_minor,
      })),
    [series]
  );

  // A failed read keeps the card's frame and says so, with a way to ask
  // again: a transient failure must never look like a site with no
  // subscriptions. Only "not available here" (a 403 or a 404) stays out of
  // the way, as there is no card for this reader to fail.
  if (resource.status === "error") {
    if (
      resource.error.kind === "forbidden" ||
      resource.error.kind === "not_found"
    ) {
      return null;
    }
    return (
      <SquircleSurface
        className="flex flex-col border border-border p-1 shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
        render={<section />}
      >
        <div className="flex items-center gap-2 px-4 pb-1.5 pt-1">
          <p className="text-sm font-medium text-foreground/80">Subscriptions</p>
        </div>
        <ApiErrorPanel error={resource.error} onRetry={resource.retry} />
      </SquircleSurface>
    );
  }

  const totals = summary?.totals ?? null;
  if (!totals || !hasSubscriptions(totals)) return null;

  const dates = revenueDateFormat(range.timezone, false);
  const renewals = summary?.purchase_kinds.find(
    (row) => row.purchase_kind === "renewal"
  );

  return (
    <SquircleSurface
      className="flex flex-col border border-border p-1 shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
      render={<section />}
    >
      <div className="flex items-center gap-2 px-4 pb-1.5 pt-1">
        <p className="text-sm font-medium text-foreground/80">Subscriptions</p>
        {/* MRR is a running total over every subscription since it began,
            and the server refuses a filter on it. While the screen is
            filtered the whole-site badge explains the difference. */}
        <UnfilteredBadge
          label="whole site"
          why="Subscriptions are not filtered. MRR is a running total over every subscription since it began, so this card shows the whole site while the cards around it show the visits the filters select."
        />
      </div>
      <SquircleSurface className="overflow-hidden rounded-[22px] border border-border bg-[#f6f6f6] shadow-[0_1px_2px_rgba(0,0,0,0.06)] [--card-clip-radius:12px] sm:rounded-[44px] sm:[--card-clip-radius:17px]">
        <div className={cn("grid grid-cols-1 items-center gap-4 px-4 py-4 sm:px-6", points.length > 1 && "md:grid-cols-2")}>
          <Figures renewalCharges={renewals?.charges ?? 0} totals={totals} />
          {points.length > 1 ? (
            <AreaChart
              animationDuration={0}
              aspectRatio="auto"
              className="h-28"
              data={points}
              margin={{ bottom: 32, left: 0, right: 0, top: 8 }}
              status="ready"
              xLabelFormat={dates.axis}
              insetEdges
            >
              <Area
                dataKey="mrr"
                fadeEdges
                fill={MRR}
                fillOpacity={0.12}
                strokeOpacity={0.5}
                strokeWidth={2}
              />
              <XAxis numTicks={4} />
              <ChartTooltip
                titleFormat={dates.title}
                datePillFormat={dates.axis}
                rows={(point) => [{ color: MRR, label: "MRR", value: formatMoney(Number(point.mrr), totals.currency) }]}
              />
            </AreaChart>
          ) : null}
        </div>
      </SquircleSurface>
      <UnconvertedSubscriptionsNote totals={totals} />
    </SquircleSurface>
  );
}

/**
 * Never silent: a subscription whose currency had no usable rate is not in the
 * MRR above, and the card says how many, as the money card does for charges.
 */
export function UnconvertedSubscriptionsNote({
  totals,
}: {
  totals: SubscriptionTotals;
}) {
  const count = totals.unconverted_subscriptions;
  if (count <= 0) return null;
  return (
    <p className="px-4 pb-1 pt-2 text-xs leading-5 text-muted-foreground">
      Plus {count} {count === 1 ? "subscription" : "subscriptions"} we could
      not convert to {totals.currency}; the MRR above leaves{" "}
      {count === 1 ? "it" : "them"} out.
    </p>
  );
}

/** Anything at all to show: a level at either end, or a movement in between. */
function hasSubscriptions(totals: SubscriptionTotals): boolean {
  return (
    totals.mrr_start_minor !== 0 ||
    totals.mrr_end_minor !== 0 ||
    totals.active_start + totals.active_end !== 0 ||
    totals.trialing_start + totals.trialing_end !== 0 ||
    totals.new_subscriptions + totals.churned_subscriptions !== 0 ||
    totals.trials_started !== 0
  );
}

function Figures({
  totals,
  renewalCharges,
}: {
  totals: SubscriptionTotals;
  renewalCharges: number;
}) {
  const money = (minor: number) => formatMoney(minor, totals.currency);
  const change = totals.mrr_end_minor - totals.mrr_start_minor;
  // Churn against the subscriptions there were at the start. With none at the
  // start there is no rate to give, so it is left out rather than shown as 0%.
  const churnRate =
    totals.active_start > 0
      ? totals.churned_subscriptions / totals.active_start
      : null;

  return (
    <div className="flex flex-col gap-3">
      <div>
        <p className="text-xs uppercase tracking-[0.16em] text-muted-foreground">
          MRR
        </p>
        <p className="mt-1 flex items-baseline gap-2.5">
          <span className="text-2xl font-medium tabular-nums tracking-tight">
            {money(totals.mrr_end_minor)}
          </span>
          {change !== 0 ? (
            <span
              className={cn(
                "text-sm font-medium tabular-nums",
                change > 0
                  ? "text-success-foreground"
                  : "text-destructive-foreground"
              )}
            >
              {change > 0 ? "+" : "−"}
              {money(Math.abs(change))}
            </span>
          ) : null}
        </p>
      </div>
      <dl className="grid grid-cols-2 gap-x-3 gap-y-2 sm:flex sm:flex-wrap sm:items-baseline sm:gap-x-6">
        <Stat label="Active" value={String(totals.active_end)} />
        <Stat
          label={`Churn · ${totals.churned_subscriptions}`}
          value={
            churnRate === null ? "–" : `${(churnRate * 100).toFixed(1)}%`
          }
        />
        <Stat label="New" value={String(totals.new_subscriptions)} />
        <Stat label="New MRR" value={money(totals.new_mrr_minor)} />
        {totals.expansion_mrr_minor > 0 ? (
          <Stat label="Expansion" value={money(totals.expansion_mrr_minor)} />
        ) : null}
        <Stat
          label="Lost MRR"
          value={money(totals.churned_mrr_minor + totals.contraction_mrr_minor)}
        />
        {totals.trialing_end > 0 ? (
          <Stat label="Trialing" value={String(totals.trialing_end)} />
        ) : null}
        {renewalCharges > 0 ? (
          <Stat label="Renewals" value={String(renewalCharges)} />
        ) : null}
      </dl>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-2">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm font-medium tabular-nums">{value}</dd>
    </div>
  );
}
