import {
  isNewConversion,
  planSubscriptionLifecycle,
  purchaseKindFor,
  subscriptionChangesBetween,
  subscriptionMrrMinor,
  hasLifecycleSupport,
  type RevenueSubscriptionObservation,
} from '@openanalytics/domain'
import { createPolarRevenueAdapter } from '@openanalytics/integrations'
import { describe, expect, it } from 'vitest'
import {
  polarEvent,
  polarHeaders,
  polarListPage,
  polarOrder,
  polarSubscription,
} from '../support/revenue-fixtures.ts'

/**
 * The Polar adapter's subscription lifecycle: the twin of
 * `stripe-subscription-lifecycle.test.ts`.
 *
 * Three things differ from Stripe and each has a group here:
 *
 * 1. **An order is its own invoice.** `billing_reason` and `subscription_id`
 *    are on the order, so the hint comes with the charge — on the webhook and
 *    on the charges list page.
 * 2. **A subscription event carries no previous state.** The adapter marks its
 *    observations so the head derives changes from the snapshot it replaces.
 * 3. **`amount` is net of the discount**, and MRR here is list price.
 *
 * Fixtures follow Polar's published OpenAPI document (API version 2026-10).
 * None of this was run against a live Polar organization.
 */

const adapter = createPolarRevenueAdapter()
const HEADERS = polarHeaders()

function normalizeOne(event: Record<string, unknown>, headers = HEADERS) {
  const outcome = adapter.normalizeEvent(event, { headers })
  if (!outcome.ok) throw new Error(`normalize failed: ${outcome.reason}`)
  return outcome.event
}

function subscriptionOf(
  data: Record<string, unknown>,
  type = 'subscription.updated',
): RevenueSubscriptionObservation {
  const [observation] = normalizeOne(polarEvent(type, data)).subscriptions ?? []
  if (!observation) throw new Error('no subscription observation')
  return observation
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  })
}

describe('orders carry their own purchase kind', () => {
  const kindOf = (order: Record<string, unknown>) => {
    const [hint] = normalizeOne(polarEvent('order.paid', order)).invoiceHints ?? []
    if (!hint) throw new Error('no invoice hint')
    return purchaseKindFor({
      billingReason: hint.billingReason,
      subscriptionId: hint.subscriptionId,
    })
  }

  it('labels a renewal order a renewal, so it is revenue and not a conversion', () => {
    const renewal = polarOrder({
      id: 'ord_renewal',
      billing_reason: 'subscription_cycle',
      subscription_id: 'sub_polar_1',
    })
    const event = normalizeOne(polarEvent('order.paid', renewal))
    // The charge is unchanged: a renewal's money still lands in every total.
    expect(event.observations).toHaveLength(1)
    expect(event.observations[0]?.normalized.gross_minor).toBe(4999)
    expect(event.invoiceHints).toEqual([
      {
        invoiceId: 'ord_renewal',
        subscriptionId: 'sub_polar_1',
        billingReason: 'subscription_cycle',
        // Both join keys are the order's id: it is the charge head's object id
        // and its `order_id`.
        orderId: 'ord_renewal',
        chargeId: 'ord_renewal',
        customerId: 'cust_test_1',
        occurredAt: new Date('2026-07-31T10:00:00.000Z'),
      },
    ])
    expect(kindOf(renewal)).toBe('renewal')
  })

  it('labels each documented billing reason', () => {
    const sub = { subscription_id: 'sub_polar_1' }
    expect(kindOf(polarOrder({ billing_reason: 'subscription_create', ...sub }))).toBe('new')
    expect(kindOf(polarOrder({ billing_reason: 'subscription_update', ...sub }))).toBe(
      'plan_change',
    )
    expect(kindOf(polarOrder({ billing_reason: 'subscription_meter_cycle', ...sub }))).toBe(
      'renewal',
    )
    expect(kindOf(polarOrder({ billing_reason: 'purchase', subscription_id: null }))).toBe(
      'one_off',
    )
  })

  it('reads the subscription from the expanded object when the flat id is absent', () => {
    const order = polarOrder({
      billing_reason: 'subscription_cycle',
      subscription_id: undefined,
      subscription: { id: 'sub_expanded' },
    })
    expect(normalizeOne(polarEvent('order.paid', order)).invoiceHints?.[0]?.subscriptionId).toBe(
      'sub_expanded',
    )
  })

  it('leaves an order with no billing reason unlabelled rather than guessing', () => {
    const order = polarOrder({ billing_reason: undefined, subscription_id: 'sub_polar_1' })
    expect(normalizeOne(polarEvent('order.paid', order)).invoiceHints?.[0]?.billingReason).toBe('')
  })

  it('sends a hint with order.updated and order.refunded too, and none for an unpaid order', () => {
    const renewal = { billing_reason: 'subscription_cycle', subscription_id: 'sub_polar_1' }
    for (const type of ['order.updated', 'order.refunded']) {
      const event = normalizeOne(polarEvent(type, polarOrder({ ...renewal, status: 'refunded' })))
      expect(event.invoiceHints).toHaveLength(1)
    }
    const pending = normalizeOne(
      polarEvent('order.created', polarOrder({ ...renewal, status: 'pending', paid: false })),
    )
    expect(pending.invoiceHints).toBeUndefined()
    expect(pending.ignored).toBe('no_observations')
  })

  it('returns the hints on the charges list page, with no second walk', async () => {
    const calls: string[] = []
    const client = createPolarRevenueAdapter(async (input) => {
      calls.push(String(input))
      return jsonResponse(
        polarListPage([
          polarOrder({ id: 'ord_a', billing_reason: 'subscription_create', subscription_id: 's1' }),
          polarOrder({ id: 'ord_b', billing_reason: 'subscription_cycle', subscription_id: 's1' }),
          polarOrder({ id: 'ord_c' }),
        ]),
      )
    })
    const outcome = await client.listObjects('polar_oat_test', 'charges', {
      cursor: null,
      windowStart: new Date('2026-07-01T00:00:00.000Z'),
      windowEnd: new Date('2026-08-01T00:00:00.000Z'),
      pageSize: 100,
    })
    if (!outcome.ok) throw new Error('list failed')
    expect(outcome.page.observations.map((o) => o.objectId)).toEqual(['ord_a', 'ord_b', 'ord_c'])
    expect(outcome.page.invoiceHints?.map((h) => [h.invoiceId, h.billingReason])).toEqual([
      ['ord_a', 'subscription_create'],
      ['ord_b', 'subscription_cycle'],
      ['ord_c', 'purchase'],
    ])
    expect(calls).toHaveLength(1)

    // And the `invoices` lifecycle resource asks Polar nothing.
    const invoices = await client.listLifecycle('polar_oat_test', 'invoices', {
      cursor: null,
      windowStart: new Date('2026-07-01T00:00:00.000Z'),
      windowEnd: new Date('2026-08-01T00:00:00.000Z'),
      pageSize: 100,
    })
    expect(invoices).toEqual({
      ok: true,
      page: { subscriptions: [], invoiceHints: [], nextCursor: null, hasMore: false },
    })
    expect(calls).toHaveLength(1)
  })

  it('attaches no hint to a refund', () => {
    const event = normalizeOne(
      polarEvent('refund.created', {
        id: 'ref_1',
        created_at: '2026-07-31T10:01:00.000Z',
        status: 'succeeded',
        amount: 1500,
        currency: 'usd',
        order_id: 'ord_test_1',
        customer_id: 'cust_test_1',
      }),
    )
    expect(event.observations).toHaveLength(1)
    expect(event.invoiceHints).toBeUndefined()
  })
})

describe('subscription events become subscription heads', () => {
  it('has a lifecycle half', () => {
    expect(hasLifecycleSupport(adapter)).toBe(true)
  })

  it('normalizes an active monthly subscription', () => {
    const event = normalizeOne(
      polarEvent('subscription.active', polarSubscription(), {
        timestamp: '2026-07-01T09:00:03.000Z',
      }),
      polarHeaders({ 'webhook-id': 'whid_sub_1' }),
    )
    expect(event.observations).toEqual([])
    expect(event.ignored).toBeUndefined()
    expect(event.subscriptions).toEqual([
      {
        subscriptionId: 'sub_polar_1',
        // The EVENT's time, not the subscription's.
        snapshotAt: new Date('2026-07-01T09:00:03.000Z'),
        // The delivery id: what the head records derived changes under.
        changesEventId: 'whid_sub_1',
        normalized: {
          status: 'active',
          livemode: true,
          customer_id: 'cust_test_1',
          currency: 'usd',
          items: [
            {
              price_id: 'price_test_1',
              product_id: 'prod_test_1',
              unit_amount_minor: 2900,
              quantity: 1,
              interval: 'month',
              interval_count: 1,
            },
          ],
          created_at: '2026-07-01T09:00:00.000Z',
          started_at: '2026-07-01T09:00:00.000Z',
          trial_start: null,
          trial_end: null,
          cancel_at_period_end: false,
          cancel_at: null,
          canceled_at: null,
          ended_at: null,
        },
      },
    ])
  })

  it('reads every subscription event type the same way', () => {
    const types = [
      'subscription.created',
      'subscription.updated',
      'subscription.active',
      'subscription.canceled',
      'subscription.uncanceled',
      'subscription.revoked',
      'subscription.past_due',
      'subscription.paused',
      'subscription.resumed',
      'subscription.cycled',
      'subscription.migrated',
    ]
    const hashes = new Set(
      types.map((type) => JSON.stringify(subscriptionOf(polarSubscription(), type).normalized)),
    )
    expect(hashes.size).toBe(1)
  })

  it('never lets the customer email or name into the snapshot', () => {
    const serialized = JSON.stringify(subscriptionOf(polarSubscription()))
    expect(serialized).not.toContain('buyer@example.com')
    expect(serialized).not.toContain('A Buyer')
  })

  it('refuses a subscription it cannot date, price a currency for, or give a status', () => {
    for (const missing of ['created_at', 'currency', 'status', 'id']) {
      const event = normalizeOne(
        polarEvent('subscription.updated', polarSubscription({ [missing]: undefined })),
      )
      expect(event.ignored).toBe('unsupported_object_shape')
    }
  })

  it('normalizes yearly and multi-month intervals to a month', () => {
    const yearly = subscriptionOf(
      polarSubscription({
        amount: 29000,
        recurring_interval: 'year',
        prices: [{ id: 'p_y', amount_type: 'fixed', price_currency: 'usd', price_amount: 29000 }],
      }),
    )
    expect(subscriptionMrrMinor(yearly.normalized.items)).toBe(2417)

    const quarterly = subscriptionOf(
      polarSubscription({ amount: 6000, recurring_interval_count: 3 }),
    )
    expect(subscriptionMrrMinor(quarterly.normalized.items)).toBe(2000)

    const weekly = subscriptionOf(polarSubscription({ amount: 500, recurring_interval: 'week' }))
    expect(subscriptionMrrMinor(weekly.normalized.items)).toBe(2167)
  })

  it('carries the trial, and a trial_ended status the planner reads as expired', () => {
    const trial = {
      trial_start: '2026-07-01T09:00:00.000000Z',
      trial_end: '2026-07-15T09:00:00.000000Z',
    }
    const trialing = subscriptionOf(polarSubscription({ status: 'trialing', ...trial }))
    expect(trialing.normalized.trial_end).toBe('2026-07-15T09:00:00.000Z')
    expect(
      planSubscriptionLifecycle({ ...trialing, snapshot: trialing.normalized, changes: [] }).map(
        (f) => f.kind,
      ),
    ).toEqual(['trial_started'])

    // `ends_at` on a trial_ended subscription is its reactivation deadline, not
    // a cancellation: no `cancel_at`, and the trial is expired.
    const ended = subscriptionOf(
      polarSubscription({
        status: 'trial_ended',
        ...trial,
        ends_at: '2026-07-22T09:00:00.000000Z',
      }),
    )
    expect(ended.normalized.cancel_at).toBeNull()
    expect(ended.normalized.ended_at).toBeNull()
    expect(
      planSubscriptionLifecycle({ ...ended, snapshot: ended.normalized, changes: [] }).map(
        (f) => f.kind,
      ),
    ).toEqual(['trial_started', 'trial_expired'])
  })
})

describe('MRR is list price: discounts are undone', () => {
  const percent = (basisPoints: number, duration = 'once') => ({
    id: 'disc_1',
    type: 'percentage',
    duration,
    basis_points: basisPoints,
  })

  it('uses amount as it is when no discount is attached', () => {
    // Seats and units are already inside `amount`; nothing is multiplied here.
    const seats = subscriptionOf(
      polarSubscription({
        amount: 14500,
        seats: 5,
        prices: [{ id: 'p_seat', amount_type: 'seat_based', price_currency: 'usd' }],
      }),
    )
    expect(seats.normalized.items[0]?.unit_amount_minor).toBe(14500)
    expect(seats.normalized.items[0]?.quantity).toBe(1)
  })

  it('takes the fixed prices over a discounted amount, exactly', () => {
    // 2900 list, 20 % once: Polar reports amount 2320. MRR is 2900, so the
    // discount expiring after the first cycle is not expansion.
    const discounted = subscriptionOf(polarSubscription({ amount: 2320, discount: percent(2000) }))
    expect(discounted.normalized.items[0]?.unit_amount_minor).toBe(2900)

    const expired = subscriptionOf(polarSubscription({ amount: 2900, discount: null }))
    expect(
      subscriptionChangesBetween({
        subscriptionId: 'sub_polar_1',
        providerEventId: 'whid_cycle',
        occurredAt: new Date('2026-08-01T09:00:00.000Z'),
        previous: discounted.normalized,
        next: expired.normalized,
      }),
    ).toEqual([])
  })

  it('takes the fixed prices even under a 100 % discount', () => {
    const free = subscriptionOf(polarSubscription({ amount: 0, discount: percent(10_000) }))
    expect(free.normalized.items[0]?.unit_amount_minor).toBe(2900)
  })

  it('leaves metered prices out of the sum', () => {
    const withMeter = subscriptionOf(
      polarSubscription({
        amount: 2320,
        discount: percent(2000),
        prices: [
          { id: 'p_fixed', amount_type: 'fixed', price_currency: 'usd', price_amount: 2900 },
          { id: 'p_meter', amount_type: 'metered_unit', price_currency: 'usd', unit_amount: '0.5' },
        ],
      }),
    )
    expect(withMeter.normalized.items[0]?.unit_amount_minor).toBe(2900)
    expect(withMeter.normalized.items[0]?.price_id).toBe('p_fixed')
  })

  it('inverts a percentage discount when the prices are not fixed', () => {
    const seatPrices = [{ id: 'p_seat', amount_type: 'seat_based', price_currency: 'usd' }]
    const sub = subscriptionOf(
      polarSubscription({ amount: 11600, seats: 5, prices: seatPrices, discount: percent(2000) }),
    )
    expect(sub.normalized.items[0]?.unit_amount_minor).toBe(14500)
  })

  it('inverts a fixed discount from its per-currency amount', () => {
    const custom = [{ id: 'p_custom', amount_type: 'custom', price_currency: 'usd' }]
    const sub = subscriptionOf(
      polarSubscription({
        amount: 1900,
        prices: custom,
        discount: {
          id: 'disc_2',
          type: 'fixed',
          duration: 'forever',
          amount: 1000,
          currency: 'usd',
          amounts: { eur: 900, usd: 1000 },
        },
      }),
    )
    expect(sub.normalized.items[0]?.unit_amount_minor).toBe(2900)
  })

  it('falls back to amount when a discount cannot be undone', () => {
    const custom = [{ id: 'p_custom', amount_type: 'custom', price_currency: 'usd' }]
    const sub = subscriptionOf(
      polarSubscription({ amount: 0, prices: custom, discount: percent(10_000) }),
    )
    expect(sub.normalized.items[0]?.unit_amount_minor).toBe(0)
  })
})

describe('cancellations, revocation and pause', () => {
  const canceledAt = '2026-07-10T12:00:00.000000Z'
  const periodEnd = '2026-08-01T09:00:00.000000Z'

  const scheduled = polarSubscription({
    cancel_at_period_end: true,
    canceled_at: canceledAt,
    ends_at: periodEnd,
  })

  it('reads cancel-at-period-end as scheduled, still paying', () => {
    const sub = subscriptionOf(scheduled, 'subscription.canceled')
    expect(sub.normalized).toMatchObject({
      status: 'active',
      cancel_at_period_end: true,
      cancel_at: '2026-08-01T09:00:00.000Z',
      canceled_at: '2026-07-10T12:00:00.000Z',
      ended_at: null,
    })
  })

  it('derives cancel_scheduled, then cancel_undone on uncancel, from the two snapshots', () => {
    const before = subscriptionOf(polarSubscription()).normalized
    const after = subscriptionOf(scheduled, 'subscription.canceled').normalized
    const diff = (previous: typeof before, next: typeof before) =>
      subscriptionChangesBetween({
        subscriptionId: 'sub_polar_1',
        providerEventId: 'whid_x',
        occurredAt: new Date('2026-07-10T12:00:01.000Z'),
        previous,
        next,
      }).map((c) => c.kind)
    expect(diff(before, after)).toEqual(['cancel_scheduled'])
    // Polar's uncancel clears `canceled_at`, `ends_at` and the flag.
    expect(diff(after, before)).toEqual(['cancel_undone'])
  })

  it('nets an ended subscription to zero', () => {
    const ended = subscriptionOf(
      polarSubscription({
        status: 'canceled',
        cancel_at_period_end: true,
        canceled_at: canceledAt,
        ends_at: periodEnd,
        ended_at: periodEnd,
      }),
      'subscription.revoked',
    )
    const facts = planSubscriptionLifecycle({
      snapshot: ended.normalized,
      snapshotAt: ended.snapshotAt,
      changes: [],
    })
    expect(facts.map((f) => [f.kind, f.mrrDeltaMinor, f.activeDelta])).toEqual([
      ['started', 2900, 1],
      ['cancel_scheduled', 0, 0],
      ['ended', -2900, -1],
    ])
    expect(facts.reduce((sum, f) => sum + f.mrrDeltaMinor, 0)).toBe(0)
  })

  it('ends an immediately revoked subscription without inventing a scheduled cancel', () => {
    const now = '2026-07-10T12:00:00.000000Z'
    const revoked = subscriptionOf(
      polarSubscription({ status: 'canceled', canceled_at: now, ends_at: now, ended_at: now }),
      'subscription.revoked',
    )
    const facts = planSubscriptionLifecycle({
      snapshot: revoked.normalized,
      snapshotAt: revoked.snapshotAt,
      changes: [],
    })
    expect(facts.map((f) => f.kind)).toEqual(['started', 'ended'])
  })

  it('gives an unpaid subscription with no ended_at an end, so it nets to zero', () => {
    // `subscription.revoked` documents `unpaid` as a revocation without saying
    // which timestamps it sets.
    const unpaid = subscriptionOf(
      polarSubscription({
        status: 'unpaid',
        ended_at: null,
        ends_at: null,
        modified_at: '2026-08-20T00:00:00.000000Z',
      }),
      'subscription.revoked',
    )
    expect(unpaid.normalized.ended_at).toBe('2026-08-20T00:00:00.000Z')
    const facts = planSubscriptionLifecycle({
      snapshot: unpaid.normalized,
      snapshotAt: unpaid.snapshotAt,
      changes: [],
    })
    expect(facts.reduce((sum, f) => sum + f.mrrDeltaMinor, 0)).toBe(0)
    expect(facts.reduce((sum, f) => sum + f.activeDelta, 0)).toBe(0)
  })

  it('keeps past_due paying: it is recoverable, not churn', () => {
    const pastDue = subscriptionOf(
      polarSubscription({ status: 'past_due', past_due_at: '2026-08-01T09:00:00.000000Z' }),
      'subscription.past_due',
    )
    expect(pastDue.normalized.ended_at).toBeNull()
    expect(subscriptionMrrMinor(pastDue.normalized.items)).toBe(2900)
  })

  it('reads a pause as billing_paused with zero MRR, and a resume as the MRR back', () => {
    const active = subscriptionOf(polarSubscription()).normalized
    const paused = subscriptionOf(
      polarSubscription({ status: 'paused', paused_at: '2026-08-01T09:00:00.000000Z' }),
      'subscription.paused',
    ).normalized
    expect(paused.status).toBe('billing_paused')
    expect(paused.items).toEqual([])

    const diff = (previous: typeof active, next: typeof active) =>
      subscriptionChangesBetween({
        subscriptionId: 'sub_polar_1',
        providerEventId: 'whid_p',
        occurredAt: new Date('2026-08-01T09:00:00.000Z'),
        previous,
        next,
      }).map((c) => [c.kind, c.fromMrrMinor, c.toMrrMinor])
    expect(diff(active, paused)).toEqual([['plan_changed', 2900, 0]])
    expect(diff(paused, active)).toEqual([['plan_changed', 0, 2900]])
  })

  it('reads a seat change as a plan change', () => {
    const seatPrices = [{ id: 'p_seat', amount_type: 'seat_based', price_currency: 'usd' }]
    const five = subscriptionOf(
      polarSubscription({ amount: 14500, seats: 5, prices: seatPrices }),
    ).normalized
    const eight = subscriptionOf(
      polarSubscription({ amount: 23200, seats: 8, prices: seatPrices }),
    ).normalized
    expect(
      subscriptionChangesBetween({
        subscriptionId: 'sub_polar_1',
        providerEventId: 'whid_seats',
        occurredAt: new Date('2026-08-01T09:00:00.000Z'),
        previous: five,
        next: eight,
      }),
    ).toMatchObject([{ kind: 'plan_changed', fromMrrMinor: 14500, toMrrMinor: 23200 }])
  })
})

describe('listLifecycle — subscriptions', () => {
  const END = new Date('2026-08-01T00:00:00.000Z')
  const RECONCILE = { windowStart: new Date('2026-07-30T00:00:00.000Z'), windowEnd: END }
  const BACKFILL = { windowStart: new Date(0), windowEnd: END }

  function recording(pages: readonly Record<string, unknown>[]) {
    const calls: URL[] = []
    let index = 0
    const client = createPolarRevenueAdapter(async (input) => {
      calls.push(new URL(String(input)))
      const page = pages[Math.min(index, pages.length - 1)]
      index += 1
      return jsonResponse(page)
    })
    return { client, calls }
  }

  it('walks every subscription on a backfill, oldest first, pinned to a cutoff', async () => {
    const { client, calls } = recording([polarListPage([polarSubscription()])])
    const outcome = await client.listLifecycle('polar_oat_test', 'subscriptions', {
      cursor: null,
      pageSize: 100,
      ...BACKFILL,
    })
    const url = calls[0] as URL
    // Collection path, trailing slash.
    expect(url.pathname).toBe('/v1/subscriptions/')
    expect(url.searchParams.get('sorting')).toBe('started_at')
    expect(url.searchParams.get('started_before')).toBe('2026-08-01T00:00:00.000Z')
    // The epoch window means everything: no lower bound, no status filter.
    expect(url.searchParams.has('started_after')).toBe(false)
    expect(url.searchParams.has('status')).toBe(false)
    expect(url.searchParams.has('active')).toBe(false)
    expect(outcome).toMatchObject({ ok: true, page: { hasMore: false, nextCursor: null } })
  })

  it("stamps a listed row with its modified_at, so a changed subscription replaces a webhook's head", async () => {
    const { client } = recording([
      polarListPage([
        polarSubscription({ modified_at: '2026-07-20T08:00:00.000000Z' }),
        polarSubscription({ id: 'sub_never_modified', modified_at: null }),
      ]),
    ])
    const outcome = await client.listLifecycle('polar_oat_test', 'subscriptions', {
      cursor: null,
      pageSize: 100,
      ...BACKFILL,
    })
    if (!outcome.ok) throw new Error('list failed')
    expect(
      outcome.page.subscriptions.map((s) => [s.subscriptionId, s.snapshotAt.toISOString()]),
    ).toEqual([
      ['sub_polar_1', '2026-07-20T08:00:00.000Z'],
      ['sub_never_modified', '2026-07-01T09:00:00.000Z'],
    ])
    // A stable per-state id for derived changes.
    expect(outcome.page.subscriptions[0]?.changesEventId).toBe(
      'list:sub_polar_1:2026-07-20T08:00:00.000Z',
    )
  })

  it('pages with the cutoff carried in the cursor', async () => {
    const { client, calls } = recording([
      polarListPage([polarSubscription()], { max_page: 2 }),
      polarListPage([polarSubscription({ id: 'sub_2' })], { max_page: 2 }),
    ])
    const first = await client.listLifecycle('polar_oat_test', 'subscriptions', {
      cursor: null,
      pageSize: 100,
      ...BACKFILL,
    })
    if (!first.ok) throw new Error('list failed')
    expect(first.page.hasMore).toBe(true)
    expect(first.page.nextCursor).toBe('started:2|2026-08-01T00:00:00.000Z')

    // A later call under a later window end still pages the SAME pinned set.
    const second = await client.listLifecycle('polar_oat_test', 'subscriptions', {
      cursor: first.page.nextCursor,
      pageSize: 100,
      windowStart: new Date(0),
      windowEnd: new Date('2026-08-02T00:00:00.000Z'),
    })
    expect(calls[1]?.searchParams.get('page')).toBe('2')
    expect(calls[1]?.searchParams.get('started_before')).toBe('2026-08-01T00:00:00.000Z')
    expect(second).toMatchObject({ ok: true, page: { hasMore: false, nextCursor: null } })
  })

  it('adds a canceled-in-window pass on a reconcile sweep', async () => {
    const { client, calls } = recording([
      polarListPage([polarSubscription()]),
      polarListPage([
        polarSubscription({
          id: 'sub_old',
          started_at: '2025-01-01T00:00:00.000000Z',
          cancel_at_period_end: true,
          canceled_at: '2026-07-31T00:00:00.000000Z',
        }),
      ]),
    ])
    const first = await client.listLifecycle('polar_oat_test', 'subscriptions', {
      cursor: null,
      pageSize: 100,
      ...RECONCILE,
    })
    if (!first.ok) throw new Error('list failed')
    expect(calls[0]?.searchParams.get('started_after')).toBe('2026-07-30T00:00:00.000Z')
    // Not finished: a subscription older than the window that was canceled
    // inside it is invisible to a `started` filter.
    expect(first.page.hasMore).toBe(true)
    expect(first.page.nextCursor).toBe('canceled:1|2026-08-01T00:00:00.000Z')

    const second = await client.listLifecycle('polar_oat_test', 'subscriptions', {
      cursor: first.page.nextCursor,
      pageSize: 100,
      ...RECONCILE,
    })
    if (!second.ok) throw new Error('list failed')
    expect(calls[1]?.searchParams.get('canceled_at_after')).toBe('2026-07-30T00:00:00.000Z')
    expect(calls[1]?.searchParams.get('canceled_at_before')).toBe('2026-08-01T00:00:00.000Z')
    expect(calls[1]?.searchParams.has('started_after')).toBe(false)
    expect(second.page.subscriptions.map((s) => s.subscriptionId)).toEqual(['sub_old'])
    expect(second.page.hasMore).toBe(false)
  })

  it('refuses a cursor it cannot read instead of restarting silently', async () => {
    const { client, calls } = recording([polarListPage([])])
    for (const cursor of ['2|2026-08-01T00:00:00.000Z', 'nonsense', 'started:0|x']) {
      const outcome = await client.listLifecycle('polar_oat_test', 'subscriptions', {
        cursor,
        pageSize: 100,
        ...BACKFILL,
      })
      expect(outcome).toMatchObject({ ok: false, reason: 'invalid_cursor' })
    }
    expect(calls).toHaveLength(0)
  })

  it('reports a token without subscriptions:read as unauthorized, with no body', async () => {
    const client = createPolarRevenueAdapter(async () =>
      jsonResponse({ detail: 'secret detail from polar' }, { status: 403 }),
    )
    const outcome = await client.listLifecycle('polar_oat_test', 'subscriptions', {
      cursor: null,
      pageSize: 100,
      ...BACKFILL,
    })
    expect(outcome).toEqual({ ok: false, reason: 'unauthorized', detail: 'polar responded 403' })
  })

  it('never puts the token in a URL', async () => {
    const { client, calls } = recording([polarListPage([])])
    await client.listLifecycle('polar_oat_SECRET', 'subscriptions', {
      cursor: null,
      pageSize: 100,
      ...BACKFILL,
    })
    expect(String(calls[0])).not.toContain('polar_oat_SECRET')
  })
})

describe('fetchSubscription', () => {
  it('fetches the object path without a trailing slash', async () => {
    const calls: string[] = []
    const client = createPolarRevenueAdapter(async (input) => {
      calls.push(String(input))
      return jsonResponse(
        polarSubscription({ status: 'canceled', ended_at: '2026-07-20T00:00:00Z' }),
      )
    })
    const outcome = await client.fetchSubscription('polar_oat_test', 'sub_polar_1')
    expect(new URL(calls[0] as string).pathname).toBe('/v1/subscriptions/sub_polar_1')
    expect(outcome).toMatchObject({
      ok: true,
      observation: { subscriptionId: 'sub_polar_1', normalized: { status: 'canceled' } },
    })
  })

  it('answers a 404 as "gone", not as a failure', async () => {
    const client = createPolarRevenueAdapter(async () => jsonResponse({}, { status: 404 }))
    expect(await client.fetchSubscription('polar_oat_test', 'sub_gone')).toEqual({
      ok: true,
      observation: null,
    })
  })

  it('separates the provider being down from the token being rejected', async () => {
    const down = createPolarRevenueAdapter(async () => jsonResponse({}, { status: 503 }))
    expect(await down.fetchSubscription('polar_oat_test', 'sub_1')).toMatchObject({
      ok: false,
      reason: 'unavailable',
    })
    const rejected = createPolarRevenueAdapter(async () => jsonResponse({}, { status: 401 }))
    expect(await rejected.fetchSubscription('polar_oat_test', 'sub_1')).toMatchObject({
      ok: false,
      reason: 'unauthorized',
    })
  })
})

describe('a trial is two orders, and neither is what its billing reason says', () => {
  // https://polar.sh/docs/features/subscriptions/trials: checkout collects a
  // payment method without charging it, and Polar charges it when the trial
  // ends. The order at the start is a paid order of zero with
  // `subscription_create`; the charge at the end is `subscription_cycle`.
  const TRIAL_START = '2026-07-01T10:00:00Z'
  const TRIAL_END = '2026-07-15T10:00:00Z'
  const trialing = (overrides: Record<string, unknown> = {}) => ({
    id: 'sub_polar_1',
    status: 'active',
    recurring_interval: 'month',
    recurring_interval_count: 1,
    trial_start: TRIAL_START,
    trial_end: TRIAL_END,
    ...overrides,
  })
  const hintOf = (order: Record<string, unknown>) => {
    const [hint] = normalizeOne(polarEvent('order.paid', order)).invoiceHints ?? []
    if (!hint) throw new Error('no invoice hint')
    return hint
  }
  const kindOf = (order: Record<string, unknown>) => {
    const hint = hintOf(order)
    return purchaseKindFor({
      billingReason: hint.billingReason,
      subscriptionId: hint.subscriptionId,
    })
  }
  const trialOrder = (overrides: Record<string, unknown> = {}) =>
    polarOrder({
      id: 'ord_trial',
      billing_reason: 'subscription_create',
      subscription_id: 'sub_polar_1',
      created_at: TRIAL_START,
      net_amount: 0,
      total_amount: 0,
      subscription: trialing({ status: 'trialing' }),
      ...overrides,
    })
  const cycleOrder = (createdAt: string, overrides: Record<string, unknown> = {}) =>
    polarOrder({
      id: 'ord_cycle',
      billing_reason: 'subscription_cycle',
      subscription_id: 'sub_polar_1',
      created_at: createdAt,
      net_amount: 2900,
      subscription: trialing(),
      ...overrides,
    })

  it('labels the zero-value order at the trial start `trial`, not a new conversion', () => {
    expect(hintOf(trialOrder()).billingReason).toBe('subscription_trial_start')
    expect(kindOf(trialOrder())).toBe('trial')
    expect(isNewConversion('trial')).toBe(false)
  })

  it('still reads the trial start that way after the subscription has moved on', () => {
    // A re-list months later expands the subscription as it is NOW.
    expect(kindOf(trialOrder({ subscription: trialing({ status: 'active' }) }))).toBe('trial')
    expect(kindOf(trialOrder({ subscription: trialing({ status: 'canceled' }) }))).toBe('trial')
  })

  it('trial expiry: the start order is the only order, and nothing is ever a conversion', () => {
    // The trial ran out with nothing to charge. There is no second order.
    expect(kindOf(trialOrder({ subscription: trialing({ status: 'trial_ended' }) }))).toBe('trial')
  })

  it('trial conversion: promotes the first paid cycle to `new`', () => {
    expect(hintOf(cycleOrder(TRIAL_END)).billingReason).toBe('subscription_trial_conversion')
    expect(kindOf(cycleOrder(TRIAL_END))).toBe('new')
    // Created by a scheduler a little after, or a moment before, the trial's end.
    expect(kindOf(cycleOrder('2026-07-15T10:07:00Z'))).toBe('new')
    expect(kindOf(cycleOrder('2026-07-15T09:30:00Z'))).toBe('new')
    // A card-less trial converted from the customer portal days later.
    expect(kindOf(cycleOrder('2026-07-24T08:00:00Z'))).toBe('new')
  })

  it('ordinary renewals: every later cycle of a subscription that had a trial stays a renewal', () => {
    // The second cycle, one interval after the trial ended.
    expect(kindOf(cycleOrder('2026-08-15T10:00:00Z'))).toBe('renewal')
    // Years later, which is what a partial import of an old subscription
    // shows first: its earliest KNOWN cycle is not its first.
    expect(kindOf(cycleOrder('2028-03-15T10:00:00Z'))).toBe('renewal')
    // A weekly plan's second cycle falls inside 15 days and is still a renewal.
    const weekly = { subscription: trialing({ recurring_interval: 'week' }) }
    expect(kindOf(cycleOrder('2026-07-15T10:00:00Z', weekly))).toBe('new')
    expect(kindOf(cycleOrder('2026-07-22T10:00:00Z', weekly))).toBe('renewal')
  })

  it('leaves a subscription with no trial exactly as Polar words it', () => {
    const plain = { subscription: trialing({ trial_start: null, trial_end: null }) }
    // A free first period that is not a trial is still the first invoice.
    expect(kindOf(trialOrder(plain))).toBe('new')
    expect(kindOf(cycleOrder(TRIAL_END, plain))).toBe('renewal')
    // An order that does not expand its subscription at all.
    expect(kindOf(cycleOrder(TRIAL_END, { subscription: undefined }))).toBe('renewal')
    // A paid first invoice of a subscription with a trial in its past.
    expect(kindOf(trialOrder({ net_amount: 2900 }))).toBe('new')
    // A zero-value cycle (a 100% discount) is not a conversion.
    expect(kindOf(cycleOrder(TRIAL_END, { net_amount: 0 }))).toBe('renewal')
  })

  it('keeps the trial order a charge, so the visit that started the trial anchors the subscription', () => {
    const [observation] = normalizeOne(polarEvent('order.paid', trialOrder())).observations
    expect(observation?.objectKind).toBe('charge')
    expect(observation?.normalized.gross_minor).toBe(0)
    expect(observation?.normalized.subscription_id).toBe('sub_polar_1')
  })
})
