import { describe, expect, it } from 'vitest'
import type { AnalyticsFilter } from '@openanalytics/domain'
import type { AnalyticsGateway } from '../../apps/api/src/gateway-client.ts'
import { AnalyticsService, type RevenueRequest } from '../../apps/api/src/analytics/service.ts'
import { findOperation } from '../../apps/query-gateway/src/operations.ts'

/**
 * The api and the gateway agree on every filtered revenue read.
 *
 * The route suites answer the api from a stub gateway, which accepts whatever
 * it is handed, and the ClickHouse suite calls the gateway's operations
 * directly. Neither would notice the api naming an operation the gateway does
 * not have, or sending one a parameter its strict schema refuses — and that is
 * a `400` on a working dashboard the first time somebody adds a filter chip.
 *
 * So every revenue read is driven here through the real service with a
 * gateway that BINDS each request with the real operation: an unknown id, a
 * missing parameter or an unexpected one fails the read.
 */

const SITE = '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77'

function recordingGateway(): { gateway: AnalyticsGateway; operations: string[] } {
  const operations: string[] = []
  const gateway: AnalyticsGateway = {
    query: <TRow = Record<string, unknown>>(operation: string, params?: unknown) => {
      const definition = findOperation(operation)
      if (definition === undefined) throw new Error(`the gateway has no operation ${operation}`)
      // Throws on a parameter the operation's schema refuses, and on a
      // placeholder left unbound.
      definition.bindParams(params)
      operations.push(operation)
      const rows: unknown[] =
        operation === 'analytics.freshness'
          ? [{ watermark: '2026-07-20 09:00:00.000', buckets: '5' }]
          : operation === 'analytics.session_source_tuples'
            ? [{ referrer_domain: 'google.com', utm_source: '', utm_medium: '', sessions: '3' }]
            : operation.includes('revenue_segment_totals')
              ? // Enough buyers for the ranked segments read to be sent too.
                [{ visitors: '900', buyers: '40', orders: '40', revenue_minor: '90000' }]
              : operation.includes('revenue_attribution_') && !operation.includes('visitors')
                ? [{ value: 'google.com', revenue_minor: '9000', orders: '3', buyers: '3' }]
                : []
      return Promise.resolve({
        operation,
        rows: rows as TRow[],
        meta: { row_count: rows.length, truncated: false, cached: false, elapsed_ms: 1 },
      })
    },
  }
  return { gateway, operations }
}

const FILTERS: Record<string, AnalyticsFilter[]> = {
  'a session attribute': [{ dimension: 'country', operator: 'is', values: ['US'] }],
  'an event-scoped clause': [
    {
      dimension: 'event',
      operator: 'is',
      values: ['signup'],
      where: { key: 'plan', value: 'pro' },
    },
  ],
  'a channel': [{ dimension: 'channel', operator: 'is', values: ['organic_search'] }],
}

/** Ranges that resolve to each revenue grain: hour, local day and UTC day. */
const RANGES: Record<string, { from: string; to: string; timezone: string }> = {
  'one day (hour grain)': {
    from: '2026-07-20T00:00:00.000Z',
    to: '2026-07-21T00:00:00.000Z',
    timezone: 'UTC',
  },
  'three weeks in a non-UTC zone (local days)': {
    from: '2026-06-30T22:00:00.000Z',
    to: '2026-07-20T22:00:00.000Z',
    timezone: 'Europe/Berlin',
  },
  'ninety UTC days': {
    from: '2026-04-21T00:00:00.000Z',
    to: '2026-07-20T00:00:00.000Z',
    timezone: 'UTC',
  },
}

describe('filtered revenue reads, bound by the real gateway operations', () => {
  for (const [rangeLabel, range] of Object.entries(RANGES)) {
    for (const [filterLabel, filters] of Object.entries(FILTERS)) {
      it(`${rangeLabel}, ${filterLabel}`, async () => {
        const { gateway, operations } = recordingGateway()
        const service = new AnalyticsService(gateway, {
          now: () => new Date('2026-07-20T12:00:00.000Z'),
        })
        const req: RevenueRequest = {
          siteId: SITE,
          ...range,
          reportingCurrency: 'USD',
          connection: {
            provider: 'stripe',
            connectionStatus: 'connected',
            lastSyncedAt: null,
            lastWebhookAt: null,
            rollupThrough: '2026-07-20T11:50:00.000Z',
          },
          filters,
        }

        const summary = await service.revenueSummary({ ...req, compare: true })
        expect(summary.meta.revenue?.filter?.basis).toBe('last_touch_visit')
        await service.revenueTimeseries(req)
        await service.revenueTransactions({ ...req, cursor: null, limit: 50 })
        for (const touch of ['first', 'last'] as const) {
          for (const dimension of [
            'referrer_domain',
            'utm_source',
            'utm_medium',
            'utm_campaign',
            'entry_page',
          ] as const) {
            await service.revenueAttribution({ ...req, touch, dimension, limit: 100 })
          }
        }
        await service.revenueEventsBeforePurchase({ ...req, windowMs: 7 * 86_400_000, limit: 50 })
        await service.revenueSegments({ ...req, limit: 100 })
        await service.lifetimeValue(req)
        for (const dimension of [
          'channel',
          'referrer_domain',
          'utm_source',
          'utm_medium',
          'utm_campaign',
          'entry_page',
          'country',
          'device',
        ] as const) {
          await service.lifetimeValueAcquisition({ ...req, dimension, limit: 100 })
        }

        // Every statement issued for a filtered read is a filtered twin, the
        // left-out count, the channel resolution or the freshness probe:
        // never the unfiltered statement under a filtered heading.
        const unfiltered = operations.filter(
          (operation) =>
            !operation.startsWith('analytics.filtered_') &&
            operation !== 'analytics.revenue_filter_left_out' &&
            operation !== 'analytics.session_source_tuples' &&
            operation !== 'analytics.freshness',
        )
        expect(unfiltered).toEqual([])
        expect(operations).toContain('analytics.revenue_filter_left_out')
        expect(operations).toContain('analytics.filtered_revenue_segments')
      })
    }
  }

  it('binds the filtered cohort table over whole months inside the cap', async () => {
    const { gateway, operations } = recordingGateway()
    const service = new AnalyticsService(gateway, {
      now: () => new Date('2026-07-20T12:00:00.000Z'),
    })
    await service.lifetimeValueCohorts({
      siteId: SITE,
      from: '2026-06-01T00:00:00.000Z',
      to: '2026-08-01T00:00:00.000Z',
      timezone: 'Europe/Berlin',
      reportingCurrency: 'USD',
      connection: {
        provider: 'stripe',
        connectionStatus: 'connected',
        lastSyncedAt: null,
        lastWebhookAt: null,
        rollupThrough: null,
      },
      filters: FILTERS['a session attribute'],
    })
    expect(operations).toContain('analytics.filtered_lifetime_value_cohorts')
    expect(operations).not.toContain('analytics.lifetime_value_cohorts')
  })
})
