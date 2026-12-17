import { LINKING_EVENT_NAMES } from '@openanalytics/contracts'
import { sanitizeEventProperties, sanitizeUrl } from '@openanalytics/domain'
import { describe, expect, it } from 'vitest'
import { AnalyticsService } from '../../apps/api/src/analytics/service.ts'
import type { AnalyticsGateway, GatewayResult } from '../../apps/api/src/gateway-client.ts'
import { findOperation } from '../../apps/query-gateway/src/operations.ts'

/**
 * The success-page link is a linking signal, not a conversion the site
 * tracked. Three things follow, and each holds on the server whatever the
 * client was:
 *
 * 1. `checkout_id` is never part of a stored address, linking on or off.
 * 2. A site that redacts `checkout_id` stores it under no name at all.
 * 3. `oa:purchase` and `oa:checkout` are in no list or count of conversions,
 *    so a site that tracks its own purchase does not see every sale twice.
 */

const CHECKOUT_ID = '12345678-9abc-4def-8123-456789abcdef'

describe('checkout_id never reaches a stored address', () => {
  it('is dropped from the URL and reported as dropped, with every other key kept', () => {
    const sanitized = sanitizeUrl(
      `https://shop.example.com/thanks?plan=pro&checkout_id=${CHECKOUT_ID}&utm_source=x`,
    )
    expect(sanitized?.url).toBe('https://shop.example.com/thanks?plan=pro&utm_source=x')
    expect(sanitized?.query).toEqual({ plan: 'pro', utm_source: 'x' })
    expect(sanitized?.droppedQueryKeys).toEqual(['checkout_id'])
  })

  it('is dropped whatever its value and its case', () => {
    expect(sanitizeUrl('https://shop.example.com/thanks?Checkout_ID=abc')?.url).toBe(
      'https://shop.example.com/thanks',
    )
  })

  it('is not a sensitive property key: a site may send its own', () => {
    expect(sanitizeEventProperties('started_checkout', { checkout_id: 'abc' })).toEqual({
      checkout_id: 'abc',
    })
  })
})

describe('a site that redacts checkout_id', () => {
  const properties = { order_id: CHECKOUT_ID }

  it('stores no id on oa:purchase', () => {
    expect(
      sanitizeEventProperties('oa:purchase', properties, { redactQueryKeys: ['Checkout_Id '] }),
    ).toEqual({})
  })

  it('keeps it for a site that does not, and on every other event either way', () => {
    expect(sanitizeEventProperties('oa:purchase', properties)).toEqual(properties)
    expect(
      sanitizeEventProperties('oa:purchase', properties, { redactQueryKeys: ['ref'] }),
    ).toEqual(properties)
    // The reference from `oa.checkoutRef()` and the site's own conversion are
    // not query values.
    for (const name of ['oa:checkout', 'purchase']) {
      expect(
        sanitizeEventProperties(name, properties, { redactQueryKeys: ['checkout_id'] }),
      ).toEqual(properties)
    }
  })
})

describe('the linking events are in no list of conversions', () => {
  const SITE = '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77'
  const NOW = new Date('2026-07-23T14:40:00.000Z')

  class FakeGateway implements AnalyticsGateway {
    query<TRow = Record<string, unknown>>(operation: string): Promise<GatewayResult<TRow>> {
      const rows = (operation === 'analytics.freshness'
        ? [{ watermark: '2026-07-23 14:35:00.000', buckets: '42' }]
        : operation.startsWith('analytics.custom_event_samples')
          ? []
          : [
              ['purchase', '40'],
              ['oa:purchase', '40'],
              ['oa:checkout', '55'],
              ['datafast_alias', '50'],
              ['oa:outbound_link', '7'],
            ].map(([event_name, events]) => ({
              event_name,
              event_type:
                event_name === 'oa:outbound_link' || event_name === 'datafast_alias'
                  ? 'custom_event'
                  : 'conversion',
              events,
              billable_events: events,
              visitors: events,
            }))) as unknown as readonly TRow[]
      return Promise.resolve({
        operation,
        rows,
        meta: { row_count: rows.length, truncated: false, elapsed_ms: 1, cached: false },
      })
    }
  }

  it('names exactly the two events the tracker sends to link a payment', () => {
    expect([...LINKING_EVENT_NAMES].sort()).toEqual(['oa:checkout', 'oa:purchase'])
  })

  it('leaves them out of the custom-events report, and nothing else', async () => {
    const service = new AnalyticsService(new FakeGateway(), { now: () => NOW })
    const result = await service.customEvents({
      siteId: SITE,
      timezone: 'UTC',
      limit: 50,
      importPointer: null,
      from: '2026-07-23T00:00:00.000Z',
      to: '2026-07-23T12:00:00.000Z',
    })
    expect(result.items.map((row) => row.event_name)).toEqual(['purchase', 'oa:outbound_link'])
  })

  it('leaves them out of events-before-purchase, filtered and not', () => {
    for (const id of [
      'analytics.revenue_events_before_purchase',
      'analytics.filtered_revenue_events_before_purchase',
    ]) {
      const operation = findOperation(id)
      expect(operation, id).toBeDefined()
      expect(operation!.sql).toContain("er.name NOT IN ('oa:purchase', 'oa:checkout')")
    }
  })
})
