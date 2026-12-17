import { createPolarRevenueAdapter, createStripeRevenueAdapter } from '@openanalytics/integrations'
import { describe, expect, it } from 'vitest'
import {
  polarCheckout,
  polarEvent,
  polarHeaders,
  polarListPage,
  polarOrder,
  polarSubscription,
  stripeCharge,
  stripeEvent,
} from '../support/revenue-fixtures.ts'

/**
 * The customer contact an adapter lifts out of a provider payload
 * (`RevenueCustomerContact`): the address a provider sends with an order, a
 * checkout or a charge, beside the customer it belongs to.
 *
 * It travels in a list of its own. The snapshot that is stored and hashed, the
 * match hint and the subscription head still carry no address, which the
 * adapters' own suites assert; what is asserted here is that the contact is
 * read at all, from which field, and that it never leaks into its neighbours.
 * Whether it is KEPT is the site's `customer_emails` setting, decided by the
 * statement that writes (`queueRevenueCustomerEmail`).
 */

const polar = createPolarRevenueAdapter()
const stripe = createStripeRevenueAdapter()

function polarNormalize(event: Record<string, unknown>) {
  const outcome = polar.normalizeEvent(event, { headers: polarHeaders() })
  if (!outcome.ok) throw new Error(`normalize failed: ${outcome.reason}`)
  return outcome.event
}

function stripeNormalize(event: Record<string, unknown>) {
  const outcome = stripe.normalizeEvent(event)
  if (!outcome.ok) throw new Error(`normalize failed: ${outcome.reason}`)
  return outcome.event
}

const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })

/** The fixtures' own times: a Polar event's `timestamp`, a Stripe object's `created`. */
const POLAR_EVENT_AT = new Date(polarEvent('order.paid', {})['timestamp'] as string)
const STRIPE_OBJECT_AT = new Date((stripeCharge()['created'] as number) * 1000)

const WINDOW = {
  pageSize: 100,
  windowStart: new Date('2026-07-01T00:00:00.000Z'),
  windowEnd: new Date('2026-08-01T00:00:00.000Z'),
}

describe('Polar', () => {
  const customer = { id: 'cust_test_1', external_id: 'site_user_1', email: 'Buyer@Example.com' }

  it('reads the customer, the site’s id for them and the address off a paid order', () => {
    const event = polarNormalize(polarEvent('order.paid', polarOrder({ customer })))
    expect(event.customerContacts).toEqual([
      {
        customerId: 'cust_test_1',
        externalId: 'site_user_1',
        email: 'Buyer@Example.com',
        observedAt: POLAR_EVENT_AT,
      },
    ])
    // Beside the charge, never inside it: the stored snapshot has no address.
    expect(JSON.stringify(event.observations).toLowerCase()).not.toContain('example.com')
    expect(JSON.stringify(event.invoiceHints ?? []).toLowerCase()).not.toContain('example.com')
  })

  it('reads it off a subscription, and keeps it out of the subscription head', () => {
    const event = polarNormalize(polarEvent('subscription.active', polarSubscription()))
    expect(event.customerContacts).toEqual([
      {
        customerId: 'cust_test_1',
        externalId: 'site_user_1',
        email: 'buyer@example.com',
        observedAt: POLAR_EVENT_AT,
      },
    ])
    expect(JSON.stringify(event.subscriptions)).not.toContain('example.com')
  })

  it('reads a confirmed checkout’s flat fields, and keeps the hint clean', () => {
    const event = polarNormalize(
      polarEvent(
        'checkout.updated',
        polarCheckout({ customer_id: 'cust_test_1', customer_email: 'buyer@example.com' }),
      ),
    )
    expect(event.customerContacts).toEqual([
      {
        customerId: 'cust_test_1',
        externalId: 'site_user_1',
        email: 'buyer@example.com',
        observedAt: POLAR_EVENT_AT,
      },
    ])
    expect(JSON.stringify(event.hints)).not.toContain('example.com')
  })

  it('has no contact without a customer id to file it under, or without an address', () => {
    // An open checkout: an address typed into the form, and no customer yet.
    const open = polarNormalize(
      polarEvent('checkout.updated', polarCheckout({ customer_email: 'buyer@example.com' })),
    )
    expect(open.customerContacts).toBeUndefined()

    const noEmail = polarNormalize(polarEvent('order.paid', polarOrder()))
    expect(noEmail.customerContacts).toBeUndefined()
  })

  it('names the site’s user only by Polar’s own external_id, never by free-form metadata', () => {
    // `metadata.reference_id` may be a campaign tag. Filing an address under
    // its hash would show one buyer's address on every order that carries it.
    const event = polarNormalize(
      polarEvent(
        'order.paid',
        polarOrder({
          customer: { id: 'cust_test_1', email: 'buyer@example.com' },
          metadata: { reference_id: 'summer-campaign', oa_external_id: 'also-not-polars' },
        }),
      ),
    )
    expect(event.customerContacts).toEqual([
      {
        customerId: 'cust_test_1',
        externalId: '',
        email: 'buyer@example.com',
        observedAt: POLAR_EVENT_AT,
      },
    ])
  })

  it('reads the contacts of a backfilled page of orders', async () => {
    const client = createPolarRevenueAdapter(async () =>
      jsonResponse(
        polarListPage([
          polarOrder({ customer }),
          polarOrder({
            id: 'ord_test_2',
            customer_id: 'cust_test_2',
            customer: { id: 'cust_test_2' },
          }),
        ]),
      ),
    )
    const outcome = await client.listObjects('polar_oat_test', 'charges', {
      cursor: null,
      ...WINDOW,
    })
    expect(outcome.ok && outcome.page.customerContacts).toEqual([
      {
        customerId: 'cust_test_1',
        externalId: 'site_user_1',
        email: 'Buyer@Example.com',
        // A listed order embeds the customer as they are at the read, so the
        // read is the observation and the order's own age says nothing.
        observedAt: null,
      },
    ])
  })
})

describe('Stripe', () => {
  it('reads a completed checkout’s customer, client_reference_id and address', () => {
    const event = stripeNormalize(
      stripeEvent('checkout.session.completed', {
        id: 'cs_1',
        customer: 'cus_test_1',
        client_reference_id: 'site_user_1',
        customer_details: { email: 'buyer@example.com', name: 'A Buyer' },
      }),
    )
    expect(event.customerContacts).toEqual([
      {
        customerId: 'cus_test_1',
        externalId: 'site_user_1',
        email: 'buyer@example.com',
        observedAt: STRIPE_OBJECT_AT,
      },
    ])
    expect(JSON.stringify(event.hints)).not.toContain('example.com')
    expect(JSON.stringify(event)).not.toContain('A Buyer')
  })

  it('reads a charge’s billing address, and keeps the snapshot clean', () => {
    const event = stripeNormalize(
      stripeEvent(
        'charge.succeeded',
        stripeCharge({ billing_details: { email: 'buyer@example.com', name: 'A Buyer' } }),
      ),
    )
    expect(event.customerContacts).toEqual([
      {
        customerId: 'cus_test_1',
        externalId: '',
        email: 'buyer@example.com',
        observedAt: STRIPE_OBJECT_AT,
      },
    ])
    expect(JSON.stringify(event.observations)).not.toContain('example.com')
  })

  it('has no contact for a guest checkout, which has no customer to file it under', () => {
    const event = stripeNormalize(
      stripeEvent('checkout.session.completed', {
        id: 'cs_2',
        customer: null,
        customer_details: { email: 'guest@example.com' },
      }),
    )
    expect(event.customerContacts).toBeUndefined()
  })

  it('dates a charge’s address by the charge, not by the event that carried it', () => {
    // A refund today re-sends last year's charge, with last year's address.
    const event = stripeNormalize(
      stripeEvent(
        'charge.refunded',
        stripeCharge({
          created: 1_700_000_000,
          billing_details: { email: 'old@example.com' },
        }),
        { created: 1_780_000_000 },
      ),
    )
    expect(event.customerContacts).toEqual([
      {
        customerId: 'cus_test_1',
        externalId: '',
        email: 'old@example.com',
        observedAt: new Date(1_700_000_000_000),
      },
    ])
  })

  it('keeps one contact per customer on a listed page: the newest charge’s, with its time', async () => {
    const charge = (id: string, created: number, email: string) =>
      stripeCharge({ id, created, billing_details: { email } })
    const client = createStripeRevenueAdapter(async () =>
      jsonResponse({
        object: 'list',
        has_more: false,
        // Not in Stripe's order on purpose: the charge's time decides.
        data: [
          charge('ch_mid', 1_751_500_000, 'mid@example.com'),
          charge('ch_new', 1_751_600_000, 'new@example.com'),
          charge('ch_old', 1_751_400_000, 'old@example.com'),
        ],
      }),
    )
    const outcome = await client.listObjects('rk_test_key', 'charges', { cursor: null, ...WINDOW })
    expect(outcome.ok && outcome.page.customerContacts).toEqual([
      {
        customerId: 'cus_test_1',
        externalId: '',
        email: 'new@example.com',
        observedAt: new Date(1_751_600_000_000),
      },
    ])
  })
})
