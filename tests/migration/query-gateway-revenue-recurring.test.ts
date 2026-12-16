import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createClient } from '@clickhouse/client'
import { migrateClickHouse } from '@openanalytics/clickhouse'
import {
  normalizeFilters,
  resolveChannelFilters,
  type AnalyticsFilter,
} from '@openanalytics/domain'
import { createCapturedLogger } from '@openanalytics/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHttpClickHouseReader } from '../../apps/query-gateway/src/clickhouse-http.ts'
import type { QueryParameterValue } from '../../apps/query-gateway/src/clickhouse.ts'
import { findOperation } from '../../apps/query-gateway/src/operations.ts'

/**
 * The recurring part of each revenue bucket, against a real ClickHouse built
 * from the migrations: the overview chart splits a day's bar into new and
 * recurring revenue with it.
 *
 * Recurring is a charge's reporting-currency gross when its purchase kind (the
 * subscription invoice join) is a renewal or a plan change; one-off purchases
 * and first subscription payments are new revenue, and a trial's start order
 * is worth nothing either way. It must agree exactly with the
 * `recurring_revenue_minor` revenue by source reports for the same charges,
 * and under a filter it is the selected visits' charges, like every other
 * filtered revenue figure.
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

const SITE = randomUUID()
const OTHER_SITE = randomUUID()
const FROM = '2026-04-10T00:00:00.000Z'
const TO = '2026-04-14T00:00:00.000Z'

type Kind = 'new' | 'renewal' | 'plan_change' | 'one_off' | 'trial' | null

interface SeedCharge {
  readonly id: string
  readonly at: string
  readonly gross: number
  /** The invoice's purchase kind; null is no invoice (a one-off). */
  readonly kind: Kind
  /** How the invoice names the payment: by charge id or by PaymentIntent. */
  readonly via?: 'charge' | 'order'
  readonly status?: string
  readonly unconverted?: boolean
  readonly objectKind?: 'charge' | 'refund'
  readonly parent?: string
  /** The last-touch visit: 'us' or 'de'. */
  readonly visit?: 'us' | 'de'
}

const CHARGES: readonly SeedCharge[] = [
  // 10 April: a one-off, a first subscription payment and a renewal.
  { id: 'ch_oneoff', at: '2026-04-10 09:00:00.000', gross: 1_000, kind: null, visit: 'de' },
  { id: 'ch_first', at: '2026-04-10 10:00:00.000', gross: 699, kind: 'new', visit: 'us' },
  {
    id: 'ch_renew',
    at: '2026-04-10 11:00:00.000',
    gross: 699,
    kind: 'renewal',
    via: 'charge',
    visit: 'us',
  },
  // 23:30 UTC on the 10th is the 11th in Berlin.
  { id: 'ch_late', at: '2026-04-10 23:30:00.000', gross: 500, kind: 'renewal', visit: 'de' },
  // 11 April: a plan change, a trial's zero start order, and two renewals
  // that are not revenue (no rate; failed).
  { id: 'ch_change', at: '2026-04-11 09:00:00.000', gross: 300, kind: 'plan_change', visit: 'de' },
  { id: 'ch_trial', at: '2026-04-11 10:00:00.000', gross: 0, kind: 'trial', visit: 'us' },
  {
    id: 'ch_unconv',
    at: '2026-04-11 12:00:00.000',
    gross: 4_200,
    kind: 'renewal',
    unconverted: true,
    visit: 'us',
  },
  {
    id: 'ch_failed',
    at: '2026-04-11 13:00:00.000',
    gross: 9_000,
    kind: 'renewal',
    status: 'failed',
    visit: 'us',
  },
  // 12 April: renewals only.
  { id: 'ch_renew2', at: '2026-04-12 09:00:00.000', gross: 699, kind: 'renewal', visit: 'us' },
  { id: 'ch_renew3', at: '2026-04-12 15:00:00.000', gross: 1_299, kind: 'renewal', visit: 'de' },
  // 13 April: a refund of the first payment, and nothing charged.
  {
    id: 're_first',
    at: '2026-04-13 09:00:00.000',
    gross: 699,
    kind: null,
    objectKind: 'refund',
    parent: 'ch_first',
  },
]

const VISITS = {
  us: { id: 'sess-us', visitor: 'V-US', country: 'US' },
  de: { id: 'sess-de', visitor: 'V-DE', country: 'DE' },
} as const

describeIfClickHouse('query gateway — the recurring part of revenue buckets', () => {
  const url = URL_ as string
  const database = `revrec_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let client: ReturnType<typeof createClient>
  const reader = createHttpClickHouseReader({
    url,
    database,
    username: USERNAME,
    password: PASSWORD,
  })

  const run = async (operationId: string, input: Record<string, unknown>) => {
    const operation = findOperation(operationId)
    if (!operation) throw new Error(`no such operation ${operationId}`)
    const parameters = operation.bindParams({ site_id: SITE, ...input }) as Record<
      string,
      QueryParameterValue
    >
    const result = await reader.query({
      sql: operation.sql,
      parameters,
      signal: new AbortController().signal,
      queryId: randomUUID(),
      settings: { max_execution_time: 20, max_result_rows: 10_000, result_overflow_mode: 'throw' },
    })
    return [...result.rows] as Record<string, unknown>[]
  }

  /** `{ bucket: recurring }`, zero buckets included as the read returns them. */
  const byBucket = (rows: readonly Record<string, unknown>[], column = 'recurring_gross_minor') =>
    Object.fromEntries(rows.map((row) => [String(row['bucket']), Number(row[column])]))

  const filters = (list: readonly AnalyticsFilter[]) =>
    resolveChannelFilters(normalizeFilters(list), [])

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

    const moneyRow = (siteId: string, charge: SeedCharge) => ({
      site_id: siteId,
      provider: 'stripe',
      object_id: charge.id,
      object_kind: charge.objectKind ?? 'charge',
      version: 1,
      occurred_at: charge.at,
      status: charge.status ?? 'succeeded',
      livemode: 1,
      currency: charge.unconverted === true ? 'xyz' : 'eur',
      gross_minor: charge.gross,
      net_minor: charge.gross,
      fee_minor: 0,
      reporting_currency: 'eur',
      reporting_gross_minor: charge.unconverted === true ? 0 : charge.gross,
      reporting_net_minor: charge.unconverted === true ? 0 : charge.gross,
      conversion_source: charge.unconverted === true ? 'unavailable' : 'identity',
      conversion_rate: 1,
      parent_object_id: charge.parent ?? '',
      order_id: `pi_${charge.id}`,
      ingested_via: 'webhook',
      ingested_at: '2026-04-14 00:00:00.000',
    })

    await client.insert({
      table: 'revenue_events',
      format: 'JSONEachRow',
      values: [
        ...CHARGES.map((charge) => moneyRow(SITE, charge)),
        // Another site's renewal on the same day must never be counted here.
        moneyRow(OTHER_SITE, {
          id: 'ch_renew',
          at: '2026-04-10 11:00:00.000',
          gross: 77_777,
          kind: 'renewal',
        }),
      ],
    })

    const invoiceRow = (siteId: string, charge: SeedCharge) => ({
      site_id: siteId,
      provider: 'stripe',
      invoice_id: `in_${charge.id}`,
      generation: 1,
      subscription_id: charge.kind === 'one_off' ? '' : 'sub_1',
      billing_reason: charge.kind === 'renewal' ? 'subscription_cycle' : 'subscription_create',
      purchase_kind: charge.kind ?? '',
      order_id: charge.via === 'charge' ? '' : `pi_${charge.id}`,
      charge_id: charge.via === 'charge' ? charge.id : '',
      occurred_at: charge.at,
      ingested_at: '2026-04-14 00:00:00.000',
    })
    await client.insert({
      table: 'subscription_invoices',
      format: 'JSONEachRow',
      values: [
        ...CHARGES.filter((charge) => charge.kind !== null).map((charge) =>
          invoiceRow(SITE, charge),
        ),
        invoiceRow(OTHER_SITE, {
          id: 'ch_renew',
          at: '2026-04-10 11:00:00.000',
          gross: 0,
          kind: 'renewal',
          via: 'charge',
        }),
      ],
    })

    await client.insert({
      table: 'session_facts_versions',
      format: 'JSONEachRow',
      values: Object.values(VISITS).map((visit) => ({
        site_id: SITE,
        session_id: visit.id,
        version: 1,
        visitor_id: visit.visitor,
        user_id: '',
        anonymous_id: visit.visitor,
        session_hint: `h-${visit.id}`,
        session_hints: [`h-${visit.id}`],
        midnight_bridged: 0,
        session_start: '2026-04-09 08:00:00.000',
        session_end: '2026-04-09 08:10:00.000',
        pageviews: 1,
        engaged: 1,
        active_duration_ms: 1000,
        session_duration_ms: 60_000,
        entry_page_path: '/',
        exit_page_path: '/',
        referrer_domain: visit.country === 'US' ? 'google.com' : 'x.com',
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
        computed_at: '2026-04-09 09:00:00.000',
      })),
    })

    await client.insert({
      table: 'revenue_attributions',
      format: 'JSONEachRow',
      values: CHARGES.filter((charge) => charge.visit !== undefined).map((charge) => {
        const visit = VISITS[charge.visit!]
        return {
          site_id: SITE,
          provider: 'stripe',
          object_id: charge.id,
          version: 1,
          occurred_at: charge.at,
          model_version: 1,
          window_days: 30,
          matched_via: 'client_reference',
          confidence: 'linked',
          identity_scope: 'anonymous_day',
          visitor_id: visit.visitor,
          user_id: '',
          ft_session_id: visit.id,
          ft_session_start: '2026-04-09 08:00:00.000',
          ft_referrer_domain: visit.country === 'US' ? 'google.com' : 'x.com',
          lt_session_id: visit.id,
          lt_session_start: '2026-04-09 08:00:00.000',
          lt_referrer_domain: visit.country === 'US' ? 'google.com' : 'x.com',
          touchpoint_count: 1,
          journey_truncated: 0,
          journey: '[]',
          computed_at: '2026-04-14 00:00:00.000',
        }
      }),
    })
  }, 180_000)

  afterAll(async () => {
    if (client) {
      await client.command({ query: `DROP DATABASE IF EXISTS ${database}` })
      await client.close()
    }
  })

  it('counts renewals and plan changes per UTC day, never one-offs, first payments or trials', async () => {
    const rows = await run('analytics.revenue_recurring_day', { from: FROM, to: TO })
    expect(byBucket(rows)).toEqual({
      // ch_renew and the late renewal; not the one-off or the first payment.
      '2026-04-10 00:00:00.000': 699 + 500,
      // The plan change; the trial is worth nothing, the unconverted renewal is
      // not money and the failed one moved none.
      '2026-04-11 00:00:00.000': 300,
      '2026-04-12 00:00:00.000': 699 + 1_299,
    })
  })

  it('buckets by the local day and hour, like the revenue it splits', async () => {
    const days = await run('analytics.revenue_recurring_day_local', {
      from: '2026-04-09T22:00:00.000Z',
      to: '2026-04-13T22:00:00.000Z',
      timezone: 'Europe/Berlin',
    })
    expect(byBucket(days)).toEqual({
      '2026-04-09 22:00:00.000': 699,
      // The late renewal is Berlin's 11 April.
      '2026-04-10 22:00:00.000': 500 + 300,
      '2026-04-11 22:00:00.000': 699 + 1_299,
    })

    const hours = await run('analytics.revenue_recurring_hour', {
      from: FROM,
      to: '2026-04-11T00:00:00.000Z',
      timezone: 'UTC',
    })
    expect(byBucket(hours)).toEqual({
      '2026-04-10 11:00:00.000': 699,
      '2026-04-10 23:00:00.000': 500,
    })
  })

  it('agrees exactly with the recurring revenue revenue by source reports', async () => {
    const buckets = await run('analytics.revenue_recurring_day', { from: FROM, to: TO })
    const sources = await run('analytics.revenue_attribution_last_referrer_domain', {
      from: FROM,
      to: TO,
    })
    const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0)
    const fromBuckets = sum(Object.values(byBucket(buckets)))
    expect(fromBuckets).toBe(699 + 500 + 300 + 699 + 1_299)
    expect(fromBuckets).toBe(sum(sources.map((row) => Number(row['recurring_revenue_minor']))))
  })

  it('splits the filtered timeseries the same way, for the selected visits only', async () => {
    const us = await run('analytics.filtered_revenue_timeseries_day', {
      from: FROM,
      to: TO,
      filters: filters([{ dimension: 'country', operator: 'is', values: ['US'] }]),
    })
    // US: the first payment and ch_renew on the 10th, the trial on the 11th,
    // ch_renew2 on the 12th, the first payment's refund on the 13th.
    expect(byBucket(us, 'charge_gross_minor')).toEqual({
      '2026-04-10 00:00:00.000': 699 + 699,
      '2026-04-11 00:00:00.000': 0,
      '2026-04-12 00:00:00.000': 699,
      '2026-04-13 00:00:00.000': 0,
    })
    expect(byBucket(us)).toEqual({
      '2026-04-10 00:00:00.000': 699,
      '2026-04-11 00:00:00.000': 0,
      '2026-04-12 00:00:00.000': 699,
      '2026-04-13 00:00:00.000': 0,
    })
    expect(byBucket(us, 'refund_minor')['2026-04-13 00:00:00.000']).toBe(699)

    const de = await run('analytics.filtered_revenue_timeseries_hour', {
      from: FROM,
      to: TO,
      timezone: 'UTC',
      filters: filters([{ dimension: 'country', operator: 'is', values: ['DE'] }]),
    })
    expect(byBucket(de)).toEqual({
      '2026-04-10 09:00:00.000': 0,
      '2026-04-10 23:00:00.000': 500,
      '2026-04-11 09:00:00.000': 300,
      '2026-04-12 15:00:00.000': 1_299,
    })
  })

  it('reads nothing from another site', async () => {
    const rows = await run('analytics.revenue_recurring_day', {
      site_id: OTHER_SITE,
      from: FROM,
      to: TO,
    })
    expect(byBucket(rows)).toEqual({ '2026-04-10 00:00:00.000': 77_777 })
    const own = await run('analytics.revenue_recurring_day', { from: FROM, to: TO })
    expect(byBucket(own)['2026-04-10 00:00:00.000']).toBe(699 + 500)
  })
})
