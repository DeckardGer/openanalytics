import { TRACKER_EVENT_NAMES, eventBatchSchema } from '@openanalytics/contracts'
import { beforeEach, describe, expect, it } from 'vitest'
import { optionsFromScript } from '../../apps/tracker/src/install.ts'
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

  it('keeps the purchase when the app strips checkout_id before the pageview is captured', () => {
    const harness = createHarness({ config: { attributedRevenue: true } })
    window.history.pushState(null, '', `/thanks?checkout_id=${CHECKOUT_ID}`)
    window.history.replaceState(null, '', '/thanks')
    harness.runTimers()
    expect(linking(harness, 'oa:purchase')).toHaveLength(1)
    expect(harness.eventsOfType('page_view')).toHaveLength(2)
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

describe('the success page: what a site can refuse, and what never leaves', () => {
  const pageUrls = (harness: ReturnType<typeof createHarness>) =>
    harness.events().map((event) => (event['page'] as { url?: string } | undefined)?.url ?? '')

  it('sends no oa:purchase when the site redacts checkout_id', () => {
    // The configuration is the one the link waits for anyway, so the site's
    // redaction is known by the time anything could be sent.
    resetBrowser(`/thanks?checkout_id=${CHECKOUT_ID}`)
    const harness = createHarness()
    harness.runTimers()
    harness.tracker.applyConfig({ attributedRevenue: true, redactQueryKeys: ['checkout_id'] })
    harness.runTimers()
    expect(linking(harness, 'oa:purchase')).toHaveLength(0)
    // And not on a later configuration either: the id was dropped, not parked.
    harness.tracker.applyConfig({ attributedRevenue: true, redactQueryKeys: [] })
    harness.runTimers()
    expect(linking(harness, 'oa:purchase')).toHaveLength(0)
    harness.stop()
  })

  it('still records oa.checkoutRef() for a site that redacts checkout_id', () => {
    const harness = createHarness({
      config: { attributedRevenue: true, redactQueryKeys: ['checkout_id'] },
    })
    const ref = harness.tracker.checkoutRef()
    harness.runTimers()
    expect(linking(harness, 'oa:checkout')[0]?.['properties']).toEqual({ order_id: ref })
    harness.stop()
  })

  it('sends no oa:purchase with data-auto-purchase="false"', () => {
    resetBrowser(`/thanks?checkout_id=${CHECKOUT_ID}`)
    const element = document.createElement('script')
    element.setAttribute('data-key', 'k')
    element.setAttribute('data-auto-purchase', 'false')
    const { autoPurchase } = optionsFromScript(element, 'https://x.test')
    expect(autoPurchase).toBe(false)

    const harness = createHarness({ autoPurchase, config: { attributedRevenue: true } })
    harness.runTimers()
    expect(linking(harness, 'oa:purchase')).toHaveLength(0)
    // The site's own conversion is the only one.
    harness.tracker.conversion('purchase', { order_id: CHECKOUT_ID })
    harness.runTimers()
    expect(harness.eventsOfType('conversion').map((event) => event['name'])).toEqual(['purchase'])
    harness.stop()
  })

  it('leaves the success-page link on by default', () => {
    const element = document.createElement('script')
    element.setAttribute('data-key', 'k')
    expect(optionsFromScript(element, 'https://x.test').autoPurchase).toBeUndefined()
  })

  it('never puts checkout_id in a page address, attributed revenue on or off', () => {
    for (const attributedRevenue of [false, true]) {
      resetBrowser(`/thanks?plan=pro&checkout_id=${CHECKOUT_ID}`)
      const harness = createHarness({ config: { attributedRevenue } })
      harness.runTimers()
      const urls = pageUrls(harness).filter((url) => url !== '')
      expect(urls.length).toBeGreaterThan(0)
      for (const url of urls) {
        expect(url, String(attributedRevenue)).not.toContain('checkout_id')
        expect(url).not.toContain(CHECKOUT_ID)
        expect(url).toContain('plan=pro')
      }
      harness.stop()
    }
  })

  it('never puts checkout_id in the next page’s referrer', () => {
    const harness = createHarness({ config: { attributedRevenue: false } })
    window.history.pushState(null, '', `/thanks?checkout_id=${CHECKOUT_ID}`)
    harness.runTimers()
    window.history.pushState(null, '', '/account')
    harness.runTimers()
    const referrers = harness
      .eventsOfType('page_view')
      .map((event) => String(event['referrer'] ?? ''))
    expect(referrers.some((referrer) => referrer.includes('/thanks'))).toBe(true)
    for (const referrer of referrers) expect(referrer).not.toContain('checkout_id')
    harness.stop()
  })

  it('keeps a whole UUID in a hand-written order_id, digits in a row and all', () => {
    // Nine decimal digits in a row through the dashes: one Polar id in seven.
    const digits = '12345678-9012-4def-8123-456789abcdef'
    const harness = createHarness({ config: { attributedRevenue: true } })
    harness.tracker.conversion('purchase', { order_id: digits, phone: '+1 555 123 4567 89' })
    harness.runTimers()
    const [event] = harness.eventsOfType('conversion')
    expect((event?.['properties'] as Record<string, unknown>)['order_id']).toBe(digits)
    // The exemption is the key and the shape together, nothing wider.
    harness.tracker.conversion('other', { note: digits, order_id: '1234567890123' })
    harness.runTimers()
    const other = harness.eventsOfType('conversion')[1]?.['properties'] as Record<string, unknown>
    expect(other['note']).not.toBe(digits)
    expect(other['order_id']).toBe('[redacted]')
    harness.stop()
  })
})

it('recognises a checkout added on the same path without recording a second page', () => {
  const h = createHarness({ config: { attributedRevenue: true } })
  try {
    window.history.pushState(null, '', `?checkout_id=${CHECKOUT_ID}`)
    h.runTimers()
    expect(linking(h, 'oa:purchase')).toHaveLength(1)
    expect(h.eventsOfType('page_view')).toHaveLength(1)
  } finally {
    h.stop()
  }
})
