import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createClient } from '@clickhouse/client'
import {
  createSearchConsoleStore,
  migrateClickHouse,
  type SearchConsoleRowInsert,
} from '@openanalytics/clickhouse'
import { createCapturedLogger } from '@openanalytics/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHttpClickHouseReader } from '../../apps/query-gateway/src/clickhouse-http.ts'
import type { QueryParameterValue } from '../../apps/query-gateway/src/clickhouse.ts'
import { findOperation } from '../../apps/query-gateway/src/operations.ts'

/**
 * The Search Console reads of the query gateway (ClickHouse 0032) against a
 * real ClickHouse built from the migrations, with rows written by the worker's
 * own store:
 *
 * - only a day's highest generation counts, so a re-read with fewer rows
 *   leaves nothing stale, merged or not;
 * - only the bound property and site are read;
 * - position is weighted by impressions across days;
 * - the comparison read's key filter and one page's queries;
 * - a retried insert deduplicates;
 * - a re-read that returns nothing replaces the day with nothing.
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
const PROPERTY = 'sc-domain:example.com'
const WRITTEN_AT = '2026-12-15 00:00:00.000'

function row(overrides: Partial<SearchConsoleRowInsert>): SearchConsoleRowInsert {
  return {
    site_id: SITE,
    property: PROPERTY,
    dataset: 'query',
    date: '2026-12-01',
    query: '',
    page: '',
    country: '',
    device: '',
    generation: 1,
    clicks: 0,
    impressions: 0,
    position: 0,
    written_at: '2026-12-15 00:00:00.000',
    ...overrides,
  }
}

describeIfClickHouse('query gateway — Search Console reads (ClickHouse 0032)', () => {
  const url = URL_ as string
  const database = `gscgw_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let client: ReturnType<typeof createClient>
  const reader = createHttpClickHouseReader({
    url,
    database,
    username: USERNAME,
    password: PASSWORD,
  })
  const store = () =>
    createSearchConsoleStore({ url, username: USERNAME, password: PASSWORD, database })

  const run = async (operationId: string, input: Record<string, unknown>) => {
    const operation = findOperation(operationId)
    if (!operation) throw new Error(`no such operation ${operationId}`)
    const parameters = operation.bindParams({
      site_id: SITE,
      property: PROPERTY,
      from_day: '2026-12-01',
      to_day: '2026-12-07',
      ...input,
    }) as Record<string, QueryParameterValue>
    const result = await reader.query({
      sql: operation.sql,
      parameters,
      signal: new AbortController().signal,
      queryId: randomUUID(),
      settings: { max_execution_time: 20, max_result_rows: 10_000, result_overflow_mode: 'throw' },
    })
    return [...result.rows] as Record<string, unknown>[]
  }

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
    client = createClient({ url, username: USERNAME, password: PASSWORD, database })
    const s = store()
    try {
      // 1 Dec, generation 1: two queries. Re-read at generation 2 with only
      // one of them, at new numbers: the generation-1 rows must not count.
      await s.insertRows([
        row({ query: 'open analytics', clicks: 10, impressions: 100, position: 2 }),
        row({ query: 'stale query', clicks: 99, impressions: 999, position: 1 }),
      ])
      await s.insertRows([
        row({ generation: 2, query: 'open analytics', clicks: 12, impressions: 120, position: 3 }),
      ])
      // 2 Dec: one generation.
      await s.insertRows([
        row({
          date: '2026-12-02',
          query: 'open analytics',
          clicks: 8,
          impressions: 80,
          position: 4,
        }),
        row({ date: '2026-12-02', query: 'privacy', clicks: 1, impressions: 50, position: 9 }),
      ])
      // Totals for both days; and another property and another site that must not show.
      await s.insertRows([row({ dataset: 'totals', clicks: 40, impressions: 1000, position: 5 })])
      await s.insertRows([
        row({ dataset: 'totals', date: '2026-12-02', clicks: 20, impressions: 1000, position: 7 }),
      ])
      await s.insertRows([
        row({
          property: 'https://www.example.com/',
          query: 'open analytics',
          clicks: 500,
          impressions: 500,
          position: 1,
        }),
      ])
      await s.insertRows([
        row({
          site_id: OTHER_SITE,
          query: 'open analytics',
          clicks: 700,
          impressions: 700,
          position: 1,
        }),
      ])
      // One page's queries.
      await s.insertRows([
        row({
          dataset: 'query_page',
          query: 'open analytics',
          page: 'https://www.example.com/',
          clicks: 9,
          impressions: 90,
          position: 2,
        }),
        row({
          dataset: 'query_page',
          query: 'pricing',
          page: 'https://www.example.com/pricing',
          clicks: 4,
          impressions: 40,
          position: 5,
        }),
      ])
      // One page with two queries, for the comparison's key filter.
      await s.insertRows([
        row({
          dataset: 'query_page',
          date: '2026-12-03',
          query: 'ranked first',
          page: 'https://www.example.com/blog',
          clicks: 6,
          impressions: 60,
          position: 2,
        }),
        row({
          dataset: 'query_page',
          date: '2026-12-03',
          query: 'ranked second',
          page: 'https://www.example.com/blog',
          clicks: 1,
          impressions: 10,
          position: 8,
        }),
      ])
      // A retried insert of identical rows deduplicates by its token.
      const retry = [
        row({ dataset: 'device', device: 'mobile', clicks: 3, impressions: 30, position: 4 }),
      ]
      await s.insertRows(retry)
      await s.insertRows(retry)
      // 10 Dec, as the worker writes it: read once with rows, then read again
      // (a reconnect to the same property) and Google has nothing for the day.
      const day = { siteId: SITE, property: PROPERTY, date: '2026-12-10', writtenAt: WRITTEN_AT }
      for (const dataset of ['query', 'totals']) {
        await s.writeDataset({
          ...day,
          dataset,
          generation: 1,
          rows: [
            row({
              dataset,
              date: '2026-12-10',
              query: dataset === 'query' ? 'gone since' : '',
              clicks: 7,
              impressions: 70,
              position: 3,
            }),
          ],
        })
        // With the ceiling the worker sets, so a real server is asked to
        // accept that setting on an insert.
        await s.writeDataset(
          { ...day, dataset, generation: 2, rows: [] },
          { maxExecutionSeconds: 50 },
        )
      }
      // 11 Dec: empty first, rows on the re-read. The newer read wins this way too.
      await s.writeDataset({
        ...day,
        date: '2026-12-11',
        dataset: 'query',
        generation: 1,
        rows: [],
      })
      await s.writeDataset({
        ...day,
        date: '2026-12-11',
        dataset: 'query',
        generation: 2,
        rows: [
          row({
            date: '2026-12-11',
            generation: 2,
            query: 'came back',
            clicks: 2,
            impressions: 20,
            position: 6,
          }),
        ],
      })
    } finally {
      await s.close()
    }
  }, 120_000)

  afterAll(async () => {
    await client?.command({ query: `DROP DATABASE IF EXISTS ${database}` })
    await client?.close()
  })

  it('reads only a day’s highest generation, only for the bound site and property', async () => {
    const rows = await run('analytics.search_console_query', { limit: 10 })
    expect(rows).toEqual([
      // 12 + 8 clicks, 120 + 80 impressions, position (3*120 + 4*80) = 680 weight.
      { key: 'open analytics', clicks: 20, impressions: 200, position_weight: 680 },
      { key: 'privacy', clicks: 1, impressions: 50, position_weight: 450 },
    ])
  })

  it('still reads one generation after the parts merge', async () => {
    await client.command({ query: 'OPTIMIZE TABLE search_console_rows FINAL' })
    const rows = await run('analytics.search_console_query', { limit: 10 })
    expect(rows.map((r) => [r['key'], r['clicks']])).toEqual([
      ['open analytics', 20],
      ['privacy', 1],
    ])
  })

  it('reads per-day totals for the timeseries', async () => {
    expect(await run('analytics.search_console_totals', {})).toEqual([
      { date: '2026-12-01', clicks: 40, impressions: 1000, position_weight: 5000 },
      { date: '2026-12-02', clicks: 20, impressions: 1000, position_weight: 7000 },
    ])
  })

  it('narrows to the keys a comparison names, and to one page’s queries', async () => {
    expect(
      (await run('analytics.search_console_query', { limit: 10, keys: ['privacy'] })).map(
        (r) => r['key'],
      ),
    ).toEqual(['privacy'])
    expect(
      await run('analytics.search_console_page_queries', {
        page: 'https://www.example.com/',
        limit: 10,
      }),
    ).toEqual([{ key: 'open analytics', clicks: 9, impressions: 90, position_weight: 180 }])
  })

  it('reads the named queries of one page whatever their rank, for a comparison', async () => {
    const page = 'https://www.example.com/blog'
    // Without keys, the top one of the page's two queries.
    expect(
      (await run('analytics.search_console_page_queries', { page, limit: 1 })).map((r) => r['key']),
    ).toEqual(['ranked first'])
    // With keys, the one a comparison asks about, which a top-1 would cut.
    expect(
      await run('analytics.search_console_page_queries', {
        page,
        limit: 1,
        keys: ['ranked second'],
      }),
    ).toEqual([{ key: 'ranked second', clicks: 1, impressions: 10, position_weight: 80 }])
    // And never another page's query of the same name.
    expect(
      await run('analytics.search_console_page_queries', {
        page: 'https://www.example.com/',
        limit: 5,
        keys: ['ranked second'],
      }),
    ).toEqual([])
  })

  it('deduplicated the retried insert', async () => {
    expect(await run('analytics.search_console_device', { limit: 10 })).toEqual([
      { key: 'mobile', clicks: 3, impressions: 30, position_weight: 120 },
    ])
  })

  // A refresh that returned nothing used to write nothing, so the day's highest
  // generation stayed the old populated one and its rows kept being reported.
  it('reads a day as empty once a newer read of it returned nothing', async () => {
    const day = { from_day: '2026-12-10', to_day: '2026-12-10' }
    expect(await run('analytics.search_console_query', { ...day, limit: 10 })).toEqual([])
    expect(await run('analytics.search_console_totals', day)).toEqual([])
    await client.command({ query: 'OPTIMIZE TABLE search_console_rows FINAL' })
    expect(await run('analytics.search_console_query', { ...day, limit: 10 })).toEqual([])
    expect(await run('analytics.search_console_totals', day)).toEqual([])
  })

  it('reads the rows of a newer read over an older empty one, and never the marker itself', async () => {
    const day = { from_day: '2026-12-11', to_day: '2026-12-11' }
    expect(await run('analytics.search_console_query', { ...day, limit: 10 })).toEqual([
      { key: 'came back', clicks: 2, impressions: 20, position_weight: 120 },
    ])
    // No report reads the marker as a row of its own, whatever its dataset.
    for (const report of ['query', 'page', 'country', 'device']) {
      const keys = (
        await run(`analytics.search_console_${report}`, {
          from_day: '2026-12-01',
          to_day: '2026-12-11',
          limit: 100,
        })
      ).map((r) => r['key'])
      expect(keys, report).not.toContain('')
    }
  })

  it('refuses a range past the cap and an inverted one', () => {
    const operation = findOperation('analytics.search_console_totals')
    expect(() =>
      operation?.bindParams({
        site_id: SITE,
        property: PROPERTY,
        from_day: '2024-01-01',
        to_day: '2026-01-01',
      }),
    ).toThrow()
    expect(() =>
      operation?.bindParams({
        site_id: SITE,
        property: PROPERTY,
        from_day: '2026-12-02',
        to_day: '2026-12-01',
      }),
    ).toThrow()
  })
})
