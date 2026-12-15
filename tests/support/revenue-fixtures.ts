import type {
  RevenueAdapter,
  RevenueFetchOutcome,
  RevenueListOutcome,
  RevenueNormalizeOutcome,
  RevenueWebhookVerification,
} from '@openanalytics/domain'

/**
 * Revenue fixtures for the M12 ingest suites (ADR-0033, CP2).
 *
 * Two things live here.
 *
 * **`fakeRevenueAdapter`** is a complete `RevenueAdapter` whose every member has
 * a boring default, so a test overrides only the one it is about. That is worth
 * a shared helper rather than five inline object literals: CP1's tests were
 * written against a one-member interface, and CP2 widened it — with per-file
 * stubs, every future widening breaks every suite that ever touched an adapter,
 * and the pressure to answer that by loosening the type is exactly how a stub
 * becomes a second, weaker contract.
 *
 * **The Stripe payload builders** produce the *shapes Stripe actually sends*,
 * with the fields the normalizer reads and nothing invented. A fixture that
 * quietly used a field Stripe does not send would make the normalizer's tests
 * prove something about our imagination.
 */

/** Every member defaulted; override exactly what a test is about. */
export function fakeRevenueAdapter(overrides: Partial<RevenueAdapter> = {}): RevenueAdapter {
  return {
    providerId: 'stripe',
    verifyCredential: async () => ({ outcome: 'ok' }),
    verifyWebhook: (): RevenueWebhookVerification => ({ ok: true }),
    normalizeEvent: (): RevenueNormalizeOutcome => ({
      ok: true,
      event: {
        eventId: 'evt_default',
        eventType: 'charge.succeeded',
        eventAt: new Date('2026-07-31T00:00:00.000Z'),
        observations: [],
        ignored: 'no_observations',
      },
    }),
    listObjects: async (): Promise<RevenueListOutcome> => ({
      ok: true,
      page: { observations: [], nextCursor: null, hasMore: false },
    }),
    fetchObject: async (): Promise<RevenueFetchOutcome> => ({
      ok: true,
      observation: null,
      missing: true,
    }),
    ...overrides,
  }
}

const CREATED = Math.floor(new Date('2026-07-31T10:00:00.000Z').getTime() / 1000)

/** A Stripe charge object, in the shape a `charge.*` event's `data.object` has. */
export function stripeCharge(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'ch_test_1',
    object: 'charge',
    amount: 4999,
    amount_refunded: 0,
    refunded: false,
    currency: 'USD',
    created: CREATED,
    livemode: false,
    status: 'succeeded',
    customer: 'cus_test_1',
    payment_intent: 'pi_test_1',
    // The UNEXPANDED form, which is what a webhook delivery carries: `expand` is
    // a request parameter and a webhook is not a request we make. Present as an
    // id string so the adapter's tests prove it does not mistake a reference for
    // a fee.
    balance_transaction: 'txn_test_1',
    ...overrides,
  }
}

/**
 * A balance transaction, in the shape `expand[]=…balance_transaction` returns.
 *
 * `currency` here is the account's SETTLEMENT currency and is not required to
 * match the object's — the cross-currency case is the whole reason
 * `fee_currency` exists on the fact.
 */
export function stripeBalanceTransaction(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: 'txn_test_1',
    object: 'balance_transaction',
    amount: 4999,
    currency: 'usd',
    fee: 175,
    net: 4824,
    ...overrides,
  }
}

export function stripeRefund(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 're_test_1',
    object: 'refund',
    amount: 1500,
    currency: 'usd',
    created: CREATED + 60,
    livemode: false,
    status: 'succeeded',
    charge: 'ch_test_1',
    payment_intent: 'pi_test_1',
    ...overrides,
  }
}

export function stripeDispute(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'du_test_1',
    object: 'dispute',
    amount: 4999,
    currency: 'usd',
    created: CREATED + 120,
    livemode: false,
    status: 'needs_response',
    charge: 'ch_test_1',
    payment_intent: 'pi_test_1',
    ...overrides,
  }
}

/** The event envelope Stripe wraps an object in. */
export function stripeEvent(
  type: string,
  object: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: `evt_${type.replace(/\./gu, '_')}`,
    object: 'event',
    type,
    created: CREATED,
    livemode: false,
    data: { object },
    ...overrides,
  }
}

// --- Stripe subscription lifecycle (Perier gap 7) ---------------------------

/**
 * BetterBahn's real price shapes: Pro monthly (€6.99), Pro yearly (€39.99) and
 * the one-off Trip Pass (€3.99, Checkout in payment mode). Field names follow
 * Stripe's Price object; `recurring` is null on a one-time price.
 */
export function stripePrice(
  kind: 'monthly' | 'yearly' | 'trip_pass',
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const recurring =
    kind === 'trip_pass'
      ? null
      : {
          interval: kind === 'monthly' ? 'month' : 'year',
          interval_count: 1,
          usage_type: 'licensed',
        }
  return {
    id: `price_${kind}`,
    object: 'price',
    currency: 'eur',
    product: kind === 'trip_pass' ? 'prod_trip_pass' : 'prod_pro',
    type: kind === 'trip_pass' ? 'one_time' : 'recurring',
    unit_amount: kind === 'monthly' ? 699 : kind === 'yearly' ? 3999 : 399,
    recurring,
    ...overrides,
  }
}

const SUB_CREATED = Math.floor(new Date('2026-03-01T09:00:00.000Z').getTime() / 1000)

/** A Stripe subscription, in the shape a `customer.subscription.*` event carries. */
export function stripeSubscription(
  overrides: Record<string, unknown> = {},
  price: Record<string, unknown> = stripePrice('monthly'),
): Record<string, unknown> {
  return {
    id: 'sub_test_1',
    object: 'subscription',
    status: 'active',
    livemode: false,
    customer: 'cus_test_1',
    currency: 'eur',
    created: SUB_CREATED,
    start_date: SUB_CREATED,
    trial_start: null,
    trial_end: null,
    cancel_at_period_end: false,
    cancel_at: null,
    canceled_at: null,
    ended_at: null,
    items: {
      object: 'list',
      data: [{ id: 'si_test_1', object: 'subscription_item', price, quantity: 1 }],
      has_more: false,
    },
    ...overrides,
  }
}

/**
 * A paid invoice. `shape: 'basil'` is 2025-03-31.basil and later (subscription
 * under `parent.subscription_details`, the PaymentIntent on an expanded
 * `payments` entry); `'legacy'` is the pre-basil shape with `subscription`,
 * `payment_intent` and `charge` on the invoice itself.
 */
export function stripeInvoice(
  overrides: Record<string, unknown> = {},
  options: {
    shape?: 'basil' | 'legacy'
    subscription?: string | null
    expandPayments?: boolean
  } = {},
): Record<string, unknown> {
  const shape = options.shape ?? 'basil'
  const subscription = options.subscription === undefined ? 'sub_test_1' : options.subscription
  const base: Record<string, unknown> = {
    id: 'in_test_1',
    object: 'invoice',
    billing_reason: 'subscription_create',
    customer: 'cus_test_1',
    currency: 'eur',
    created: SUB_CREATED,
    livemode: false,
    status: 'paid',
    status_transitions: { paid_at: SUB_CREATED + 5 },
  }
  if (shape === 'legacy') {
    return {
      ...base,
      subscription,
      payment_intent: 'pi_sub_1',
      charge: 'ch_sub_1',
      ...overrides,
    }
  }
  return {
    ...base,
    parent:
      subscription === null
        ? null
        : { type: 'subscription_details', subscription_details: { subscription } },
    ...(options.expandPayments === true
      ? {
          payments: {
            object: 'list',
            data: [stripeInvoicePayment()],
            has_more: false,
          },
        }
      : {}),
    ...overrides,
  }
}

/** An InvoicePayment (`invoice_payment.paid`'s object), basil shape. */
export function stripeInvoicePayment(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: 'inpay_test_1',
    object: 'invoice_payment',
    amount_paid: 699,
    amount_requested: 699,
    created: SUB_CREATED,
    currency: 'eur',
    invoice: 'in_test_1',
    is_default: true,
    livemode: false,
    payment: { type: 'payment_intent', payment_intent: 'pi_sub_1' },
    status: 'paid',
    status_transitions: { canceled_at: null, paid_at: SUB_CREATED + 5 },
    ...overrides,
  }
}

// --- Polar -------------------------------------------------------------------

/**
 * Polar payload builders, transcribed from **real sandbox payloads** captured on
 * 2026-08-27 rather than from the documentation.
 *
 * That distinction earned its keep twice. The order below carries
 * `platform_fee_currency: null` beside `platform_fee_amount: 0`, which is the
 * shape a real unsettled order has and the reason `fee_currency` has three
 * states; and the envelope carries **no `id`**, which is why the adapter reads
 * the event id from the `webhook-id` header. A fixture invented from the docs
 * would have had an id and the suite would have proved nothing.
 */

const POLAR_CREATED = '2026-07-31T10:00:00.000Z'

/** A Polar Order, in the shape an `order.*` event's `data` has. */
export function polarOrder(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'ord_test_1',
    created_at: POLAR_CREATED,
    modified_at: null,
    status: 'paid',
    paid: true,
    // Polar reports the whole ladder; the adapter reads `net_amount` — after
    // discounts, before the tax Polar remits as merchant of record.
    subtotal_amount: 4999,
    discount_amount: 0,
    net_amount: 4999,
    tax_amount: 500,
    total_amount: 5499,
    refunded_amount: 0,
    refunded_tax_amount: 0,
    currency: 'usd',
    // The real sandbox shape: an amount with no currency beside it, which means
    // "not settled yet" and must never read as a fee of zero.
    platform_fee_amount: 0,
    platform_fee_currency: null,
    billing_reason: 'purchase',
    checkout_id: 'chk_test_1',
    customer_id: 'cust_test_1',
    product_id: 'prod_test_1',
    subscription_id: null,
    metadata: { reference_id: 'site_order_1' },
    customer: { id: 'cust_test_1', external_id: 'site_user_1' },
    product: { id: 'prod_test_1', name: 'Pro plan' },
    ...overrides,
  }
}

/**
 * A Polar Refund.
 *
 * Written from Polar's documented schema and from enums read off the API's own
 * validation errors — **not** from an observed delivery. No live refund could be
 * produced in the sandbox: a refund needs a non-zero paid order, and Polar's
 * Stripe account refuses publishable-key card tokenization, so no card could be
 * charged headlessly. Recorded here so the next person knows which of these
 * fixtures is evidence and which is schema.
 */
export function polarRefund(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'ref_test_1',
    created_at: '2026-07-31T10:01:00.000Z',
    modified_at: null,
    status: 'succeeded',
    reason: 'customer_request',
    amount: 1500,
    tax_amount: 150,
    currency: 'usd',
    order_id: 'ord_test_1',
    subscription_id: null,
    customer_id: 'cust_test_1',
    metadata: {},
    ...overrides,
  }
}

/**
 * A Polar Subscription, in the shape a `subscription.*` event's `data` and a
 * `/v1/subscriptions/` row both have.
 *
 * Written from Polar's published OpenAPI document (`Subscription`, API version
 * 2026-10) — **schema, not an observed delivery**, like `polarRefund`. Every
 * required field of that schema is present, including the ones the adapter must
 * NOT read: the expanded `customer` carries an email and a name precisely so a
 * test can prove neither reaches the snapshot.
 */
export function polarSubscription(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: 'sub_polar_1',
    created_at: '2026-07-01T09:00:00.000000Z',
    modified_at: '2026-07-01T09:00:02.000000Z',
    amount: 2900,
    currency: 'usd',
    recurring_interval: 'month',
    recurring_interval_count: 1,
    status: 'active',
    current_period_start: '2026-07-01T09:00:00.000000Z',
    current_period_end: '2026-08-01T09:00:00.000000Z',
    current_meter_period_start: null,
    current_meter_period_end: null,
    trial_start: null,
    trial_end: null,
    cancel_at_period_end: false,
    canceled_at: null,
    started_at: '2026-07-01T09:00:00.000000Z',
    ends_at: null,
    ended_at: null,
    past_due_at: null,
    pause_at_period_end: false,
    paused_at: null,
    resumes_at: null,
    customer_id: 'cust_test_1',
    product_id: 'prod_test_1',
    discount_id: null,
    checkout_id: 'chk_test_1',
    seats: null,
    units: null,
    customer_cancellation_reason: null,
    customer_cancellation_comment: null,
    metadata: {},
    custom_field_data: {},
    customer: {
      id: 'cust_test_1',
      external_id: 'site_user_1',
      email: 'buyer@example.com',
      name: 'A Buyer',
    },
    product: { id: 'prod_test_1', name: 'Pro plan', recurring_interval: 'month' },
    discount: null,
    prices: [
      {
        id: 'price_test_1',
        source: 'catalog',
        amount_type: 'fixed',
        price_currency: 'usd',
        is_archived: false,
        product_id: 'prod_test_1',
        price_amount: 2900,
      },
    ],
    meters: [],
    pending_update: null,
    ...overrides,
  }
}

/** A Polar Checkout, in the shape a `checkout.*` event's `data` has. */
export function polarCheckout(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'chk_test_1',
    created_at: POLAR_CREATED,
    status: 'open',
    // Null until the checkout is confirmed — the real sandbox shape.
    customer_id: null,
    customer_external_id: 'site_user_1',
    metadata: { reference_id: 'site_order_1', utm_source: 'newsletter' },
    product_id: 'prod_test_1',
    currency: 'usd',
    ...overrides,
  }
}

/**
 * The event envelope Polar wraps an object in: `{type, timestamp, data}`.
 *
 * **There is no `id`.** That is the whole reason `polarHeaders` exists beside
 * this, and the reason the adapter takes an event context at all.
 */
export function polarEvent(
  type: string,
  data: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return { type, timestamp: POLAR_CREATED, data, ...overrides }
}

/** The delivery header set, with the event id the body does not carry. */
export function polarHeaders(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return { 'webhook-id': 'whid_test_1', ...overrides }
}

/**
 * A Polar list response: `{items, pagination: {total_count, max_page}}`.
 *
 * Page-number pagination, not a cursor — which is why the adapter's own cursor
 * has to carry a pinned cutoff as well as a page.
 */
export function polarListPage(
  items: readonly Record<string, unknown>[],
  pagination: { total_count?: number; max_page?: number } = {},
): Record<string, unknown> {
  return {
    items,
    pagination: {
      total_count: pagination.total_count ?? items.length,
      max_page: pagination.max_page ?? 1,
    },
  }
}

/**
 * The ECB daily file, in the exact nesting the real document uses.
 *
 * Single-quoted attributes, because that is what the ECB publishes — a fixture
 * that used double quotes would pass against a regex that only reads one form
 * and then fail against production.
 */
export function ecbDocument(date: string, rates: readonly (readonly [string, string])[]): string {
  const cubes = rates
    .map(([currency, rate]) => `      <Cube currency='${currency}' rate='${rate}'/>`)
    .join('\n')
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01">`,
    `  <gesmes:subject>Reference rates</gesmes:subject>`,
    `  <Cube>`,
    `    <Cube time='${date}'>`,
    cubes,
    `    </Cube>`,
    `  </Cube>`,
    `</gesmes:Envelope>`,
    ``,
  ].join('\n')
}
