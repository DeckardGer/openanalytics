"use client";

import {
  UnfilteredBadge,
  useAnalyticsFilters,
} from "@/components/dashboard/filter-context";
import { RevenueFilterNote } from "@/components/dashboard/revenue-filter-note";
import { ArrowDown01Icon } from "hugeicons-react";
import * as React from "react";
import { AnalyticsCardBody } from "@/components/dashboard/analytics-card";
import { CohortTable } from "@/components/dashboard/cohort-table";
import { useAnalyticsInterval } from "@/components/dashboard/interval-context";
import { InfoTip } from "@/components/dashboard/stat-card";
import { DropdownMenu, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { SquircleSurface } from "@/components/ui/squircle-card";
import { useApiResource } from "@/hooks/use-api-resource";
import {
  LIVE_API,
  revenue,
  type LifetimeValueAcquisitionDimension,
  type LifetimeValueAcquisitionResponse,
  type LifetimeValueAcquisitionRow,
  type LifetimeValueCohortsResponse,
  type LifetimeValueGroup,
  type LifetimeValueResponse,
} from "@/lib/api";
import { formatMoney } from "@/lib/currencies";
import {
  cohortWindow,
  formatAverageMoney,
  formatLifetime,
  LTV_DIMENSIONS,
  ltvExcludedNote,
  ltvStats,
  ltvValueLabel,
} from "@/lib/lifetime-value";
import { mockCohorts, mockLifetime } from "@/lib/mock";
import { HoverList, HoverRow } from "@/components/dashboard/hover-list";
import { cn } from "@/lib/utils";

/**
 * Customer lifetime value on the Revenue page (Perier fork).
 *
 * Three reads, one card:
 *
 * - **The headline** (`/revenue/lifetime-value`): the customers whose first
 *   payment fell in the page's range, and what they have paid since, to now.
 * - **By acquisition** (`/lifetime-value/acquisition`): the same customers per
 *   first-touch channel, source, campaign, entry page, country or device,
 *   ranked by the server's smoothed average so a single big customer cannot
 *   top the list. The customers count sits beside every average.
 * - **Cohorts** (`/lifetime-value/cohorts`): cumulative revenue per customer
 *   by first-purchase month over the last twelve months, whatever the range,
 *   because a cohort table over one week is one cell.
 *
 * Lifetime value is what customers have paid so far. Nothing on this card is
 * a prediction, and the ⓘ says so.
 */

const INFO =
  "Lifetime value is what a customer has actually paid so far: charges minus refunds and disputes, renewals included, from their first payment up to now. Nothing is projected. Customers are the ones whose first payment fell in this range.";

const BY_ACQUISITION_INFO =
  "Grouped by the first visit of the customer's first payment. Averages are pulled toward the site's average by ten customers' worth of weight, so a row with one big customer does not top the list; the dot is filled at 30 customers and hollow under 5.";

const COHORT_INFO =
  "Each row is the customers whose first payment fell in that month. Each cell is what they had paid per customer by the end of that month, refunds included.";

export function LifetimeValue({ siteId }: { siteId: string }) {
  const { range, rangePending } = useAnalyticsInterval();
  const { filtersParam } = useAnalyticsFilters();
  const load = React.useCallback(
    (signal: AbortSignal): Promise<LifetimeValueResponse> =>
      rangePending
        ? new Promise<LifetimeValueResponse>(() => {})
        : !LIVE_API ? Promise.resolve(mockLifetime(range, filtersParam).lifetime)
        : revenue.lifetimeValue(siteId, range, {
            signal,
            ...(filtersParam !== undefined ? { filters: filtersParam } : {}),
          }),
    [siteId, range, rangePending, filtersParam]
  );
  const summary = useApiResource(load);

  return (
    <SquircleSurface
      className="flex flex-col border border-border p-1 shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
      render={<section />}
    >
      <div className="flex items-center gap-2 px-4 pb-1.5 pt-1">
        <p className="text-sm font-medium text-foreground/80">
          Customer lifetime value
        </p>
        <InfoTip text={INFO} width="w-72" />
      </div>
      <SquircleSurface className="overflow-hidden rounded-[22px] border border-border bg-[#f6f6f6] px-4 py-3 shadow-[0_1px_2px_rgba(0,0,0,0.06)] [--card-clip-radius:12px] sm:rounded-[44px] sm:[--card-clip-radius:17px] sm:px-6">
        <AnalyticsCardBody
          emptyBody="No customer made a first payment in this range."
          isEmpty={(data) => data.totals.customers === 0}
          resource={summary}
        >
          {(data) => (
            <div className="flex flex-col gap-5 py-1">
              <Headline data={data} />
              <RevenueFilterNote filter={data.meta.revenue?.filter} />
              <ByAcquisition siteId={siteId} />
            </div>
          )}
        </AnalyticsCardBody>
      </SquircleSurface>
      <Cohorts siteId={siteId} />
    </SquircleSurface>
  );
}

function Headline({ data }: { data: LifetimeValueResponse }) {
  const note = ltvExcludedNote(data.excluded, data.currency);
  return (
    <div className="flex flex-col gap-3">
      <div>
        <p className="text-xs uppercase tracking-[0.16em] text-muted-foreground">
          Average lifetime value
        </p>
        <p className="mt-1 text-2xl font-medium tabular-nums tracking-tight">
          {formatAverageMoney(data.totals.average_ltv_minor, data.currency)}
        </p>
      </div>
      <dl className="flex flex-wrap items-baseline gap-x-6 gap-y-2">
        {ltvStats(data.totals, data.currency).map((stat) => (
          <div className="flex items-baseline gap-2" key={stat.label} title={stat.hint}>
            <dt className="text-xs text-muted-foreground">{stat.label}</dt>
            <dd className="text-sm font-medium tabular-nums">{stat.value}</dd>
          </div>
        ))}
      </dl>
      {note ? (
        <p className="text-xs leading-5 text-muted-foreground">{note}</p>
      ) : null}
    </div>
  );
}

/* By acquisition ---------------------------------------------------------- */

function ByAcquisition({ siteId }: { siteId: string }) {
  const { range, rangePending } = useAnalyticsInterval();
  const { filtersParam } = useAnalyticsFilters();
  const [dimension, setDimension] =
    React.useState<LifetimeValueAcquisitionDimension>("channel");
  const load = React.useCallback(
    (signal: AbortSignal): Promise<LifetimeValueAcquisitionResponse> =>
      rangePending
        ? new Promise<LifetimeValueAcquisitionResponse>(() => {})
        : !LIVE_API ? Promise.resolve(mockLifetime(range, filtersParam, dimension).acquisition)
        : revenue.lifetimeValueAcquisition(siteId, range, {
            dimension,
            signal,
            ...(filtersParam !== undefined ? { filters: filtersParam } : {}),
          }),
    [siteId, range, rangePending, dimension, filtersParam]
  );
  const resource = useApiResource(load);
  const current =
    LTV_DIMENSIONS.find((entry) => entry.id === dimension) ?? LTV_DIMENSIONS[0];

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <p className="text-sm font-medium text-foreground/80">
            Acquisition
          </p>
          <InfoTip text={BY_ACQUISITION_INFO} width="w-72" />
        </div>
        <DropdownMenu
          className="w-40"
          trigger={
            <button
              className="flex cursor-pointer items-center gap-1 rounded-full px-2 py-1 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
              type="button"
            >
              {current.label}
              <ArrowDown01Icon
                aria-hidden="true"
                className="size-3.5 text-muted-foreground/70"
              />
            </button>
          }
        >
          {LTV_DIMENSIONS.map((option) => (
            <DropdownMenuItem
              key={option.id}
              onClick={() => setDimension(option.id)}
            >
              {option.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenu>
      </div>
      <AnalyticsCardBody
        emptyBody="No customer made a first payment in this range."
        isEmpty={(data) => data.site.customers === 0}
        resource={resource}
      >
        {(data) => <AcquisitionTable column={current.column} data={data} />}
      </AnalyticsCardBody>
    </div>
  );
}

const GRID =
  "grid grid-cols-[minmax(0,1fr)_5rem_4.5rem] items-center gap-x-2 px-1 sm:grid-cols-[minmax(0,1fr)_6rem_5rem_8rem_6rem] sm:gap-x-4";

function AcquisitionTable({
  data,
  column,
}: {
  data: LifetimeValueAcquisitionResponse;
  column: string;
}) {
  return (
    <div className="flex flex-col">
      <div
        className={`${GRID} border-b border-border py-2 text-xs text-muted-foreground`}
      >
        <span>{column}</span>
        <span className="text-right" title="Average lifetime value, smoothed toward the site's average">
          Avg LTV
        </span>
        <span className="text-right">Customers</span>
        <span className="hidden text-right sm:block">Revenue to date</span>
        <span className="hidden text-right sm:block">Lifetime</span>
      </div>
      <HoverList glideClassName="rounded-lg">
        {data.rows.map((row) => (
          <AcquisitionLine
            currency={data.currency}
            group={row}
            key={row.value}
            label={ltvValueLabel(data.dimension, row.value)}
            row={row}
          />
        ))}
        {data.unattributed ? (
          <AcquisitionLine
            currency={data.currency}
            group={data.unattributed}
            label="Unattributed"
            muted
          />
        ) : null}
      </HoverList>
    </div>
  );
}

function AcquisitionLine({
  label,
  group,
  row,
  currency,
  muted = false,
}: {
  label: string;
  group: LifetimeValueGroup;
  /** The ranked row, with its smoothed average and confidence; absent for the unattributed group. */
  row?: LifetimeValueAcquisitionRow;
  currency: string;
  muted?: boolean;
}) {
  const average = row ? row.smoothed_average_ltv_minor : group.average_ltv_minor;
  const raw = formatAverageMoney(group.average_ltv_minor, currency);
  return (
    <HoverRow>
      <div className={`${GRID} py-2.5`}>
        <span className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              "truncate text-sm",
              muted ? "text-muted-foreground" : "text-foreground"
            )}
            title={muted ? "Customers whose first payment we could not tie to a visit" : label}
          >
            {label}
          </span>
          {row ? <ConfidenceMark confidence={row.confidence} /> : null}
        </span>
        <span
          className="text-right text-sm font-medium tabular-nums"
          title={row ? `${raw} before smoothing` : undefined}
        >
          {formatAverageMoney(average, currency)}
        </span>
        <span className="text-right text-sm tabular-nums text-muted-foreground">
          {group.customers.toLocaleString("en-US")}
        </span>
        <span className="hidden text-right text-sm tabular-nums text-muted-foreground sm:block">
          {formatMoney(group.revenue_minor, currency)}
        </span>
        <span className="hidden text-right text-sm tabular-nums text-muted-foreground sm:block">
          {formatLifetime(group.average_lifetime_days)}
        </span>
      </div>
    </HoverRow>
  );
}

/** Solid for high, half-tone for medium, a ring for low: sample size, not a fault. */
function ConfidenceMark({
  confidence,
}: {
  confidence: LifetimeValueAcquisitionRow["confidence"];
}) {
  const label =
    confidence === "high"
      ? "30 customers or more"
      : confidence === "medium"
        ? "5 to 29 customers"
        : "Fewer than 5 customers: read the average with care";
  return (
    <span className="inline-flex size-3 shrink-0 items-center justify-center" title={label}>
      <span
        aria-hidden="true"
        className={cn(
          "size-2 rounded-full",
          confidence === "high" && "bg-foreground/70",
          confidence === "medium" && "bg-foreground/30",
          confidence === "low" && "ring-1 ring-inset ring-foreground/40"
        )}
      />
      <span className="sr-only">{label}</span>
    </span>
  );
}

/* Cohorts ------------------------------------------------------------------ */

function Cohorts({ siteId }: { siteId: string }) {
  const { range, rangePending } = useAnalyticsInterval();
  const timezone = range.timezone;
  const load = React.useCallback(
    (signal: AbortSignal): Promise<LifetimeValueCohortsResponse> =>
      rangePending
        ? new Promise<LifetimeValueCohortsResponse>(() => {})
        : !LIVE_API ? Promise.resolve(mockCohorts(cohortWindow(new Date(), timezone)))
        : revenue.lifetimeValueCohorts(
            siteId,
            // Never filtered: the grid is twelve months of first-purchase months,
            // and a filtered read serves 92 days. It wears the badge below.
            cohortWindow(new Date(), timezone),
            { signal }
          ),
    [siteId, timezone, rangePending]
  );
  const resource = useApiResource(load);

  return (
    <div className="flex flex-col">
      <div className="flex flex-wrap items-center gap-2 px-4 pb-1.5 pt-3">
        <p className="text-sm font-medium text-foreground/80">
          Revenue per customer by cohort
        </p>
        <UnfilteredBadge
          label="whole site"
          why="The cohort grid is not filtered. It covers twelve months of first-purchase months, and a filtered revenue read covers at most 92 days, so this grid shows every customer while the figures above show the visits the filters select."
        />
        <InfoTip text={COHORT_INFO} width="w-72" />
        <span className="text-xs text-muted-foreground">Last 12 months</span>
      </div>
      <SquircleSurface className="overflow-hidden rounded-[22px] border border-border bg-[#f6f6f6] px-4 py-3 shadow-[0_1px_2px_rgba(0,0,0,0.06)] [--card-clip-radius:12px] sm:rounded-[44px] sm:[--card-clip-radius:17px] sm:px-6">
        <AnalyticsCardBody
          emptyBody="No customer made a first payment in the last twelve months."
          isEmpty={(data) => data.cohorts.every((cohort) => cohort.customers === 0)}
          resource={resource}
        >
          {(data) => <CohortTable data={data} />}
        </AnalyticsCardBody>
      </SquircleSurface>
    </div>
  );
}
