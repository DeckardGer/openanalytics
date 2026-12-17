"use client";

import { LinkSquare02Icon } from "hugeicons-react";
import { AnimatePresence } from "motion/react";
import { useParams } from "next/navigation";
import * as React from "react";
import {
  AnalyticsCardBody,
  breakdownShare,
  BreakdownRow,
  useSiteAnalytics,
} from "@/components/dashboard/analytics-card";
import { useAnalyticsFilters } from "@/components/dashboard/filter-context";
import { HoverList, HoverRow } from "@/components/dashboard/hover-list";
import { useAnalyticsInterval } from "@/components/dashboard/interval-context";
import {
  ModalList,
  SeeAllModal,
  SeeAllSkeleton,
  useIntervalLabel,
} from "@/components/dashboard/see-all-modal";
import { Favicon } from "@/components/dashboard/site-favicon";
import { InfoTip } from "@/components/dashboard/stat-card";
import {
  SquircleCard,
  SquircleCardScroll,
} from "@/components/ui/squircle-card";
import { useApiResource, type ApiResource } from "@/hooks/use-api-resource";
import {
  getOutboundLinks,
  LIVE_API,
  resolveSiteSlugCached,
  type AnalyticsRange,
  type OutboundLinkRow,
  type OutboundLinksResponse,
} from "@/lib/api";
import type { RequestOptions } from "@openanalytics/contracts";
import { MOCK_OUTBOUND_LINKS, MOCK_OUTBOUND_URLS } from "@/lib/mock";
import { outboundPathOf } from "@/lib/outbound-links";
import { trafficBars } from "@/lib/row-bars";

/**
 * Where visitors went when they left by a link, from
 * `GET /v1/sites/{site_id}/analytics/outbound-links`.
 *
 * The tracker records a click on a link to another site as the reserved custom
 * event `oa:outbound_link` (host and path only: no query string, no fragment,
 * token- and email-shaped segments redacted), so this card is a breakdown of
 * one custom event, given its own place because "where do people leave to" is
 * a question about traffic rather than about a goal.
 *
 * The card is rows and nothing else, like every other card: one per
 * destination host, ranked by visitors, with the bar and the share the other
 * breakdowns draw. It follows the filter chips like the Sources card does (a
 * filtered read is answered from the raw events, at most 92 days, and the card
 * body says so on a wider range). The host is not itself a filter dimension,
 * so a row is not a filter door; the URLs under a host are one press away in
 * the See all list, where each host row expands to the pages visitors went to
 * on it — read when it is opened, not before, because most hosts are never
 * opened.
 */

/** The card's read: deep enough that See all continues the card's list. */
const getOutboundHosts = (
  siteId: string,
  range: AnalyticsRange,
  options?: RequestOptions & { filters?: string }
): Promise<OutboundLinksResponse> =>
  getOutboundLinks(siteId, range, { ...options, limit: 100 });

/** The ⓘ beside the title: what counts, and what is never recorded. */
export const OUTBOUND_LINKS_CAVEAT =
  "Clicks on links to other sites, including new-tab and middle clicks. Only the host and path are kept: no query string, and anything shaped like a token or an email address is redacted.";

function HostMark({ host }: { host: string }) {
  return (
    <Favicon
      key={host}
      domain={host}
      className="size-4 rounded-full border border-border/60 object-cover"
    />
  );
}

export function OutboundLinksCard() {
  const { filtersParam, active } = useAnalyticsFilters();
  const resource = useSiteAnalytics(getOutboundHosts, MOCK_OUTBOUND_LINKS, {
    filters: filtersParam,
  });
  const [open, setOpen] = React.useState(false);

  return (
    <>
      <SquircleCard
        icon={<LinkSquare02Icon aria-hidden="true" />}
        onSeeAll={() => setOpen(true)}
        title="Outbound links"
        titleAside={<InfoTip text={OUTBOUND_LINKS_CAVEAT} width="w-72" />}
      >
        <AnalyticsCardBody
          emptyBody={
            active
              ? "No outbound clicks match these filters."
              : "No clicks on links to other sites in this range yet."
          }
          isEmpty={(data) => data.items.length === 0}
          resource={resource}
        >
          {(data) => {
            const share = breakdownShare(
              data.items.map((row) => row.visitors),
              data.meta.truncated
            );
            const bar = trafficBars(data.items.map((row) => row.visitors));
            return (
              <SquircleCardScroll>
                <HoverList>
                  {data.items.map((row) => (
                    <BreakdownRow
                      bar={bar(row.visitors)}
                      icon={<HostMark host={row.host} />}
                      key={row.host}
                      name={row.host}
                      pct={share(row.visitors)}
                      value={row.visitors.toLocaleString("en-US")}
                    />
                  ))}
                </HoverList>
              </SquircleCardScroll>
            );
          }}
        </AnalyticsCardBody>
      </SquircleCard>

      <AnimatePresence>
        {open && (
          <OutboundLinksModal
            resource={resource}
            onClose={() => setOpen(false)}
          />
        )}
      </AnimatePresence>
    </>
  );
}

/**
 * The URLs under one host, read when its row is opened. Same filters and
 * range as the host list, so the pages under a row add up to that row.
 */
function OutboundUrlList({ host }: { host: string }) {
  const params = useParams<{ site: string }>();
  const slug = params.site ? decodeURIComponent(params.site) : "";
  const { range, rangePending } = useAnalyticsInterval();
  const { filtersParam } = useAnalyticsFilters();

  const load = React.useCallback(
    async (signal: AbortSignal): Promise<OutboundLinkRow[]> => {
      if (!LIVE_API) return MOCK_OUTBOUND_URLS[host] ?? [];
      if (rangePending) return new Promise<never>(() => {});
      const { site_id } = await resolveSiteSlugCached(slug);
      const response = await getOutboundLinks(site_id, range, {
        signal,
        host,
        limit: 20,
        ...(filtersParam ? { filters: filtersParam } : {}),
      });
      return response.items;
    },
    [host, slug, range, rangePending, filtersParam]
  );
  const resource = useApiResource(load);

  if (resource.status === "loading") {
    return (
      <p className="py-1 pl-[46px] text-[13px] text-muted-foreground">
        Loading pages…
      </p>
    );
  }
  if (resource.status === "error") {
    return (
      <p className="py-1 pl-[46px] text-[13px] text-muted-foreground">
        The pages could not be loaded.{" "}
        <button
          className="cursor-pointer underline underline-offset-2 hover:text-foreground"
          onClick={resource.retry}
          type="button"
        >
          Retry
        </button>
      </p>
    );
  }
  if (!resource.data.length) {
    return <p className="px-5 py-2 text-sm text-muted-foreground">No destination pages in this range.</p>;
  }
  return (
    <ul className="flex flex-col pl-7 pr-3 sm:pl-[46px] sm:pr-5">
      {resource.data.map((row) => {
        const url = row.url ?? row.host;
        return (
          <HoverRow className="select-auto" key={url}>
            <div className="flex items-baseline justify-between gap-4 py-1">
              <a
                className="min-w-0 break-all text-[13px] text-muted-foreground underline-offset-2 transition-colors duration-100 ease-out hover:underline group-data-[hovered]:text-foreground"
                href={`https://${url}`}
                rel="noopener noreferrer"
                target="_blank"
                title={url}
              >
                {outboundPathOf(url, host)}
              </a>
              <span className="flex shrink-0 items-baseline gap-2">
                <span className="text-[13px] tabular-nums text-muted-foreground">
                  {row.visitors.toLocaleString("en-US")}
                </span>
                <span className="w-12 text-right text-[13px] tabular-nums text-muted-foreground">{row.clicks.toLocaleString("en-US")}</span>
                <span aria-hidden="true" className="w-3.5" />
              </span>
            </div>
          </HoverRow>
        );
      })}
    </ul>
  );
}

/** Every destination host, each opening onto its URLs, in the vertical shell. */
function OutboundLinksModal({
  resource,
  onClose,
}: {
  resource: ApiResource<OutboundLinksResponse>;
  onClose: () => void;
}) {
  const items = resource.status === "ready" ? resource.data.items : null;
  const meta = resource.status === "ready" ? resource.data.meta : null;
  const intervalLabel = useIntervalLabel();
  const [open, setOpen] = React.useState<string | null>(null);
  const share = breakdownShare(
    items === null ? [] : items.map((row) => row.visitors),
    meta?.truncated ?? false
  );
  const bar = trafficBars(items === null ? [] : items.map((row) => row.visitors));

  return (
    <SeeAllModal
      resource={resource}
      title="Outbound links"
      subtitle={`Expand a site to see destination pages · ${intervalLabel}`}
      onClose={onClose}
    >
      {items === null ? (
        <SeeAllSkeleton />
      ) : items.length === 0 ? (
        <p className="px-6 py-14 text-center text-sm text-muted-foreground">
          No clicks on links to other sites in this range yet.
        </p>
      ) : (
        // the shared white glide, rounded for the grey band
        <ModalList rows={items} label="Search sites" text={(row) => row.host}>
          {(visible) => (
            <>
              <div className="flex justify-between pb-1 pl-3 pr-9 text-xs text-muted-foreground sm:pl-5 sm:pr-11">
                <span>Site</span><span className="flex gap-2">Visitors<span className="w-12 text-right">Clicks</span></span>
              </div>
              <HoverList className="[&>li>span]:rounded-[10px]">
                {visible.map((row) => (
                  <BreakdownRow
                    bar={bar(row.visitors)}
                    details={<OutboundUrlList host={row.host} />}
                    expanded={open === row.host}
                    icon={<HostMark host={row.host} />}
                    key={row.host}
                    name={row.host}
                    onToggle={() =>
                      setOpen((host) => (host === row.host ? null : row.host))
                    }
                    wrapName
                    description={share(row.visitors) !== undefined ? `${share(row.visitors)}% share` : undefined}
                    trailing={<span className="w-12 text-right text-sm tabular-nums">{row.clicks.toLocaleString("en-US")}</span>}
                    reserveExpander
                    value={row.visitors.toLocaleString("en-US")}
                  />
                ))}
              </HoverList>
            </>
          )}
        </ModalList>
      )}
    </SeeAllModal>
  );
}
