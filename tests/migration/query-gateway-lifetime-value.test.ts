import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createClient } from '@clickhouse/client'
import { migrateClickHouse } from '@openanalytics/clickhouse'
import { createCapturedLogger } from '@openanalytics/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHttpClickHouseReader } from '../../apps/query-gateway/src/clickhouse-http.ts'
import type { QueryParameterValue } from '../../apps/query-gateway/src/clickhouse.ts'
import { findOperation } from '../../apps/query-gateway/src/operations.ts'

/**
 * Customer lifetime value against a live, migrated ClickHouse, with Stripe
 * and Polar money in one site.
 *
 * What only a real server can answer:
 *
 *   1. **A customer is a `customer_hash`**, its value is its charges minus its
 *      refunds and held disputes to the read instant, current version of every
 *      object, and a Stripe refund (which carries no customer) is the
 *      customer's through its parent charge.
 *   2. **The range selects by first payment**: a customer who paid before it
 *      is not in it, and one whose earliest payment on record is a renewal is
 *      counted apart as having history before the install's.
 *   3. **Subscriptions join by the same pseudonym**: MRR at the read instant,
 *      churned and active subscribers, lifetime up to churn.
 *   4. **Acquisition is the first touch of the first charge**, the session's
 *      country and device found by id, a retracted session reading unknown,
 *      unattributed customers in one NULL row.
 *   5. **Cohorts** by first-payment month, money in the month it moved.
 *   6. Cross-site isolation.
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

const FROM = '2026-03-01T00:00:00.000Z'
const TO = '2026-04-01T00:00:00.000Z'
const AS_OF = '2026-07-01T00:00:00.000Z'

function money(over: Record<string, unknown>): Record<string, unknown> {
  return {
    provider: 'stripe',
    object_kind: 'charge',
    version: 1,
    status: 'succeeded',
    livemode: 1,
    currency: 'eur',
    gross_minor: 0,
    reporting_currency: 'eur',
    conversion_source: 'none',
    conversion_rate: 1,
    ingested_via: 'webhook',
    ingested_at: '2026-07-01 00:00:00.000',
    customer_hash: '',
    ...over,
    reporting_gross_minor: over['reporting_gross_minor'] ?? over['gross_minor'] ?? 0,
  }
}

function invoice(over: Record<string, unknown>): Record<string, unknown> {
  return {
    provider: 'stripe',
    generation: 1,
    subscription_id: 'sub',
    billing_reason: '',
    order_id: '',
    ingested_at: '2026-07-01 00:00:00.000',
    ...over,
  }
}

function lifecycle(over: Record<string, unknown>): Record<string, unknown> {
  return {
    provider: 'stripe',
    seq: 0,
    generation: 1,
    kind: 'started',
    status: 'active',
    livemode: 1,
    billing_interval: 'month',
    currency: 'eur',
    mrr_delta_minor: 0,
    reporting_currency: 'eur',
    reporting_mrr_delta_minor: 0,
    conversion_source: 'none',
    active_delta: 0,
    trial_delta: 0,
    ingested_at: '2026-07-01 00:00:00.000',
    ...over,
  }
}

function attribution(over: Record<string, unknown>): Record<string, unknown> {
  return {
    provider: 'stripe',
    version: 1,
    model_version: 1,
    window_days: 30,
    matched_via: 'client_reference',
    confidence: 'linked',
    identity_scope: 'anonymous_day',
    journey: '[]',
    computed_at: '2026-07-01 00:00:00.000',
    ...over,
  }
}

function session(over: Record<string, unknown>): Record<string, unknown> {
  return {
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
    computed_at: '2026-07-01 00:00:00.000',
    referrer_domain: '',
    ...over,
  }
}

describeIfClickHouse('lifetime value operations', () => {
  const url = URL_ as string
  const database = `ltv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let client: ReturnType<typeof createClient>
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

  const site = randomUUID()
  const otherSite = randomUUID()
  const range = { site_id: site, from: FROM, to: TO, as_of: AS_OF }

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

    const s = { site_id: site }
    await client.insert({
      table: 'revenue_events',
      format: 'JSONEachRow',
      values: [
        // Customer A (Stripe): a new subscription re-versioned from 4000 to
        // 5000, two renewals, and a refund on the second renewal that names
        // no customer, only its charge.
        money({
          ...s,
          object_id: 'ch_a1',
          customer_hash: 'cA',
          gross_minor: 4_000,
          occurred_at: '2026-03-05 00:00:00.000',
        }),
        money({
          ...s,
          object_id: 'ch_a1',
          customer_hash: 'cA',
          gross_minor: 5_000,
          version: 2,
          occurred_at: '2026-03-05 00:00:00.000',
        }),
        money({
          ...s,
          object_id: 'ch_a2',
          customer_hash: 'cA',
          gross_minor: 5_000,
          occurred_at: '2026-04-05 00:00:00.000',
        }),
        money({
          ...s,
          object_id: 'ch_a3',
          customer_hash: 'cA',
          gross_minor: 5_000,
          occurred_at: '2026-05-05 00:00:00.000',
        }),
        money({
          ...s,
          object_id: 're_a3',
          object_kind: 'refund',
          parent_object_id: 'ch_a3',
          gross_minor: 2_000,
          occurred_at: '2026-05-10 00:00:00.000',
        }),
        // A charge after the read instant does not exist yet.
        money({
          ...s,
          object_id: 'ch_a4',
          customer_hash: 'cA',
          gross_minor: 5_000,
          occurred_at: '2026-07-05 00:00:00.000',
        }),
        // Customer B (Polar): an order that started a subscription and one renewal.
        money({
          ...s,
          provider: 'polar',
          object_id: 'ord_b1',
          customer_hash: 'cB',
          gross_minor: 3_000,
          occurred_at: '2026-03-10 00:00:00.000',
        }),
        money({
          ...s,
          provider: 'polar',
          object_id: 'ord_b2',
          customer_hash: 'cB',
          gross_minor: 3_000,
          occurred_at: '2026-04-10 00:00:00.000',
        }),
        // Two refunds that name no charge, only their customers: each is its
        // own customer's, never pooled under one empty charge id.
        money({
          ...s,
          provider: 'polar',
          object_id: 're_b_orphan',
          object_kind: 'refund',
          customer_hash: 'cB',
          gross_minor: 500,
          occurred_at: '2026-06-20 00:00:00.000',
        }),
        money({
          ...s,
          provider: 'polar',
          object_id: 're_c_orphan',
          object_kind: 'refund',
          customer_hash: 'cC',
          gross_minor: 300,
          occurred_at: '2026-06-21 00:00:00.000',
        }),
        // Customer C (Stripe): two one-off purchases, a failed attempt between
        // them, and a lost dispute on the first.
        money({
          ...s,
          object_id: 'ch_c1',
          customer_hash: 'cC',
          gross_minor: 10_000,
          occurred_at: '2026-03-20 00:00:00.000',
        }),
        money({
          ...s,
          object_id: 'ch_c_failed',
          customer_hash: 'cC',
          gross_minor: 9_999,
          status: 'failed',
          occurred_at: '2026-03-21 00:00:00.000',
        }),
        money({
          ...s,
          object_id: 'ch_c2',
          customer_hash: 'cC',
          gross_minor: 2_000,
          occurred_at: '2026-06-01 00:00:00.000',
        }),
        money({
          ...s,
          object_id: 'dp_c1',
          object_kind: 'dispute',
          status: 'lost',
          parent_object_id: 'ch_c1',
          gross_minor: 1_000,
          occurred_at: '2026-06-15 00:00:00.000',
        }),
        // Customer D: the earliest payment on record is a renewal.
        money({
          ...s,
          object_id: 'ch_d1',
          customer_hash: 'cD',
          gross_minor: 4_000,
          occurred_at: '2026-03-02 00:00:00.000',
        }),
        // Customer E first paid before the range.
        money({
          ...s,
          object_id: 'ch_e0',
          customer_hash: 'cE',
          gross_minor: 1_000,
          occurred_at: '2026-02-15 00:00:00.000',
        }),
        money({
          ...s,
          object_id: 'ch_e1',
          customer_hash: 'cE',
          gross_minor: 1_000,
          occurred_at: '2026-03-15 00:00:00.000',
        }),
        // A guest checkout: no customer to give it to.
        money({
          ...s,
          object_id: 'ch_guest',
          gross_minor: 7_000,
          occurred_at: '2026-03-25 00:00:00.000',
        }),
        // Customer F: one purchase with no usable exchange rate.
        money({
          ...s,
          object_id: 'ch_f1',
          customer_hash: 'cF',
          gross_minor: 8_000,
          reporting_gross_minor: 0,
          conversion_source: 'unavailable',
          currency: 'jpy',
          occurred_at: '2026-03-28 00:00:00.000',
        }),
        // Another site with the same pseudonym.
        money({
          site_id: otherSite,
          object_id: 'ch_x',
          customer_hash: 'cA',
          gross_minor: 999_999,
          occurred_at: '2026-03-06 00:00:00.000',
        }),
      ],
    })

    await client.insert({
      table: 'subscription_invoices',
      format: 'JSONEachRow',
      values: [
        invoice({
          ...s,
          invoice_id: 'in_a1',
          purchase_kind: 'new',
          charge_id: 'ch_a1',
          occurred_at: '2026-03-05 00:00:00.000',
        }),
        invoice({
          ...s,
          invoice_id: 'in_a2',
          purchase_kind: 'renewal',
          charge_id: 'ch_a2',
          occurred_at: '2026-04-05 00:00:00.000',
        }),
        invoice({
          ...s,
          invoice_id: 'in_a3',
          purchase_kind: 'renewal',
          charge_id: 'ch_a3',
          occurred_at: '2026-05-05 00:00:00.000',
        }),
        invoice({
          ...s,
          provider: 'polar',
          invoice_id: 'ord_b1',
          purchase_kind: 'new',
          charge_id: 'ord_b1',
          occurred_at: '2026-03-10 00:00:00.000',
        }),
        invoice({
          ...s,
          provider: 'polar',
          invoice_id: 'ord_b2',
          purchase_kind: 'renewal',
          charge_id: 'ord_b2',
          occurred_at: '2026-04-10 00:00:00.000',
        }),
        invoice({
          ...s,
          invoice_id: 'in_d1',
          purchase_kind: 'renewal',
          charge_id: 'ch_d1',
          occurred_at: '2026-03-02 00:00:00.000',
        }),
      ],
    })

    await client.insert({
      table: 'subscription_lifecycle',
      format: 'JSONEachRow',
      values: [
        lifecycle({
          ...s,
          subscription_id: 'sub_a',
          customer_hash: 'cA',
          occurred_at: '2026-03-05 00:00:00.000',
          reporting_mrr_delta_minor: 5_000,
          mrr_delta_minor: 5_000,
          active_delta: 1,
        }),
        // B's first generation knew only the start; the second has the end.
        lifecycle({
          ...s,
          provider: 'polar',
          subscription_id: 'sub_b',
          customer_hash: 'cB',
          occurred_at: '2026-03-10 00:00:00.000',
          reporting_mrr_delta_minor: 3_000,
          active_delta: 1,
        }),
        lifecycle({
          ...s,
          provider: 'polar',
          subscription_id: 'sub_b',
          customer_hash: 'cB',
          generation: 2,
          occurred_at: '2026-03-10 00:00:00.000',
          reporting_mrr_delta_minor: 3_000,
          active_delta: 1,
        }),
        lifecycle({
          ...s,
          provider: 'polar',
          subscription_id: 'sub_b',
          customer_hash: 'cB',
          generation: 2,
          seq: 1,
          kind: 'ended',
          occurred_at: '2026-05-10 00:00:00.000',
          reporting_mrr_delta_minor: -3_000,
          active_delta: -1,
        }),
        // F only ever trialled: not a subscriber.
        lifecycle({
          ...s,
          subscription_id: 'sub_f',
          customer_hash: 'cF',
          kind: 'trial_started',
          occurred_at: '2026-03-28 00:00:00.000',
          trial_delta: 1,
        }),
        lifecycle({
          ...s,
          subscription_id: 'sub_d',
          customer_hash: 'cD',
          occurred_at: '2025-01-02 00:00:00.000',
          reporting_mrr_delta_minor: 4_000,
          active_delta: 1,
        }),
      ],
    })

    await client.insert({
      table: 'revenue_attributions',
      format: 'JSONEachRow',
      values: [
        attribution({
          ...s,
          object_id: 'ch_a1',
          occurred_at: '2026-03-05 00:00:00.000',
          visitor_id: 'va',
          ft_session_id: 's_a',
          ft_session_start: '2026-03-04 00:00:00.000',
          ft_referrer_domain: 'google.com',
          ft_entry_page: '/pricing',
        }),
        // The renewal's own attribution says something else; it is not the acquisition.
        attribution({
          ...s,
          object_id: 'ch_a2',
          occurred_at: '2026-04-05 00:00:00.000',
          visitor_id: 'va',
          ft_session_id: 's_a2',
          ft_referrer_domain: 'bing.com',
        }),
        attribution({
          ...s,
          provider: 'polar',
          object_id: 'ord_b1',
          occurred_at: '2026-03-10 00:00:00.000',
          visitor_id: 'vb',
          ft_session_id: 's_b',
          ft_session_start: '2026-03-09 00:00:00.000',
          ft_utm_source: 'newsletter',
          ft_utm_medium: 'email',
          ft_utm_campaign: 'spring',
          ft_entry_page: '/blog',
        }),
        // C's purchase is attributed to nobody.
        attribution({
          ...s,
          object_id: 'ch_c1',
          occurred_at: '2026-03-20 00:00:00.000',
          matched_via: 'unmatched',
          confidence: 'none',
          visitor_id: '',
        }),
        attribution({
          ...s,
          object_id: 'ch_f1',
          occurred_at: '2026-03-28 00:00:00.000',
          visitor_id: 'vf',
          ft_session_id: 's_f',
          ft_session_start: '2026-03-27 00:00:00.000',
          ft_referrer_domain: 'google.com',
          ft_entry_page: '/pricing',
        }),
      ],
    })

    await client.insert({
      table: 'session_facts_versions',
      format: 'JSONEachRow',
      values: [
        session({
          ...s,
          session_id: 's_a',
          visitor_id: 'va',
          session_start: '2026-03-04 00:00:00.000',
          session_end: '2026-03-04 00:10:00.000',
          referrer_domain: 'google.com',
          country: 'DE',
          device_type: 'desktop',
        }),
        session({
          ...s,
          session_id: 's_b',
          visitor_id: 'vb',
          session_start: '2026-03-09 00:00:00.000',
          session_end: '2026-03-09 00:10:00.000',
          country: 'US',
          device_type: 'mobile',
        }),
        session({
          ...s,
          session_id: 's_f',
          visitor_id: 'vf',
          session_start: '2026-03-27 00:00:00.000',
          session_end: '2026-03-27 00:10:00.000',
          country: 'DE',
          device_type: 'desktop',
        }),
        session({
          ...s,
          session_id: 's_f',
          visitor_id: 'vf',
          version: 2,
          retracted: 1,
          session_start: '2026-03-27 00:00:00.000',
          session_end: '2026-03-27 00:10:00.000',
          country: 'DE',
          device_type: 'desktop',
        }),
      ],
    })
  }, 120_000)

  afterAll(async () => {
    if (client) {
      await client.command({ query: `DROP DATABASE IF EXISTS ${database}` })
      await client.close()
    }
  })

  it('totals the customers the range acquired, to the read instant', async () => {
    const [row] = await run('analytics.lifetime_value_summary', range)
    expect(row).toBeDefined()
    expect({
      customers: Number(row?.['customers']),
      revenue_minor: Number(row?.['revenue_minor']),
      median_ltv_minor: Number(row?.['median_ltv_minor']),
      orders: Number(row?.['orders']),
      repeat_customers: Number(row?.['repeat_customers']),
      lifetime_days_total: Number(row?.['lifetime_days_total']),
      subscribers: Number(row?.['subscribers']),
      active_subscribers: Number(row?.['active_subscribers']),
      churned_subscribers: Number(row?.['churned_subscribers']),
      mrr_minor: Number(row?.['mrr_minor']),
      unconverted_payments: Number(row?.['unconverted_payments']),
      customers_before_history: Number(row?.['customers_before_history']),
      payments_without_customer: Number(row?.['payments_without_customer']),
      revenue_without_customer_minor: Number(row?.['revenue_without_customer_minor']),
    }).toEqual({
      // A, B, C and F. D's history starts with a renewal, E paid before.
      customers: 4,
      // A 5000 + 5000 + 5000 − 2000, B 3000 + 3000 − 500,
      // C 10000 + 2000 − 1000 − 300, F unconverted.
      revenue_minor: 29_200,
      // [0, 5500, 10700, 13000]: the mean of the middle two.
      median_ltv_minor: 8_100,
      orders: 8,
      repeat_customers: 3,
      // A to the read instant (active), B to its churn, C first to last, F zero.
      lifetime_days_total: 118 + 61 + 73 + 0,
      subscribers: 2,
      active_subscribers: 1,
      churned_subscribers: 1,
      mrr_minor: 5_000,
      unconverted_payments: 1,
      customers_before_history: 1,
      payments_without_customer: 1,
      revenue_without_customer_minor: 7_000,
    })
  })

  it('reads nothing past the read instant and nothing of another site', async () => {
    const [early] = await run('analytics.lifetime_value_summary', {
      ...range,
      as_of: '2026-04-01T00:00:00.000Z',
    })
    // A 5000, B 3000, C 10000 (its second purchase and dispute come later).
    expect(Number(early?.['revenue_minor'])).toBe(18_000)
    // B had not churned yet.
    expect(Number(early?.['churned_subscribers'])).toBe(0)
    expect(Number(early?.['mrr_minor'])).toBe(8_000)

    const [other] = await run('analytics.lifetime_value_summary', { ...range, site_id: otherSite })
    expect(Number(other?.['customers'])).toBe(1)
    expect(Number(other?.['revenue_minor'])).toBe(999_999)
  })

  const rowsOf = (rows: Record<string, unknown>[]) =>
    rows.map((row) => ({
      site_row: Number(row['site_row']),
      value: row['value'] === null ? null : String(row['value']),
      customers: Number(row['customers']),
      revenue_minor: Number(row['revenue_minor']),
      orders: Number(row['orders']),
      subscribers: Number(row['subscribers']),
      churned_subscribers: Number(row['churned_subscribers']),
      mrr_minor: Number(row['mrr_minor']),
    }))

  it('groups customers by the first touch of the charge that acquired them', async () => {
    const rows = rowsOf(
      await run('analytics.lifetime_value_acquisition_referrer_domain', { ...range, limit: 10 }),
    )
    expect(rows).toEqual([
      {
        site_row: 1,
        value: null,
        customers: 4,
        revenue_minor: 29_200,
        orders: 8,
        subscribers: 2,
        churned_subscribers: 1,
        mrr_minor: 5_000,
      },
      {
        site_row: 0,
        value: null,
        customers: 1,
        revenue_minor: 10_700,
        orders: 2,
        subscribers: 0,
        churned_subscribers: 0,
        mrr_minor: 0,
      },
      {
        site_row: 0,
        value: 'google.com',
        customers: 2,
        revenue_minor: 13_000,
        orders: 4,
        subscribers: 1,
        churned_subscribers: 0,
        mrr_minor: 5_000,
      },
      {
        site_row: 0,
        value: '',
        customers: 1,
        revenue_minor: 5_500,
        orders: 2,
        subscribers: 1,
        churned_subscribers: 1,
        mrr_minor: 0,
      },
    ])

    const campaigns = rowsOf(
      await run('analytics.lifetime_value_acquisition_utm_campaign', { ...range, limit: 10 }),
    )
    expect(campaigns.map((row) => [row.value, row.customers])).toEqual([
      [null, 4],
      [null, 1],
      ['', 2],
      ['spring', 1],
    ])

    const pages = rowsOf(
      await run('analytics.lifetime_value_acquisition_entry_page', { ...range, limit: 10 }),
    )
    expect(pages.map((row) => [row.value, row.customers])).toEqual([
      [null, 4],
      [null, 1],
      ['/pricing', 2],
      ['/blog', 1],
    ])
  })

  it('reads country and device from the first-touch session, unknown when retracted', async () => {
    const countries = rowsOf(
      await run('analytics.lifetime_value_acquisition_country', { ...range, limit: 10 }),
    )
    expect(
      countries.map((row) => [row.site_row, row.value, row.customers, row.revenue_minor]),
    ).toEqual([
      [1, null, 4, 29_200],
      [0, null, 1, 10_700],
      [0, 'DE', 1, 13_000],
      [0, 'US', 1, 5_500],
      [0, '', 1, 0],
    ])
    const devices = rowsOf(
      await run('analytics.lifetime_value_acquisition_device', { ...range, limit: 10 }),
    )
    expect(devices.map((row) => [row.value, row.customers])).toEqual([
      [null, 4],
      [null, 1],
      ['desktop', 1],
      ['mobile', 1],
      ['', 1],
    ])
  })

  it('returns the referrer × utm tuples the api folds into channels', async () => {
    const rows = await run('analytics.lifetime_value_acquisition_touch_tuples', {
      ...range,
      limit: 10,
    })
    expect(
      rows.map((row) => [
        Number(row['site_row']),
        Number(row['attributed']),
        row['referrer_domain'],
        row['utm_source'],
        row['utm_medium'],
        Number(row['customers']),
        Number(row['revenue_minor']),
      ]),
    ).toEqual([
      [1, 0, '', '', '', 4, 29_200],
      [0, 0, '', '', '', 1, 10_700],
      [0, 1, 'google.com', '', '', 2, 13_000],
      [0, 1, '', 'newsletter', 'email', 1, 5_500],
    ])
  })

  it('cuts the limit after the site row and the unattributed row', async () => {
    const rows = rowsOf(
      await run('analytics.lifetime_value_acquisition_referrer_domain', { ...range, limit: 1 }),
    )
    expect(rows.map((row) => [row.site_row, row.value])).toEqual([
      [1, null],
      [0, null],
      [0, 'google.com'],
    ])
  })

  it('builds cohorts by first-payment month, money in the month it moved', async () => {
    const rows = await run('analytics.lifetime_value_cohorts', {
      ...range,
      timezone: 'UTC',
    })
    expect(
      rows.map((row) => [
        row['cohort'],
        Number(row['month_offset']),
        Number(row['revenue_minor']),
        Number(row['paying_customers']),
      ]),
    ).toEqual([
      // A 5000, B 3000, C 10000, F unconverted (paying, no revenue).
      ['2026-03', 0, 18_000, 4],
      // A and B renew.
      ['2026-03', 1, 8_000, 2],
      // A renews and is refunded 2000.
      ['2026-03', 2, 3_000, 1],
      // C buys again, loses a dispute and is refunded 300; B is refunded 500.
      ['2026-03', 3, 200, 1],
    ])
  })

  it('acquires a trial customer when they first pay, not when the trial starts', async () => {
    // Polar writes a zero-value order when a trial starts (purchase kind
    // `trial`) and the first real payment when it converts (`new`). The trial
    // start is not a payment: a March trial that converts in April is an April
    // customer with one order, and a guest's trial start is no guest payment.
    const trialSite = randomUUID()
    const t = { site_id: trialSite, provider: 'polar' }
    await client.insert({
      table: 'revenue_events',
      format: 'JSONEachRow',
      values: [
        money({
          ...t,
          object_id: 'ord_t1',
          customer_hash: 'cT',
          occurred_at: '2026-03-25 00:00:00.000',
        }),
        money({
          ...t,
          object_id: 'ord_t2',
          customer_hash: 'cT',
          gross_minor: 3_000,
          occurred_at: '2026-04-25 00:00:00.000',
        }),
        money({ ...t, object_id: 'ord_g1', occurred_at: '2026-03-26 00:00:00.000' }),
      ],
    })
    await client.insert({
      table: 'subscription_invoices',
      format: 'JSONEachRow',
      values: [
        invoice({
          ...t,
          invoice_id: 'ord_t1',
          purchase_kind: 'trial',
          charge_id: 'ord_t1',
          subscription_id: 'sub_t',
          occurred_at: '2026-03-25 00:00:00.000',
        }),
        invoice({
          ...t,
          invoice_id: 'ord_t2',
          purchase_kind: 'new',
          charge_id: 'ord_t2',
          subscription_id: 'sub_t',
          occurred_at: '2026-04-25 00:00:00.000',
        }),
        invoice({
          ...t,
          invoice_id: 'ord_g1',
          purchase_kind: 'trial',
          charge_id: 'ord_g1',
          subscription_id: 'sub_g',
          occurred_at: '2026-03-26 00:00:00.000',
        }),
      ],
    })
    await client.insert({
      table: 'subscription_lifecycle',
      format: 'JSONEachRow',
      values: [
        lifecycle({
          ...t,
          subscription_id: 'sub_t',
          customer_hash: 'cT',
          kind: 'trial_started',
          occurred_at: '2026-03-25 00:00:00.000',
          trial_delta: 1,
        }),
        lifecycle({
          ...t,
          subscription_id: 'sub_t',
          customer_hash: 'cT',
          seq: 1,
          kind: 'started',
          occurred_at: '2026-04-25 00:00:00.000',
          reporting_mrr_delta_minor: 3_000,
          mrr_delta_minor: 3_000,
          active_delta: 1,
          trial_delta: -1,
        }),
      ],
    })
    // Both orders are credited to the visit that started the trial.
    await client.insert({
      table: 'revenue_attributions',
      format: 'JSONEachRow',
      values: ['ord_t1', 'ord_t2'].map((objectId, index) =>
        attribution({
          ...t,
          object_id: objectId,
          occurred_at: index === 0 ? '2026-03-25 00:00:00.000' : '2026-04-25 00:00:00.000',
          visitor_id: 'vt',
          ft_session_id: 's_t',
          ft_session_start: '2026-03-24 00:00:00.000',
          ft_referrer_domain: 'duckduckgo.com',
        }),
      ),
    })

    const summary = async (from: string, to: string) => {
      const [row] = await run('analytics.lifetime_value_summary', {
        site_id: trialSite,
        from,
        to,
        as_of: AS_OF,
      })
      return {
        customers: Number(row?.['customers']),
        orders: Number(row?.['orders']),
        repeat_customers: Number(row?.['repeat_customers']),
        revenue_minor: Number(row?.['revenue_minor']),
        lifetime_days_total: Number(row?.['lifetime_days_total']),
        subscribers: Number(row?.['subscribers']),
        mrr_minor: Number(row?.['mrr_minor']),
        payments_without_customer: Number(row?.['payments_without_customer']),
      }
    }
    expect(await summary(FROM, TO)).toEqual({
      customers: 0,
      orders: 0,
      repeat_customers: 0,
      revenue_minor: 0,
      lifetime_days_total: 0,
      subscribers: 0,
      mrr_minor: 0,
      payments_without_customer: 0,
    })
    expect(await summary(TO, '2026-05-01T00:00:00.000Z')).toEqual({
      customers: 1,
      orders: 1,
      repeat_customers: 0,
      revenue_minor: 3_000,
      // Active: from the first payment on 25 April to the read instant.
      lifetime_days_total: 67,
      subscribers: 1,
      mrr_minor: 3_000,
      payments_without_customer: 0,
    })

    const acquisition = await run('analytics.lifetime_value_acquisition_referrer_domain', {
      site_id: trialSite,
      from: FROM,
      to: '2026-05-01T00:00:00.000Z',
      as_of: AS_OF,
      limit: 10,
    })
    expect(
      acquisition.map((row) => [Number(row['site_row']), row['value'], Number(row['customers'])]),
    ).toEqual([
      [1, null, 1],
      [0, 'duckduckgo.com', 1],
    ])

    const cohorts = await run('analytics.lifetime_value_cohorts', {
      site_id: trialSite,
      from: FROM,
      to: '2026-05-01T00:00:00.000Z',
      as_of: AS_OF,
      timezone: 'UTC',
    })
    expect(
      cohorts.map((row) => [
        row['cohort'],
        Number(row['month_offset']),
        Number(row['revenue_minor']),
        Number(row['paying_customers']),
      ]),
    ).toEqual([['2026-04', 0, 3_000, 1]])
  })

  it('refuses a range past the cap and an unaligned read instant', () => {
    const operation = findOperation('analytics.lifetime_value_summary')
    expect(() => operation?.bindParams({ ...range, from: '2010-01-01T00:00:00.000Z' })).toThrow()
    expect(() => operation?.bindParams({ ...range, as_of: '2026-07-01T00:07:00.000Z' })).toThrow()
  })
})
