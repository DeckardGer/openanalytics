import type { AnalyticsFilter } from '@openanalytics/domain'
import { describe, expect, it } from 'vitest'
import { AnalyticsService, type RevenueRequest } from '../../apps/api/src/analytics/service.ts'
import {
  bindPublishedImport,
  bindCallerSignal,
  type AnalyticsGateway,
} from '../../apps/api/src/gateway-client.ts'

/**
 * Two things the api derived wrongly from what the gateway told it.
 *
 * 1. **The non-buyer baseline of events-before-purchase** was `visitors -
 *    payers`. A payer of the range need not be a visitor of it (a renewal
 *    credited to a visit from months ago, a purchase from a visit that began
 *    yesterday), so the difference subtracted people who were never counted
 *    and came out at zero or below, and every `non_buyer_rate` went null. The
 *    gateway now counts the baseline itself and the api uses that number.
 * 2. **A filtered funnel with money on its steps** resolved a channel clause
 *    over the funnel's own day of lookback, while the statement selects
 *    payments by visits up to 31 days before the range.
 */

const SITE = '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77'
const RANGE = { from: '2026-07-20T00:00:00.000Z', to: '2026-07-21T00:00:00.000Z', timezone: 'UTC' }
const NOW = new Date('2026-07-21T12:00:00.000Z')

function gatewayWith(answers: Record<string, unknown[]>) {
  const calls: { operation: string; params: Record<string, unknown> }[] = []
  const gateway: AnalyticsGateway = {
    query: <TRow = Record<string, unknown>>(operation: string, params?: unknown) => {
      calls.push({ operation, params: (params ?? {}) as Record<string, unknown> })
      const rows =
        operation === 'analytics.freshness'
          ? [{ watermark: '2026-07-21 11:50:00.000', buckets: '5' }]
          : (answers[operation] ?? [])
      return Promise.resolve({
        operation,
        rows: rows as TRow[],
        meta: { row_count: rows.length, truncated: false, cached: false, elapsed_ms: 1 },
      })
    },
  }
  return { gateway, calls }
}

const request = (filters?: AnalyticsFilter[]): RevenueRequest => ({
  siteId: SITE,
  ...RANGE,
  reportingCurrency: 'USD',
  connection: {
    provider: 'polar',
    connectionStatus: 'connected',
    lastSyncedAt: null,
    lastWebhookAt: null,
    rollupThrough: '2026-07-21T11:50:00.000Z',
  },
  filters,
})

describe('the non-buyer baseline is counted, not subtracted', () => {
  const EVENT = { event_name: 'signup', event_type: 'custom_event', buyers: '2', events: '2' }

  it('uses the gateway’s count when payers outnumber the visitors of the range', async () => {
    // Three visitors, five payers (two of them paid from visits before the
    // range), and one visitor who never paid. 3 - 5 is not a baseline.
    const { gateway } = gatewayWith({
      'analytics.revenue_events_before_purchase': [{ ...EVENT, non_buyer_visitors: '1' }],
      'analytics.revenue_purchase_population': [
        { buyers_total: '4', payers_total: '5', visitors_total: '3', non_buyers_total: '1' },
      ],
    })
    const service = new AnalyticsService(gateway, { now: () => NOW })
    const result = await service.revenueEventsBeforePurchase({
      ...request(),
      windowMs: 86_400_000,
      limit: 50,
    })
    expect(result.rows[0]?.non_buyer_visitors).toBe(1)
    expect(result.rows[0]?.non_buyer_rate).toBe(1)
    expect(result.rows[0]?.buyer_rate).toBe(0.5)
  })

  it('has no baseline rate when the count is zero', async () => {
    const { gateway } = gatewayWith({
      'analytics.revenue_events_before_purchase': [{ ...EVENT, non_buyer_visitors: '0' }],
      'analytics.revenue_purchase_population': [
        { buyers_total: '4', payers_total: '4', visitors_total: '9', non_buyers_total: '0' },
      ],
    })
    const service = new AnalyticsService(gateway, { now: () => NOW })
    const result = await service.revenueEventsBeforePurchase({
      ...request(),
      windowMs: 86_400_000,
      limit: 50,
    })
    expect(result.rows[0]?.non_buyer_rate).toBeNull()
  })

  it('never goes negative against a gateway that does not count it yet', async () => {
    const { gateway } = gatewayWith({
      'analytics.revenue_events_before_purchase': [{ ...EVENT, non_buyer_visitors: '1' }],
      'analytics.revenue_purchase_population': [
        { buyers_total: '4', payers_total: '5', visitors_total: '3' },
      ],
    })
    const service = new AnalyticsService(gateway, { now: () => NOW })
    const result = await service.revenueEventsBeforePurchase({
      ...request(),
      windowMs: 86_400_000,
      limit: 50,
    })
    expect(result.rows[0]?.non_buyer_rate).toBeNull()
  })
})

describe('a filtered funnel resolves a channel over what its payments can reach', () => {
  const CHANNEL: AnalyticsFilter[] = [
    { dimension: 'channel', operator: 'is', values: ['organic_search'] },
  ]
  const tuplesFrom = async (withRevenue: boolean): Promise<unknown> => {
    const { gateway, calls } = gatewayWith({
      'analytics.session_source_tuples': [
        { referrer_domain: 'google.com', utm_source: '', utm_medium: '', sessions: '3' },
      ],
    })
    const service = new AnalyticsService(gateway, { now: () => NOW })
    await service.funnel({
      siteId: SITE,
      ...RANGE,
      scope: 'visitor',
      steps: ['page:/pricing', 'page:/checkout'],
      windowMs: 86_400_000,
      withRevenue,
      filters: CHANNEL,
      importPointer: null,
    } as Parameters<AnalyticsService['funnel']>[0])
    return calls.find((call) => call.operation === 'analytics.session_source_tuples')?.params[
      'from'
    ]
  }

  it('reaches 31 days back when money is read on the steps', async () => {
    expect(await tuplesFrom(true)).toBe('2026-06-19T00:00:00.000Z')
  })

  it('keeps the funnel’s own day of lookback when it is not', async () => {
    expect(await tuplesFrom(false)).toBe('2026-07-19T00:00:00.000Z')
  })
})

it('marks reconstructed visitor, funnel and revenue traffic, leaving live money alone', async () => {
  const { gateway, calls } = gatewayWith({
    'analytics.payment_source_tuples': [
      { referrer_domain: 'google.com', utm_source: '', utm_medium: '' },
    ],
  })
  const service = new AnalyticsService(gateway, { now: () => NOW })
  const req = { ...request(), importPointer: null, limit: 5, includeRevenue: false }
  await bindCallerSignal()(
    { req: { raw: new Request('https://example.org') } } as Parameters<
      ReturnType<typeof bindCallerSignal>
    >[0],
    async () => {
      bindPublishedImport({
        siteId: SITE,
        publishedImportRunId: SITE,
        importCutoverDate: '2026-07-21',
        historyTimezone: 'UTC',
      })
      const results = await Promise.all([
        service.funnel({
          ...req,
          scope: 'visitor',
          steps: ['/a', '/b'],
          windowMs: 86400000,
          withRevenue: false,
        }),
        service.visitorSearch({ ...req, kind: 'recent', filters: [] }),
        service.visitorProfile({ ...req, visitor: 'v1', includeMoneyRows: false }),
        service.recentVisitors(req),
        service.visitorTrail({ ...req, visitor: 'v1' }),
        service.revenueEventsBeforePurchase({ ...req, windowMs: 86400000 }),
      ])
      const money = await service.revenueSegments({
        ...req,
        limit: 20,
        filters: [{ dimension: 'channel', operator: 'is', values: ['organic_search'] }],
      })
      expect(money.meta.data_sources).toEqual(['live'])
      expect(
        calls.find((c) => c.operation === 'analytics.filtered_revenue_segment_totals')?.params[
          'filters'
        ],
      ).toEqual([{ dimension: 'source_tuple', operator: 'is', values: ['google.com\u001f\u001f'] }])
      for (const { meta } of results)
        expect.soft(meta).toMatchObject({ data_sources: ['imported'], reconstructed: true })
    },
  )
})
