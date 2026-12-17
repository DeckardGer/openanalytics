"use client";

import { Robot01Icon } from "hugeicons-react";
import { AnimatePresence, motion } from "motion/react";
import * as React from "react";
import {
  breakdownShare,
  BreakdownRow,
  useSiteAnalytics,
} from "@/components/dashboard/analytics-card";
import { ApiErrorPanel } from "@/components/dashboard/api-error";
import { UnfilteredBadge } from "@/components/dashboard/filter-context";
import { HoverList } from "@/components/dashboard/hover-list";
import {
  ModalList,
  SeeAllModal,
  SeeAllSkeleton,
  useIntervalLabel,
} from "@/components/dashboard/see-all-modal";
import { Favicon } from "@/components/dashboard/site-favicon";
import { InfoTip } from "@/components/dashboard/stat-card";
import { CopyButton } from "@/components/ui/copy-button";
import { SkeletonReveal } from "@/components/ui/skeleton-reveal";
import {
  SquircleCard,
  SquircleCardScroll,
} from "@/components/ui/squircle-card";
import { Switch } from "@/components/ui/switch";
import type { ApiResource } from "@/hooks/use-api-resource";
import {
  getAnalyticsCrawlerPages,
  getAnalyticsCrawlerReferrals,
  getAnalyticsCrawlers,
  type AnalyticsRange,
  type CrawlerPagesResponse,
  type CrawlerReferralsResponse,
  type CrawlerRow,
  type CrawlersResponse,
} from "@/lib/api";
import { COLLECTOR_BASE_URL } from "@/lib/api-config";
import {
  CRAWLER_TABS,
  SERIES_OTHER_KEY,
  VERDICTS_DEFAULT,
  VERDICTS_SPOOFED,
  crawlerSeries,
  crawlerSetupCurl,
  crawlersForTab,
  hasNoCrawlerData,
  hitsLabel,
  initialCrawlerTab,
  verificationNote,
  type CrawlerSeries,
  type CrawlerTab,
} from "@/lib/crawlers";
import {
  MOCK_CRAWLER_PAGES,
  MOCK_CRAWLER_REFERRALS,
  MOCK_CRAWLERS,
} from "@/lib/mock";
import { trafficBars } from "@/lib/row-bars";
import { cn } from "@/lib/utils";
import type { RequestOptions } from "@openanalytics/contracts";

/**
 * AI crawlers: which of them fetched the site, what for, which pages, and
 * how that compares with the visitors the same companies' assistants sent.
 *
 * **Hits, never visitors.** A crawler runs no JavaScript, so the tracker
 * never sees one; these are requests the site reported from its own server
 * (`POST /v1/server/crawler-hits`). They live in a table of their own and
 * are in no visitor figure anywhere on this screen, which is why the card
 * counts "hits" and never borrows the word the cards around it use.
 *
 * **Three tabs, by what the fetch is for.** AI answers is a person asking an
 * assistant right now; Indexing is a search index being built; Training may
 * feed a model. One read carries all three, and a crawler has one purpose,
 * so a tab is a filter over rows in hand.
 *
 * **Verified by default.** A user agent is a string anybody can send. Where
 * a vendor publishes its crawlers' address ranges, a hit from outside them is
 * left out of every figure here and counted on its own as spoofed; the
 * See all view can show those instead. A hit that could not be checked (no
 * ranges published, no address sent) is included, and the row says so.
 *
 * **Empty means "not connected", and says how to connect.** A site that has
 * never reported a hit is not a site no crawler visited. The empty state is
 * the setup, not a zero.
 */

const SPRING = { type: "spring", stiffness: 550, damping: 38 } as const;

export const AI_CRAWLERS_CAVEAT =
  "Requests from AI crawlers, as your own server reported them. Hits, not visitors: none of this is in any visitor number. Hits whose address is outside the vendor's published ranges are counted separately as spoofed.";

/** The fetcher shape `useSiteAnalytics` calls, closed over the verdict set. */
function useCrawlerFetcher<T>(
  fetcher: (
    siteId: string,
    range: AnalyticsRange,
    options?: RequestOptions & { verdicts?: string }
  ) => Promise<T>,
  verdicts: string
) {
  return React.useCallback(
    (siteId: string, range: AnalyticsRange, options?: RequestOptions) =>
      fetcher(siteId, range, { ...options, verdicts }),
    [fetcher, verdicts]
  );
}

function companyMark(row: { company_domain: string }): React.ReactNode {
  return (
    <Favicon
      key={row.company_domain}
      domain={row.company_domain}
      className="size-4 rounded-full border border-border/60 object-cover"
    />
  );
}

/** The three tabs with their counts: the card's one control. */
function PurposeTabs({
  totals,
  tab,
  onChange,
  className,
}: {
  totals: CrawlersResponse["totals"]["by_purpose"] | null;
  tab: CrawlerTab;
  onChange: (tab: CrawlerTab) => void;
  className?: string;
}) {
  return (
    <div
      aria-label="Crawler purpose"
      className={cn("flex items-center gap-1", className)}
      role="tablist"
    >
      {CRAWLER_TABS.map((entry) => {
        const selected = entry.id === tab;
        return (
          <button
            aria-selected={selected}
            className={cn(
              "flex min-w-0 cursor-pointer items-baseline gap-1.5 rounded-full px-2.5 py-1 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
              selected
                ? "bg-foreground/[0.07] font-medium text-foreground"
                : "text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground"
            )}
            key={entry.id}
            onClick={() => onChange(entry.id)}
            role="tab"
            title={entry.blurb}
            type="button"
          >
            <span className="truncate">{entry.label}</span>
            <span className="tabular-nums text-muted-foreground">
              {totals === null ? "–" : totals[entry.id].toLocaleString("en-US")}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function CrawlerRows({
  rows,
  truncated,
  rounded = false,
}: {
  rows: CrawlerRow[];
  truncated: boolean;
  rounded?: boolean;
}) {
  const share = breakdownShare(
    rows.map((row) => row.hits),
    truncated
  );
  const bar = trafficBars(rows.map((row) => row.hits));
  return (
    <HoverList className={rounded ? "[&>li>span]:rounded-[10px]" : undefined}>
      {rows.map((row) => {
        const note = verificationNote(row);
        return (
          <BreakdownRow
            bar={bar(row.hits)}
            icon={companyMark(row)}
            key={row.crawler}
            name={row.token}
            wrapName={rounded}
            pct={share(row.hits)}
            tooltip={
              <span className="block max-w-64 text-xs leading-5">
                <span className="block font-medium">
                  {row.company_name} · {row.product}
                </span>
                {note !== null ? <span className="block">{note}</span> : null}
                {row.error_hits > 0 ? (
                  <span className="block">
                    {row.error_hits.toLocaleString("en-US")} answered with an
                    error
                  </span>
                ) : null}
                {row.spoofed_hits > 0 ? (
                  <span className="block">
                    {row.spoofed_hits.toLocaleString("en-US")} more spoofed,
                    not counted
                  </span>
                ) : null}
              </span>
            }
            value={row.hits.toLocaleString("en-US")}
          />
        );
      })}
    </HoverList>
  );
}

/**
 * What a site that has never reported a hit sees: why the card is empty and
 * the three steps that fill it. The compact form sits in the grid card and
 * opens the full one.
 */
function CrawlerSetup({
  compact,
  onOpen,
}: {
  compact: boolean;
  onOpen?: () => void;
}) {
  if (compact) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
        <Robot01Icon
          aria-hidden="true"
          className="size-5 text-muted-foreground/60"
        />
        <p className="text-sm font-medium">No crawler hits yet</p>
        <p className="max-w-60 text-sm leading-6 text-muted-foreground">
          Crawlers run no JavaScript, so the tracker never sees them. Report
          them from your server.
        </p>
        <button
          className="cursor-pointer rounded-full border border-border px-3 py-1 text-xs font-medium outline-none transition-colors hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onOpen}
          type="button"
        >
          Set it up
        </button>
      </div>
    );
  }

  const curl = crawlerSetupCurl(
    COLLECTOR_BASE_URL || "https://YOUR-COLLECTOR"
  );
  return (
    <div className="flex flex-col gap-3 px-2 py-2">
      <p className="text-sm leading-6 text-muted-foreground">
        GPTBot, ClaudeBot, ChatGPT-User and the rest fetch your pages without
        running any JavaScript, so the tracker never sees them. Your own
        server does. Send what it sees and this card fills in.
      </p>
      <ol className="flex flex-col gap-3">
        <SetupStep index={1} title="Mint a server ingest key">
          Settings → API keys → Create → <b>Server ingest</b>. It is a secret:
          keep it on the server, never in a page.
        </SetupStep>
        <SetupStep index={2} title="Report requests from your server or edge">
          Drop in the Next.js middleware helper or the Cloudflare Worker from
          the{" "}
          <a
            className="underline underline-offset-2"
            href="/docs/crawlers"
            rel="noreferrer"
            target="_blank"
          >
            crawler docs
          </a>
          . Both send the path, the user agent, the status and the address
          after the response, so they never slow a page. The address is used
          to check the crawler is genuine and is never stored.
        </SetupStep>
        <SetupStep index={3} title="Or prove the pipe with one request">
          <span className="mt-1.5 flex items-start gap-2 rounded-xl border border-border bg-card p-2.5">
            <code className="min-w-0 flex-1 whitespace-pre-wrap break-all font-mono text-[11px] leading-5 text-foreground">
              {curl}
            </code>
            <CopyButton label="Copy command" text={curl} />
          </span>
        </SetupStep>
      </ol>
      <p className="text-xs leading-5 text-muted-foreground">
        Send everything that looks automated: a user agent this product does
        not recognise as a documented crawler is dropped, not stored.
      </p>
    </div>
  );
}

function SetupStep({
  index,
  title,
  children,
}: {
  index: number;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <li className="flex gap-3">
      <span
        aria-hidden="true"
        className="flex size-5 shrink-0 items-center justify-center rounded-full bg-foreground/[0.07] text-[11px] font-medium tabular-nums"
      >
        {index}
      </span>
      <span className="min-w-0 flex-1 text-xs leading-5 text-muted-foreground">
        <span className="block text-sm text-foreground">{title}</span>
        {children}
      </span>
    </li>
  );
}

function CardRowsSkeleton() {
  return (
    <ul aria-hidden="true">
      {[0, 1, 2, 3].map((index) => (
        <li
          className="flex items-center justify-between gap-4 px-5 py-1.5"
          key={index}
        >
          <span className="flex min-w-0 flex-1 items-center gap-3">
            <span className="size-2 shrink-0 rounded-full bg-muted-foreground/15" />
            <span
              className="my-1 h-3 animate-pulse rounded bg-muted-foreground/15"
              style={{ width: `${64 - index * 10}%` }}
            />
          </span>
          <span className="my-1 h-3 w-8 animate-pulse rounded bg-muted-foreground/15" />
        </li>
      ))}
    </ul>
  );
}

export function AiCrawlersCard() {
  const fetcher = useCrawlerFetcher(getAnalyticsCrawlers, VERDICTS_DEFAULT);
  const resource = useSiteAnalytics(fetcher, MOCK_CRAWLERS);
  const [open, setOpen] = React.useState(false);
  /** Null until the reader picks one; until then the card follows the data. */
  const [picked, setPicked] = React.useState<CrawlerTab | null>(null);

  const data = resource.status === "ready" ? resource.data : null;
  const tab = picked ?? (data ? initialCrawlerTab(data.totals.by_purpose) : "answer");
  const unconnected = data !== null && hasNoCrawlerData(data.totals);

  return (
    <>
      <SquircleCard
        hideSeeAll={unconnected}
        icon={<Robot01Icon aria-hidden="true" />}
        onSeeAll={() => setOpen(true)}
        title={
          <span className="flex min-w-0 items-baseline gap-2">
            AI crawlers
            {data !== null && !unconnected ? (
              <span className="text-xs font-normal tabular-nums text-muted-foreground">
                {hitsLabel(data.totals.hits)}
              </span>
            ) : null}
          </span>
        }
        titleAside={
          <>
            <UnfilteredBadge why="A crawler hit is reported by the site's server and belongs to no visit, so a filter cannot select it. These are the whole site's." />
            <InfoTip text={AI_CRAWLERS_CAVEAT} width="w-72" />
          </>
        }
      >
        {resource.status === "error" ? (
          <ApiErrorPanel
            className="h-full gap-1 px-4 py-2 [&_p]:text-xs [&_p]:leading-5"
            error={resource.error}
            onRetry={resource.retry}
          />
        ) : (
          <SkeletonReveal
            className="h-full [&>div]:h-full"
            ready={data !== null}
            skeleton={<CardRowsSkeleton />}
          >
            {data === null ? null : unconnected ? (
              <CrawlerSetup compact onOpen={() => setOpen(true)} />
            ) : (
              <div className="flex h-full flex-col">
                <PurposeTabs
                  className="px-3 pb-1.5"
                  onChange={setPicked}
                  tab={tab}
                  totals={data.totals.by_purpose}
                />
                <div className="min-h-0 flex-1">
                  <AnimatePresence initial={false} mode="wait">
                    <motion.div
                      animate={{ opacity: 1, y: 0 }}
                      className="h-full"
                      exit={{ opacity: 0, y: -6, transition: { duration: 0.1 } }}
                      initial={{ opacity: 0, y: 8 }}
                      key={tab}
                      transition={SPRING}
                    >
                      <CardTabBody data={data} tab={tab} />
                    </motion.div>
                  </AnimatePresence>
                </div>
              </div>
            )}
          </SkeletonReveal>
        )}
      </SquircleCard>

      <AnimatePresence>
        {open && (
          <AiCrawlersModal
            tab={tab}
            onTab={setPicked}
            onClose={() => setOpen(false)}
            summary={resource}
          />
        )}
      </AnimatePresence>
    </>
  );
}

function CardTabBody({ data, tab }: { data: CrawlersResponse; tab: CrawlerTab }) {
  const rows = crawlersForTab(data.crawlers, tab);
  if (rows.length === 0) {
    return (
      <p className="flex h-full items-center justify-center px-8 text-center text-sm leading-6 text-muted-foreground">
        {emptyTabCopy(data, tab)}
      </p>
    );
  }
  return (
    <SquircleCardScroll>
      <CrawlerRows rows={rows} truncated={data.meta.truncated} />
    </SquircleCardScroll>
  );
}

function emptyTabCopy(data: CrawlersResponse, tab: CrawlerTab): string {
  const label = CRAWLER_TABS.find((entry) => entry.id === tab)?.label ?? "";
  if (data.totals.hits === 0 && data.totals.spoofed_hits > 0) {
    return `Only spoofed hits in this range: ${data.totals.spoofed_hits.toLocaleString("en-US")} requests used a crawler's name from an address that is not the vendor's.`;
  }
  return `No ${label.toLowerCase()} hits in this range.`;
}

/* ------------------------------------------------------------------------ */
/* The See all view                                                          */
/* ------------------------------------------------------------------------ */

/** A titled block inside the modal's grey band. */
function Section({
  title,
  aside,
  children,
}: {
  title: string;
  aside?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="mb-3 overflow-hidden rounded-2xl border border-border bg-card">
      <header className="flex items-baseline justify-between gap-3 px-4 pb-1.5 pt-3">
        <h3 className="text-sm font-medium">{title}</h3>
        {aside !== undefined ? (
          <span className="text-xs text-muted-foreground">{aside}</span>
        ) : null}
      </header>
      <div className="pb-1.5">{children}</div>
    </section>
  );
}

const SERIES_TONES = [
  "bg-primary",
  "bg-chart-2",
  "bg-chart-3",
  "bg-chart-4",
  "bg-chart-5",
  "bg-muted-foreground/40",
] as const;

function toneOf(series: CrawlerSeries, slot: number): string {
  const key = series.keys[slot];
  if (key === SERIES_OTHER_KEY) return SERIES_TONES[5];
  return SERIES_TONES[Math.min(slot, 4)] ?? SERIES_TONES[4];
}

/**
 * Hits over time, one stacked column per bucket and one colour per crawler.
 * Plain flex columns rather than the overview's chart: there is no axis to
 * read precisely here, only the shape, who makes it up, and a number on
 * hover.
 */
function CrawlerChart({
  series,
  resolution,
  timezone,
}: {
  series: CrawlerSeries;
  resolution: "hour" | "day";
  timezone: string;
}) {
  const format = React.useMemo(
    () =>
      new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        month: "short",
        day: "numeric",
        ...(resolution === "hour" ? { hour: "numeric" } : {}),
      }),
    [resolution, timezone]
  );
  if (series.max === 0) {
    return (
      <p className="px-4 pb-3 pt-1 text-sm text-muted-foreground">
        Nothing in this range.
      </p>
    );
  }
  const first = series.buckets[0];
  const last = series.buckets[series.buckets.length - 1];
  return (
    <div className="px-4 pb-2">
      <div
        aria-label="Crawler hits over time"
        className="flex h-28 items-end gap-px"
        role="img"
      >
        {series.buckets.map((bucket) => (
          <div
            className="group/bar relative flex h-full min-w-0 flex-1 flex-col justify-end"
            key={bucket.bucketStart}
            title={`${format.format(new Date(bucket.bucketStart))}: ${hitsLabel(bucket.total)}`}
          >
            <div
              className="flex w-full flex-col-reverse overflow-hidden rounded-t-[3px] opacity-85 transition-opacity group-hover/bar:opacity-100"
              style={{ height: `${(bucket.total / series.max) * 100}%` }}
            >
              {bucket.values.map((value, slot) =>
                value > 0 ? (
                  <span
                    className={cn("block w-full", toneOf(series, slot))}
                    key={series.keys[slot]}
                    style={{ flexGrow: value }}
                  />
                ) : null
              )}
            </div>
          </div>
        ))}
      </div>
      <div className="mt-1 flex justify-between text-[11px] tabular-nums text-muted-foreground">
        <span>{first ? format.format(new Date(first.bucketStart)) : ""}</span>
        <span>{last ? format.format(new Date(last.bucketStart)) : ""}</span>
      </div>
      <ul className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
        {series.keys.map((key, slot) => (
          <li
            className="flex items-center gap-1.5 text-xs text-muted-foreground"
            key={key}
          >
            <span
              aria-hidden="true"
              className={cn("size-2 rounded-[2px]", toneOf(series, slot))}
            />
            {series.labels[key]}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** A lazily fetched section: skeleton, error, or the rows. */
function SectionResource<T>({
  resource,
  children,
}: {
  resource: ApiResource<T>;
  children: (data: T) => React.ReactNode;
}) {
  if (resource.status === "loading") return <SeeAllSkeleton />;
  if (resource.status === "error") {
    // A range past the 92 days the visits can be read over is not a failure
    // to retry; it is a longer range than this section has.
    if (resource.error.kind === "range") {
      return (
        <p className="px-4 pb-3 pt-1 text-sm leading-6 text-muted-foreground">
          This comparison covers at most 92 days. Pick a shorter range to see
          it.
        </p>
      );
    }
    return (
      <ApiErrorPanel
        className="gap-1 px-4 py-4 [&_p]:text-xs [&_p]:leading-5"
        error={resource.error}
        onRetry={resource.retry}
      />
    );
  }
  return <>{children(resource.data)}</>;
}

function AiCrawlersModal({
  summary,
  tab,
  onTab,
  onClose,
}: {
  /** The card's own read, shown while the reader stays on the default view. */
  summary: ApiResource<CrawlersResponse>;
  tab: CrawlerTab;
  onTab: (tab: CrawlerTab) => void;
  onClose: () => void;
}) {
  const intervalLabel = useIntervalLabel();
  const [spoofed, setSpoofed] = React.useState(false);
  const verdicts = spoofed ? VERDICTS_SPOOFED : VERDICTS_DEFAULT;

  // The spoofed view is a second read of the same endpoint, fetched only
  // once somebody asks for it; the default view reuses the card's.
  const spoofedFetcher = useCrawlerFetcher(getAnalyticsCrawlers, VERDICTS_SPOOFED);
  const spoofedSummary = useSiteAnalytics(spoofedFetcher, MOCK_CRAWLERS, {
    enabled: spoofed,
  });
  const active = spoofed ? spoofedSummary : summary;
  const data = active.status === "ready" ? active.data : null;
  const base = summary.status === "ready" ? summary.data : null;
  const unconnected = base !== null && hasNoCrawlerData(base.totals);

  const pagesFetcher = React.useCallback(
    (siteId: string, range: AnalyticsRange, options?: RequestOptions) =>
      getAnalyticsCrawlerPages(siteId, range, {
        ...options,
        verdicts,
        purpose: tab,
        limit: 25,
      }),
    [verdicts, tab]
  );
  const pages = useSiteAnalytics<CrawlerPagesResponse>(
    pagesFetcher,
    MOCK_CRAWLER_PAGES,
    { enabled: !unconnected }
  );

  const referralsFetcher = React.useCallback(
    (siteId: string, range: AnalyticsRange, options?: RequestOptions) =>
      getAnalyticsCrawlerReferrals(siteId, range, {
        ...options,
        verdicts: VERDICTS_DEFAULT,
        limit: 25,
      }),
    []
  );
  // Crawled vs. sent is about genuine crawlers by definition, so it does not
  // follow the spoofed switch and is hidden while that view is on.
  const referrals = useSiteAnalytics<CrawlerReferralsResponse>(
    referralsFetcher,
    MOCK_CRAWLER_REFERRALS,
    { enabled: !unconnected && !spoofed }
  );

  const subtitle =
    base === null
      ? `Requests from AI crawlers · ${intervalLabel}`
      : unconnected
        ? "Not connected yet"
        : [
            hitsLabel(base.totals.hits),
            base.totals.spoofed_hits > 0
              ? `${base.totals.spoofed_hits.toLocaleString("en-US")} spoofed`
              : null,
            intervalLabel,
          ]
            .filter((part) => part !== null)
            .join(" · ");

  const series =
    data === null ? null : crawlerSeries(data, tab);
  const rows = data === null ? null : crawlersForTab(data.crawlers, tab);
  const blurb = CRAWLER_TABS.find((entry) => entry.id === tab)?.blurb ?? "";

  return (
    <SeeAllModal
      resource={active}
      sections={unconnected ? undefined : {
        value: tab,
        onChange: onTab,
        options: CRAWLER_TABS.map((entry) => ({
          ...entry,
          count: data?.totals.by_purpose[entry.id],
        })),
      }}
      header={
        unconnected ? undefined : (
          <div className="flex flex-col gap-2.5">
            <p className="text-xs leading-5 text-muted-foreground">{blurb}</p>
            {base !== null && base.totals.spoofed_hits > 0 ? (
              <label className="flex cursor-pointer items-center justify-between gap-4 rounded-xl bg-[#f6f6f6] px-3 py-2">
                <span className="min-w-0">
                  <span className="block text-sm">Show spoofed hits</span>
                  <span className="block text-xs leading-5 text-muted-foreground">
                    {base.totals.spoofed_hits.toLocaleString("en-US")}{" "}
                    requests used a crawler&apos;s name from an address
                    outside the ranges its vendor publishes.
                  </span>
                </span>
                <Switch
                  aria-label="Show spoofed hits instead"
                  checked={spoofed}
                  onCheckedChange={setSpoofed}
                />
              </label>
            ) : null}
          </div>
        )
      }
      onClose={onClose}
      subtitle={subtitle}
      title="AI crawlers"
    >
      {unconnected ? (
        <CrawlerSetup compact={false} />
      ) : data === null || series === null || rows === null ? (
        <SeeAllSkeleton />
      ) : (
        <>
          <Section
            aside={data.meta.resolution === "hour" ? "per hour" : "per day"}
            title={spoofed ? "Spoofed hits over time" : "Hits over time"}
          >
            <CrawlerChart
              resolution={data.meta.resolution}
              series={series}
              timezone={data.meta.timezone}
            />
          </Section>

          <Section aside="hits" title="Crawlers">
            {rows.length === 0 ? (
              <p className="px-4 pb-3 pt-1 text-sm text-muted-foreground">
                {spoofed
                  ? "No spoofed hits under this purpose."
                  : emptyTabCopy(data, tab)}
              </p>
            ) : (
              <CrawlerRows rounded rows={rows} truncated={data.meta.truncated} />
            )}
          </Section>

          <Section aside="hits" title="Top crawled pages">
            <SectionResource resource={pages}>
              {(result) =>
                result.items.length === 0 ? (
                  <p className="px-4 pb-3 pt-1 text-sm text-muted-foreground">
                    No pages in this range.
                  </p>
                ) : (
                  <PageRows items={result.items} />
                )
              }
            </SectionResource>
          </Section>

          {spoofed ? null : (
            <Section aside="hits · visitors sent" title="Crawled vs. sent visitors">
              <p className="px-4 pb-2 text-xs leading-5 text-muted-foreground">
                How often a company&apos;s crawlers fetched a page, beside the
                visitors its assistant sent there. A hit is a request and a
                visitor is a person: read them side by side, not as a ratio.
              </p>
              <SectionResource resource={referrals}>
                {(result) =>
                  result.items.length === 0 ? (
                    <p className="px-4 pb-3 pt-1 text-sm text-muted-foreground">
                      Nothing to compare in this range.
                    </p>
                  ) : (
                    <ReferralRows items={result.items} />
                  )
                }
              </SectionResource>
            </Section>
          )}

          {data.control_tokens.length > 0 ? (
            <p className="px-2 pb-2 text-xs leading-5 text-muted-foreground">
              Not listed, and never will be:{" "}
              {data.control_tokens.map((token) => token.token).join(" and ")}.
              They are robots.txt settings with no crawler of their own, so
              they cannot make a request.
            </p>
          ) : null}
        </>
      )}
    </SeeAllModal>
  );
}

function PageRows({ items }: { items: CrawlerPagesResponse["items"] }) {
  const bar = trafficBars(items.map((item) => item.hits));
  return (
    <ModalList rows={items} label="Search crawled pages" text={(item) => item.path}>
      {(visible) => (
        <HoverList className="[&>li>span]:rounded-[10px]">
          {visible.map((item) => (
            <BreakdownRow
              bar={bar(item.hits)}
              key={item.path}
              name={item.path}
              wrapName
              tooltip={
                <span className="block max-w-64 text-xs leading-5">
                  {item.crawlers === 1
                    ? "1 crawler"
                    : `${item.crawlers.toLocaleString("en-US")} crawlers`}
                  {item.error_hits > 0
                    ? ` · ${item.error_hits.toLocaleString("en-US")} answered with an error`
                    : ""}
                </span>
              }
              trailing={
                item.error_hits > 0 ? (
                  <span className="rounded-full bg-destructive/10 px-1.5 text-[11px] tabular-nums text-destructive-foreground">
                    {item.error_hits.toLocaleString("en-US")} err
                  </span>
                ) : undefined
              }
              value={item.hits.toLocaleString("en-US")}
            />
          ))}
        </HoverList>
      )}
    </ModalList>
  );
}

function ReferralRows({ items }: { items: CrawlerReferralsResponse["items"] }) {
  const bar = trafficBars(items.map((item) => item.crawler_hits));
  return (
    <ModalList rows={items} label="Search pages or companies" text={(item) => [item.path, item.company_name].join(" ")}>
      {(visible) => (
        <HoverList className="[&>li>span]:rounded-[10px]">
          {visible.map((item) => (
            <BreakdownRow
              bar={bar(item.crawler_hits)}
              icon={companyMark(item)}
              key={`${item.company}\u0000${item.path}`}
              name={item.path}
              wrapName
              tooltip={
                <span className="block max-w-64 text-xs leading-5">
                  {item.company_name}: {hitsLabel(item.crawler_hits)},{" "}
                  {item.referred_visitors.toLocaleString("en-US")}{" "}
                  {item.referred_visitors === 1 ? "visitor" : "visitors"} sent
                </span>
              }
              trailing={
                <span className="w-12 text-right text-sm tabular-nums text-success-foreground">
                  {item.referred_visitors.toLocaleString("en-US")}
                </span>
              }
              value={item.crawler_hits.toLocaleString("en-US")}
            />
          ))}
        </HoverList>
      )}
    </ModalList>
  );
}
