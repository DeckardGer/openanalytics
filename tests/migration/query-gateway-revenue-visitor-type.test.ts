import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createClient } from '@clickhouse/client'
import { migrateClickHouse } from '@openanalytics/clickhouse'
import { normalizeFilters, type AnalyticsFilter } from '@openanalytics/domain'
import { createCapturedLogger } from '@openanalytics/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHttpClickHouseReader } from '../../apps/query-gateway/src/clickhouse-http.ts'
import type { QueryParameterValue } from '../../apps/query-gateway/src/clickhouse.ts'
import { findOperation } from '../../apps/query-gateway/src/operations.ts'

/**
 * Revenue under a `visitor_type` filter, against a real ClickHouse.
 *
 * Two features meet here. A filtered revenue read counts the payments whose
 * LAST-TOUCH visit the filter selects, and that visit is found by id however
 * old it is (a renewal names the visit that started its subscription). And a
 * visitor is NEW over a range when their first visit ever starts inside it,
 * RETURNING when they had a visit before it, and UNKNOWN when their id rotates
 * daily and cannot say (ClickHouse 0035's `visitor_first_seen`).
 *
 * So a payment is typed by the visitor of its visit, relative to the range's
 * own start. The cases the seed pins:
 *
 * - a visitor with an earlier visit, paying from a visit in the range: returning
 * - a visitor whose first visit is in the range: new
 * - a cookieless visitor: unknown, never guessed
 * - a payment whose visit is in the reach (a week before the range): returning
 * - a renewal whose visit is from June, older than the reach and the lookup's
 *   window, by a visitor with no later visit: returning. The lookup alone has
 *   no session of theirs to look at and would call them new.
 *
 * The first-seen record is written by the migration's own view as the session
 * facts are inserted; nothing here writes it by hand.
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

const FROM = '2026-08-10T00:00:00.000Z'
const TO = '2026-08-11T00:00:00.000Z'

interface Visit {
  readonly id: string
  /** The resolved visitor; for an anonymous visitor, the anonymous id. */
  readonly visitor: string
  readonly start: string
  readonly country: string
}

const VISITS: readonly Visit[] = [
  // Returning: seen on July 1, pays from a visit in the range.
  { id: 'ret-early', visitor: 'v_returning', start: '2026-07-01 09:00:00.000', country: 'US' },
  { id: 'ret-today', visitor: 'v_returning', start: '2026-08-10 09:00:00.000', country: 'US' },
  // New: their first visit ever is in the range.
  { id: 'new-today', visitor: 'v_new', start: '2026-08-10 10:00:00.000', country: 'US' },
  // Cookieless: a daily id, so neither new nor returning can be said.
  { id: 'anon-today', visitor: 'a_daily', start: '2026-08-10 11:00:00.000', country: 'DE' },
  // Bought from a visit a week before the range, inside the reach.
  { id: 'reach', visitor: 'v_reach', start: '2026-08-03 09:00:00.000', country: 'DE' },
  // Started a subscription in June; renewed in the range with no later visit.
  { id: 'june', visitor: 'v_june', start: '2026-06-01 09:00:00.000', country: 'US' },
]

interface Payment {
  readonly id: string
  readonly at: string
  readonly gross: number
  readonly visit: string
}

const PAYMENTS: readonly Payment[] = [
  { id: 'c-ret', at: '2026-08-10 09:30:00.000', gross: 1_000, visit: 'ret-today' },
  { id: 'c-new', at: '2026-08-10 10:30:00.000', gross: 2_000, visit: 'new-today' },
  { id: 'c-anon', at: '2026-08-10 11:30:00.000', gross: 400, visit: 'anon-today' },
  { id: 'c-reach', at: '2026-08-10 12:00:00.000', gross: 8_000, visit: 'reach' },
  { id: 'c-renewal', at: '2026-08-10 13:00:00.000', gross: 30_000, visit: 'june' },
]

const visitById = new Map(VISITS.map((visit) => [visit.id, visit]))

/** What each type's payments add up to, written out so a wrong total is legible. */
const RETURNING = 1_000 + 8_000 + 30_000
const NEW = 2_000
const UNKNOWN = 400

describeIfClickHouse('revenue under a visitor_type filter', () => {
  const url = URL_ as string
  const database = `revvt_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let client: ReturnType<typeof createClient>
  const site = randomUUID()

  const reader = createHttpClickHouseReader({
    url,
    database,
    username: USERNAME,
    password: PASSWORD,
  })

  const run = async (
    operationId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>[]> => {
    const operation = findOperation(operationId)
    if (!operation) throw new Error(`no such operation ${operationId}`)
    const parameters = operation.bindParams(input) as Record<string, QueryParameterValue>
    const result = await reader.query({
      sql: operation.sql,
      parameters,
      signal: new AbortController().signal,
      queryId: randomUUID(),
      settings: { max_execution_time: 20, max_result_rows: 200_000, result_overflow_mode: 'throw' },
    })
    return [...result.rows]
  }

  const gross = async (filters: readonly AnalyticsFilter[]): Promise<number> => {
    const rows = await run('analytics.filtered_revenue_summary_hour', {
      site_id: site,
      from: FROM,
      to: TO,
      filters: normalizeFilters(filters),
    })
    return Number(rows[0]?.['charge_gross_minor'] ?? 0)
  }

  const visitorType = (...values: string[]): AnalyticsFilter[] => [
    { dimension: 'visitor_type', operator: 'is', values },
  ]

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
      table: 'session_facts_versions',
      format: 'JSONEachRow',
      values: VISITS.map((visit) => ({
        site_id: site,
        session_id: `sess-${visit.id}`,
        version: 1,
        visitor_id: visit.visitor,
        user_id: '',
        anonymous_id: visit.visitor,
        session_hint: `h-${visit.id}`,
        session_hints: [`h-${visit.id}`],
        midnight_bridged: 0,
        session_start: visit.start,
        session_end: visit.start,
        pageviews: 1,
        engaged: 1,
        active_duration_ms: 1000,
        session_duration_ms: 60_000,
        entry_page_path: '/',
        exit_page_path: '/',
        referrer_domain: '',
        utm_source: '',
        utm_medium: '',
        utm_campaign: '',
        utm_term: '',
        utm_content: '',
        device_type: 'desktop',
        browser: '',
        os: '',
        country: visit.country,
        city: '',
        finalized: 1,
        retracted: 0,
        computed_at: '2026-08-11 01:00:00.000',
      })),
    })
    await client.insert({
      table: 'revenue_events',
      format: 'JSONEachRow',
      values: PAYMENTS.map((payment) => ({
        site_id: site,
        provider: 'stripe',
        object_id: payment.id,
        object_kind: 'charge',
        version: 1,
        occurred_at: payment.at,
        status: 'succeeded',
        livemode: 1,
        currency: 'eur',
        gross_minor: payment.gross,
        net_minor: payment.gross,
        fee_minor: 0,
        reporting_currency: 'eur',
        reporting_gross_minor: payment.gross,
        reporting_net_minor: payment.gross,
        conversion_source: 'identity',
        conversion_rate: 1,
        parent_object_id: '',
        customer_hash: `cust-${payment.id}`,
        ingested_via: 'webhook',
        ingested_at: '2026-08-11 00:00:00.000',
      })),
    })
    await client.insert({
      table: 'revenue_attributions',
      format: 'JSONEachRow',
      values: PAYMENTS.map((payment) => {
        const visit = visitById.get(payment.visit)!
        return {
          site_id: site,
          provider: 'stripe',
          object_id: payment.id,
          version: 1,
          occurred_at: payment.at,
          model_version: 1,
          window_days: 30,
          matched_via: payment.id === 'c-renewal' ? 'subscription' : 'client_reference',
          confidence: 'linked',
          identity_scope: 'anonymous_day',
          visitor_id: visit.visitor,
          user_id: '',
          ft_session_id: `sess-${visit.id}`,
          ft_session_start: visit.start,
          ft_referrer_domain: '',
          ft_utm_source: '',
          ft_utm_medium: '',
          ft_entry_page: '/',
          lt_session_id: `sess-${visit.id}`,
          lt_session_start: visit.start,
          lt_referrer_domain: '',
          lt_utm_source: '',
          lt_utm_medium: '',
          lt_entry_page: '/',
          touchpoint_count: 1,
          journey_truncated: 0,
          journey: '[]',
          computed_at: '2026-08-11 00:00:00.000',
        }
      }),
    })
  }, 120_000)

  afterAll(async () => {
    if (client) {
      await client.command({ query: `DROP DATABASE IF EXISTS ${database}` })
      await client.close()
    }
  })

  it('has the first-seen record the view wrote, and an unfiltered total of every payment', async () => {
    const result = await client.query({
      query: 'SELECT count() AS n FROM visitor_first_seen WHERE site_id = {site:UUID}',
      query_params: { site },
      format: 'JSONEachRow',
    })
    // Five cookie visits; the daily id writes no row.
    expect(Number(((await result.json()) as { n: string }[])[0]?.n)).toBe(5)
    const everyone = await gross([{ dimension: 'country', operator: 'is_not', values: ['ZZ'] }])
    expect(everyone).toBe(RETURNING + NEW + UNKNOWN)
  })

  it('counts each payment under the type of the visitor of its last-touch visit', async () => {
    expect(await gross(visitorType('new'))).toBe(NEW)
    expect(await gross(visitorType('returning'))).toBe(RETURNING)
    expect(await gross(visitorType('unknown'))).toBe(UNKNOWN)
    expect(await gross(visitorType('new', 'unknown'))).toBe(NEW + UNKNOWN)
    expect(await gross([{ dimension: 'visitor_type', operator: 'is_not', values: ['new'] }])).toBe(
      RETURNING + UNKNOWN,
    )
  })

  it('types a renewal by a visit older than the reach as returning, not new', async () => {
    // The June visit is outside the lookup's window, and its visitor has no
    // visit since. Their first visit is plainly before the range.
    const june: AnalyticsFilter[] = [
      ...visitorType('returning'),
      { dimension: 'country', operator: 'is', values: ['US'] },
    ]
    expect(await gross(june)).toBe(1_000 + 30_000)
    expect(
      await gross([
        ...visitorType('new'),
        { dimension: 'country', operator: 'is', values: ['US'] },
      ]),
    ).toBe(NEW)
  })

  it('ANDs the type with the other clauses', async () => {
    expect(
      await gross([
        ...visitorType('returning'),
        { dimension: 'country', operator: 'is', values: ['DE'] },
      ]),
    ).toBe(8_000)
    expect(
      await gross([
        ...visitorType('unknown'),
        { dimension: 'country', operator: 'is', values: ['US'] },
      ]),
    ).toBe(0)
  })
})
