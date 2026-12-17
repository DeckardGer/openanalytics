"use client";

import { useAnalyticsFilters } from "@/components/dashboard/filter-context";
import { RevenueFilterNote } from "@/components/dashboard/revenue-filter-note";
import { ArrowDown01Icon } from "hugeicons-react";
import * as React from "react";
import { AnalyticsCardBody } from "@/components/dashboard/analytics-card";
import { useAnalyticsInterval } from "@/components/dashboard/interval-context";
import { Favicon } from "@/components/dashboard/site-favicon";
import {
  DropdownMenu,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu";
import { SquircleSurface } from "@/components/ui/squircle-card";
import { useApiResource } from "@/hooks/use-api-resource";
import {
  LIVE_API,
  revenue,
  type RevenueAttributionDimension,
  type RevenueAttributionResponse,
  type RevenueAttributionRow,
  type RevenueAttributionTouch,
} from "@/lib/api";
import { formatMoney } from "@/lib/currencies";
import { mockRevenueAttribution, mockRevenueReport } from "@/lib/mock";
import { ROW_REVENUE_MAX_SPAN_DAYS, ROW_REVENUE_TOUCH, snappedSpanDays } from "@/lib/row-revenue";
import { HoverList, HoverRow } from "@/components/dashboard/hover-list";
import { resolveReferrer } from "@/lib/referrers";

/**
 * Revenue by source / entry page (Perier fork).
 *
 * One row per value of the chosen touch's dimension, from
 * `GET /v1/sites/{site_id}/revenue/attribution`: the money the attribution
 * rows tie to that source, the orders behind it, and, for ranges up to 92
 * days, how many visitors entered that way and what share of them bought.
 *
 * **Unattributed revenue is a row, first**, never left out: without it the
 * column would add up to less than the gross figure above it and nothing on the
 * screen would say why. Above 92 days the server does not count visitors, and
 * the two rate columns say "—" rather than 0.
 */

const DIMENSIONS: {
  id: RevenueAttributionDimension;
  label: string;
  empty: string;
}[] = [
  { id: "referrer_domain", label: "Referrers", empty: "Direct / none" },
  { id: "utm_campaign", label: "Campaigns", empty: "No campaign" },
  { id: "utm_source", label: "UTM sources", empty: "No utm_source" },
  { id: "utm_medium", label: "UTM medium", empty: "No utm_medium" },
  { id: "entry_page", label: "Entry pages", empty: "Unknown page" },
];

const TOUCHES: { id: RevenueAttributionTouch; label: string }[] = [
  { id: "first", label: "First touch" },
  { id: "last", label: "Last touch" },
];

export function RevenueBySource({ siteId }: { siteId: string }) {
  const { range, rangePending } = useAnalyticsInterval();
  const { filtersParam } = useAnalyticsFilters();
  const [dimension, setDimension] =
    React.useState<RevenueAttributionDimension>("referrer_domain");
  const [touch, setTouch] = React.useState<RevenueAttributionTouch>(ROW_REVENUE_TOUCH);
  const days = snappedSpanDays(range) ?? 0;
  const tooLong = days > ROW_REVENUE_MAX_SPAN_DAYS;

  const load = React.useCallback(
    async (signal: AbortSignal): Promise<RevenueAttributionResponse> => {
      if (rangePending || tooLong) return new Promise(() => {});
      if (!LIVE_API) {
        const { items, summary } = mockRevenueReport(range, filtersParam);
        const data = mockRevenueAttribution(dimension, items, touch);
        data.meta = summary.meta;
        if (days > 92) {
          data.visitors_available = false;
          data.rows = data.rows.map((row) => ({
            ...row, visitors: null, conversion_rate: null, revenue_per_visitor_minor: null,
          }));
        }
        return data;
      }
      return revenue.attribution(siteId, range, {
        dimension, touch, signal,
        ...(filtersParam !== undefined ? { filters: filtersParam } : {}),
      });
    },
    [siteId, range, rangePending, dimension, touch, filtersParam, days, tooLong]
  );
  const resource = useApiResource(load);
  const current =
    DIMENSIONS.find((entry) => entry.id === dimension) ?? DIMENSIONS[0];
  const currentTouch = TOUCHES.find((entry) => entry.id === touch) ?? TOUCHES[0];

  return (
    <SquircleSurface
      className="flex flex-col border border-border p-1 shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
      render={<section />}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 pb-1.5 pt-1">
        <p className="text-sm font-medium text-foreground/80">
          Revenue by source
        </p>
        <div className="flex items-center gap-1">
          <Picker
            label={current.label}
            onPick={setDimension}
            options={DIMENSIONS}
          />
          <Picker
            label={currentTouch.label}
            onPick={setTouch}
            options={TOUCHES}
          />
        </div>
      </div>
      <SquircleSurface className="overflow-hidden rounded-[22px] border border-border bg-[#f6f6f6] px-2 py-2 sm:px-4 shadow-[0_1px_2px_rgba(0,0,0,0.06)] [--card-clip-radius:12px] sm:rounded-[44px] sm:[--card-clip-radius:17px]">
        {tooLong ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            Choose a range of 400 days or less to see revenue by source.
          </p>
        ) : (
          <AnalyticsCardBody
            emptyBody="No payments in this range."
            isEmpty={(data) => data.rows.length === 0}
            resource={resource}
          >
            {(data) => (
              <>
                <AttributionTable data={data} emptyLabel={current.empty} />
                <RevenueFilterNote
                  className="px-1 pb-1 pt-2"
                  filter={data.meta.revenue?.filter}
                />
              </>
            )}
          </AnalyticsCardBody>
        )}
      </SquircleSurface>
    </SquircleSurface>
  );
}

function Picker<T extends string>({
  label,
  options,
  onPick,
}: {
  label: string;
  options: { id: T; label: string }[];
  onPick: (id: T) => void;
}) {
  return (
    <DropdownMenu
      className="w-40"
      trigger={
        <button
          className="flex cursor-pointer items-center gap-1 rounded-full px-2 py-1 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
          type="button"
        >
          {label}
          <ArrowDown01Icon
            aria-hidden="true"
            className="size-3.5 text-muted-foreground/70"
          />
        </button>
      }
    >
      {options.map((option) => (
        <DropdownMenuItem key={option.id} onClick={() => onPick(option.id)}>
          {option.label}
        </DropdownMenuItem>
      ))}
    </DropdownMenu>
  );
}

const GRID =
  "grid grid-cols-[minmax(0,1fr)_5.5rem_3.25rem] items-center gap-x-2 px-2 md:grid-cols-[minmax(0,1fr)_7rem_4rem_5rem_5rem_5.5rem_6rem] md:gap-x-4";

function AttributionTable({
  data,
  emptyLabel,
}: {
  data: RevenueAttributionResponse;
  emptyLabel: string;
}) {
  const money = (minor: number) => formatMoney(minor, data.currency);
  const percent = (value: number | null) =>
    value === null ? "—" : `${(value * 100).toFixed(value < 0.1 ? 2 : 1)}%`;
  const column = DIMENSIONS.find((entry) => entry.id === data.dimension)?.label;
  const max = Math.max(1, ...data.rows.map((row) => row.revenue_minor));
  return (
    <>
      <div className={`${GRID} border-b border-border py-2 text-right text-xs text-muted-foreground`}>
        <span className="text-left">{column}</span>
        <span title="All charges including renewals and plan changes">Gross</span>
        <span title="New subscriptions and one-off purchases">Orders</span>
        <span className="hidden md:block">Visitors</span>
        <span className="hidden md:block">Buyers</span>
        <span className="hidden md:block">Conversion</span>
        <span className="hidden md:block">Per visitor</span>
      </div>
      <HoverList glideClassName="rounded-lg">
        {data.rows.map((row) => (
          <HoverRow key={row.value ?? "\u0000"}>
            <div className={`${GRID} gap-y-1 py-2 text-right text-sm tabular-nums text-muted-foreground`}>
              <div className="relative flex min-w-0 items-center gap-2 py-1 text-left text-foreground">
                <span
                  aria-hidden="true"
                  className="absolute -inset-y-0.5 left-0 rounded-lg bg-primary/6"
                  style={{ width: `${100 * row.revenue_minor / max}%` }}
                />
                <SourceName dimension={data.dimension} emptyLabel={emptyLabel} row={row} />
              </div>
              <span className="font-medium text-foreground" title={row.recurring_revenue_minor > 0
                ? `${money(row.recurring_revenue_minor)} from renewals and plan changes` : undefined}>
                {money(row.revenue_minor)}
              </span>
              <span>{row.orders.toLocaleString("en-US")}</span>
              <span className="hidden md:block">{row.visitors?.toLocaleString("en-US") ?? "—"}</span>
              <span className="hidden md:block">{row.value === null ? "—" : row.buyers.toLocaleString("en-US")}</span>
              <span className="hidden md:block">{percent(row.conversion_rate)}</span>
              <span className="hidden md:block">
                {row.revenue_per_visitor_minor === null ? "—" : money(Math.round(row.revenue_per_visitor_minor))}
              </span>
              {row.visitors !== null ? (
                <span className="col-span-3 text-left text-xs md:hidden">
                  {row.visitors.toLocaleString("en-US")} visitors · {percent(row.conversion_rate)} converted
                  {row.revenue_per_visitor_minor === null ? "" : ` · ${money(Math.round(row.revenue_per_visitor_minor))} each`}
                </span>
              ) : null}
            </div>
          </HoverRow>
        ))}
      </HoverList>
      <p className="px-2 py-1 text-xs leading-5 text-muted-foreground">
        Gross includes renewals and plan changes. Orders count new subscriptions and one-off purchases.
        {!data.visitors_available ? data.meta.partial
          ? " Visitor metrics are temporarily unavailable."
          : " Visitor metrics need a range of 92 days or less." : ""}
        {data.meta.truncated ? " Only the highest-grossing rows are shown." : ""}
      </p>
    </>
  );
}

function SourceName({
  row,
  dimension,
  emptyLabel,
}: {
  row: RevenueAttributionRow;
  dimension: RevenueAttributionDimension;
  emptyLabel: string;
}) {
  if (row.value === null) {
    return (
      <span
        className="truncate text-sm text-muted-foreground"
        title="Payments we could not tie to a visit"
      >
        Unattributed
      </span>
    );
  }
  if (row.value === "") {
    return (
      <span className="truncate text-sm text-muted-foreground">
        {emptyLabel}
      </span>
    );
  }
  if (dimension === "referrer_domain") {
    const source = resolveReferrer(row.value);
    return (
      <span className="flex min-w-0 items-center gap-2.5">
        <Favicon
          className="size-4 shrink-0 rounded-full border border-border/60 object-cover"
          domain={source.domain}
        />
        <span className="truncate text-sm" title={row.value}>
          {source.name}
        </span>
      </span>
    );
  }
  return (
    <span className="truncate text-sm" title={row.value}>
      {row.value}
    </span>
  );
}
