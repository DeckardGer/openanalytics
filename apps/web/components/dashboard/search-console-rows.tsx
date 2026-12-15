"use client";

import type * as React from "react";
import { BreakdownRow } from "@/components/dashboard/breakdown-row";
import { HoverList } from "@/components/dashboard/hover-list";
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

/** The full table the See all modal draws: every measure, one column each. */
export function SearchConsoleTable({ data }: { data: SearchConsoleReportResponse }) {
  return (
    <table className="w-full text-sm">
      <thead className="text-xs text-muted-foreground">
        <tr>
          <th className="px-3 py-1.5 text-left font-medium">
            {data.dimension === "query" ? "Query" : data.dimension === "page" ? "Page" : "Key"}
          </th>
          <th className="px-2 py-1.5 text-right font-medium">Clicks</th>
          <th className="px-2 py-1.5 text-right font-medium">Impressions</th>
          <th className="px-2 py-1.5 text-right font-medium">CTR</th>
          <th className="px-3 py-1.5 text-right font-medium">Position</th>
        </tr>
      </thead>
      <tbody className="tabular-nums">
        {data.rows.map((row) => (
          <tr className="border-t border-border/60" key={row.key}>
            <td className="max-w-0 truncate px-3 py-1.5" title={row.key}>
              {searchConsoleRowLabel(data.dimension, row.key)}
            </td>
            <td className="px-2 py-1.5 text-right">
              {formatCount(row.clicks)}
              {row.previous !== null ? (
                <span className="ml-1 text-xs text-muted-foreground">
                  {formatChange(clicksChange(row, row.previous)) ?? ""}
                </span>
              ) : null}
            </td>
            <td className="px-2 py-1.5 text-right">{formatCount(row.impressions)}</td>
            <td className="px-2 py-1.5 text-right">{formatCtr(row.ctr)}</td>
            <td className="px-3 py-1.5 text-right">{formatPosition(row.position)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
