import {
  FILTER_DIMENSIONS,
  MAX_EVENT_FILTER_CLAUSES,
  MAX_FILTER_CLAUSES,
  MAX_FILTER_TOTAL_LENGTH,
  MAX_FILTER_VALUES,
  normalizeFilters,
  operatorsFor,
  parseAnalyticsFilters,
  resolveChannelFilters,
  serializeAnalyticsFilters,
  sessionMatchesFilters,
  sourceTupleKey,
  type AnalyticsFilter,
  type FilterSubject,
} from '@openanalytics/domain'
import { describe, expect, it } from 'vitest'

/**
 * The filter grammar's vocabulary, operators and semantics.
 *
 * `analytics-filters-and-entry-exit.test.ts` pins the routing decisions; this
 * file pins what a clause MEANS, against `sessionMatchesFilters` — the same
 * reference the ClickHouse suite compares the gateway's statement with.
 */

function parse(clauses: unknown) {
  return parseAnalyticsFilters(JSON.stringify(clauses))
}

function accepted(clauses: unknown): readonly AnalyticsFilter[] {
  const parsed = parse(clauses)
  if (!parsed.ok) throw new Error(`expected acceptance, got: ${parsed.message}`)
  return parsed.filters
}

function refused(clauses: unknown) {
  const parsed = parse(clauses)
  if (parsed.ok) throw new Error('expected a refusal')
  return parsed
}

describe('the vocabulary', () => {
  it('names every dimension a dashboard row can be', () => {
    expect(FILTER_DIMENSIONS).toEqual([
      'referrer_domain',
      'channel',
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_term',
      'utm_content',
      'country',
      'city',
      'device_type',
      'browser',
      'os',
      'entry_page',
      'exit_page',
      'page',
      'hostname',
      'event',
      'visitor_type',
      'datacenter',
    ])
  })

  it('accepts each dimension with each operator it takes', () => {
    for (const dimension of FILTER_DIMENSIONS) {
      for (const operator of operatorsFor(dimension)) {
        const value =
          dimension === 'channel'
            ? 'paid'
            : dimension === 'visitor_type'
              ? 'new'
              : dimension === 'datacenter'
                ? 'marked'
                : 'x'
        expect(accepted([{ dimension, operator, values: [value] }])).toEqual([
          { dimension, operator, values: [value] },
        ])
      }
    }
  })

  it('refuses a dimension it does not have by name, including the internal one', () => {
    expect(refused([{ dimension: 'region', values: ['CA'] }]).dimension).toBe('region')
    // `source_tuple` is what a channel clause becomes on its way to the
    // gateway. A caller naming it directly would be choosing tuples the
    // classifier never saw.
    expect(refused([{ dimension: 'source_tuple', values: ['a'] }]).dimension).toBe('source_tuple')
  })

  it('reads the first grammar’s eq and in as is', () => {
    expect(accepted([{ dimension: 'country', operator: 'eq', values: ['US'] }])).toEqual([
      { dimension: 'country', operator: 'is', values: ['US'] },
    ])
    expect(accepted([{ dimension: 'country', operator: 'in', values: ['US', 'CA'] }])).toEqual([
      { dimension: 'country', operator: 'is', values: ['CA', 'US'] },
    ])
    // No operator at all was `in`, and still is.
    expect(accepted([{ dimension: 'country', values: ['US'] }])[0]?.operator).toBe('is')
  })

  it('takes only is and is_not on a channel, and only a real channel', () => {
    const contains = refused([{ dimension: 'channel', operator: 'contains', values: ['paid'] }])
    expect(contains.operator).toBe('contains')
    expect(contains.supported).toEqual(['is', 'is_not'])
    expect(refused([{ dimension: 'channel', values: ['carrier_pigeon'] }]).supported).toContain(
      'organic_search',
    )
  })

  it('takes the empty value only where it names something', () => {
    // No referrer is Direct, and `is ""` is how Direct is asked for.
    expect(accepted([{ dimension: 'referrer_domain', values: [''] }])).toHaveLength(1)
    expect(refused([{ dimension: 'referrer_domain', operator: 'contains', values: [''] }]).ok).toBe(
      false,
    )
    expect(refused([{ dimension: 'page', values: [''] }]).ok).toBe(false)
    expect(refused([{ dimension: 'event', values: [''] }]).ok).toBe(false)
  })

  it('takes one property condition, on an event clause only', () => {
    expect(accepted([{ dimension: 'event', values: ['signup'], where: { plan: 'pro' } }])).toEqual([
      {
        dimension: 'event',
        operator: 'is',
        values: ['signup'],
        where: { key: 'plan', value: 'pro' },
      },
    ])
    expect(
      refused([{ dimension: 'page', values: ['/a'], where: { plan: 'pro' } }]).message,
    ).toMatch(/only event/)
    expect(
      refused([{ dimension: 'event', values: ['signup'], where: { plan: 'pro', tier: '1' } }])
        .message,
    ).toMatch(/exactly one/)
    expect(
      refused([{ dimension: 'event', values: ['signup'], where: { oa_internal: 'x' } }]).ok,
    ).toBe(false)
    expect(refused([{ dimension: 'event', values: ['signup'], where: { plan: 3 } }]).ok).toBe(false)
  })

  /**
   * Selecting on a linking hint is returning it. Output drops `order_id`, a
   * checkout reference and their kin from every read
   * (`propertiesForOutput`), because each ties a pseudonymous visitor to a
   * record on a payment provider's side. A filter that may compare against
   * them hands the same link back by membership: someone who knows an order
   * number filters the visitor list on it and is left with the one visitor
   * who placed that order.
   */
  it('refuses a property condition on a linking hint, by key or by value', () => {
    const condition = (where: Record<string, string>) => [
      { dimension: 'event', values: ['purchase'], where },
    ]
    for (const key of [
      'order_id',
      'orderId',
      'Order-ID',
      'internal_order_id',
      'checkout_session_id',
      'checkout_ref',
      'client_reference_id',
      'payment_intent',
      'transaction_id',
      'customer_id',
      'subscription_id',
    ]) {
      const refusal = refused(condition({ [key]: 'ord_10042' }))
      expect(refusal.ok, key).toBe(false)
      expect(refusal.message, key).toMatch(/linking hint/)
      expect(refusal.dimension).toBe('event')
      // The refusal names the key and never repeats the value: the value is
      // the reference, and a refusal is logged.
      expect(refusal.message).not.toContain('ord_10042')
    }

    // A checkout reference is a linking hint under any key.
    const reference = 'oa_3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77'
    const byValue = refused(condition({ plan: reference }))
    expect(byValue.ok).toBe(false)
    expect(byValue.message).toMatch(/linking hint/)
    expect(byValue.message).not.toContain(reference)
    expect(refused(condition({ note: `  ${reference.toUpperCase()} ` })).ok).toBe(false)

    // Ordinary properties, including ones that merely look id-like.
    expect(accepted(condition({ plan: 'pro' }))).toHaveLength(1)
    expect(accepted(condition({ product_id: 'sku_1' }))).toHaveLength(1)
    expect(accepted(condition({ variant: 'oa_blue' }))).toHaveLength(1)
  })

  it('refuses a field it does not know rather than ignoring it', () => {
    expect(refused([{ dimension: 'page', values: ['/a'], regex: true }]).message).toMatch(/regex/)
  })
})

describe('the caps', () => {
  it('caps clauses, event-scoped clauses, values and total size', () => {
    const many = Array.from({ length: MAX_FILTER_CLAUSES + 1 }, (_, index) => ({
      dimension: 'utm_campaign',
      operator: 'contains',
      values: [`c${index}`],
    }))
    expect(refused(many).message).toMatch(/at most 10 clauses/)

    const pages = Array.from({ length: MAX_EVENT_FILTER_CLAUSES + 1 }, (_, index) => ({
      dimension: 'page',
      values: [`/p${index}`],
    }))
    expect(refused(pages).message).toMatch(/at most 4 clauses on page, hostname, event/)

    const values = Array.from({ length: MAX_FILTER_VALUES + 1 }, (_, index) => `v${index}`)
    expect(refused([{ dimension: 'city', values }]).message).toMatch(/at most 20 values/)

    const long = 'x'.repeat(250)
    const heavy = Array.from({ length: 2 }, (_, clause) => ({
      dimension: 'utm_content',
      operator: 'contains',
      values: Array.from({ length: 10 }, (_, index) => `${long}${clause}${index}`),
    }))
    expect(10 * 2 * 252).toBeGreaterThan(MAX_FILTER_TOTAL_LENGTH)
    expect(refused(heavy).message).toMatch(/total at most 4096/)
  })

  it('applies the value cap after merging, because merging is what exceeds it', () => {
    const half = (offset: number) => ({
      dimension: 'country',
      values: Array.from({ length: 15 }, (_, index) => `C${offset + index}`),
    })
    expect(refused([half(0), half(100)]).message).toMatch(/at most 20 values/)
  })
})

describe('normalization', () => {
  it('merges repeated positive clauses on a session attribute into one OR', () => {
    expect(
      accepted([
        { dimension: 'country', values: ['US'] },
        { dimension: 'country', values: ['CA'] },
      ]),
    ).toEqual([{ dimension: 'country', operator: 'is', values: ['CA', 'US'] }])
  })

  it('keeps repeated positive clauses on an event-scoped dimension as two requirements', () => {
    expect(
      accepted([
        { dimension: 'page', values: ['/signup'] },
        { dimension: 'page', values: ['/pricing'] },
      ]),
    ).toEqual([
      { dimension: 'page', operator: 'is', values: ['/pricing'] },
      { dimension: 'page', operator: 'is', values: ['/signup'] },
    ])
  })

  it('merges repeated negative clauses everywhere, because the answer is the same', () => {
    expect(
      accepted([
        { dimension: 'page', operator: 'is_not', values: ['/b'] },
        { dimension: 'page', operator: 'is_not', values: ['/a'] },
      ]),
    ).toEqual([{ dimension: 'page', operator: 'is_not', values: ['/a', '/b'] }])
  })

  it('keeps repeated contains clauses apart and drops an exact duplicate', () => {
    expect(
      accepted([
        { dimension: 'utm_campaign', operator: 'contains', values: ['spring'] },
        { dimension: 'utm_campaign', operator: 'contains', values: ['2026'] },
        { dimension: 'utm_campaign', operator: 'contains', values: ['spring'] },
      ]),
    ).toEqual([
      { dimension: 'utm_campaign', operator: 'contains', values: ['2026'] },
      { dimension: 'utm_campaign', operator: 'contains', values: ['spring'] },
    ])
  })

  it('is one form whatever order the clauses were written in', () => {
    const clauses: AnalyticsFilter[] = [
      {
        dimension: 'event',
        operator: 'is',
        values: ['signup'],
        where: { key: 'plan', value: 'a' },
      },
      { dimension: 'page', operator: 'not_contains', values: ['/admin'] },
      { dimension: 'country', operator: 'is_not', values: ['US'] },
      { dimension: 'country', operator: 'is', values: ['DE', 'AT'] },
      { dimension: 'referrer_domain', operator: 'contains', values: ['google'] },
    ]
    const forward = normalizeFilters(clauses)
    expect(normalizeFilters([...clauses].reverse())).toEqual(forward)
    expect(forward.map((clause) => `${clause.dimension}:${clause.operator}`)).toEqual([
      'referrer_domain:contains',
      'country:is',
      'country:is_not',
      'page:not_contains',
      'event:is',
    ])
  })

  it('round-trips through its own wire form', () => {
    const filters = accepted([
      { dimension: 'event', values: ['signup'], where: { plan: 'pro' } },
      { dimension: 'city', operator: 'is_not', values: ["N'Djamena", 'Saint-Étienne'] },
    ])
    expect(parseAnalyticsFilters(serializeAnalyticsFilters(filters))).toEqual({ ok: true, filters })
  })
})

describe('what a clause means', () => {
  const session: FilterSubject = {
    attributes: {
      referrer_domain: 'news.ycombinator.com',
      utm_source: 'Newsletter',
      utm_medium: 'email',
      country: 'DE',
      device_type: 'mobile',
      browser: 'Safari',
      entry_page: '/blog/launch',
      exit_page: '/pricing',
    },
    events: [
      { type: 'page_view', pagePath: '/blog/launch', hostname: 'example.com' },
      { type: 'page_view', pagePath: '/pricing', hostname: 'example.com' },
      { type: 'custom_event', name: 'signup', properties: { plan: 'pro', seats: 3 } },
    ],
  }
  const selects = (...filters: AnalyticsFilter[]) => sessionMatchesFilters(session, filters)

  it('compares a session attribute exactly for is and case-insensitively for contains', () => {
    expect(selects({ dimension: 'country', operator: 'is', values: ['DE'] })).toBe(true)
    expect(selects({ dimension: 'country', operator: 'is', values: ['de'] })).toBe(false)
    expect(selects({ dimension: 'utm_source', operator: 'contains', values: ['newsLETTER'] })).toBe(
      true,
    )
    expect(selects({ dimension: 'browser', operator: 'not_contains', values: ['safari'] })).toBe(
      false,
    )
  })

  it('treats the values of one clause as an OR and a negative clause as none-of', () => {
    expect(selects({ dimension: 'country', operator: 'is', values: ['US', 'DE'] })).toBe(true)
    expect(selects({ dimension: 'country', operator: 'is_not', values: ['US', 'DE'] })).toBe(false)
    expect(selects({ dimension: 'country', operator: 'is_not', values: ['US', 'FR'] })).toBe(true)
  })

  it('reads an absent attribute as the empty value, which is what Direct is', () => {
    const direct: FilterSubject = { attributes: {}, events: [] }
    expect(
      sessionMatchesFilters(direct, [
        { dimension: 'referrer_domain', operator: 'is', values: [''] },
      ]),
    ).toBe(true)
    expect(
      sessionMatchesFilters(direct, [
        { dimension: 'referrer_domain', operator: 'contains', values: ['g'] },
      ]),
    ).toBe(false)
  })

  it('makes a page clause existential: viewed at least once', () => {
    expect(selects({ dimension: 'page', operator: 'is', values: ['/pricing'] })).toBe(true)
    expect(selects({ dimension: 'page', operator: 'is', values: ['/docs'] })).toBe(false)
    expect(selects({ dimension: 'page', operator: 'contains', values: ['/BLOG'] })).toBe(true)
  })

  it('makes page is not mean never viewed, not viewed something else', () => {
    // The session viewed /blog/launch as well, and under the other reading
    // that would be enough. It is not.
    expect(selects({ dimension: 'page', operator: 'is_not', values: ['/pricing'] })).toBe(false)
    expect(selects({ dimension: 'page', operator: 'is_not', values: ['/docs'] })).toBe(true)
    expect(selects({ dimension: 'page', operator: 'not_contains', values: ['/blog'] })).toBe(false)
  })

  it('requires both of two positive page clauses', () => {
    const viewed = (path: string): AnalyticsFilter => ({
      dimension: 'page',
      operator: 'is',
      values: [path],
    })
    expect(selects(viewed('/pricing'), viewed('/blog/launch'))).toBe(true)
    expect(selects(viewed('/pricing'), viewed('/docs'))).toBe(false)
  })

  it('matches an event by name for any custom event, never a page view', () => {
    expect(selects({ dimension: 'event', operator: 'is', values: ['signup'] })).toBe(true)
    expect(selects({ dimension: 'event', operator: 'is', values: ['/pricing'] })).toBe(false)
    expect(selects({ dimension: 'event', operator: 'is_not', values: ['signup'] })).toBe(false)
    expect(selects({ dimension: 'event', operator: 'is_not', values: ['purchase'] })).toBe(true)
  })

  it('compares an event property as text, like a funnel step', () => {
    const signup = (key: string, value: string): AnalyticsFilter => ({
      dimension: 'event',
      operator: 'is',
      values: ['signup'],
      where: { key, value },
    })
    expect(selects(signup('plan', 'pro'))).toBe(true)
    expect(selects(signup('plan', 'free'))).toBe(false)
    expect(selects(signup('seats', '3'))).toBe(true)
    expect(selects(signup('missing', ''))).toBe(false)
    // Never fired signup with plan=free — true, although it did fire signup.
    expect(selects({ ...signup('plan', 'free'), operator: 'is_not' })).toBe(true)
  })

  it('matches a hostname against the page views’ hosts', () => {
    expect(selects({ dimension: 'hostname', operator: 'is', values: ['example.com'] })).toBe(true)
    expect(
      selects({ dimension: 'hostname', operator: 'is_not', values: ['app.example.com'] }),
    ).toBe(true)
  })

  it('classifies the entry tuple for a channel, with the Sources card’s own rule', () => {
    // utm_medium=email outranks the referrer: this visit is Email, not Referral.
    expect(selects({ dimension: 'channel', operator: 'is', values: ['email'] })).toBe(true)
    expect(selects({ dimension: 'channel', operator: 'is', values: ['referral'] })).toBe(false)
    expect(selects({ dimension: 'channel', operator: 'is_not', values: ['email'] })).toBe(false)
  })

  it('combines clauses with AND', () => {
    expect(
      selects(
        { dimension: 'country', operator: 'is', values: ['DE'] },
        { dimension: 'page', operator: 'is', values: ['/pricing'] },
        { dimension: 'event', operator: 'is_not', values: ['purchase'] },
      ),
    ).toBe(true)
    expect(
      selects(
        { dimension: 'country', operator: 'is', values: ['DE'] },
        { dimension: 'device_type', operator: 'is', values: ['desktop'] },
      ),
    ).toBe(false)
  })
})

describe('resolving a channel clause', () => {
  const tuples = [
    { referrerDomain: 'google.com', utmSource: '', utmMedium: '' },
    { referrerDomain: 'google.com', utmSource: 'google', utmMedium: 'cpc' },
    { referrerDomain: '', utmSource: '', utmMedium: '' },
    { referrerDomain: 'news.ycombinator.com', utmSource: '', utmMedium: '' },
  ]

  it('becomes the entry tuples that classify to it, and nothing else changes', () => {
    const resolved = resolveChannelFilters(
      [
        { dimension: 'channel', operator: 'is', values: ['organic_search', 'direct'] },
        { dimension: 'country', operator: 'is', values: ['DE'] },
      ],
      tuples,
    )
    expect(resolved).toEqual([
      {
        dimension: 'source_tuple',
        operator: 'is',
        values: [sourceTupleKey(tuples[2]!), sourceTupleKey(tuples[0]!)].sort(),
      },
      { dimension: 'country', operator: 'is', values: ['DE'] },
    ])
  })

  it('keeps a channel nothing belongs to as an empty list, not as no clause', () => {
    // Dropping it would turn "only Affiliate" into "everything".
    expect(
      resolveChannelFilters(
        [{ dimension: 'channel', operator: 'is', values: ['affiliate'] }],
        tuples,
      ),
    ).toEqual([{ dimension: 'source_tuple', operator: 'is', values: [] }])
  })
})
