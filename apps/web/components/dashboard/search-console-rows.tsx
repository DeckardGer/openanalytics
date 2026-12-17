"use client";

import * as React from "react";
import { BreakdownRow } from "@/components/dashboard/breakdown-row";
import { ModalFigures, ModalList } from "@/components/dashboard/see-all-modal";
import { HoverList, HoverRow } from "@/components/dashboard/hover-list";
import type { ApiResource } from "@/hooks/use-api-resource";
import type {
  SearchConsoleDimension,
  SearchConsoleLandingPage,
  SearchConsoleLandingPagesResponse,
  SearchConsoleReportResponse,
  SearchConsoleReportRow,
} from "@/lib/api";
import { formatMoney, formatMoneyCompact } from "@/lib/currencies";
import { stackedBars, trafficBars } from "@/lib/row-bars";
import {
  clicksChange,
  formatChange,
  formatCount,
  formatCtr,
  formatPosition,
  searchConsoleRowLabel,
} from "@/lib/search-console";

/**
 * The Search Console card without its reads: which view is drawn, the rows,
 * and the figure beside the title. Types only from `lib/api`, so the tests
 * render it without the generated client; the reads live in
 * `search-console-card.tsx`.
 */

export type SearchConsoleView = "queries" | "pages" | "landing";

export const SEARCH_CONSOLE_VIEWS: readonly { id: SearchConsoleView; label: string }[] = [
  { id: "queries", label: "Search queries" },
  { id: "pages", label: "Search pages" },
  { id: "landing", label: "Landing pages" },
];

export const VIEW_DIMENSION: Record<Exclude<SearchConsoleView, "landing">, SearchConsoleDimension> = {
  queries: "query",
  pages: "page",
};

/**
 * Whether the card is drawn. Only once a read says the site has a Search
 * Console property (and from then on while later reads are in flight): most
 * sites never connect, and a card that appeared and folded away would shove
 * the grid. A `404` (the deployment does not offer Search Console) folds it
 * away; any other failure is shown in place.
 */
export function searchConsoleVisibility(
  resource: ApiResource<{ connection: unknown }>,
  wasConnected = false
): "hidden" | "shown" {
  if (resource.status === "loading") return wasConnected ? "shown" : "hidden";
  if (resource.status === "error") {
    return resource.error.kind === "not_found" || resource.error.kind === "forbidden"
      ? "hidden"
      : "shown";
  }
  return resource.data.connection === null ? "hidden" : "shown";
}

/** "1.2K clicks · +18%" beside the title, from Google's totals. */
export function searchConsoleTitleFigure(data: SearchConsoleReportResponse): string {
  const clicks = `${formatCount(data.totals.clicks)} clicks`;
  const change = formatChange(clicksChange(data.totals, data.comparison?.totals));
  return change === null ? clicks : `${clicks} · ${change}`;
}

function reportTooltip(row: SearchConsoleReportRow): React.ReactNode {
  const change = formatChange(clicksChange(row, row.previous));
  return (
    <span className="flex flex-col gap-0.5">
      <span>
        {formatCount(row.clicks)} clicks · {formatCount(row.impressions)} impressions
      </span>
      <span>
        CTR {formatCtr(row.ctr)} · Position {formatPosition(row.position)}
      </span>
      {row.previous !== null ? (
        <span>
          Before: {formatCount(row.previous.clicks)} clicks
          {change === null ? "" : ` (${change})`}
        </span>
      ) : null}
    </span>
  );
}

function PositionCell({ position }: { position: number | null }) {
  return (
    <span className="w-10 text-right text-xs tabular-nums text-foreground/70">
      <span className="sr-only">position </span>
      {formatPosition(position)}
    </span>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return (
    <p className="flex h-full items-center justify-center px-6 py-6 text-center text-sm text-muted-foreground">
      {children}
    </p>
  );
}

/** The newest stored day, for an empty range that ends after it. */
function emptyText(syncedThrough: string | null | undefined): string {
  return syncedThrough
    ? `No search data in this range. Google’s data runs to ${syncedThrough}.`
    : "No search data yet: the first sync is still reading Google.";
}

/** Queries or pages: clicks, then position, the bar by clicks. */
export function SearchConsoleReportList({
  data,
  className,
}: {
  data: SearchConsoleReportResponse;
  className?: string;
}) {
  if (data.rows.length === 0) {
    return <Empty>{emptyText(data.connection?.synced_through)}</Empty>;
  }
  const bar = trafficBars(data.rows.map((row) => row.clicks));
  return (
    <HoverList className={className}>
      {data.rows.map((row) => (
        <BreakdownRow
          bar={bar(row.clicks)}
          key={row.key}
          name={searchConsoleRowLabel(data.dimension, row.key)}
          tooltip={reportTooltip(row)}
          trailing={<PositionCell position={row.position} />}
          value={formatCount(row.clicks)}
        />
      ))}
    </HoverList>
  );
}

function landingTooltip(row: SearchConsoleLandingPage, currency: string): React.ReactNode {
  return (
    <span className="flex flex-col gap-0.5">
      <span>
        Google: {formatCount(row.clicks)} clicks · {formatCount(row.impressions)} impressions ·
        CTR {formatCtr(row.ctr)} · Position {formatPosition(row.position)}
      </span>
      <span>
        {row.visitors === null
          ? "Visitors are read for ranges of 92 days or less"
          : `${formatCount(row.visitors)} visitors entered here (every source)`}
      </span>
      {row.revenue_minor !== null ? (
        <span>
          {formatMoney(row.revenue_minor, currency)} last-touch revenue · {row.orders ?? 0}{" "}
          {row.orders === 1 ? "order" : "orders"}
        </span>
      ) : null}
      {row.urls > 1 ? <span>{row.urls} URLs share this path</span> : null}
    </span>
  );
}

/**
 * Landing pages: Google's clicks beside the site's own entry visitors and,
 * for the owner, the revenue. The bar is clicks and revenue side by side,
 * the Sources card's two-tone bar.
 */
export function SearchConsoleLandingList({
  data,
  className,
}: {
  data: SearchConsoleLandingPagesResponse;
  className?: string;
}) {
  if (data.rows.length === 0) {
    return <Empty>{emptyText(data.connection?.synced_through)}</Empty>;
  }
  const bars = stackedBars(
    data.rows.map((row) => ({ traffic: row.clicks, revenue: row.revenue_minor })),
    "traffic"
  );
  return (
    <HoverList className={className}>
      {data.rows.map((row, index) => (
        <BreakdownRow
          bar={bars[index]}
          key={row.path}
          name={row.path}
          revenue={
            row.revenue_minor !== null && row.revenue_minor > 0
              ? formatMoneyCompact(row.revenue_minor, data.currency)
              : null
          }
          tooltip={landingTooltip(row, data.currency)}
          trailing={
            <span className="w-12 text-right text-xs tabular-nums text-foreground/70">
              <span className="sr-only">visitors </span>
              {row.visitors === null ? "—" : formatCount(row.visitors)}
            </span>
          }
          value={formatCount(row.clicks)}
        />
      ))}
    </HoverList>
  );
}

const MEASURES = [
  { key: "clicks", label: "Clicks" },
  { key: "impressions", label: "Impressions" },
  { key: "ctr", label: "CTR" },
  { key: "position", label: "Position" },
] as const;

type Measure = (typeof MEASURES)[number]["key"];

/** Keep the query legible even when Compare adds a second click figure. */
export function SearchConsoleTable({ data }: { data: SearchConsoleReportResponse }) {
  const [sort, setSort] = React.useState<Measure>("clicks");
  if (!data.rows.length) return <Empty>{emptyText(data.connection?.synced_through)}</Empty>;
  const ranked = [...data.rows].sort((a, b) => {
    const left = a[sort];
    const right = b[sort];
    if (left === null || right === null) return Number(left === null) - Number(right === null);
    return sort === "position" ? left - right : right - left;
  });
  return (
    <ModalList
      rows={ranked}
      label={data.dimension === "query" ? "Search queries" : "Search pages"}
      text={(row) => row.key}
    >
      {(visible) => (
        <>
          <div className="grid grid-cols-[1fr_1.35fr_1fr_1fr] px-2 text-xs text-muted-foreground">
            {MEASURES.map(({ key, label }) => (
              <button
                aria-pressed={sort === key}
                className="cursor-pointer rounded-lg py-2 font-medium outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-black/5 aria-pressed:text-foreground"
                key={key}
                onClick={() => setSort(key)}
                title={key === "position" ? "Best position first" : "Highest first"}
                type="button"
              >
                {label}
              </button>
            ))}
          </div>
          <HoverList className="[&>li>span]:rounded-[12px]">
            {visible.map((row) => (
              <HoverRow className="px-2 py-2 text-sm" key={row.key}>
                <div className="px-1 font-medium [overflow-wrap:anywhere]" title={row.key}>
                  {searchConsoleRowLabel(data.dimension, row.key)}
                </div>
                <div className="mt-1 grid grid-cols-[1fr_1.35fr_1fr_1fr] text-center tabular-nums text-foreground/75">
                  <span>
                    {formatCount(row.clicks)}
                    {row.previous !== null && (
                      <span className="block text-xs text-muted-foreground">
                        {formatChange(clicksChange(row, row.previous))}
                      </span>
                    )}
                  </span>
                  <span>{formatCount(row.impressions)}</span>
                  <span>{formatCtr(row.ctr)}</span>
                  <span>{formatPosition(row.position)}</span>
                </div>
              </HoverRow>
            ))}
          </HoverList>
        </>
      )}
    </ModalList>
  );
}

export function SearchLandingTable({ data }: { data: SearchConsoleLandingPagesResponse }) {
  if (!data.rows.length) return <Empty>{emptyText(data.connection?.synced_through)}</Empty>;
  return (
    <>
      {!data.visitors_available && (
        <p className="px-3 pb-2 text-xs text-muted-foreground">
          Entry visitors are available for ranges of 92 days or less.
        </p>
      )}
      <ModalList rows={data.rows} label="Search landing pages" text={(row) => row.path}>
        {(visible) => (
          <HoverList className="[&>li>span]:rounded-[12px]">
            {visible.map((row) => (
              <HoverRow className="px-3 py-2.5" key={row.path}>
                <p className="text-sm font-medium [overflow-wrap:anywhere]">{row.path}</p>
                <ModalFigures values={{
                  Clicks: formatCount(row.clicks),
                  Visitors: row.visitors === null ? "—" : formatCount(row.visitors),
                  Revenue: row.revenue_minor === null ? undefined : formatMoney(row.revenue_minor, data.currency),
                  Orders: row.orders ?? undefined,
                }} />
                <p className="mt-1 text-xs text-muted-foreground">
                  {formatCount(row.impressions)} impressions · {formatCtr(row.ctr)} CTR · Position {formatPosition(row.position)}
                  {row.urls > 1 && ` · ${row.urls} URLs`}
                </p>
              </HoverRow>
            ))}
          </HoverList>
        )}
      </ModalList>
    </>
  );
}
