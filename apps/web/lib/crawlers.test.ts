import { describe, expect, it } from "vitest";
import type { CrawlerRow, CrawlersResponse } from "@/lib/api";
import {
  SERIES_OTHER_KEY,
  VERDICTS_DEFAULT,
  VERDICT_OPTIONS,
  crawlerSeries,
  crawlerSetupCurl,
  crawlersForTab,
  hasNoCrawlerData,
  hitsLabel,
  initialCrawlerTab,
  verificationNote,
} from "@/lib/crawlers";

const row = (overrides: Partial<CrawlerRow>): CrawlerRow => ({
  crawler: "gptbot",
  token: "GPTBot",
  company: "openai",
  company_name: "OpenAI",
  company_domain: "chatgpt.com",
  product: "OpenAI model training",
  purpose: "train",
  hits: 10,
  verified_hits: 10,
  unknown_hits: 0,
  spoofed_hits: 0,
  error_hits: 0,
  verifiable: true,
  docs_url: "https://developers.openai.com/api/docs/bots",
  note: null,
  ...overrides,
});

const meta = (
  overrides: Partial<CrawlersResponse["meta"]> = {}
): CrawlersResponse["meta"] => ({
  requested_range: {
    from: "2026-12-10T00:00:00.000Z",
    to: "2026-12-13T00:00:00.000Z",
  },
  effective_range: {
    from: "2026-12-10T00:00:00.000Z",
    to: "2026-12-13T00:00:00.000Z",
  },
  timezone: "UTC",
  resolution: "day",
  verdicts: ["verified"],
  directory_version: 1,
  truncated: false,
  cached: false,
  ...overrides,
});

const totals = (
  byPurpose: Partial<CrawlersResponse["totals"]["by_purpose"]>,
  byVerdict: Partial<CrawlersResponse["totals"]["by_verdict"]> = {}
): CrawlersResponse["totals"] => ({
  hits: 0,
  by_purpose: { answer: 0, index: 0, train: 0, other: 0, ...byPurpose },
  by_verdict: { verified: 0, unverified: 0, unknown: 0, ...byVerdict },
  spoofed_hits: byVerdict.unverified ?? 0,
});

it("counts verified requests on the card and offers each verdict separately in See all", () => {
  expect(VERDICTS_DEFAULT).toBe("verified");
  expect(VERDICT_OPTIONS.map((item) => item.id)).toEqual(["verified", "unknown", "unverified"]);
  expect(hasNoCrawlerData(totals({}, { unknown: 34, unverified: 3 }))).toBe(false);
});

describe("initialCrawlerTab", () => {
  it("opens on the first tab that has hits", () => {
    expect(initialCrawlerTab(totals({ answer: 3, train: 90 }).by_purpose)).toBe(
      "answer"
    );
    expect(initialCrawlerTab(totals({ train: 90 }).by_purpose)).toBe("train");
    expect(initialCrawlerTab(totals({ index: 1, train: 90 }).by_purpose)).toBe(
      "index"
    );
  });

  it("opens on AI answers when nothing has hits, or only `other` does", () => {
    expect(initialCrawlerTab(totals({}).by_purpose)).toBe("answer");
    expect(initialCrawlerTab(totals({ other: 500 }).by_purpose)).toBe("answer");
  });
});

describe("crawlersForTab", () => {
  const crawlers = [
    row({ crawler: "gptbot", hits: 4 }),
    row({ crawler: "claudebot", token: "ClaudeBot", hits: 9 }),
    row({ crawler: "ccbot", token: "CCBot", hits: 0 }),
    row({ crawler: "chatgpt-user", purpose: "answer", hits: 2 }),
  ];

  it("keeps the tab's own crawlers, most hits first", () => {
    expect(crawlersForTab(crawlers, "train").map((r) => r.crawler)).toEqual([
      "claudebot",
      "gptbot",
    ]);
    expect(crawlersForTab(crawlers, "answer").map((r) => r.crawler)).toEqual([
      "chatgpt-user",
    ]);
    expect(crawlersForTab(crawlers, "index")).toEqual([]);
  });

  it("drops a crawler whose only hits are outside the filter", () => {
    // `ccbot` has zero hits under the shown verdicts: its spoofed hits are
    // the spoofed view's to show.
    expect(
      crawlersForTab(crawlers, "train").some((r) => r.crawler === "ccbot")
    ).toBe(false);
  });
});

describe("hasNoCrawlerData", () => {
  it("is true only when no hit of any verdict exists", () => {
    expect(hasNoCrawlerData(totals({}))).toBe(true);
    expect(hasNoCrawlerData(totals({ train: 1 }, { verified: 1 }))).toBe(false);
    // Only spoofed hits: not the setup state. The site is sending.
    expect(hasNoCrawlerData(totals({}, { unverified: 7 }))).toBe(false);
  });
});

describe("crawlerSeries", () => {
  const crawlers = [
    row({ crawler: "gptbot", token: "GPTBot" }),
    row({ crawler: "claudebot", token: "ClaudeBot" }),
    row({ crawler: "chatgpt-user", token: "ChatGPT-User", purpose: "answer" }),
  ];

  it("lays out every bucket of the range and zero-fills the quiet ones", () => {
    const series = crawlerSeries(
      {
        meta: meta(),
        crawlers,
        series: [
          { bucket_start: "2026-12-10T00:00:00.000Z", crawler: "gptbot", hits: 3 },
          { bucket_start: "2026-12-12T00:00:00.000Z", crawler: "gptbot", hits: 1 },
          { bucket_start: "2026-12-12T00:00:00.000Z", crawler: "claudebot", hits: 5 },
          // Another tab's crawler: not in this series at all.
          { bucket_start: "2026-12-11T00:00:00.000Z", crawler: "chatgpt-user", hits: 9 },
        ],
      },
      "train"
    );
    // ClaudeBot has more hits in total, so it ranks first.
    expect(series.keys).toEqual(["claudebot", "gptbot"]);
    expect(series.labels).toEqual({ claudebot: "ClaudeBot", gptbot: "GPTBot" });
    expect(series.buckets).toEqual([
      { bucketStart: "2026-12-10T00:00:00.000Z", total: 3, values: [0, 3] },
      { bucketStart: "2026-12-11T00:00:00.000Z", total: 0, values: [0, 0] },
      { bucketStart: "2026-12-12T00:00:00.000Z", total: 6, values: [5, 1] },
    ]);
    expect(series.max).toBe(6);
  });

  it("steps hourly buckets by the hour", () => {
    const series = crawlerSeries(
      {
        meta: meta({
          resolution: "hour",
          effective_range: {
            from: "2026-12-10T00:00:00.000Z",
            to: "2026-12-10T04:00:00.000Z",
          },
        }),
        crawlers,
        series: [
          { bucket_start: "2026-12-10T02:00:00.000Z", crawler: "gptbot", hits: 2 },
        ],
      },
      "train"
    );
    expect(series.buckets.map((bucket) => bucket.total)).toEqual([0, 0, 2, 0]);
  });

  it("anchors daily buckets on the instants the api named, not on UTC midnight", () => {
    // Kathmandu days start at 18:15 UTC. The range starts mid-day.
    const series = crawlerSeries(
      {
        meta: meta({
          timezone: "Asia/Kathmandu",
          effective_range: {
            from: "2026-12-09T18:15:00.000Z",
            to: "2026-12-12T18:15:00.000Z",
          },
        }),
        crawlers,
        series: [
          { bucket_start: "2026-12-10T18:15:00.000Z", crawler: "gptbot", hits: 4 },
        ],
      },
      "train"
    );
    expect(series.buckets.map((bucket) => bucket.bucketStart)).toEqual([
      "2026-12-09T18:15:00.000Z",
      "2026-12-10T18:15:00.000Z",
      "2026-12-11T18:15:00.000Z",
    ]);
    expect(series.buckets.map((bucket) => bucket.total)).toEqual([0, 4, 0]);
  });

  it("draws exactly one bar per local day across daylight saving", () => {
    const starts = [
      "2026-03-07T05:00:00.000Z",
      "2026-03-08T05:00:00.000Z",
      "2026-03-09T04:00:00.000Z",
    ];
    const series = crawlerSeries(
      {
        meta: meta({
          timezone: "America/New_York",
          effective_range: { from: starts[0], to: "2026-03-10T04:00:00.000Z" },
        }),
        crawlers,
        series: starts.map((bucket_start) => ({ bucket_start, crawler: "gptbot", hits: 5 })),
      },
      "train"
    );
    expect(series.buckets.map((bucket) => bucket.total)).toEqual([5, 5, 5]);
  });

  it("folds everything past the fifth crawler into one series", () => {
    const many = Array.from({ length: 8 }, (_, index) =>
      row({ crawler: `c${index}`, token: `C${index}` })
    );
    const series = crawlerSeries(
      {
        meta: meta(),
        crawlers: many,
        series: many.map((crawler, index) => ({
          bucket_start: "2026-12-10T00:00:00.000Z",
          crawler: crawler.crawler,
          hits: 100 - index,
        })),
      },
      "train"
    );
    expect(series.keys).toEqual(["c0", "c1", "c2", "c3", "c4", SERIES_OTHER_KEY]);
    expect(series.labels[SERIES_OTHER_KEY]).toBe("3 more");
    // 95 + 94 + 93 folded.
    expect(series.buckets[0]?.values[5]).toBe(282);
    expect(series.buckets[0]?.total).toBe(100 + 99 + 98 + 97 + 96 + 282);
  });

  it("is empty, with a zero max, for a tab nobody crawled for", () => {
    const series = crawlerSeries({ meta: meta(), crawlers, series: [] }, "index");
    expect(series.keys).toEqual([]);
    expect(series.max).toBe(0);
    expect(series.buckets).toHaveLength(3);
  });

  it("never lays out more columns than a card can draw", () => {
    const series = crawlerSeries(
      {
        meta: meta({
          resolution: "hour",
          effective_range: {
            from: "2026-01-01T00:00:00.000Z",
            to: "2026-12-31T00:00:00.000Z",
          },
        }),
        crawlers,
        series: [],
      },
      "train"
    );
    expect(series.buckets.length).toBeLessThanOrEqual(400);
  });
});

describe("labels", () => {
  it("counts hits in words", () => {
    expect(hitsLabel(1)).toBe("1 hit");
    expect(hitsLabel(1204)).toBe("1,204 hits");
    expect(hitsLabel(0)).toBe("0 hits");
  });

  it("says why a crawler's hits could not be verified", () => {
    expect(verificationNote(row({}))).toBeNull();
    expect(verificationNote(row({ verifiable: false }))).toBeNull();
    expect(verificationNote(row({ verifiable: false, verified_hits: 0, unknown_hits: 10 }))).toMatch(
      /not checked/
    );
    expect(
      verificationNote(row({ verified_hits: 0, unknown_hits: 10 }))
    ).toMatch(/not checked/);
    expect(verificationNote(row({ verified_hits: 8, unknown_hits: 2 }))).toBe(
      "8 verified, 2 not checked"
    );
  });
});

describe("crawlerSetupCurl", () => {
  it("names the route and never prints a key", () => {
    const snippet = crawlerSetupCurl("https://collect.example.com/");
    expect(snippet).toContain(
      "https://collect.example.com/v1/server/crawler-hits"
    );
    expect(snippet).toContain("Bearer $OA_INGEST_KEY");
    expect(snippet).not.toMatch(/oa_ik_[A-Za-z0-9]/);
    // The body is valid JSON the route accepts.
    const body = /-d '(.+)'$/m.exec(snippet)?.[1] ?? "";
    expect(JSON.parse(body)).toEqual({
      hits: [{ path: "/", user_agent: "GPTBot/1.4", status: 200 }],
    });
  });
});
