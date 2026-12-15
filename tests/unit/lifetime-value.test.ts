import { describe, expect, it } from 'vitest'
import {
  EMPTY_LIFETIME_VALUE_COUNTS,
  LIFETIME_VALUE_PRIOR_K,
  buildLifetimeValueCohorts,
  isLifetimeValueAcquisitionDimension,
  lifetimeValueByChannel,
  lifetimeValueConfidence,
  lifetimeValueRatios,
  monthsBetween,
  rankLifetimeValueRows,
  smoothLifetimeValue,
  type LifetimeValueCounts,
} from '@openanalytics/domain'

/**
 * Lifetime value: the ratios, the smoothing toward the site's average, the
 * channel fold and the cohort table, as pure functions. The gateway's SQL is
 * proven against ClickHouse in tests/migration/query-gateway-lifetime-value.
 */

function counts(over: Partial<LifetimeValueCounts>): LifetimeValueCounts {
  return { ...EMPTY_LIFETIME_VALUE_COUNTS, ...over }
}

describe('lifetimeValueRatios', () => {
  it('divides the sums by customers and churn by subscribers', () => {
    expect(
      lifetimeValueRatios(
        counts({
          customers: 4,
          revenueMinor: 10_000,
          orders: 10,
          lifetimeDaysTotal: 120,
          subscribers: 2,
          activeSubscribers: 1,
          churnedSubscribers: 1,
        }),
      ),
    ).toEqual({
      averageLtvMinor: 2_500,
      averageOrders: 2.5,
      averageLifetimeDays: 30,
      churnShare: 0.5,
    })
  })

  it('is null rather than zero or infinite with nobody to divide by', () => {
    expect(lifetimeValueRatios(counts({}))).toEqual({
      averageLtvMinor: null,
      averageOrders: null,
      averageLifetimeDays: null,
      churnShare: null,
    })
    // Customers but no subscribers: a one-off shop has no churn, not 0% churn.
    expect(lifetimeValueRatios(counts({ customers: 3, revenueMinor: 30 })).churnShare).toBeNull()
  })
})

describe('smoothing and confidence', () => {
  it('pulls a small row toward the site average and barely moves a big one', () => {
    // One customer worth 100 against a site average of 20, k = 10.
    expect(smoothLifetimeValue(100, 1, 20)).toBeCloseTo((100 + 10 * 20) / 11)
    expect(smoothLifetimeValue(100_000, 1_000, 20)).toBeCloseTo((100_000 + 200) / 1_010)
    expect(smoothLifetimeValue(0, 0, 20)).toBe(20)
    expect(LIFETIME_VALUE_PRIOR_K).toBe(10)
  })

  it('bands confidence by customers: low under 5, high at 30', () => {
    expect(lifetimeValueConfidence(4)).toBe('low')
    expect(lifetimeValueConfidence(5)).toBe('medium')
    expect(lifetimeValueConfidence(29)).toBe('medium')
    expect(lifetimeValueConfidence(30)).toBe('high')
  })

  it('ranks by smoothed average, so one big spender does not top the list', () => {
    const site = counts({ customers: 100, revenueMinor: 100 * 5_000 })
    const ranked = rankLifetimeValueRows(
      [
        { ...counts({ customers: 1, revenueMinor: 30_000 }), value: 'lucky.example' },
        { ...counts({ customers: 60, revenueMinor: 60 * 9_000 }), value: 'steady.example' },
        { ...counts({ customers: 39, revenueMinor: 39 * 2_000 }), value: 'cheap.example' },
      ],
      site,
    )
    expect(ranked.map((row) => row.value)).toEqual([
      'steady.example',
      'lucky.example',
      'cheap.example',
    ])
    const lucky = ranked[1]
    expect(lucky?.averageLtvMinor).toBe(30_000)
    expect(lucky?.smoothedAverageLtvMinor).toBeCloseTo((30_000 + 10 * 5_000) / 11)
    expect(lucky?.confidence).toBe('low')
  })

  it('breaks ties by customers, then by value', () => {
    const site = counts({ customers: 10, revenueMinor: 1_000 })
    const ranked = rankLifetimeValueRows(
      [
        { ...counts({ customers: 2, revenueMinor: 200 }), value: 'b' },
        { ...counts({ customers: 2, revenueMinor: 200 }), value: 'a' },
        { ...counts({ customers: 4, revenueMinor: 400 }), value: 'c' },
      ],
      site,
    )
    expect(ranked.map((row) => row.value)).toEqual(['c', 'a', 'b'])
  })
})

describe('lifetimeValueByChannel', () => {
  it('folds the first-touch tuples with the Sources card classifier', () => {
    const rows = lifetimeValueByChannel([
      {
        ...counts({ customers: 2, revenueMinor: 200 }),
        referrerDomain: 'google.com',
        utmSource: '',
        utmMedium: '',
      },
      {
        ...counts({ customers: 1, revenueMinor: 50 }),
        referrerDomain: 'bing.com',
        utmSource: '',
        utmMedium: '',
      },
      {
        ...counts({ customers: 3, revenueMinor: 900 }),
        referrerDomain: 'google.com',
        utmSource: 'google',
        utmMedium: 'cpc',
      },
      {
        ...counts({ customers: 1, revenueMinor: 10 }),
        referrerDomain: '',
        utmSource: '',
        utmMedium: '',
      },
    ])
    const byValue = Object.fromEntries(rows.map((row) => [row.value, row]))
    expect(byValue['organic_search']).toMatchObject({ customers: 3, revenueMinor: 250 })
    expect(byValue['paid']).toMatchObject({ customers: 3, revenueMinor: 900 })
    expect(byValue['direct']).toMatchObject({ customers: 1, revenueMinor: 10 })
    expect(rows).toHaveLength(3)
  })
})

describe('dimensions', () => {
  it('knows the eight acquisition dimensions and nothing else', () => {
    for (const dimension of [
      'channel',
      'referrer_domain',
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'entry_page',
      'country',
      'device',
    ]) {
      expect(isLifetimeValueAcquisitionDimension(dimension)).toBe(true)
    }
    expect(isLifetimeValueAcquisitionDimension('utm_content')).toBe(false)
    expect(isLifetimeValueAcquisitionDimension(undefined)).toBe(false)
  })
})

describe('buildLifetimeValueCohorts', () => {
  it('runs cumulative revenue per customer across months and fills the gaps', () => {
    const cohorts = buildLifetimeValueCohorts({
      cells: [
        { cohort: '2026-01', offset: 0, revenueMinor: 3_000, payingCustomers: 3 },
        { cohort: '2026-01', offset: 2, revenueMinor: 1_500, payingCustomers: 1 },
        { cohort: '2026-02', offset: 0, revenueMinor: 1_000, payingCustomers: 1 },
        { cohort: '2026-02', offset: 1, revenueMinor: -400, payingCustomers: 0 },
      ],
      firstMonth: '2026-01',
      lastMonth: '2026-03',
      asOfMonth: '2026-03',
    })
    expect(cohorts.map((cohort) => [cohort.month, cohort.customers, cohort.months.length])).toEqual(
      [
        ['2026-01', 3, 3],
        ['2026-02', 1, 2],
        ['2026-03', 0, 1],
      ],
    )
    expect(cohorts[0]?.months).toEqual([
      {
        offset: 0,
        revenueMinor: 3_000,
        cumulativeRevenueMinor: 3_000,
        cumulativeRevenuePerCustomerMinor: 1_000,
        payingCustomers: 3,
      },
      {
        offset: 1,
        revenueMinor: 0,
        cumulativeRevenueMinor: 3_000,
        cumulativeRevenuePerCustomerMinor: 1_000,
        payingCustomers: 0,
      },
      {
        offset: 2,
        revenueMinor: 1_500,
        cumulativeRevenueMinor: 4_500,
        cumulativeRevenuePerCustomerMinor: 1_500,
        payingCustomers: 1,
      },
    ])
    // A refund in a later month brings the cumulative figure down.
    expect(cohorts[1]?.months[1]?.cumulativeRevenuePerCustomerMinor).toBe(600)
    // A cohort nobody joined has no per-customer figure, not a zero.
    expect(cohorts[2]?.months[0]?.cumulativeRevenuePerCustomerMinor).toBeNull()
  })

  it('stops at the read month and at the month cap, across a year end', () => {
    const cohorts = buildLifetimeValueCohorts({
      cells: [],
      firstMonth: '2025-11',
      lastMonth: '2026-02',
      asOfMonth: '2026-01',
      maxMonths: 1,
    })
    expect(cohorts.map((cohort) => [cohort.month, cohort.months.map((m) => m.offset)])).toEqual([
      ['2025-11', [0, 1]],
      ['2025-12', [0, 1]],
      ['2026-01', [0]],
    ])
  })

  it('lists months inclusively and refuses anything that is not a month', () => {
    expect(monthsBetween('2025-12', '2026-02')).toEqual(['2025-12', '2026-01', '2026-02'])
    expect(() => monthsBetween('2025-12-01', '2026-02')).toThrow()
  })
})
