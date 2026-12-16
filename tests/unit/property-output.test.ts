import { describe, expect, it } from 'vitest'
import {
  isLinkingHintPropertyKey,
  OPAQUE_ID_PROPERTY_KEYS,
  propertiesForOutput,
} from '@openanalytics/domain'

/**
 * The one policy every read that returns per-event properties goes through
 * (`packages/domain/src/property-output.ts`): a visitor profile's timeline,
 * a custom event's sample properties and its property breakdown.
 */
describe('isLinkingHintPropertyKey', () => {
  it('names every key that ties a visitor to a record on the provider’s side', () => {
    for (const key of [
      'order_id',
      'ORDER_ID',
      ' Order_Id ',
      'orderId',
      'order-id',
      'checkout_id',
      'checkoutId',
      'checkout_session_id',
      'checkout_reference',
      'checkout_ref',
      'client_reference_id',
      'reference_id',
      'referenceId',
      'payment_intent',
      'payment_intent_id',
      'transaction_id',
      'invoice_id',
      'charge_id',
      'internal_order_id',
      'oa_ref',
      'OA_anything',
    ]) {
      expect(isLinkingHintPropertyKey(key), key).toBe(true)
    }
  })

  it('leaves ordinary analytics keys alone', () => {
    for (const key of ['plan', 'seats', 'url', 'host', 'trigger', 'order', 'reference', 'boa_x']) {
      expect(isLinkingHintPropertyKey(key), key).toBe(false)
    }
  })

  it('names the same keys run together in lower case', () => {
    for (const key of [
      'orderid',
      'ORDERID',
      'checkoutid',
      'checkoutsessionid',
      'clientreferenceid',
      'paymentintentid',
      'transactionid',
      'internal_orderid',
      'shopCheckoutid',
    ]) {
      expect(isLinkingHintPropertyKey(key), key).toBe(true)
    }
    // A word that merely ends in the same letters is not one of them.
    for (const key of ['border_id', 'recorder_id', 'href_id', 'orderidea', 'reorder']) {
      expect(isLinkingHintPropertyKey(key), key).toBe(false)
    }
  })

  it('covers the ingest exemption list, so the two cannot drift', () => {
    for (const key of OPAQUE_ID_PROPERTY_KEYS) expect(isLinkingHintPropertyKey(key)).toBe(true)
  })
})

describe('propertiesForOutput', () => {
  it('strips linking hints and checkout-reference values, keeps scalars', () => {
    expect(
      propertiesForOutput({
        plan: 'pro',
        seats: 3,
        trial: false,
        order_id: 'pi_3PqXYZabcdefghijklmnopq',
        CheckoutId: '0b6c6c8e-6d0e-4b8e-9a43-3f1f8a7f0c11',
        oa_ref: 'oa_0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
        note: 'oa_0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
        nested: { order_id: 'x' },
        list: [1, 2],
        empty: null,
      }),
    ).toEqual({ plan: 'pro', seats: 3, trial: false })
  })

  it('drops a value with a checkout reference anywhere in it', () => {
    const ref = 'oa_0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b'
    expect(
      propertiesForOutput({
        note: `Paid, ref ${ref}`,
        url: `https://shop.example/thanks?ref=${ref}&x=1`,
        quoted: `"${ref}"`,
        plan: 'pro',
        // Not a reference: no `oa_` of its own, or more hex than a UUID.
        boa: `boa_0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b`,
        long: `${ref}ff`,
      }),
    ).toEqual({
      plan: 'pro',
      boa: 'boa_0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
      long: `${ref}ff`,
    })
  })

  it('applies a declared allowlist on top, and the hint rule still wins', () => {
    expect(
      propertiesForOutput(
        { plan: 'pro', seats: 3, order_id: 'pi_1', coupon: 'X' },
        { allowedKeys: ['plan', 'order_id'] },
      ),
    ).toEqual({ plan: 'pro' })
  })

  it('treats a null allowlist as "no allowlist"', () => {
    expect(propertiesForOutput({ plan: 'pro' }, { allowedKeys: null })).toEqual({ plan: 'pro' })
  })

  it('refuses prototype keys rather than writing them', () => {
    const bag = JSON.parse('{"__proto__":{"x":1},"constructor":"y","plan":"pro"}') as Record<
      string,
      unknown
    >
    const out = propertiesForOutput(bag)
    expect(Object.keys(out)).toEqual(['plan'])
    expect(Object.getPrototypeOf(out)).toBe(null)
  })
})
