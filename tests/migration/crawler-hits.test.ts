import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createClient } from '@clickhouse/client'
import {
  createClickhouseMaintenance,
  createImportedAggregatesWriter,
  createEventsIngest,
  migrateClickHouse,
  toCrawlerHitRow,
  type CrawlerHitRow,
} from '@openanalytics/clickhouse'
import type { PersistedCrawlerHit } from '@openanalytics/contracts'
import { AI_REFERRAL_HOSTS, AI_REFERRAL_TAGS } from '@openanalytics/domain'
import { createCapturedLogger } from '@openanalytics/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  readCrawlerPages,
  readCrawlerReferrals,
  readCrawlers,
} from '../../apps/api/src/analytics/crawlers.ts'
import type { AnalyticsGateway } from '../../apps/api/src/gateway-client.ts'
import { createHttpClickHouseReader } from '../../apps/query-gateway/src/clickhouse-http.ts'
import type { QueryParameterValue } from '../../apps/query-gateway/src/clickhouse.ts'
import { timeline } from '../../scripts/datafast-history.ts'
import { stageHistory } from '../../apps/worker/src/imports/history.ts'
import { findOperation, historyPlan } from '../../apps/query-gateway/src/operations.ts'

/**
 * AI crawler hits against a real ClickHouse (migration 0033).
 *
 * What a double cannot show: that the materialized view fills the rollup, that
 * the insert token makes a retry a no-op in *both* tables, that every crawler
 * operation's SQL is accepted by the server and returns what the api then
 * shapes — and that none of it moves a single visitor rollup.
 *
 * The api's own read functions run here against a gateway that executes the
 * registered operations directly, so the statement, the binding and the
 * shaping are tested as one piece rather than as three that each assume the
 * other two.
 */

const URL_ = process.env['TEST_CLICKHOUSE_URL']
const USERNAME = process.env['TEST_CLICKHOUSE_USER'] ?? 'default'
const PASSWORD = process.env['TEST_CLICKHOUSE_PASSWORD'] ?? ''
const describeIfClickHouse = URL_ ? describe : describe.skip

const MIGRATIONS_DIR = fileURLToPath(
  new URL('../../packages/clickhouse/migrations/', import.meta.url),
)

const SITE = randomUUID()
const OTHER_SITE = randomUUID()

let sequence = 0
function hit(overrides: Partial<PersistedCrawlerHit> & { site_id?: string }): PersistedCrawlerHit {
  sequence += 1
  const tail = sequence.toString(16).padStart(12, '0')
  return {
    kind: 'crawler_hit',
    schema_version: 1,
    event_id: `01938e9c-0000-7000-8000-${tail}`,
    site_id: SITE,
    ingest_generation: 1,
    occurred_at: '2026-12-10T10:05:00.000Z',
    accepted_at: '2026-12-10T10:05:01.000Z',
    path: '/pricing',
    crawler: 'gptbot',
    company: 'openai',
    purpose: 'train',
    verdict: 'verified',
    status: 200,
    directory_version: 1,
    ...overrides,
  }
}

describeIfClickHouse('AI crawler hits (ClickHouse 0033)', () => {
  const url = URL_ as string
  const database = `crawl_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let client: ReturnType<typeof createClient>
  let ingest: ReturnType<typeof createEventsIngest>
  const reader = createHttpClickHouseReader({
    url,
    database,
    username: USERNAME,
    password: PASSWORD,
  })

  /** A gateway that runs the registered operation against this database. */
  const historyQuery = (run?: string): AnalyticsGateway['query'] =>
    async function query<TRow>(operationId: string, params: Record<string, unknown>) {
      const operation = findOperation(operationId)
      if (!operation) throw new Error(`no such operation ${operationId}`)
      const parameters = operation.bindParams(params) as Record<string, QueryParameterValue>
      const result = await reader.query({
        sql: run ? historyPlan(operationId)! : operation.sql,
        parameters: run
          ? { ...parameters, history_run: run, history_cutover: '2024-01-31 16:00:00.000' }
          : parameters,
        signal: new AbortController().signal,
        queryId: randomUUID(),
        settings: { max_execution_time: 20 },
      })
      const rows = [...result.rows] as TRow[]
      return {
        operation: operationId,
        rows,
        meta: { row_count: rows.length, truncated: false, elapsed_ms: 0, cached: false },
      }
    }
  const gateway: AnalyticsGateway = { query: historyQuery() }

  const scalar = async (query: string): Promise<number> => {
    const resultSet = await client.query({ query, format: 'JSONEachRow' })
    const rows = await resultSet.json<Record<string, string>>()
    return Number(Object.values(rows[0] ?? {})[0] ?? 0)
  }

  const rows = (hits: readonly PersistedCrawlerHit[], batchId: string): CrawlerHitRow[] =>
    hits.map((entry) => toCrawlerHitRow(entry, { batchId }))

  const DAY = { from: '2026-12-10T00:00:00.000Z', to: '2026-12-11T00:00:00.000Z' }
  const request = (overrides: Record<string, unknown> = {}) => ({
    siteId: SITE,
    ...DAY,
    timezone: 'UTC',
    verdicts: ['verified', 'unknown'] as ('verified' | 'unverified' | 'unknown')[],
    ...overrides,
  })

  /** One page view landing, straight into `events_raw`. */
  const landing = (input: {
    path: string
    referrer?: string
    utmSource?: string
    utmMedium?: string
    visitor: string
    site?: string
    type?: string
  }) => ({
    schema_version: 1,
    site_id: input.site ?? SITE,
    event_id: randomUUID(),
    batch_id: 'seed',
    type: input.type ?? 'page_view',
    name: '',
    occurred_at: '2026-12-10 12:00:00.000',
    billable: 1,
    anonymous_id: input.visitor,
    user_id: '',
    page_path: input.path,
    referrer_domain: input.referrer ?? '',
    utm_source: input.utmSource ?? '',
    utm_medium: input.utmMedium ?? '',
    utm_campaign: '',
    country: '',
    city: '',
    device_type: '',
    browser: '',
    os: '',
    properties: '{}',
  })

  beforeAll(async () => {
    const { logger } = createCapturedLogger()
    await migrateClickHouse({
      url,
      username: USERNAME,
      password: PASSWORD,
      database,
      directory: MIGRATIONS_DIR,
      logger,
    })
    client = createClient({
      url,
      username: USERNAME,
      password: PASSWORD,
      database,
      clickhouse_settings: { async_insert: 0, wait_for_async_insert: 1 },
    })
    ingest = createEventsIngest({ url, username: USERNAME, password: PASSWORD, database })

    await ingest.insertCrawlerHits(
      rows(
        [
          // /pricing: GPTBot three times (one a 404), ChatGPT-User twice.
          hit({}),
          hit({ occurred_at: '2026-12-10T10:14:59.000Z' }),
          hit({ occurred_at: '2026-12-10T11:30:00.000Z', status: 404 }),
          hit({
            crawler: 'chatgpt-user',
            purpose: 'answer',
            occurred_at: '2026-12-10T10:20:00.000Z',
          }),
          hit({
            crawler: 'chatgpt-user',
            purpose: 'answer',
            occurred_at: '2026-12-10T15:00:00.000Z',
          }),
          // /docs: ClaudeBot (unknown verdict), PerplexityBot (index).
          hit({
            path: '/docs',
            crawler: 'claudebot',
            company: 'anthropic',
            verdict: 'unknown',
            occurred_at: '2026-12-10T09:00:00.000Z',
          }),
          hit({
            path: '/docs',
            crawler: 'perplexitybot',
            company: 'perplexity',
            purpose: 'index',
            status: 0,
          }),
          // A spoofed GPTBot on /wp-login.php: unverified, twice.
          hit({ path: '/wp-login.php', verdict: 'unverified', status: 403 }),
          hit({ path: '/wp-login.php', verdict: 'unverified', status: 403 }),
          // The next day, outside the range every read below asks for.
          hit({ occurred_at: '2026-12-11T00:00:00.000Z' }),
          // Another site, which no read below may see.
          hit({ site_id: OTHER_SITE, path: '/theirs' }),
        ],
        'batch-1',
      ),
      { token: 'batch-1' },
    )

    await client.insert({
      table: 'events_raw',
      values: [
        // Two people ChatGPT sent to /pricing, one by referrer, one by its tag.
        landing({ path: '/pricing', referrer: 'chatgpt.com', visitor: 'v1' }),
        landing({ path: '/pricing', utmSource: 'chatgpt.com', visitor: 'v2' }),
        // Claude sent one person to /docs and one to a page nobody crawled.
        landing({ path: '/docs', referrer: 'claude.ai', visitor: 'v3' }),
        landing({
          path: '/blog/launch',
          utmSource: 'Claude AI',
          utmMedium: 'claude.ai',
          visitor: 'v4',
        }),
        // Not AI referrals: a search click, a direct visit, a paid click that
        // names ChatGPT (paid outranks ai), and a newsletter.
        landing({ path: '/pricing', referrer: 'google.com', visitor: 'v5' }),
        landing({ path: '/pricing', visitor: 'v6' }),
        landing({ path: '/pricing', utmSource: 'chatgpt', utmMedium: 'cpc', visitor: 'v7' }),
        landing({ path: '/docs', utmSource: 'newsletter', utmMedium: 'email', visitor: 'v8' }),
        // An assistant with no crawler in the directory.
        landing({ path: '/pricing', referrer: 'grok.com', visitor: 'v9' }),
        // A custom event with an assistant referrer is not a landing.
        landing({
          path: '/pricing',
          referrer: 'chatgpt.com',
          visitor: 'v10',
          type: 'custom_event',
        }),
        // Another site.
        landing({ path: '/pricing', referrer: 'chatgpt.com', visitor: 'v11', site: OTHER_SITE }),
      ],
      format: 'JSONEachRow',
      clickhouse_settings: { insert_deduplication_token: 'landings-seed' },
    })
  }, 180_000)

  afterAll(async () => {
    await ingest?.close()
    if (client) {
      await client.command({ query: `DROP DATABASE IF EXISTS ${database}` })
      await client.close()
    }
  })

  it('stores a hit with no column that could hold an address or a user agent', async () => {
    const resultSet = await client.query({
      query: `SELECT name FROM system.columns WHERE database = '${database}' AND table IN ('crawler_hits', 'crawler_hits_15m') ORDER BY name`,
      format: 'JSONEachRow',
    })
    const columns = [...new Set((await resultSet.json<{ name: string }>()).map((row) => row.name))]
    expect(columns).toEqual([
      'accepted_at',
      'batch_id',
      'bucket_start',
      'company',
      'crawler',
      'directory_version',
      'event_id',
      'hits',
      'ingest_generation',
      'occurred_at',
      'path',
      'purpose',
      'site_id',
      'status',
      'status_class',
      'verdict',
    ])
  })

  it('rolls hits up into quarter-hour buckets by every reported dimension', async () => {
    expect(await scalar(`SELECT count() FROM crawler_hits WHERE site_id = '${SITE}'`)).toBe(10)
    expect(await scalar(`SELECT sum(hits) FROM crawler_hits_15m WHERE site_id = '${SITE}'`)).toBe(
      10,
    )
    // 10:05 and 10:14:59 share the 10:00 bucket; 10:20 is the next one.
    expect(
      await scalar(
        `SELECT sum(hits) FROM crawler_hits_15m WHERE site_id = '${SITE}' AND crawler = 'gptbot' AND verdict = 'verified' AND path = '/pricing' AND bucket_start = '2026-12-10 10:00:00'`,
      ),
    ).toBe(2)
    expect(
      await scalar(
        `SELECT sum(hits) FROM crawler_hits_15m WHERE site_id = '${SITE}' AND status_class = 4 AND verdict = 'verified'`,
      ),
    ).toBe(1)
    // A hit with no status is class 0, not class 2.
    expect(
      await scalar(
        `SELECT sum(hits) FROM crawler_hits_15m WHERE site_id = '${SITE}' AND status_class = 0`,
      ),
    ).toBe(1)
  })

  it('makes a retried insert under the same token a no-op in both tables', async () => {
    const before = await scalar(`SELECT sum(hits) FROM crawler_hits_15m`)
    const retry = rows([hit({ path: '/retried' })], 'batch-retry')
    await ingest.insertCrawlerHits(retry, { token: 'batch-retry' })
    await ingest.insertCrawlerHits(retry, { token: 'batch-retry' })
    await ingest.insertCrawlerHits(retry, { token: 'batch-retry' })
    expect(await scalar(`SELECT count() FROM crawler_hits WHERE path = '/retried'`)).toBe(1)
    expect(await scalar(`SELECT sum(hits) FROM crawler_hits_15m WHERE path = '/retried'`)).toBe(1)
    expect(await scalar(`SELECT sum(hits) FROM crawler_hits_15m`)).toBe(before + 1)
    // Restore the fixture the reads below are written against.
    await client.command({ query: `ALTER TABLE crawler_hits DELETE WHERE path = '/retried'` })
    await client.command({ query: `ALTER TABLE crawler_hits_15m DELETE WHERE path = '/retried'` })
    await client.command({ query: 'SYSTEM FLUSH LOGS' }).catch(() => undefined)
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if ((await scalar(`SELECT sum(hits) FROM crawler_hits_15m WHERE path = '/retried'`)) === 0)
        break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  })

  it('never moves a visitor rollup: a crawler hit is not an event', async () => {
    // The eleven seeded landings are the only rows any visitor table holds.
    expect(await scalar(`SELECT count() FROM events_raw`)).toBe(11)
    expect(await scalar(`SELECT sum(views) FROM pages_15m`)).toBe(10)
    expect(await scalar(`SELECT sum(views) FROM pages_15m WHERE page_path = '/wp-login.php'`)).toBe(
      0,
    )
  })

  it('reads totals, crawlers and the series through the api and the gateway', async () => {
    const result = await readCrawlers(gateway, request())

    expect(result.meta).toMatchObject({
      effective_range: DAY,
      resolution: 'hour',
      verdicts: ['verified', 'unknown'],
      truncated: false,
    })
    // Seven shown hits; the two spoofed ones are reported beside them.
    expect(result.totals).toEqual({
      hits: 7,
      by_purpose: { answer: 2, index: 1, train: 4, other: 0 },
      by_verdict: { verified: 6, unverified: 2, unknown: 1 },
      spoofed_hits: 2,
    })

    expect(
      result.crawlers.map((row) => [
        row.crawler,
        row.company_name,
        row.purpose,
        row.hits,
        row.verified_hits,
        row.unknown_hits,
        row.spoofed_hits,
        row.error_hits,
      ]),
    ).toEqual([
      ['gptbot', 'OpenAI', 'train', 3, 3, 0, 2, 1],
      ['chatgpt-user', 'OpenAI', 'answer', 2, 2, 0, 0, 0],
      ['claudebot', 'Anthropic', 'train', 1, 0, 1, 0, 0],
      ['perplexitybot', 'Perplexity', 'index', 1, 1, 0, 0, 0],
    ])
    expect(result.crawlers[0]).toMatchObject({ token: 'GPTBot', verifiable: true })

    // Hourly buckets, per crawler: GPTBot at 10:00 (two) and 11:00 (one).
    expect(result.series.filter((point) => point.crawler === 'gptbot')).toEqual([
      { bucket_start: '2026-12-10T10:00:00.000Z', crawler: 'gptbot', hits: 2 },
      { bucket_start: '2026-12-10T11:00:00.000Z', crawler: 'gptbot', hits: 1 },
    ])
    expect(result.series.reduce((total, point) => total + point.hits, 0)).toBe(7)
    expect(result.control_tokens.map((token) => token.token)).toEqual([
      'Google-Extended',
      'Applebot-Extended',
    ])
  })

  it('shows the spoofed hits when asked for them, and only them', async () => {
    const result = await readCrawlers(gateway, request({ verdicts: ['unverified'] }))
    expect(result.totals.hits).toBe(2)
    expect(result.totals.by_purpose).toEqual({ answer: 0, index: 0, train: 2, other: 0 })
    expect(result.crawlers.find((row) => row.crawler === 'gptbot')).toMatchObject({
      hits: 2,
      error_hits: 2,
    })
    // A crawler with no hit under the filter is still listed, at zero.
    expect(result.crawlers.find((row) => row.crawler === 'chatgpt-user')?.hits).toBe(0)
    expect(result.series).toEqual([
      { bucket_start: '2026-12-10T10:00:00.000Z', crawler: 'gptbot', hits: 2 },
    ])
  })

  it('buckets the series in the requested timezone', async () => {
    // 10:05 UTC is 15:50 in Kathmandu (+05:45): the 15:00 local hour, which is
    // 09:15 UTC. A quarter-hour atom is what lets that hour be composed at all.
    const result = await readCrawlers(gateway, request({ timezone: 'Asia/Kathmandu' }))
    const gptbot = result.series.filter((point) => point.crawler === 'gptbot')
    expect(gptbot[0]).toEqual({
      bucket_start: '2026-12-10T09:15:00.000Z',
      crawler: 'gptbot',
      hits: 2,
    })
  })

  it('switches the series to daily buckets beyond a week', async () => {
    const result = await readCrawlers(
      gateway,
      request({ from: '2026-12-01T00:00:00.000Z', to: '2026-12-15T00:00:00.000Z' }),
    )
    expect(result.meta.resolution).toBe('day')
    expect(result.series.filter((point) => point.crawler === 'gptbot')).toEqual([
      { bucket_start: '2026-12-10T00:00:00.000Z', crawler: 'gptbot', hits: 3 },
      { bucket_start: '2026-12-11T00:00:00.000Z', crawler: 'gptbot', hits: 1 },
    ])
  })

  it('snaps an unaligned range outward to the quarter hour', async () => {
    const result = await readCrawlers(
      gateway,
      request({ from: '2026-12-10T10:07:00.000Z', to: '2026-12-10T10:21:00.000Z' }),
    )
    expect(result.meta.effective_range).toEqual({
      from: '2026-12-10T10:00:00.000Z',
      to: '2026-12-10T10:30:00.000Z',
    })
    // Both GPTBot hits of the 10:00 bucket and the 10:20 ChatGPT-User one.
    expect(result.totals.hits).toBe(4)
  })

  it('ranks the crawled pages, with distinct crawlers and errors', async () => {
    const pages = await readCrawlerPages(gateway, { ...request(), limit: 10 })
    expect(pages.items).toEqual([
      { path: '/pricing', hits: 5, crawlers: 2, error_hits: 1 },
      { path: '/docs', hits: 2, crawlers: 2, error_hits: 0 },
    ])

    const answers = await readCrawlerPages(gateway, { ...request(), limit: 10, purpose: 'answer' })
    expect(answers.items).toEqual([{ path: '/pricing', hits: 2, crawlers: 1, error_hits: 0 }])

    const claude = await readCrawlerPages(gateway, {
      ...request(),
      limit: 10,
      crawler: 'claudebot',
    })
    expect(claude.items).toEqual([{ path: '/docs', hits: 1, crawlers: 1, error_hits: 0 }])

    const spoofed = await readCrawlerPages(gateway, {
      ...request({ verdicts: ['unverified'] }),
      limit: 10,
    })
    expect(spoofed.items).toEqual([{ path: '/wp-login.php', hits: 2, crawlers: 1, error_hits: 2 }])
  })

  it('joins crawled pages with the visitors the same company’s assistant sent', async () => {
    const result = await readCrawlerReferrals(gateway, { ...request(), limit: 50 })

    expect(
      result.items.map((row) => [row.path, row.company, row.crawler_hits, row.referred_visitors]),
    ).toEqual([
      // OpenAI crawled /pricing five times and ChatGPT sent two people there.
      ['/pricing', 'openai', 5, 2],
      // Anthropic crawled /docs once and Claude sent one person.
      ['/docs', 'anthropic', 1, 1],
      // Perplexity crawled /docs and sent nobody.
      ['/docs', 'perplexity', 1, 0],
      // Claude sent somebody to a page no Anthropic crawler fetched.
      ['/blog/launch', 'anthropic', 0, 1],
    ])
    expect(
      result.companies.map((row) => [row.company_name, row.crawler_hits, row.referred_visitors]),
    ).toEqual([
      ['OpenAI', 5, 2],
      ['Anthropic', 1, 2],
      ['Perplexity', 1, 0],
    ])
    // The paid ChatGPT click, the Google click, the direct visit, the
    // newsletter, Grok and the custom event are in none of those figures.
    expect(result.items.reduce((total, row) => total + row.referred_visitors, 0)).toBe(4)
  })

  it('keeps the landings pre-filter a superset of the classifier', async () => {
    // Every assistant host and tag the classifier knows reaches the statement
    // as a needle, so no AI referral can be filtered out before it is judged.
    const needles = [...AI_REFERRAL_HOSTS, ...AI_REFERRAL_TAGS].map((value) =>
      value.toLowerCase().replace(/[^a-z0-9.]/g, ''),
    )
    const result = await gateway.query<Record<string, unknown>>('analytics.ai_referral_landings', {
      site_id: SITE,
      ...DAY,
      needles,
    })
    const tuples = result.rows.map(
      (row) => `${String(row['referrer_domain'])}|${String(row['utm_source'])}`,
    )
    expect(tuples).toContain('chatgpt.com|')
    expect(tuples).toContain('|chatgpt.com')
    expect(tuples).toContain('claude.ai|')
    expect(tuples).toContain('|Claude AI')
    expect(tuples).toContain('grok.com|')
    // Not candidates at all.
    expect(tuples).not.toContain('google.com|')
    expect(tuples).not.toContain('|newsletter')
  })

  it('refuses crawled-vs-sent over 92 days, where the visits cannot be read', async () => {
    await expect(
      readCrawlerReferrals(gateway, {
        ...request({ from: '2026-08-01T00:00:00.000Z', to: '2026-12-15T00:00:00.000Z' }),
        limit: 50,
      }),
    ).rejects.toMatchObject({ code: 'RANGE_TOO_LARGE' })
  })

  it('answers an empty site with zeros, not an error', async () => {
    const empty = await readCrawlers(gateway, request({ siteId: randomUUID() }))
    expect(empty.totals).toEqual({
      hits: 0,
      by_purpose: { answer: 0, index: 0, train: 0, other: 0 },
      by_verdict: { verified: 0, unverified: 0, unknown: 0 },
      spoofed_hits: 0,
    })
    expect(empty.crawlers).toEqual([])
    expect(empty.series).toEqual([])
  })

  it('is purged by site deletion, raw table and rollup alike', async () => {
    const maintenance = createClickhouseMaintenance({
      url,
      database,
      username: USERNAME,
      password: PASSWORD,
    })
    try {
      for (const table of ['crawler_hits', 'crawler_hits_15m']) {
        expect(await maintenance.countSiteRows(table, OTHER_SITE), table).toBeGreaterThan(0)
        const submitted = await maintenance.submitSiteDelete(table, OTHER_SITE)
        for (let attempt = 0; attempt < 300; attempt += 1) {
          if (submitted.mutationId === null) break
          const progress = await maintenance.pollMutation(table, submitted.mutationId)
          expect(progress.failReason, table).toBeNull()
          if (progress.done || progress.missing) break
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
        expect(await maintenance.countSiteRows(table, OTHER_SITE), table).toBe(0)
        // The other site's rows are untouched.
        expect(await maintenance.countSiteRows(table, SITE), table).toBeGreaterThan(0)
      }
    } finally {
      await maintenance.close()
    }
  }, 120_000)
  it('stages one crawler generation and cuts over at Perth midnight without multiplying counts', async () => {
    const siteId = randomUUID()
    const runId = randomUUID()
    const writer = createImportedAggregatesWriter({
      url,
      username: USERNAME,
      password: PASSWORD,
      database,
    })
    const range = { version: 2, zone: 'Australia/Perth', from: '2024-01-31', cutover: '2024-02-01' }
    const at = Date.parse('2024-01-31T04:00Z')
    const { events, ...header } = timeline(
      {
        visitorId: 'one',
        identity: {},
        activity: {
          pageViewCount: 1,
          visitedPages: [{ url: '/page', timestamp: new Date(at).toISOString() }],
          completedGoals: [],
        },
      },
      {},
      at,
      at + 1,
      'example.org',
    )
    const day = { crawlerDay: range.from, requestCount: 10 }
    const uuid = '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77'
    const path = `/pricing/${uuid}/[redacted]`
    const page = {
      path: `/pricing/${uuid}/jane%40example.org?private=query`,
      requestCount: 10,
      statusCodes: [{ statusCode: 404, requestCount: 10 }],
      crawlers: [
        {
          company: 'Microsoft',
          userAgent: 'Bingbot',
          category: 'search_index',
          requestCount: 7,
          ipVerifiedRequests: 6,
          userAgentOnlyRequests: 1,
        },
        {
          company: 'Example',
          userAgent: 'NewBot',
          category: 'answer_fetch',
          requestCount: 3,
          ipVerifiedRequests: 2,
          userAgentOnlyRequests: 1,
        },
      ],
    }
    const stage = (frames: unknown[], progress = {}) =>
      stageHistory({
        siteId,
        runId,
        writer,
        aliases: new Map(),
        cutover: range.cutover,
        timezone: range.zone,
        progress,
        chunkBytes: 1,
        lines: (async function* () {
          for (const frame of [range, header, ...events, ...frames, { events: 1 }])
            yield JSON.stringify(frame)
        })(),
        job: {
          resources: { historyKey: { secret: 'synthetic', keyVersion: 1 } },
          extendLease: async () => true,
          db: { execute: async () => {} },
        } as unknown as Parameters<typeof stageHistory>[0]['job'],
      })
    try {
      const summary = await stage([day, page])
      expect(summary?.crawler_history).toEqual({ days: 1, requests: 10, crawlers: 2 })
      expect(summary?.reports['crawlers']).toEqual({ rows: 4, chunks: 1 })
      expect(JSON.stringify(summary)).not.toContain('/pricing')
      const progress = { events: 1, sessions: 1, crawlers: 1 }
      expect(await stage([day, page], progress)).toEqual(summary)
      for (const frames of [
        [],
        [day],
        [day, page, day, page],
        [{ ...day, crawlerDay: range.cutover }, page],
      ])
        await expect(stage(frames, progress)).rejects.toThrow('Invalid DataFast history')
      const live = {
        site_id: siteId,
        path,
        crawler: 'bingbot',
        company: 'microsoft',
        purpose: 'other',
      } as const
      await ingest.insertCrawlerHits(
        rows(
          [
            hit({ ...live, occurred_at: '2024-01-31T15:59:00.000Z' }),
            hit({ ...live, occurred_at: '2024-01-31T16:00:00.000Z' }),
          ],
          runId,
        ),
        { token: runId },
      )
      const req = {
        ...request(),
        siteId,
        timezone: range.zone,
        from: '2024-01-30T16:00:00.000Z',
        to: '2024-02-01T16:00:00.000Z',
      }
      expect((await readCrawlers(gateway, req)).totals.by_purpose.index).toBe(2)
      const published = { ...gateway, query: historyQuery(runId) }
      const report = await readCrawlers(published, req)
      expect(report.totals).toMatchObject({
        hits: 11,
        by_purpose: { index: 8, answer: 3 },
        by_verdict: { verified: 9, unknown: 2 },
      })
      expect(report.crawlers.find((c) => c.token === 'NewBot')).toMatchObject({
        hits: 3,
        company_name: 'Example',
      })
      expect(
        (await readCrawlerPages(published, { ...req, purpose: 'index', limit: 10 })).items,
      ).toEqual([{ path, hits: 8, crawlers: 1, error_hits: 7 }])
      expect(
        (await readCrawlerReferrals(published, { ...req, limit: 10 })).companies.find(
          (c) => c.company === 'microsoft',
        )?.crawler_hits,
      ).toBe(8)
      expect(
        (await readCrawlers({ ...gateway, query: historyQuery(randomUUID()) }, req)).totals.hits,
      ).toBe(1)
      const daily = await published.query('analytics.crawler_timeseries_day', {
        site_id: siteId,
        from: req.from,
        to: req.to,
        timezone: req.timezone,
        verdicts: ['verified'],
      })
      expect(daily.rows.map((r) => Number(r['hits']))).toEqual([6, 2, 1])
      expect((await readCrawlers(gateway, req)).totals.hits).toBe(2)
    } finally {
      await writer.close()
    }
  })
})
