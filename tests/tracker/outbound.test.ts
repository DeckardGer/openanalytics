import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { outboundDestination } from '@openanalytics/domain'
import { optionsFromScript } from '../../apps/tracker/src/install.ts'
import { createHarness, resetBrowser, settle, type Harness } from './harness.ts'

/**
 * Outbound-link clicks, in a real DOM.
 *
 * The page is `https://shop.example.com/pricing` (the tracker project's
 * environment URL). Every assertion is on the wire, because a click on an
 * outbound link is the one event whose page is about to disappear: it has to be
 * on its way before the navigation it describes, not waiting for a batch timer
 * that will never fire.
 */

const OUTBOUND = 'oa:outbound_link'

function html(markup: string): void {
  document.body.innerHTML = markup
}

function clickLink(init: MouseEventInit = {}, selector = 'a'): void {
  const link = document.querySelector(selector)
  // Navigation is not what is under test, and happy-dom would try to perform
  // it. The tracker listens in the capture phase, so it has seen the click by
  // the time this bubbling handler cancels the default action.
  link?.addEventListener('click', (event) => event.preventDefault())
  link?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }))
}

function outbound(h: Harness): Record<string, unknown>[] {
  return h.eventsOfType('custom_event').filter((event) => event['name'] === OUTBOUND)
}

describe('outbound-link clicks', () => {
  beforeEach(() => {
    resetBrowser('/pricing')
    html('')
  })

  afterEach(() => {
    html('')
  })

  it('records a click on a link to another host, as host and path, sent at once', async () => {
    html('<a href="https://github.com/openlabs/openanalytics?ref=docs#readme">Code</a>')
    const h = createHarness()

    clickLink()
    // No flush and no timer: the event leaves inside the click, because the
    // page it was clicked on may be gone before a batch window closes.
    await settle()

    const events = outbound(h)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'custom_event',
      name: OUTBOUND,
      properties: { url: 'github.com/openlabs/openanalytics' },
    })
    // Never read, so never sent: not in the event, not anywhere in the body.
    const raw = h
      .batches()
      .map((request) => request.raw)
      .join('')
    expect(raw).not.toContain('ref=docs')
    expect(raw).not.toContain('readme')
    h.stop()
  })

  it('records the click when the child of a link is what was clicked', async () => {
    html('<a href="https://docs.stripe.com/payments"><span>Stripe</span></a>')
    const h = createHarness()

    document.querySelector('a')?.addEventListener('click', (event) => event.preventDefault())
    document.querySelector('span')?.click()
    await settle()

    expect(outbound(h)[0]?.['properties']).toEqual({ url: 'docs.stripe.com/payments' })
    h.stop()
  })

  it('counts a modified click, a new-tab link and a middle click, but not a right click', async () => {
    html('<a href="https://news.ycombinator.com/" target="_blank">HN</a>')
    const h = createHarness()

    clickLink({ ctrlKey: true })
    clickLink({ metaKey: true })
    clickLink()
    const link = document.querySelector('a')
    link?.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 1 }))
    // The right button dispatches `auxclick` too, and it opens a menu, not a page.
    link?.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 2 }))
    await settle()

    const events = outbound(h)
    expect(events).toHaveLength(4)
    // As the browser read it; the trailing slash is the collector's to drop.
    expect(events[0]?.['properties']).toEqual({ url: 'news.ycombinator.com/' })
    h.stop()
  })

  it.each([
    ['a relative link', '/checkout'],
    ['the same host', 'https://shop.example.com/cart'],
    ['the same host behind www', 'https://www.shop.example.com/cart'],
    ['a subdomain of this site', 'https://help.shop.example.com/faq'],
    ['the parent domain of this site', 'https://example.com/about'],
    ['a fragment', '#plans'],
    ['an email link', 'mailto:sales@example.org'],
    ['a phone link', 'tel:+15551234567'],
    ['a script link', 'javascript:void(0)'],
  ])('does not count %s', async (_label, href) => {
    html(`<a href="${href}">link</a>`)
    const h = createHarness()

    clickLink()
    await settle()
    h.tracker.flush()
    await settle()

    expect(outbound(h)).toHaveLength(0)
    h.stop()
  })

  it.each([
    ['a sibling subdomain', 'https://blog.example.com/post', 'blog.example.com/post'],
    ['a host that only ends in this one', 'https://myshop.example.com/', 'myshop.example.com/'],
    ['a host this one only ends in', 'https://ample.com/', 'ample.com/'],
  ])('counts %s as another site', async (_label, href, url) => {
    html(`<a href="${href}">link</a>`)
    const h = createHarness()

    clickLink()
    await settle()

    expect(outbound(h).map((event) => event['properties'])).toEqual([{ url }])
    h.stop()
  })

  it('treats the hosts on the site’s allowlist as the same site', async () => {
    html('<a href="https://checkout.other-shop.net/pay">Pay</a>')
    const h = createHarness({
      config: { allowedDomains: ['shop.example.com', 'other-shop.net'] },
    })

    clickLink()
    await settle()

    expect(outbound(h)).toHaveLength(0)
    h.stop()
  })

  it('redacts email- and number-shaped text in the path before it leaves the browser', async () => {
    // The browser half. Per-segment redaction of opaque tokens and of
    // percent-encoded addresses, `www.` and the trailing slash are the
    // collector's (`normalizeOutboundProperties`), which is authoritative and
    // where the bytes are free; `tests/unit/outbound-links.test.ts` pins it.
    html(
      [
        '<a id="email" href="https://www.example.org/u/jane@example.com/profile?x=1">1</a>',
        '<a id="digits" href="https://example.org/call/4155550123987/">2</a>',
        '<a id="plain" href="https://example.org/blog/2026/12/a-long-but-ordinary-slug">3</a>',
      ].join(''),
    )
    const h = createHarness()

    for (const id of ['email', 'digits', 'plain']) clickLink({}, `#${id}`)
    await settle()

    expect(outbound(h).map((event) => (event['properties'] as { url: string }).url)).toEqual([
      'www.example.org/u/[redacted]/profile',
      'example.org/call/[redacted]/',
      'example.org/blog/2026/12/a-long-but-ordinary-slug',
    ])
    h.stop()
  })

  it('redacts the path only: a numeric or IP host is the destination, not a secret', async () => {
    // The collector reads the host back out of `url` and drops a click whose
    // host is not a hostname (`outboundDestination`), so a host the browser
    // had turned into `[redacted]` was a click that counted nowhere.
    html(
      [
        '<a id="ip" href="http://192.168.100.200:8080/admin">1</a>',
        '<a id="numeric" href="https://1234567890.example.org/u/jane@example.com">2</a>',
      ].join(''),
    )
    const h = createHarness()

    for (const id of ['ip', 'numeric']) clickLink({}, `#${id}`)
    await settle()

    const urls = outbound(h).map((event) => (event['properties'] as { url: string }).url)
    expect(urls).toEqual(['192.168.100.200/admin', '1234567890.example.org/u/[redacted]'])
    expect(urls.map((url) => outboundDestination(url)?.host)).toEqual([
      '192.168.100.200',
      '1234567890.example.org',
    ])
    h.stop()
  })

  it('cuts a destination at the contract’s 256-character property limit', async () => {
    html(`<a href="https://example.org/${'a'.repeat(400)}">long</a>`)
    const h = createHarness()

    clickLink()
    await settle()

    expect((outbound(h)[0]?.['properties'] as { url: string }).url).toHaveLength(256)
    h.stop()
  })

  it('records nothing when the site turned it off', async () => {
    html('<a href="https://github.com/">GitHub</a>')
    const h = createHarness({ outboundLinks: false })

    clickLink()
    await settle()
    h.tracker.flush()
    await settle()

    expect(outbound(h)).toHaveLength(0)
    h.stop()
  })

  it('stops listening when the tracker stops', async () => {
    html('<a href="https://github.com/">GitHub</a>')
    const h = createHarness()
    h.stop()

    clickLink()
    await settle()

    expect(outbound(h)).toHaveLength(0)
  })
})

describe('the oa: namespace is the tracker’s own', () => {
  beforeEach(() => {
    resetBrowser('/pricing')
    html('')
  })

  it('refuses it from track(), conversion() and data-oa-event', async () => {
    html('<button data-oa-event="oa:outbound_link">x</button>')
    const h = createHarness()

    h.tracker.track('oa:outbound_link', { host: 'evil.example' })
    h.tracker.track('OA:scroll_50')
    h.tracker.conversion('oa:purchase')
    document.querySelector('button')?.click()
    h.tracker.track('outbound_link')
    await settle()
    h.tracker.flush()
    await settle()

    const names = h.events().flatMap((event) => (event['name'] ? [event['name']] : []))
    expect(names).toEqual(['outbound_link'])
    h.stop()
  })
})

describe('script attributes', () => {
  function script(attributes: Record<string, string>): Element {
    const element = document.createElement('script')
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value)
    return element
  }

  it('leaves outbound links on and scroll depth off by default', () => {
    const options = optionsFromScript(script({ 'data-key': 'k' }), 'https://x.test')
    expect(options.outboundLinks).toBeUndefined()
    expect(options.scrollDepth).toBeUndefined()
  })

  it('reads data-outbound-links="false" and data-scroll-depth', () => {
    const options = optionsFromScript(
      script({ 'data-key': 'k', 'data-outbound-links': 'false', 'data-scroll-depth': '' }),
      'https://x.test',
    )
    expect(options.outboundLinks).toBe(false)
    expect(options.scrollDepth).toBe(true)
  })
})
