/**
 * The Crawlers card's arithmetic, kept out of the component so it can be
 * tested: which rows a tab shows, how the per-crawler series becomes stacked
 * bars, and what the setup snippet says.
 *
 * Everything here reads `GET /v1/sites/{site_id}/analytics/crawlers`. The
 * response carries every crawler and every purpose, and a crawler has exactly
 * one purpose, so switching tabs is a filter over rows already in hand and
 * never a second request.
 */
import { zonedDayStart } from "./zoned-day";
import type {
  CrawlerPurpose,
  CrawlerRow,
  CrawlerSeriesPoint,
  CrawlersResponse,
} from "@/lib/api";

/** The three tabs, in the order they are drawn. `other` has no tab. */
export const CRAWLER_TABS: readonly {
  id: Exclude<CrawlerPurpose, "other">;
  label: string;
  /** One line under the tab row: what a hit of this kind means. */
  blurb: string;
}[] = [
  {
    id: "answer",
    label: "AI answers",
    blurb:
      "Live fetches: somebody asked an assistant and it opened your page to answer.",
  },
  {
    id: "index",
    label: "Indexing",
    blurb:
      "Crawls for the search indexes AI products answer from and link out of.",
  },
  {
    id: "train",
    label: "Training",
    blurb: "Crawls that may feed model training.",
  },
];

export type CrawlerTab = (typeof CRAWLER_TABS)[number]["id"];

export const VERDICTS_DEFAULT = "verified";
export const VERDICT_OPTIONS = [
  { id: "verified", label: "Verified", detail: "The address matched the vendor’s published ranges." },
  { id: "unknown", label: "Unknown", detail: "No IP check was available. A user agent alone can be spoofed." },
  { id: "unverified", label: "Unverified", detail: "The address fell outside the vendor’s published ranges." },
] as const;
export type CrawlerFilter = (typeof VERDICT_OPTIONS)[number]["id"];

/**
 * The tab a card opens on: the first one with any hits, so a site that only
 * sees training crawlers does not open on an empty "AI answers".
 */
export function initialCrawlerTab(
  totals: CrawlersResponse["totals"]["by_purpose"]
): CrawlerTab {
  return CRAWLER_TABS.find((tab) => totals[tab.id] > 0)?.id ?? "answer";
}

/** The crawlers of one purpose that have hits under the current filter. */
export function crawlersForTab(
  crawlers: readonly CrawlerRow[],
  tab: CrawlerPurpose
): CrawlerRow[] {
  return crawlers
    .filter((row) => row.purpose === tab && row.hits > 0)
    .sort((a, b) => b.hits - a.hits || a.crawler.localeCompare(b.crawler));
}

/**
 * True when the site has never reported a crawler hit in this range, under
 * any verdict: the state that shows setup instructions instead of a zero.
 * A range with only spoofed hits is *not* empty — the card says so.
 */
export function hasNoCrawlerData(totals: CrawlersResponse["totals"]): boolean {
  return (
    totals.by_verdict.verified +
      totals.by_verdict.unknown +
      totals.by_verdict.unverified ===
    0
  );
}

/** How many crawlers get a colour of their own before the rest fold. */
export const SERIES_MAX_CRAWLERS = 5;
export const SERIES_OTHER_KEY = "__other";

export type CrawlerSeries = {
  /** Series keys, largest first; `SERIES_OTHER_KEY` last when present. */
  keys: string[];
  /** Display label per key. */
  labels: Record<string, string>;
  buckets: {
    bucketStart: string;
    total: number;
    /** Hits per key, zero-filled, in `keys` order. */
    values: number[];
  }[];
  /** The tallest bucket, for the y scale; 0 when there is nothing to draw. */
  max: number;
};

/**
 * The stacked series for one tab.
 *
 * The api's series is sparse (a bucket with no hits has no row), so the
 * buckets are laid out here from the effective range: a quiet day is a gap in
 * the bars, not a missing column that makes two busy days look adjacent.
 *
 * Daily buckets follow the site's calendar across daylight saving changes.
 */
export function crawlerSeries(
  data: Pick<CrawlersResponse, "series" | "crawlers" | "meta">,
  tab: CrawlerTab
): CrawlerSeries {
  const inTab = new Map(
    data.crawlers
      .filter((row) => row.purpose === tab)
      .map((row) => [row.crawler, row])
  );
  const points = data.series.filter((point) => inTab.has(point.crawler));

  const totals = new Map<string, number>();
  for (const point of points) {
    totals.set(point.crawler, (totals.get(point.crawler) ?? 0) + point.hits);
  }
  const ranked = [...totals.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([key]) => key);
  const named = ranked.slice(0, SERIES_MAX_CRAWLERS);
  const folded = new Set(ranked.slice(SERIES_MAX_CRAWLERS));
  const keys = folded.size > 0 ? [...named, SERIES_OTHER_KEY] : named;

  const labels: Record<string, string> = {};
  for (const key of named) labels[key] = inTab.get(key)?.token ?? key;
  if (folded.size > 0) labels[SERIES_OTHER_KEY] = `${folded.size} more`;

  const fromMs = Date.parse(data.meta.effective_range.from);
  const toMs = Date.parse(data.meta.effective_range.to);
  const starts = bucketStarts(points, fromMs, toMs, data.meta);

  const index = new Map(starts.map((start, position) => [start, position]));
  const buckets = starts.map((start) => ({
    bucketStart: new Date(start).toISOString(),
    total: 0,
    values: keys.map(() => 0),
  }));
  for (const point of points) {
    const position = index.get(Date.parse(point.bucket_start));
    if (position === undefined) continue;
    const bucket = buckets[position];
    if (bucket === undefined) continue;
    const key = folded.has(point.crawler) ? SERIES_OTHER_KEY : point.crawler;
    const slot = keys.indexOf(key);
    if (slot === -1) continue;
    bucket.values[slot] = (bucket.values[slot] ?? 0) + point.hits;
    bucket.total += point.hits;
  }

  return {
    keys,
    labels,
    buckets,
    max: buckets.reduce((largest, bucket) => Math.max(largest, bucket.total), 0),
  };
}

/** Never more columns than a card can draw, whatever the range claims. */
const MAX_BUCKETS = 400;

function bucketStarts(
  points: readonly CrawlerSeriesPoint[],
  fromMs: number,
  toMs: number,
  meta: CrawlersResponse["meta"]
): number[] {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) {
    return [...new Set(points.map((point) => Date.parse(point.bucket_start)))]
      .filter((value) => Number.isFinite(value))
      .sort((a, b) => a - b);
  }
  const seen = points
    .map((point) => Date.parse(point.bucket_start))
    .filter((value) => Number.isFinite(value));
  const starts: number[] = [];
  const first = new Date(fromMs);
  const midnight = zonedDayStart(first, meta.timezone).getTime();
  const hour = 3_600_000;
  const firstHour = midnight + Math.floor((fromMs - midnight) / hour) * hour;
  for (let i = 0; i < MAX_BUCKETS; i++) {
    const at = meta.resolution === "hour"
      ? firstHour + i * hour
      : zonedDayStart(first, meta.timezone, { days: i }).getTime();
    if (at >= toMs) break;
    starts.push(at);
  }
  // Preserve any off-grid bucket the gateway actually returned.
  for (const start of seen) if (!starts.includes(start)) starts.push(start);
  return starts.sort((a, b) => a - b);
}

/** "1,204 hits", "1 hit". */
export function hitsLabel(hits: number): string {
  return `${hits.toLocaleString("en-US")} ${hits === 1 ? "hit" : "hits"}`;
}

/**
 * What the verdict of a crawler's hits lets the row say, in a few words.
 * `null` when there is nothing worth adding: every hit verified.
 */
export function verificationNote(row: CrawlerRow): string | null {
  if (row.unknown_hits > 0) {
    return `${row.verified_hits.toLocaleString("en-US")} verified, ${row.unknown_hits.toLocaleString("en-US")} not checked`;
  }
  return null;
}

/**
 * The setup snippet in the empty state: one request that proves the pipe,
 * before anybody installs a middleware. The key is a placeholder, never a
 * real one — the page does not hold a secret to print.
 */
export function crawlerSetupCurl(collectorUrl: string): string {
  const base = collectorUrl.replace(/\/+$/, "");
  return [
    `curl -X POST ${base}/v1/server/crawler-hits \\`,
    `  -H "Authorization: Bearer $OA_INGEST_KEY" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '{"hits":[{"path":"/","user_agent":"GPTBot/1.4","status":200}]}'`,
  ].join("\n");
}
