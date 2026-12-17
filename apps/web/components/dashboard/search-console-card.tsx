"use client";

import { ArrowDown01Icon, Search01Icon } from "hugeicons-react";
import { AnimatePresence, motion } from "motion/react";
import * as React from "react";
import { ApiErrorPanel } from "@/components/dashboard/api-error";
import { UnfilteredBadge } from "@/components/dashboard/filter-context";
import { useAnalyticsInterval } from "@/components/dashboard/interval-context";
import { useOverviewView } from "@/components/dashboard/overview-view";
import {
  SEARCH_CONSOLE_VIEWS,
  SearchConsoleLandingList,
  SearchConsoleReportList,
  SearchConsoleTable,
  SearchLandingTable,
  VIEW_DIMENSION,
  searchConsoleTitleFigure,
  searchConsoleVisibility,
  type SearchConsoleView,
} from "@/components/dashboard/search-console-rows";
import {
  SeeAllModal,
  SeeAllSkeleton,
  useIntervalLabel,
} from "@/components/dashboard/see-all-modal";
import { useSiteSummary } from "@/components/dashboard/site-summary-context";
import { DropdownMenu, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { SkeletonReveal } from "@/components/ui/skeleton-reveal";
import { SquircleCard, SquircleCardScroll } from "@/components/ui/squircle-card";
import { useApiResource, type ApiResource } from "@/hooks/use-api-resource";
import {
  LIVE_API,
  searchConsole,
  type SearchConsoleLandingPagesResponse,
  type SearchConsoleReportResponse,
} from "@/lib/api";
import {
  mockSearchConsoleLandingPages,
  mockSearchConsoleReport,
} from "@/lib/mock";
import { reconnectReason } from "@/lib/search-console";

/**
 * Google Search Console on the overview (Postgres 0053, ClickHouse 0032):
 * the queries and pages Google showed the site for, with clicks, impressions,
 * CTR and average position, and the landing pages beside the site's own
 * entry visitors and, for the owner, revenue.
 *
 * **Only where it can say something.** Drawn once a read says the site has a
 * Search Console property: not on a deployment that does not offer it (404),
 * not for a site that never connected, and not while the first read is in
 * flight. Every member sees it; the revenue column is the owner's.
 *
 * **Date range and compare aware.** It reads the overview's range, and with
 * Compare on, the change in clicks against the same days before is beside
 * the title and in each row's tooltip. Google's days are Pacific days and its
 * final data is two to three days behind; an empty range says how far the
 * stored data reaches.
 */

const SPRING = { type: "spring", stiffness: 550, damping: 38 } as const;

type Loaded =
  | { view: "landing"; data: SearchConsoleLandingPagesResponse }
  | { view: "queries" | "pages"; data: SearchConsoleReportResponse };

function RowsSkeleton() {
  return (
    <ul aria-hidden="true">
      {[0, 1, 2, 3, 4].map((index) => (
        <li className="flex items-center justify-between gap-4 px-5 py-1.5" key={index}>
          <span className="flex min-w-0 flex-1 items-center gap-3">
            <span className="size-2 shrink-0 rounded-full bg-muted-foreground/15" />
            <span
              className="my-1 h-3 animate-pulse rounded bg-muted-foreground/15"
              style={{ width: `${72 - index * 9}%` }}
            />
          </span>
          <span className="my-1 h-3 w-16 animate-pulse rounded bg-muted-foreground/15" />
        </li>
      ))}
    </ul>
  );
}

export function SearchConsoleCard() {
  const summary = useSiteSummary();
  const siteId = summary.site?.site_id ?? null;
  const owner = summary.site?.role === "owner";
  const currency = summary.site?.reporting_currency ?? "USD";
  const { range, rangePending } = useAnalyticsInterval();
  const { compare } = useOverviewView();
  const [view, setView] = React.useState<SearchConsoleView>("queries");
  const [open, setOpen] = React.useState(false);

  const load = React.useCallback(
    async (signal: AbortSignal): Promise<Loaded> => {
      if (siteId === null) return new Promise(() => {});
      if (!LIVE_API) {
        return view === "landing"
          ? { view, data: mockSearchConsoleLandingPages(currency, owner) }
          : { view, data: mockSearchConsoleReport(VIEW_DIMENSION[view], compare) };
      }
      if (rangePending) return new Promise(() => {});
      if (view === "landing") {
        return { view, data: await searchConsole.landingPages(siteId, range, {}, { signal }) };
      }
      return {
        view,
        data: await searchConsole.report(
          siteId,
          range,
          { dimension: VIEW_DIMENSION[view], compare },
          { signal }
        ),
      };
    },
    [siteId, view, range, rangePending, compare, currency, owner]
  );
  const resource = useApiResource(load);

  // Adjusted during render, not in an effect: once a read has said the site
  // is connected, the card keeps its frame through range and view changes.
  const connectedNow =
    resource.status === "ready" ? resource.data.data.connection !== null : null;
  const [wasConnected, setWasConnected] = React.useState(false);
  if (connectedNow !== null && connectedNow !== wasConnected) setWasConnected(connectedNow);

  const visibility = searchConsoleVisibility(
    resource.status === "ready"
      ? { status: "ready", data: resource.data.data }
      : resource,
    wasConnected
  );
  if (visibility === "hidden") return null;

  const loaded = resource.status === "ready" ? resource.data : null;
  const current = SEARCH_CONSOLE_VIEWS.find((entry) => entry.id === view) ?? SEARCH_CONSOLE_VIEWS[0];
  const connection = loaded?.data.connection ?? null;
  const figure =
    loaded !== null && loaded.view !== "landing" ? searchConsoleTitleFigure(loaded.data) : null;

  return (
    <>
      <SquircleCard
        icon={<Search01Icon aria-hidden="true" />}
        onSeeAll={() => setOpen(true)}
        title={
          <span className="flex min-w-0 items-baseline gap-2 whitespace-nowrap">
            <DropdownMenu
              align="start"
              className="w-44"
              trigger={
                <button
                  className="flex cursor-pointer items-center gap-1 rounded-lg py-0.5 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  type="button"
                >
                  <AnimatePresence initial={false} mode="popLayout">
                    <motion.span
                      animate={{ y: 0, opacity: 1 }}
                      exit={{ y: -9, opacity: 0, transition: { duration: 0.1 } }}
                      initial={{ y: 9, opacity: 0 }}
                      key={current?.id}
                      transition={SPRING}
                    >
                      {current?.label}
                    </motion.span>
                  </AnimatePresence>
                  <ArrowDown01Icon aria-hidden="true" className="!size-3.5 text-muted-foreground/70" />
                </button>
              }
            >
              {SEARCH_CONSOLE_VIEWS.map((entry) => (
                <DropdownMenuItem key={entry.id} onClick={() => setView(entry.id)}>
                  {entry.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenu>
            {figure !== null ? (
              <span className="hidden text-xs font-normal tabular-nums text-muted-foreground sm:inline">
                {figure}
              </span>
            ) : null}
          </span>
        }
        titleAside={
          <UnfilteredBadge why="These are Google's numbers, per query and page, not visits, so a filter cannot select them. This is the whole site's." />
        }
      >
        <SkeletonReveal
          className="h-full [&>div]:h-full"
          ready={resource.status !== "loading"}
          skeleton={<RowsSkeleton />}
        >
          {resource.status === "error" ? (
            <ApiErrorPanel
              className="h-full gap-1 px-4 py-2 [&_p]:text-xs [&_p]:leading-5"
              error={resource.error}
              onRetry={resource.retry}
            />
          ) : loaded !== null ? (
            <SquircleCardScroll>
              {connection?.status === "needs_reconnect" ? (
                <p className="px-5 pb-1 pt-2 text-xs leading-5 text-warning-foreground">
                  Syncing stopped: Google no longer accepts the connection.
                  {owner ? " Reconnect under Settings, Integrations." : " The site’s owner can reconnect it."}
                </p>
              ) : null}
              {loaded.view === "landing" ? (
                <SearchConsoleLandingList data={loaded.data} />
              ) : (
                <SearchConsoleReportList data={loaded.data} />
              )}
            </SquircleCardScroll>
          ) : null}
        </SkeletonReveal>
      </SquircleCard>

      <AnimatePresence>
        {open ? (
          <SearchConsoleModal
            resource={resource}
            view={view}
            onView={setView}
            onClose={() => setOpen(false)}
          />
        ) : null}
      </AnimatePresence>
    </>
  );
}

function SearchConsoleModal({
  resource,
  view,
  onView,
  onClose,
}: {
  resource: ApiResource<Loaded>;
  view: SearchConsoleView;
  onView: (view: SearchConsoleView) => void;
  onClose: () => void;
}) {
  const loaded = resource.status === "ready" ? resource.data : null;
  const intervalLabel = useIntervalLabel();
  const report = loaded !== null && loaded.view !== "landing" ? loaded.data : null;
  const subtitle = [
    report === null ? null : searchConsoleTitleFigure(report),
    intervalLabel,
    loaded?.data.connection?.property ?? null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
  const stopped =
    loaded?.data.connection?.status === "needs_reconnect" ? loaded.data.connection : null;
  return (
    <SeeAllModal
      resource={resource}
      title="Search Console"
      subtitle={subtitle}
      sections={{ options: SEARCH_CONSOLE_VIEWS, value: view, onChange: onView }}
      onClose={onClose}
    >
      {loaded === null ? (
        <SeeAllSkeleton />
      ) : (
        <div className="flex flex-col gap-2">
          {stopped !== null ? (
            <p className="px-3 text-xs leading-5 text-warning-foreground">
              {reconnectReason({
                last_error: stopped.last_error,
                connected_at: "",
                last_attempted_at: null,
              })}
            </p>
          ) : null}
          {loaded.view === "landing" ? (
            <>
              <SearchLandingTable data={loaded.data} />
              <p className="px-3 pb-2 text-xs leading-5 text-muted-foreground">
                Clicks are Google search clicks. Visitors and revenue count every visit that entered on
                the page, whatever brought it, so read them as a lead, not an attribution.
                {loaded.data.revenue_available ? "" : " Revenue is shown to the site’s owner."}
              </p>
            </>
          ) : (
            <>
              <SearchConsoleTable data={loaded.data} />
              <p className="px-3 pb-2 text-xs leading-5 text-muted-foreground">
                CTR is the share of impressions that led to clicks. Position is the average search rank.
                Rows are Google’s top rows and leave out searches too rare to show, so they add up to
                less than the total above. Days are Pacific days; Google’s data is two to three days
                behind.
              </p>
            </>
          )}
        </div>
      )}
    </SeeAllModal>
  );
}
