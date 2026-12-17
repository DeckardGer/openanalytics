"use client";

import { WEB_VITAL_METRICS } from "@openanalytics/contracts";
import { Pulse01Icon } from "hugeicons-react";
import { AnimatePresence } from "motion/react";
import * as React from "react";
import type { ApiResource } from "@/hooks/use-api-resource";
import {
  AnalyticsCardBody,
  useSiteAnalytics,
} from "@/components/dashboard/analytics-card";
import {
  UnfilteredBadge,
  UnfilteredBody,
} from "@/components/dashboard/filter-context";
import { HoverList, HoverRow } from "@/components/dashboard/hover-list";
import {
  SeeAllModal,
  SeeAllSkeleton,
  useIntervalLabel,
} from "@/components/dashboard/see-all-modal";
import {
  SquircleCard,
  SquircleCardScroll,
} from "@/components/ui/squircle-card";
import { getAnalyticsPerformance, type AnalyticsPerformanceResponse, type PerformanceRow } from "@/lib/api";
import { MOCK_PERFORMANCE } from "@/lib/mock";

/**
 * Web vitals, from `GET /v1/sites/{site_id}/analytics/performance`. The
 * contract row is metric × device type, and it stays that granular here:
 * percentiles cannot be merged across device types client-side (a p75 of
 * two p75s is not a p75), so each row shows its own p75 plus the share of
 * samples Google's thresholds rate as good — both taken straight from the
 * merged t-digest, nothing recomputed.
 *
 * Brings its own SquircleCard: "See all" opens the vertical modal with the
 * full percentile spread per row, so the header needs a click handler.
 */

const METRIC_ORDER = new Map(
  WEB_VITAL_METRICS.map((metric, index) => [metric as string, index])
);
const DEVICE_ORDER = new Map([
  ["desktop", 0],
  ["mobile", 1],
  ["tablet", 2],
  ["unknown", 3],
]);

function sortRows(items: PerformanceRow[]): PerformanceRow[] {
  return [...items].sort((a, b) => {
    const metric =
      (METRIC_ORDER.get(a.metric) ?? 99) - (METRIC_ORDER.get(b.metric) ?? 99);
    if (metric !== 0) return metric;
    return (
      (DEVICE_ORDER.get(a.device_type) ?? 9) -
      (DEVICE_ORDER.get(b.device_type) ?? 9)
    );
  });
}

/** CLS is unitless; everything else arrives in milliseconds. */
function formatValue(metric: string, value: number): string {
  if (metric === "CLS") return value.toFixed(2);
  if (value >= 1000) return `${(value / 1000).toFixed(1)}s`;
  return `${Math.round(value)}ms`;
}

function goodShare(row: PerformanceRow): number {
  return row.samples > 0 ? row.good_samples / row.samples : 0;
}

export function WebVitalsCard() {
  const resource = useSiteAnalytics(getAnalyticsPerformance, MOCK_PERFORMANCE);
  const [open, setOpen] = React.useState(false);

  return (
    <>
    <SquircleCard
      title="Web vitals"
      icon={<Pulse01Icon aria-hidden="true" />}
      onSeeAll={() => setOpen(true)}
      titleAside={
        <UnfilteredBadge why="A web-vital sample belongs to no visit, so there is nothing for a filter to select. These are the whole site's." />
      }
    >
    <UnfilteredBody>
    <AnalyticsCardBody
      emptyBody="No web-vital samples in this range yet. The tracker reports them automatically."
      isEmpty={(data) => data.items.length === 0}
      resource={resource}
    >
      {(data) => (
        <SquircleCardScroll>
          <HoverList>
            {sortRows(data.items).map((row) => {
              const share = Math.round(goodShare(row) * 100);
              return (
                <HoverRow key={`${row.metric}-${row.device_type}`}>
                  <div className="flex items-center justify-between gap-4 px-5 py-1.5">
                    <span className="min-w-0 flex-1 truncate text-sm">
                      {row.metric}
                      <span className="text-muted-foreground/70">
                        {" · "}
                        {row.device_type}
                      </span>
                    </span>
                    <span
                      className="text-sm tabular-nums text-muted-foreground"
                      title="75th percentile"
                    >
                      {formatValue(row.metric, row.p75)}
                    </span>
                    <span
                      className={
                        "w-20 text-right text-xs tabular-nums " +
                        (share >= 75
                          ? "text-success-foreground"
                          : "text-amber-600")
                      }
                      title={`${row.good_samples.toLocaleString("en-US")} of ${row.samples.toLocaleString("en-US")} samples rated good`}
                    >
                      {share}% good
                    </span>
                  </div>
                </HoverRow>
              );
            })}
          </HoverList>
        </SquircleCardScroll>
      )}
    </AnalyticsCardBody>
    </UnfilteredBody>
    </SquircleCard>

    <AnimatePresence>
      {open && (
        <WebVitalsModal
          resource={resource}
          onClose={() => setOpen(false)}
        />
      )}
    </AnimatePresence>
    </>
  );
}

// Good thresholds match the tracker in apps/tracker/src/vitals.ts. The
// distribution below always uses the actual counts returned by the API.
const VITALS: Record<string, { name: string; good: string }> = {
  LCP: { name: "Largest Contentful Paint", good: "2.5s" },
  CLS: { name: "Cumulative Layout Shift", good: "0.10" },
  INP: { name: "Interaction to Next Paint", good: "200ms" },
  FCP: { name: "First Contentful Paint", good: "1.8s" },
  TTFB: { name: "Time to First Byte", good: "800ms" },
};

function VitalRow({ row }: { row: PerformanceRow }) {
  const metric = VITALS[row.metric];
  const ratings = [
    { label: "Good", count: row.good_samples, color: "bg-emerald-500" },
    { label: "Needs improvement", count: row.needs_improvement_samples, color: "bg-amber-400" },
    { label: "Poor", count: row.poor_samples, color: "bg-rose-500" },
  ];
  const rated = ratings.reduce((sum, rating) => sum + rating.count, 0);
  if (rated < row.samples) {
    ratings.push({ label: "Unrated", count: row.samples - rated, color: "bg-neutral-300" });
  }
  return (
    <HoverRow className="px-3 py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <h3 className="text-sm font-medium">
          {metric?.name ?? row.metric}
          {metric && <span className="text-xs text-muted-foreground"> ({row.metric})</span>}
        </h3>
        <span className="text-xs capitalize text-muted-foreground">{row.device_type}</span>
      </div>
      {row.samples === 0 ? (
        <p className="text-sm text-muted-foreground">No samples</p>
      ) : (
        <>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {row.samples.toLocaleString("en-US")} samples
            {metric && ` · Good at ${metric.good} or less`}
          </p>
          <div aria-hidden="true" className="mt-3 flex h-2 overflow-hidden rounded-full">
            {ratings.map(({ label, count, color }) => (
              <span className={color} key={label} style={{ width: `${100 * count / row.samples}%` }} />
            ))}
          </div>
          <div className="mt-1.5 flex flex-wrap gap-x-2 gap-y-1 text-[11px] tabular-nums sm:gap-x-3 sm:text-xs">
            {ratings.map(({ label, count, color }) => (
              <span className="flex items-center gap-1" key={label} title={`${count.toLocaleString("en-US")} samples`}>
                <span aria-hidden="true" className={`size-1.5 rounded-full ${color}`} />
                <span className="text-muted-foreground">{label}</span>
                {Math.round(100 * count / row.samples)}%
              </span>
            ))}
          </div>
          <dl className="mt-2 grid grid-cols-5 text-center text-xs tabular-nums">
            {(["p50", "p75", "p90", "p95", "p99"] as const).map((key) => (
              <div className={`rounded-xl py-1 ${key === "p75" ? "bg-primary/10 font-medium" : ""}`} key={key}>
                <dt className="text-muted-foreground">{key}</dt>
                <dd className="mt-0.5">{formatValue(row.metric, row[key])}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
    </HoverRow>
  );
}

function WebVitalsModal({
  resource,
  onClose,
}: {
  resource: ApiResource<AnalyticsPerformanceResponse>;
  onClose: () => void;
}) {
  const intervalLabel = useIntervalLabel();
  const [device, setDevice] = React.useState("all");
  const rows = resource.status === "ready" ? sortRows(resource.data.items) : [];
  const devices = [...new Set(rows.map((row) => row.device_type))];
  const selected = devices.includes(device) ? device : "all";
  return (
    <SeeAllModal
      resource={resource}
      title="Web vitals"
      subtitle={`Whole site · ${intervalLabel}`}
      sections={devices.length > 1 ? {
        value: selected,
        options: ["all", ...devices].map((id) => ({
          id,
          label: id === "all" ? "All devices" : id.charAt(0).toUpperCase() + id.slice(1),
        })),
        onChange: setDevice,
      } : undefined}
      onClose={onClose}
    >
      {resource.status === "loading" ? (
        <SeeAllSkeleton />
      ) : rows.length === 0 ? (
        <p className="px-5 py-14 text-center text-sm text-muted-foreground">
          No web-vital samples in this range yet. The tracker reports them automatically.
        </p>
      ) : (
        <>
          <p className="px-3 pb-1 text-xs leading-5 text-muted-foreground">
            Lower is better. At p75, 75% of samples measured this value or less.
            CLS measures layout shifts and has no time unit.
          </p>
          <HoverList className="divide-y divide-black/5 [&>li>span]:rounded-[16px]">
            {rows.filter((row) => selected === "all" || row.device_type === selected).map((row) => (
              <VitalRow key={`${row.metric}-${row.device_type}`} row={row} />
            ))}
          </HoverList>
        </>
      )}
    </SeeAllModal>
  );
}
