import { classifyChannel, type Channel } from './channel.ts'

/**
 * Customer lifetime value: what the customers a range acquired have paid so
 * far, and which traffic brought the ones worth the most (Perier fork).
 *
 * The gateway reads the money facts per customer (`revenue_events.
 * customer_hash`, the site-scoped pseudonym of the provider's customer id)
 * and returns counts and sums; this module is the arithmetic over those, so
 * the card, the read route and the MCP tool share one definition of every
 * ratio.
 *
 * ## Realised, never predicted
 *
 * Lifetime value here is **revenue to date**: the reporting-currency gross of
 * a customer's charges, minus their refunds and the disputes held or lost,
 * from their first payment up to the moment of the read. Nothing is
 * extrapolated. A customer acquired last week has a week's worth of value,
 * and the cohort table is where that is read in context.
 *
 * ## Smoothing
 *
 * An average over three customers is mostly the three customers. Each
 * acquisition row's average is pulled toward the site's own average by an
 * additive prior worth `k` customers, the same empirical-Bayes shrinkage the
 * revenue segments use:
 *
 *     smoothed = (revenue + k * site_average) / (customers + k)
 *
 * with `k = LIFETIME_VALUE_PRIOR_K = 10`. Much smaller than the segments' 200
 * because the unit is a paying customer, not a visit: ten customers is already
 * a real sample of what a channel's buyers spend.
 */

/** How many customers' worth of weight the site-wide average carries. */
export const LIFETIME_VALUE_PRIOR_K = 10

/** The confidence band edges, in customers: `low` under 5, `high` at 30 or more. */
export const LIFETIME_VALUE_CONFIDENCE_EDGES = {
  lowCustomers: 5,
  highCustomers: 30,
} as const

/**
 * Longest first-purchase range a lifetime value read covers, in days: ten
 * years, the day-rollup span, so "all time" fits. The range only selects the
 * customers; their revenue is read to date whatever it is.
 */
export const LIFETIME_VALUE_MAX_SPAN_DAYS = 3_660

/** Most first-purchase months one cohort table covers, and most months after each. */
export const LIFETIME_VALUE_COHORT_MAX_MONTHS = 24

/**
 * What a customer can be grouped by: the first touch of the charge that
 * acquired them. `channel` is computed from the first touch's referrer, utm
 * source and utm medium by `classifyChannel`, the Sources card's own rule;
 * `country` and `device` are the first-touch session's.
 */
export const LIFETIME_VALUE_ACQUISITION_DIMENSIONS = [
  'channel',
  'referrer_domain',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'entry_page',
  'country',
  'device',
] as const
export type LifetimeValueAcquisitionDimension =
  (typeof LIFETIME_VALUE_ACQUISITION_DIMENSIONS)[number]

export function isLifetimeValueAcquisitionDimension(
  value: unknown,
): value is LifetimeValueAcquisitionDimension {
  return (
    typeof value === 'string' &&
    (LIFETIME_VALUE_ACQUISITION_DIMENSIONS as readonly string[]).includes(value)
  )
}

export type LifetimeValueConfidence = 'low' | 'medium' | 'high'

/**
 * Sums over a set of customers, as the gateway returns them. Every field is a
 * sum, so two sets merge by addition (`mergeLifetimeValueCounts`) — which is
 * how channel rows are built from the referrer × utm tuples under them.
 */
export interface LifetimeValueCounts {
  customers: number
  /** Revenue to date, reporting currency, minor units: charges − refunds − disputes. */
  revenueMinor: number
  /** Paid charges, every purchase kind (renewals included). */
  orders: number
  /** Sum of each customer's lifetime in days (see `averageLifetimeDays`). */
  lifetimeDaysTotal: number
  /** Customers with at least one subscription that started paying. */
  subscribers: number
  /** Of `subscribers`, those with a paying subscription at the read instant. */
  activeSubscribers: number
  /** `subscribers - activeSubscribers`. */
  churnedSubscribers: number
  /** MRR of those customers' subscriptions at the read instant. */
  mrrMinor: number
  /** Money objects with no usable exchange rate, missing from `revenueMinor`. */
  unconvertedPayments: number
}

export const EMPTY_LIFETIME_VALUE_COUNTS: Readonly<LifetimeValueCounts> = Object.freeze({
  customers: 0,
  revenueMinor: 0,
  orders: 0,
  lifetimeDaysTotal: 0,
  subscribers: 0,
  activeSubscribers: 0,
  churnedSubscribers: 0,
  mrrMinor: 0,
  unconvertedPayments: 0,
})

export interface LifetimeValueRatios {
  /** `revenueMinor / customers`, unrounded; null with no customers. */
  averageLtvMinor: number | null
  /** `orders / customers`; null with no customers. */
  averageOrders: number | null
  /** `lifetimeDaysTotal / customers`; null with no customers. */
  averageLifetimeDays: number | null
  /** `churnedSubscribers / subscribers`; null with no subscribers. */
  churnShare: number | null
}

export function lifetimeValueRatios(counts: LifetimeValueCounts): LifetimeValueRatios {
  const customers = counts.customers
  return {
    averageLtvMinor: customers > 0 ? counts.revenueMinor / customers : null,
    averageOrders: customers > 0 ? counts.orders / customers : null,
    averageLifetimeDays: customers > 0 ? counts.lifetimeDaysTotal / customers : null,
    churnShare: counts.subscribers > 0 ? counts.churnedSubscribers / counts.subscribers : null,
  }
}

export function mergeLifetimeValueCounts(
  a: LifetimeValueCounts,
  b: LifetimeValueCounts,
): LifetimeValueCounts {
  return {
    customers: a.customers + b.customers,
    revenueMinor: a.revenueMinor + b.revenueMinor,
    orders: a.orders + b.orders,
    lifetimeDaysTotal: a.lifetimeDaysTotal + b.lifetimeDaysTotal,
    subscribers: a.subscribers + b.subscribers,
    activeSubscribers: a.activeSubscribers + b.activeSubscribers,
    churnedSubscribers: a.churnedSubscribers + b.churnedSubscribers,
    mrrMinor: a.mrrMinor + b.mrrMinor,
    unconvertedPayments: a.unconvertedPayments + b.unconvertedPayments,
  }
}

export function lifetimeValueConfidence(customers: number): LifetimeValueConfidence {
  const edges = LIFETIME_VALUE_CONFIDENCE_EDGES
  if (customers < edges.lowCustomers) return 'low'
  if (customers >= edges.highCustomers) return 'high'
  return 'medium'
}

/** `(revenue + k * prior) / (customers + k)`; the prior itself when both are zero. */
export function smoothLifetimeValue(
  revenueMinor: number,
  customers: number,
  priorAverageMinor: number,
  k: number = LIFETIME_VALUE_PRIOR_K,
): number {
  const weight = customers + k
  if (weight <= 0) return priorAverageMinor
  return (revenueMinor + k * priorAverageMinor) / weight
}

export interface LifetimeValueRow extends LifetimeValueCounts {
  /** The dimension value; never null here (the unattributed customers are their own field). */
  value: string
}

export interface LifetimeValueScore extends LifetimeValueRow, LifetimeValueRatios {
  smoothedAverageLtvMinor: number
  confidence: LifetimeValueConfidence
}

/**
 * Rows scored against the site's average and ranked by smoothed average LTV,
 * highest first. Ties go to the row with more customers, then to the value,
 * so the same counts always come out in the same order.
 */
export function rankLifetimeValueRows(
  rows: readonly LifetimeValueRow[],
  site: LifetimeValueCounts,
  k: number = LIFETIME_VALUE_PRIOR_K,
): LifetimeValueScore[] {
  const prior = lifetimeValueRatios(site).averageLtvMinor ?? 0
  return rows
    .map((row) => ({
      ...row,
      ...lifetimeValueRatios(row),
      smoothedAverageLtvMinor: smoothLifetimeValue(row.revenueMinor, row.customers, prior, k),
      confidence: lifetimeValueConfidence(row.customers),
    }))
    .sort(
      (a, b) =>
        b.smoothedAverageLtvMinor - a.smoothedAverageLtvMinor ||
        b.customers - a.customers ||
        compareText(a.value, b.value),
    )
}

/** One first-touch (referrer, utm source, utm medium) tuple and its customers. */
export interface LifetimeValueTouchTuple extends LifetimeValueCounts {
  referrerDomain: string
  utmSource: string
  utmMedium: string
}

/**
 * The tuples folded into one row per channel, by the Sources card's own
 * classifier. A channel no customer came through is absent rather than a row
 * of zeros.
 */
export function lifetimeValueByChannel(
  tuples: readonly LifetimeValueTouchTuple[],
): LifetimeValueRow[] {
  const byChannel = new Map<Channel, LifetimeValueCounts>()
  for (const tuple of tuples) {
    const channel = classifyChannel({
      referrerDomain: tuple.referrerDomain,
      utmSource: tuple.utmSource,
      utmMedium: tuple.utmMedium,
    })
    byChannel.set(
      channel,
      mergeLifetimeValueCounts(byChannel.get(channel) ?? EMPTY_LIFETIME_VALUE_COUNTS, tuple),
    )
  }
  return [...byChannel.entries()].map(([value, counts]) => ({ ...counts, value }))
}

// ---------------------------------------------------------------------------
// Cohorts: revenue by first-purchase month and month since.
// ---------------------------------------------------------------------------

/** One (cohort month, months since) cell, as the gateway returns it. */
export interface LifetimeValueCohortCell {
  /** First-purchase month, `YYYY-MM`, in the site's timezone. */
  cohort: string
  /** Whole calendar months from the cohort month to the money's month. */
  offset: number
  revenueMinor: number
  /** Customers of the cohort with a paid charge in that month. */
  payingCustomers: number
}

export interface LifetimeValueCohortMonth {
  offset: number
  revenueMinor: number
  cumulativeRevenueMinor: number
  /** `cumulativeRevenueMinor / customers`; null for a cohort with no customers. */
  cumulativeRevenuePerCustomerMinor: number | null
  payingCustomers: number
}

export interface LifetimeValueCohort {
  /** `YYYY-MM`. */
  month: string
  /** The cohort's customers: those paying in month 0, which every one of them is. */
  customers: number
  /** Month 0 up to the read's own month (at most `maxMonths`), gaps filled with zeros. */
  months: LifetimeValueCohortMonth[]
}

const MONTH = /^(\d{4})-(\d{2})$/

/** `YYYY-MM` → months since year 0, or throws on anything else. */
function monthIndex(month: string): number {
  const match = MONTH.exec(month)
  if (match === null) throw new Error(`not a YYYY-MM month: ${month}`)
  return Number(match[1]) * 12 + (Number(match[2]) - 1)
}

function monthLabel(index: number): string {
  const year = Math.floor(index / 12)
  const month = (index % 12) + 1
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`
}

/** Every month from `first` to `last`, both `YYYY-MM` and included. */
export function monthsBetween(first: string, last: string): string[] {
  const out: string[] = []
  for (let index = monthIndex(first); index <= monthIndex(last); index++) {
    out.push(monthLabel(index))
  }
  return out
}

/**
 * The cohort table: one row per first-purchase month from `firstMonth` to
 * `lastMonth`, each with months 0 to however many have begun by `asOfMonth`
 * (capped at `maxMonths`), cumulative revenue per customer running across
 * them. A cohort or a month nobody paid in is present with zeros, so a gap
 * reads as a gap and not as a missing row.
 */
export function buildLifetimeValueCohorts(input: {
  cells: readonly LifetimeValueCohortCell[]
  firstMonth: string
  lastMonth: string
  asOfMonth: string
  maxMonths?: number
}): LifetimeValueCohort[] {
  const maxMonths = input.maxMonths ?? LIFETIME_VALUE_COHORT_MAX_MONTHS
  const byKey = new Map<string, LifetimeValueCohortCell>()
  for (const cell of input.cells) byKey.set(`${cell.cohort}|${cell.offset}`, cell)
  const asOf = monthIndex(input.asOfMonth)

  return monthsBetween(input.firstMonth, input.lastMonth)
    .filter((month) => monthIndex(month) <= asOf)
    .map((month) => {
      const customers = byKey.get(`${month}|0`)?.payingCustomers ?? 0
      const last = Math.min(asOf - monthIndex(month), maxMonths)
      let cumulative = 0
      const months: LifetimeValueCohortMonth[] = []
      for (let offset = 0; offset <= last; offset++) {
        const cell = byKey.get(`${month}|${offset}`)
        cumulative += cell?.revenueMinor ?? 0
        months.push({
          offset,
          revenueMinor: cell?.revenueMinor ?? 0,
          cumulativeRevenueMinor: cumulative,
          cumulativeRevenuePerCustomerMinor: customers > 0 ? cumulative / customers : null,
          payingCustomers: cell?.payingCustomers ?? 0,
        })
      }
      return { month, customers, months }
    })
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
