"use client";

import * as React from "react";
import { ApiErrorPanel } from "@/components/dashboard/api-error";
import { FilteredRangePanel, useAnalyticsFilters } from "@/components/dashboard/filter-context";
import { useAnalyticsInterval } from "@/components/dashboard/interval-context";
import { IntervalSelect } from "@/components/dashboard/interval-select";
import { LifetimeValue } from "@/components/dashboard/lifetime-value";
import { RevenueBySource } from "@/components/dashboard/revenue-by-source";
import { ConnectDoor, PayingVisitorsButton } from "@/components/dashboard/revenue-card";
import { RevenueOverview } from "@/components/dashboard/revenue-overview";
import { RevenueSegments } from "@/components/dashboard/revenue-segments";
import { RevenueTransactions } from "@/components/dashboard/revenue-transactions";
import { useSiteSummary } from "@/components/dashboard/site-summary-context";
import { SubscriptionOverview } from "@/components/dashboard/subscription-overview";
import { Button } from "@/components/ui/button";
import { SquircleSurface } from "@/components/ui/squircle-card";
import { useApiResource } from "@/hooks/use-api-resource";
import { LIVE_API, revenue, type SiteSummary } from "@/lib/api";
import { revenueFilterTooWide } from "@/lib/revenue-filter";
import { cn } from "@/lib/utils";

const REPORTS = ["Sources", "Segments", "Lifetime value", "Transactions"] as const;

function RevenueSections({ site }: { site: SiteSummary }) {
  const { site_id: siteId, slug } = site;
  const { range } = useAnalyticsInterval();
  const { active } = useAnalyticsFilters();
  const [report, setReport] = React.useState<typeof REPORTS[number]>("Sources");
  // Establish the connection once per site. A site without a provider
  // needs setup instructions, and none of the report requests.
  const load = React.useCallback(async (signal: AbortSignal) =>
    LIVE_API ? (await revenue.state(siteId, { signal })).status : "active",
    [siteId]
  );
  const connection = useApiResource(load);
  if (connection.status === "loading") return <Loading />;
  if (connection.status === "error") {
    return <ApiErrorPanel error={connection.error} onRetry={connection.retry} />;
  }
  if (connection.data === "not_connected") {
    return (
      <SquircleSurface className="border border-border px-2 py-8">
        <ConnectDoor slug={slug} />
      </SquircleSurface>
    );
  }

  const tooWide = revenueFilterTooWide(range, active);
  return (
    <>
      {connection.data === "disabled" || connection.data === "degraded" ? (
        <p className="rounded-xl bg-amber-500/10 px-4 py-2 text-sm text-amber-800">
          {connection.data === "disabled"
            ? "Provider disconnected. Only recorded history is available."
            : "Provider sync is failing. Recent payments may be missing."}
        </p>
      ) : null}
      {tooWide ? <FilteredRangePanel /> : <RevenueOverview siteId={siteId} />}
      <SubscriptionOverview siteId={siteId} />

      {/* Only fetch the detail in use. Segments alone can have 500 rows. */}
      {!tooWide ? (
        <div className="flex min-w-0 flex-col gap-3">
          <div
            aria-label="Revenue reports"
            className="grid grid-cols-2 gap-1 self-stretch rounded-2xl bg-muted p-1 sm:flex sm:self-start sm:rounded-full"
            role="group"
          >
            {REPORTS.map((label) => (
              <button
                aria-pressed={label === report}
                className={cn(
                  "cursor-pointer rounded-xl px-3 py-1.5 text-[13px] font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring sm:rounded-full",
                  label === report ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
                )}
                key={label}
                onClick={() => setReport(label)}
                type="button"
              >
                {label}
              </button>
            ))}
          </div>
          {report === "Sources" ? <RevenueBySource siteId={siteId} /> : null}
          {report === "Segments" ? <RevenueSegments siteId={siteId} /> : null}
          {report === "Lifetime value" ? <LifetimeValue siteId={siteId} /> : null}
          {report === "Transactions" ? (
            <SquircleSurface className="flex flex-col border border-border p-1 shadow-sm" render={<section />}>
              <div className="flex flex-wrap items-center justify-between gap-2 px-4 pb-1.5 pt-1">
                <h2 className="text-sm font-medium text-foreground/80">Transactions</h2>
                <PayingVisitorsButton slug={slug} />
              </div>
              <SquircleSurface className="rounded-[22px] border border-border bg-[#f6f6f6] px-2 py-2 shadow-sm [--card-clip-radius:12px] sm:rounded-[44px] sm:px-4 sm:[--card-clip-radius:17px]">
                <RevenueTransactions siteId={siteId} />
              </SquircleSurface>
            </SquircleSurface>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function Loading() {
  return <p className="py-8 text-center text-sm text-muted-foreground">Loading revenue…</p>;
}

export default function RevenuePage() {
  const { phase, site, reload } = useSiteSummary();
  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center justify-between gap-2">
        <h1 className="text-xl font-medium tracking-tight">Revenue</h1>
        <IntervalSelect />
      </div>
      {phase === "loading" ? <Loading /> : !site ? (
        <div className="flex items-center justify-center gap-3 py-8 text-sm">
          Could not load this site.
          <Button onClick={reload} size="sm" variant="secondary">Retry</Button>
        </div>
      ) : site.role !== "owner" ? (
        <p className="py-8 text-center text-sm text-muted-foreground">
          Only an owner can read this site&rsquo;s revenue.
        </p>
      ) : (
        <RevenueSections key={site.site_id} site={site} />
      )}
    </div>
  );
}
