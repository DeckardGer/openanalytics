import { ApiError } from '@openanalytics/contracts'
import type { components } from '@openanalytics/contracts'
import {
  LIFETIME_VALUE_COHORT_MAX_MONTHS,
  lifetimeValueRatios,
  localDateParts,
  zonedDayStart,
  type LifetimeValueCounts,
  type LifetimeValueScore,
} from '@openanalytics/domain'

/**
 * Customer lifetime value (Perier fork): everything between the gateway's
 * rows and the wire shapes, so the service methods stay a list of reads.
 * The arithmetic itself is `@openanalytics/domain`'s `lifetime-value.ts`.
 */

type Schemas = components['schemas']

const QUARTER_HOUR_MS = 15 * 60_000

/**
 * The instant a lifetime value read runs to: now, rounded up to the next
 * quarter hour. Rounded so that two reads inside the same quarter bind the
 * same parameters and share the gateway's cache, and up rather than down so
 * that no payment the install already holds is left out.
 */
export function lifetimeValueAsOf(now: Date): string {
  return new Date(Math.ceil(now.getTime() / QUARTER_HOUR_MS) * QUARTER_HOUR_MS).toISOString()
}

function num(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && value !== '') return Number(value)
  return 0
}

/** The sums every lifetime value row carries, from a gateway row. */
export function lifetimeValueCountsFrom(
  row: Record<string, unknown> | undefined,
): LifetimeValueCounts {
  const r = row ?? {}
  return {
    customers: num(r['customers']),
    revenueMinor: num(r['revenue_minor']),
    orders: num(r['orders']),
    lifetimeDaysTotal: num(r['lifetime_days_total']),
    subscribers: num(r['subscribers']),
    activeSubscribers: num(r['active_subscribers']),
    churnedSubscribers: num(r['churned_subscribers']),
    mrrMinor: num(r['mrr_minor']),
    unconvertedPayments: num(r['unconverted_payments']),
  }
}

export function lifetimeValueGroup(counts: LifetimeValueCounts): Schemas['LifetimeValueGroup'] {
  const ratios = lifetimeValueRatios(counts)
  return {
    customers: counts.customers,
    revenue_minor: counts.revenueMinor,
    average_ltv_minor: ratios.averageLtvMinor,
    orders: counts.orders,
    average_orders: ratios.averageOrders,
    average_lifetime_days: ratios.averageLifetimeDays,
    subscribers: counts.subscribers,
    active_subscribers: counts.activeSubscribers,
    churned_subscribers: counts.churnedSubscribers,
    churn_share: ratios.churnShare,
    mrr_minor: counts.mrrMinor,
    unconverted_payments: counts.unconvertedPayments,
  }
}

export function lifetimeValueTotals(
  row: Record<string, unknown> | undefined,
): Schemas['LifetimeValueTotals'] {
  const counts = lifetimeValueCountsFrom(row)
  const median = row?.['median_ltv_minor']
  return {
    ...lifetimeValueGroup(counts),
    median_ltv_minor:
      counts.customers > 0 && median !== null && median !== undefined ? num(median) : null,
    repeat_customers: num(row?.['repeat_customers']),
  }
}

export function lifetimeValueExcluded(
  row: Record<string, unknown> | undefined,
): Schemas['LifetimeValueExcluded'] {
  return {
    customers_before_history: num(row?.['customers_before_history']),
    payments_without_customer: num(row?.['payments_without_customer']),
    revenue_without_customer_minor: num(row?.['revenue_without_customer_minor']),
  }
}

export function lifetimeValueRow(
  score: LifetimeValueScore,
): Schemas['LifetimeValueAcquisitionRow'] {
  return {
    value: score.value,
    ...lifetimeValueGroup(score),
    smoothed_average_ltv_minor: score.smoothedAverageLtvMinor,
    confidence: score.confidence,
  }
}

function monthLabel(instant: Date, timezone: string): string {
  const [year, month] = localDateParts(instant, timezone)
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`
}

/** The UTC instant the local calendar month containing `instant` starts, shifted by whole months. */
function zonedMonthStart(instant: Date, timezone: string, months = 0): Date {
  const [, , day] = localDateParts(instant, timezone)
  return zonedDayStart(instant, timezone, { months, days: 1 - day })
}

/**
 * The cohort read's range: snapped outward to whole local months in the
 * site's zone, and refused by name past `LIFETIME_VALUE_COHORT_MAX_MONTHS`.
 * Returns the instants and the `YYYY-MM` labels of its first and last month.
 */
export function lifetimeValueCohortRange(req: { from: string; to: string; timezone: string }): {
  from: string
  to: string
  firstMonth: string
  lastMonth: string
  months: number
} {
  const fromMs = Date.parse(req.from)
  const toMs = Date.parse(req.to)
  if (Number.isNaN(fromMs) || Number.isNaN(toMs) || toMs <= fromMs) {
    throw new ApiError('VALIDATION_FAILED', 'range must be half-open with from < to', {
      details: { issues: [{ path: 'from', message: 'must be before to' }] },
    })
  }
  const from = zonedMonthStart(new Date(fromMs), req.timezone)
  const lastInstant = new Date(toMs - 1)
  const to = zonedMonthStart(lastInstant, req.timezone, 1)
  const firstMonth = monthLabel(from, req.timezone)
  const lastMonth = monthLabel(lastInstant, req.timezone)
  const months =
    (Number(lastMonth.slice(0, 4)) - Number(firstMonth.slice(0, 4))) * 12 +
    (Number(lastMonth.slice(5, 7)) - Number(firstMonth.slice(5, 7))) +
    1
  if (months > LIFETIME_VALUE_COHORT_MAX_MONTHS) {
    throw new ApiError(
      'RANGE_TOO_LARGE',
      `the cohort table covers at most ${LIFETIME_VALUE_COHORT_MAX_MONTHS} months`,
      { details: { max_months: LIFETIME_VALUE_COHORT_MAX_MONTHS, requested_months: months } },
    )
  }
  return { from: from.toISOString(), to: to.toISOString(), firstMonth, lastMonth, months }
}

/** The local month the last instant before `asOf` belongs to. */
export function lifetimeValueAsOfMonth(asOf: string, timezone: string): string {
  return monthLabel(new Date(Date.parse(asOf) - 1), timezone)
}
