import { TRACKER_EVENT_NAMES, eventBatchSchema } from '@openanalytics/contracts'
import { beforeEach, describe, expect, it } from 'vitest'
import { createHarness, resetBrowser } from './harness.ts'

/**
 * Checkout linking (Polar): the two linking conversions the tracker sends by
 * itself.
 *
 * - **`oa:purchase`** — the visitor is back on the site's success page with
 *   Polar's `checkout_id={CHECKOUT_ID}` in the URL (the `@polar-sh/nextjs`
 *   Checkout handler adds it by default). Its `order_id` is that checkout id,
 *   which the order Polar creates carries, so the payment links with no code.
 * - **`oa:checkout`** — `oa.checkoutRef()` hands the site a reference for the
 *   checkout's metadata and records it against the visitor, so the payment
 *   links even when the buyer never comes back.
 *
 * Both carry an `order_id`, which is a linking hint: they are sent only for a
 * site with attributed revenue on, and wait for the configuration that says so.
 */

const CHECKOUT_ID = '12345678-9abc-4def-8123-456789abcdef'
const REF = /^oa_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

beforeEach(() => {
  resetBrowser()
})

const linking = (harness: ReturnType<typeof createHarness>, name: string) =>
  harness.eventsOfType('conversion').filter((event) => event['name'] === name)

describe('the success page (oa:purchase)', () => {
  it('records the Polar checkout id on the success page, under a reserved name', () => {
    resetBrowser(`/thanks?checkout_id=${CHECKOUT_ID}`)
    const harness = createHarness({ config: { attributedRevenue: true } })
    harness.runTimers()

    const sent = linking(harness, 'oa:purchase')
    expect(sent).toHaveLength(1)
    expect(sent[0]?.['properties']).toEqual({ order_id: CHECKOUT_ID })
    expect(TRACKER_EVENT_NAMES).toContain('oa:purchase')
    for (const batch of harness.batches()) {
      const parsed = eventBatchSchema.safeParse(batch.body)
      expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true)
    }
    harness.stop()
  })

  it('waits for the configuration, and sends once however often it arrives', () => {
    resetBrowser(`/thanks?plan=pro&checkout_id=${CHECKOUT_ID}`)
    const harness = createHarness()
    harness.runTimers()
    expect(linking(harness, 'oa:purchase')).toHaveLength(0)

    harness.tracker.applyConfig({ attributedRevenue: true })
    harness.tracker.applyConfig({ attributedRevenue: true })
    harness.runTimers()
    expect(linking(harness, 'oa:purchase')).toHaveLength(1)
    harness.stop()
  })

  it('sends nothing for a site with attributed revenue off', () => {
    resetBrowser(`/thanks?checkout_id=${CHECKOUT_ID}`)
    const harness = createHarness()
    harness.tracker.applyConfig({ attributedRevenue: false })
    harness.runTimers()
    expect(linking(harness, 'oa:purchase')).toHaveLength(0)
    harness.stop()
  })

  it('ignores a checkout_id that is not a Polar checkout id', () => {
    for (const value of ['123', 'cs_test_a1B2c3', `${CHECKOUT_ID}0`]) {
      resetBrowser(`/thanks?checkout_id=${value}`)
      const harness = createHarness({ config: { attributedRevenue: true } })
      harness.runTimers()
      expect(linking(harness, 'oa:purchase'), value).toHaveLength(0)
      harness.stop()
    }
  })

  it('notices a single-page app arriving on the success page', () => {
    const harness = createHarness({ config: { attributedRevenue: true } })
    window.history.pushState(null, '', `/thanks?checkout_id=${CHECKOUT_ID}`)
    harness.runTimers()
    expect(linking(harness, 'oa:purchase')).toHaveLength(1)
    harness.stop()
  })
})

describe('oa.checkoutRef() (oa:checkout)', () => {
  it('returns one reference per page and records it against the visitor once', () => {
    const harness = createHarness({ config: { attributedRevenue: true } })
    const ref = harness.tracker.checkoutRef()
    expect(ref).toMatch(REF)
    expect(harness.tracker.checkoutRef()).toBe(ref)
    harness.runTimers()

    const sent = linking(harness, 'oa:checkout')
    expect(sent).toHaveLength(1)
    expect(sent[0]?.['properties']).toEqual({ order_id: ref })
    expect(TRACKER_EVENT_NAMES).toContain('oa:checkout')
    for (const batch of harness.batches()) {
      const parsed = eventBatchSchema.safeParse(batch.body)
      expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true)
    }
    harness.stop()
  })

  it('still returns a reference before the configuration has arrived, and records it after', () => {
    const harness = createHarness()
    const ref = harness.tracker.checkoutRef()
    expect(ref).toMatch(REF)
    harness.runTimers()
    expect(linking(harness, 'oa:checkout')).toHaveLength(0)

    harness.tracker.applyConfig({ attributedRevenue: true })
    harness.runTimers()
    expect(linking(harness, 'oa:checkout')[0]?.['properties']).toEqual({ order_id: ref })
    harness.stop()
  })
})
