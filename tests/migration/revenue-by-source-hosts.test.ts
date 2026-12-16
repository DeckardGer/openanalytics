import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createClient } from '@clickhouse/client'
import { migrateClickHouse } from '@openanalytics/clickhouse'
import { createCapturedLogger } from '@openanalytics/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AnalyticsService, type RevenueRequest } from '../../apps/api/src/analytics/service.ts'
import type { AnalyticsGateway } from '../../apps/api/src/gateway-client.ts'
import { createHttpClickHouseReader } from '../../apps/query-gateway/src/clickhouse-http.ts'
import type { QueryParameterValue } from '../../apps/query-gateway/src/clickhouse.ts'
import { findOperation } from '../../apps/query-gateway/src/operations.ts'

/**
 * Revenue by source names one source once.
 *
 * Facebook sends its visitors through `l.facebook.com` as well as from
 * `facebook.com`, Reddit from `old.reddit.com` as well as `reddit.com`. The
 * Sources card folds those hosts into one row per source; the revenue reads
 * grouped by the raw host, and the dashboard printed "Facebook" twice, each
 * with part of its money. Driven through the real service and the real
 * operations, against a live, migrated ClickHouse.
 *
 * Skipped without TEST_CLICKHOUSE_URL; CI always provides one.
 */

const URL_ = process.env['TEST_CLICKHOUSE_URL']
const USERNAME = process.env['TEST_CLICKHOUSE_USER'] ?? 'default'
const PASSWORD = process.env['TEST_CLICKHOUSE_PASSWORD'] ?? ''

const describeIfClickHouse = URL_ ? describe : describe.skip

const MIGRATIONS_DIR = fileURLToPath(
  new URL('../../packages/clickhouse/migrations/', import.meta.url),
)

/** The host each buyer arrived from, and what they paid. */
const BUYERS = [
  { id: 'a', host: 'facebook.com', paid: 1_000 },
  { id: 'b', host: 'l.facebook.com', paid: 500 },
  { id: 'c', host: 'reddit.com', paid: 300 },
  { id: 'd', host: 'old.reddit.com', paid: 200 },
  { id: 'e', host: 'www.reddit.com', paid: 100 },
  { id: 'f', host: 'news.ycombinator.com', paid: 50 },
] as const

describeIfClickHouse('revenue by source, one row per source', () => {
  const url = URL_ as string
  const database = `rbs_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let client: ReturnType<typeof createClient>
  const reader = createHttpClickHouseReader({
    url,
    database,
    username: USERNAME,
    password: PASSWORD,
  })
  const site = randomUUID()

  const gateway: AnalyticsGateway = {
    async query<TRow = Record<string, unknown>>(operationId: string, params: unknown) {
      const operation = findOperation(operationId)
      if (!operation) throw new Error(`no such operation ${operationId}`)
      const parameters = operation.bindParams(params) as Record<string, QueryParameterValue>
      const result = await reader.query({
        sql: operation.sql,
        parameters,
        signal: new AbortController().signal,
        queryId: randomUUID(),
        settings: { max_execution_time: 20 },
      })
      return {
        operation: operationId,
        rows: result.rows as TRow[],
        meta: { row_count: result.rows.length, truncated: false, elapsed_ms: 1, cached: false },
      }
    },
  }
  const service = new AnalyticsService(gateway, { now: () => new Date('2026-07-20T12:00:00.000Z') })
  const req: RevenueRequest = {
    siteId: site,
    from: '2026-07-01T00:00:00.000Z',
    to: '2026-07-08T00:00:00.000Z',
    timezone: 'UTC',
    reportingCurrency: 'EUR',
    connection: {
      provider: 'stripe',
      connectionStatus: 'connected',
      lastSyncedAt: null,
      lastWebhookAt: null,
      rollupThrough: '2026-07-20T11:50:00.000Z',
    },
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
    client = createClient({
      url,
      username: USERNAME,
      password: PASSWORD,
      database,
      clickhouse_settings: { async_insert: 0, wait_for_async_insert: 1 },
    })

    await client.insert({
      table: 'revenue_events',
      format: 'JSONEachRow',
      values: BUYERS.map((buyer, index) => ({
        site_id: site,
        provider: 'stripe',
        object_id: `ch_${buyer.id}`,
        object_kind: 'charge',
        version: 1,
        status: 'succeeded',
        livemode: 1,
        currency: 'eur',
        gross_minor: buyer.paid,
        reporting_gross_minor: buyer.paid,
        reporting_currency: 'EUR',
        conversion_source: 'identity',
        conversion_rate: 1,
        customer_hash: `cust_${buyer.id}`,
        occurred_at: `2026-07-0${2 + (index % 5)} 12:00:00.000`,
        ingested_via: 'webhook',
        ingested_at: '2026-07-10 00:00:00.000',
      })),
    })
    await client.insert({
      table: 'revenue_attributions',
      format: 'JSONEachRow',
      values: BUYERS.map((buyer, index) => ({
        site_id: site,
        provider: 'stripe',
        object_id: `ch_${buyer.id}`,
        version: 1,
        model_version: 1,
        window_days: 30,
        matched_via: 'client_reference',
        confidence: 'linked',
        identity_scope: 'identified',
        journey: '[]',
        computed_at: '2026-07-10 00:00:00.000',
        occurred_at: `2026-07-0${2 + (index % 5)} 12:00:00.000`,
        visitor_id: `v_${buyer.id}`,
        ft_session_id: `s_${buyer.id}`,
        ft_session_start: '2026-07-01 10:00:00.000',
        ft_referrer_domain: buyer.host,
        lt_session_id: `s_${buyer.id}`,
        lt_session_start: '2026-07-01 10:00:00.000',
        lt_referrer_domain: buyer.host,
      })),
    })
    // Each buyer's visit, and one visitor from each Facebook host who bought
    // nothing: the visitors behind a source are its hosts' visitors.
    const visits = [
      ...BUYERS.map((buyer) => ({ id: buyer.id, host: buyer.host })),
      { id: 'x', host: 'facebook.com' },
      { id: 'y', host: 'l.facebook.com' },
    ]
    await client.insert({
      table: 'session_facts_versions',
      format: 'JSONEachRow',
      values: visits.map((visit) => ({
        site_id: site,
        session_id: `s_${visit.id}`,
        visitor_id: `v_${visit.id}`,
        version: 1,
        user_id: '',
        anonymous_id: '',
        session_hint: '',
        session_hints: [],
        midnight_bridged: 0,
        pageviews: 1,
        engaged: 1,
        active_duration_ms: 0,
        session_duration_ms: 0,
        entry_page_path: '/',
        exit_page_path: '/',
        finalized: 1,
        retracted: 0,
        computed_at: '2026-07-10 00:00:00.000',
        session_start: '2026-07-01 10:00:00.000',
        session_end: '2026-07-01 10:10:00.000',
        referrer_domain: visit.host,
      })),
    })
  }, 120_000)

  afterAll(async () => {
    await client?.command({ query: `DROP DATABASE IF EXISTS ${database}` })
    await client?.close()
  })

  for (const touch of ['first', 'last'] as const) {
    it(`merges a source's hosts into one ${touch}-touch row, its money and its visitors summed`, async () => {
      const response = await service.revenueAttribution({
        ...req,
        touch,
        dimension: 'referrer_domain',
        limit: 10,
      })
      const rows = response.rows.map((row) => [
        row.value,
        row.revenue_minor,
        row.orders,
        row.buyers,
        row.visitors,
      ])
      // The row is named by its largest host, which the dashboard names the
      // source by; hosts nothing folds stay as they are.
      expect(rows).toEqual([
        ['facebook.com', 1_500, 2, 2, 4],
        ['reddit.com', 600, 3, 3, 3],
        ['news.ycombinator.com', 50, 1, 1, 1],
      ])
    })
  }

  it("merges a source's hosts in lifetime value by acquisition", async () => {
    const response = await service.lifetimeValueAcquisition({
      ...req,
      dimension: 'referrer_domain',
      limit: 10,
    })
    // Ranked by smoothed lifetime value, which is not this test's subject.
    const rows = response.rows
      .map((row) => [row.value, row.customers, row.revenue_minor] as const)
      .sort(([a], [b]) => a.localeCompare(b))
    expect(rows).toEqual([
      ['facebook.com', 2, 1_500],
      ['news.ycombinator.com', 1, 50],
      ['reddit.com', 3, 600],
    ])
  })
})
