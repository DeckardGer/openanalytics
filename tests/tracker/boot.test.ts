import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { runInThisContext } from 'node:vm'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { classifyUserAgent } from '@openanalytics/domain'
import { CONFIG_CACHE_TTL_MS } from '../../apps/tracker/src/config.ts'
import { ROUTE_SETTLE_MS } from '../../apps/tracker/src/constants.ts'
import type { Tracker } from '../../apps/tracker/src/core.ts'
import { INGEST_CONTENT_TYPE } from '../../apps/tracker/src/transport.ts'
import { resetBrowser } from './harness.ts'

/**
 * The production boot path — `apps/tracker/src/browser.ts`, imported the way a
 * `<script>` tag runs it.
 *
 * Every other tracker test builds a runtime with `createTracker` and injected
 * doubles, which is exactly why ADR-0019 open item 1 survived every one of them:
 * the doubles supplied the `fetchImpl`/`beaconImpl` that the real entry point
 * did not, so the suite proved the runtime works when it is handed a transport
 * while the shipped bundle was handed none and sent nothing from any real page.
 *
 * So this file injects nothing into the tracker. It writes a real
 * `<script data-key … data-collector …>` into a real DOM, stubs the *browser
 * capabilities* (`window.fetch`, `navigator.sendBeacon`) rather than the
 * tracker's parameters, imports the entry module so its top-level `boot()` runs,
 * and asserts that a request left the page. Nothing here can pass unless the
 * entry file wires a transport itself.
 *
 * `vi.resetModules()` before each import is what makes a module whose work
 * happens at import time re-runnable; the entry file is unchanged and still
 * calls `boot()` exactly once per load, as it does in a browser.
 */

const TRACKING_KEY = 'oa_pub_live_abcdef123456'
const COLLECTOR_URL = 'https://collect.example.com'

interface Sent {
  readonly url: string
  readonly via: 'fetch' | 'beacon'
  readonly payload: unknown
  readonly contentType: string | undefined
}

let sent: Sent[] = []

type Capabilities = { revenue?: boolean; cookie?: boolean; fetch?: boolean; sendBeacon?: boolean }

const originalFetch = globalThis.fetch
const originalSendBeacon = globalThis.navigator.sendBeacon

function setCapabilities({
  revenue = false,
  cookie = false,
  fetch = true,
  sendBeacon = true,
}: Capabilities): void {
  const globals = globalThis as unknown as Record<string, unknown>

  globals['fetch'] = fetch
    ? (url: string, init: RequestInit = {}) => {
        const headers = (init.headers ?? {}) as Record<string, string>
        sent.push({
          url,
          via: 'fetch',
          payload: init.body ?? null,
          contentType: headers['Content-Type'],
        })
        // The config GET is answered with a real body, because the tracker only
        // caches what it could parse — and the TTL this file asserts on only
        // exists once something is cached.
        if (url.includes('/v1/tracker/config')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                config_version: 1,
                attributed_revenue: revenue,
                visitor_identity: cookie ? 'cookie' : 'cookieless',
              }),
              {
                status: 200,
                headers: { 'content-type': 'application/json', etag: '"cfg-1"' },
              },
            ),
          )
        }
        return Promise.resolve(new Response(null, { status: 202 }))
      }
    : undefined

  ;(globalThis.navigator as unknown as Record<string, unknown>)['sendBeacon'] = sendBeacon
    ? (url: string, payload?: unknown) => {
        sent.push({ url, via: 'beacon', payload, contentType: undefined })
        return true
      }
    : undefined
}

/** Writes the customer's snippet into the page. */
function snippet(attributes: Record<string, string>): void {
  const script = document.createElement('script')
  script.setAttribute('data-key', TRACKING_KEY)
  script.setAttribute('data-collector', COLLECTOR_URL)
  for (const [name, value] of Object.entries(attributes)) script.setAttribute(name, value)
  document.head.appendChild(script)
}

async function boot(attributes: Record<string, string> = {}): Promise<void> {
  snippet(attributes)
  vi.resetModules()
  await import('../../apps/tracker/src/browser.ts')
}

// Run synchronously so a test can navigate or change consent before the
// config fetch resolves. One settle() lets that response reach the tracker.
let bundle = ''
// Built here, not inside the first test that needs it: on a busy machine the
// build outlasts a test's time limit, and the late boot then fails the next one.
beforeAll(() => {
  execFileSync(process.execPath, ['scripts/build-tracker.mjs'])
  bundle = readFileSync('apps/tracker/bundle/oa.js', 'utf8')
}, 60_000)
function bootBundle(attributes: Record<string, string> = {}): Tracker {
  snippet(attributes)
  runInThisContext(bundle)
  return installed()
}

function installed(): Tracker {
  const tracker = (globalThis as unknown as Record<string, unknown>)['oa']
  expect(tracker).toBeTypeOf('object')
  return tracker as Tracker
}

/** Every configuration GET this page made. */
const configRequests = (): Sent[] =>
  sent.filter((request) => request.url.includes('/v1/tracker/config'))

/** Historical batches only — the heartbeat rides the same transports. */
const batches = (via?: 'fetch' | 'beacon'): Sent[] =>
  sent.filter(
    (request) => request.url.endsWith('/v1/events') && (via === undefined || request.via === via),
  )

const eventTypes = (request: Sent): string[] => {
  const body = JSON.parse(String(request.payload)) as { events?: { type?: string }[] }
  return (body.events ?? []).map((event) => String(event.type))
}

/** A failed send only reaches the retry queue after its response resolves. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

/**
 * An SPA route-change pageview — and the config revalidation behind it — waits
 * `ROUTE_SETTLE_MS` for the new route's title, on the bundle's real timers.
 */
const routeSettled = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ROUTE_SETTLE_MS + 10))

beforeEach(() => {
  resetBrowser()
  sent = []
  setCapabilities({})
})

afterEach(() => {
  installed().stop()
  document.cookie = 'oa_v_' + TRACKING_KEY + '=;Domain=example.com;Path=/;Max-Age=-1'
  for (const node of Array.from(document.head.querySelectorAll('script'))) node.remove()
  resetBrowser()
  const globals = globalThis as unknown as Record<string, unknown>
  globals['fetch'] = originalFetch
  ;(globalThis.navigator as unknown as Record<string, unknown>)['sendBeacon'] = originalSendBeacon
})

describe('tracker boot path', () => {
  it('sends the first pageview from a real <script> tag, with no injected transport', async () => {
    await boot()

    const [batch] = batches()
    expect(batch).toBeDefined()
    if (!batch) return

    expect(batch.url).toBe(`${COLLECTOR_URL}/v1/events`)
    expect(eventTypes(batch)).toContain('page_view')

    const body = JSON.parse(String(batch.payload)) as { tracking_key?: string }
    expect(body.tracking_key).toBe(TRACKING_KEY)

    // `text/plain;charset=UTF-8` is what keeps this a CORS *simple* request, so
    // the batch costs no preflight on any page load.
    expect(batch.contentType).toBe(INGEST_CONTENT_TYPE)
  })

  it('queues nothing: the no_transport branch is never taken', async () => {
    // The exact production symptom of ADR-0019 open item 1 was an event that
    // went nowhere and came back to the retry queue with reason `no_transport`,
    // forever. A delivered pageview leaves the queue empty.
    await boot()
    await settle()

    expect(window.localStorage.getItem('oa.retry')).toBeNull()
  })

  it('also loads the site configuration, as it always did', async () => {
    await boot()

    const config = sent.find((request) => request.url.includes('/v1/tracker/config'))
    expect(config?.url).toBe(
      `${COLLECTOR_URL}/v1/tracker/config?key=${encodeURIComponent(TRACKING_KEY)}`,
    )
  })

  it('flushes on the way out through sendBeacon, with a string payload', async () => {
    await boot()
    installed().track('checkout_started')
    window.dispatchEvent(new Event('pagehide'))

    const [beacon] = batches('beacon')
    expect(beacon?.url).toBe(`${COLLECTOR_URL}/v1/events`)
    // A string, never a Blob: the browser then stamps the beacon
    // `text/plain;charset=UTF-8` itself, which is the one content type that both
    // matches INGEST_CONTENT_TYPE and keeps the request preflight-free. A Blob
    // would let a type be set — and any type we set costs a preflight on a
    // request the page is unloading out from under.
    expect(typeof beacon?.payload).toBe('string')
    expect(beacon && eventTypes(beacon)).toContain('custom_event')
  })

  it('still delivers in a browser with no sendBeacon', async () => {
    setCapabilities({ sendBeacon: false })
    await boot()
    installed().track('checkout_started')
    window.dispatchEvent(new Event('pagehide'))
    await settle()

    expect(sent.some((request) => request.via === 'beacon')).toBe(false)
    const custom = batches('fetch').filter((batch) => eventTypes(batch).includes('custom_event'))
    expect(custom).toHaveLength(1)
    expect(window.localStorage.getItem('oa.retry')).toBeNull()
  })

  it('still delivers the unload flush in a browser with no fetch', async () => {
    setCapabilities({ fetch: false })
    await boot()
    installed().track('checkout_started')
    window.dispatchEvent(new Event('pagehide'))

    // With no fetch the pageview is correctly requeued rather than lost, and the
    // beacon on the way out carries both it and the buffered custom event.
    const [beacon] = batches('beacon')
    expect(beacon).toBeDefined()
    if (!beacon) return
    expect(eventTypes(beacon)).toEqual(expect.arrayContaining(['page_view', 'custom_event']))
  })

  it('revalidates configuration on a route change, but only once the TTL has expired', async () => {
    // ADR-0034 D4's second half. Configuration is fetched once, at start, so a
    // single-page app tab that never reloads would sit on a five-minute cache
    // forever — the TTL alone fixes nothing without something asking again.
    const startedAt = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt)

    await boot()
    await settle()
    expect(configRequests()).toHaveLength(1)

    // Inside the TTL a route change costs nothing: the cache answers without
    // touching the network, which is what makes this affordable at all.
    window.history.pushState({}, '', '/inside-the-ttl')
    await routeSettled()
    expect(configRequests()).toHaveLength(1)

    // Past it, the next route change revalidates. In production that request is
    // conditional and the common answer is a bodyless 304.
    clock.mockReturnValue(startedAt + CONFIG_CACHE_TTL_MS + 1)
    window.history.pushState({}, '', '/past-the-ttl')
    await routeSettled()
    expect(configRequests()).toHaveLength(2)

    clock.mockRestore()
  })

  it('writes nothing to the device in strict mode, and still sends (ADR-0064 D5)', async () => {
    // The claim `data-storage="none"` makes is absolute, so the assertion is
    // absolute too: not "no oa.* key", but no call at all, on either store, in
    // either direction. Reads are asserted because ePrivacy Article 5(3) names
    // storage *and access*, and `safeStorage`'s own `__oa__` write probe is in
    // scope for the same reason — which is why the spies are installed before
    // the bundle is ever imported.
    const local = vi.spyOn(window.localStorage, 'setItem')
    const localRead = vi.spyOn(window.localStorage, 'getItem')
    const session = vi.spyOn(window.sessionStorage, 'setItem')
    const sessionRead = vi.spyOn(window.sessionStorage, 'getItem')

    await boot({ 'data-storage': 'none' })
    installed().track('checkout_started')
    window.dispatchEvent(new Event('pagehide'))
    await settle()

    expect(local).not.toHaveBeenCalled()
    expect(session).not.toHaveBeenCalled()
    expect(localRead).not.toHaveBeenCalled()
    expect(sessionRead).not.toHaveBeenCalled()

    // Strict is about storage, not about silence: the visit is still measured.
    expect(batches().flatMap(eventTypes)).toEqual(
      expect.arrayContaining(['page_view', 'custom_event']),
    )

    local.mockRestore()
    session.mockRestore()
    localRead.mockRestore()
    sessionRead.mockRestore()
  })

  it('writes to the device in the ordinary mode, which is what makes the strict test mean something', async () => {
    // A negative assertion is only worth what its positive twin proves: without
    // this, "no writes" would also pass on a tracker that had stopped booting.
    const local = vi.spyOn(window.localStorage, 'setItem')
    const session = vi.spyOn(window.sessionStorage, 'setItem')

    await boot()
    await settle()

    expect(local).toHaveBeenCalled()
    expect(session).toHaveBeenCalled()

    local.mockRestore()
    session.mockRestore()
  })

  it('still honours #oa-ignore before the snippet is validated', async () => {
    // The exclusion check moved *after* the attribute read (strict mode decides
    // whether it may touch storage at all) and must still sit before the key
    // check — ADR-0057 F6's point is that an operator can exclude their browser
    // on a page whose tag is broken.
    resetBrowser('/pricing#oa-ignore')
    const script = document.createElement('script')
    script.setAttribute('data-collector', COLLECTOR_URL)
    document.head.appendChild(script)

    vi.resetModules()
    await import('../../apps/tracker/src/browser.ts')

    expect(window.localStorage.getItem('oa_ignore')).toBe('1')
    expect((globalThis as unknown as Record<string, unknown>)['oa']).toBeUndefined()
    expect(sent).toHaveLength(0)
    ;(globalThis as unknown as Record<string, unknown>)['oa'] = { stop: () => undefined }
  })

  it('has no exclusion flag in strict mode, and says so by measuring anyway', async () => {
    // The documented consequence of D5 rather than an oversight: the flag is
    // localStorage, so honouring it would be the access strict mode promises not
    // to make. A browser carrying the flag from an ordinary page is measured
    // once the site turns strict mode on.
    window.localStorage.setItem('oa_ignore', '1')
    await boot({ 'data-storage': 'none' })

    expect(batches().flatMap(eventTypes)).toContain('page_view')
  })

  it('keeps consent in memory only in strict mode', async () => {
    const local = vi.spyOn(window.localStorage, 'setItem')
    await boot({ 'data-storage': 'none' })
    installed().consent('granted')

    expect(local).not.toHaveBeenCalled()
    expect(window.localStorage.getItem('oa.consent')).toBeNull()
    local.mockRestore()
  })

  it('starts nothing when the snippet carries no key', async () => {
    // Unchanged behaviour, pinned because the transport wiring sits right next
    // to this guard: a snippet without a key must not install a tracker at all.
    const script = document.createElement('script')
    script.setAttribute('data-collector', COLLECTOR_URL)
    document.head.appendChild(script)

    vi.resetModules()
    await import('../../apps/tracker/src/browser.ts')

    expect((globalThis as unknown as Record<string, unknown>)['oa']).toBeUndefined()
    expect(sent).toHaveLength(0)

    // The afterEach hook expects an installed tracker; give it a no-op.
    ;(globalThis as unknown as Record<string, unknown>)['oa'] = { stop: () => undefined }
  })
})

it('waits for site config on a pre-consented page so the landing view and first beat agree', async () => {
  setCapabilities({ cookie: true })
  await boot({ 'data-visitor-consent': 'granted' })
  await settle()
  const requests = sent
    .filter((s) => s.payload)
    .map((s) => JSON.parse(String(s.payload)) as { client_visitor_id?: string })
  expect(requests).toHaveLength(2)
  expect(requests[0]?.client_visitor_id).toMatch(/^[0-9a-f]{32}$/)
  expect(requests[1]?.client_visitor_id).toBe(requests[0]?.client_visitor_id)
  expect(batches().flatMap(eventTypes)).toEqual(['page_view'])
})

describe('data-visitor-id="cookie"', () => {
  const declared = { 'data-visitor-consent': 'granted', 'data-visitor-id': 'cookie' }
  const cookieName = 'oa_v_' + TRACKING_KEY
  const ids = () =>
    sent
      .filter((request) => request.payload)
      .map(
        (request) =>
          (JSON.parse(String(request.payload)) as Record<string, unknown>)['client_visitor_id'],
      )
  /** Answers settings requests with `answer`, everything else with a 202. */
  const settings = (answer: () => Promise<Response>) => {
    const original = globalThis.fetch as unknown as (
      u: string,
      i?: RequestInit,
    ) => Promise<Response>
    ;(globalThis as unknown as Record<string, unknown>)['fetch'] = (
      url: string,
      init?: RequestInit,
    ) => (url.includes('/v1/tracker/config') ? answer() : original(url, init))
  }

  it.each(['never answers', 'fails', 'is an error'])(
    'identifies a new visitor from the first event when the settings request %s',
    async (kind) => {
      setCapabilities({ cookie: true })
      settings(() =>
        kind === 'fails'
          ? Promise.reject(new Error('offline'))
          : kind === 'is an error'
            ? Promise.resolve(new Response(null, { status: 503 }))
            : new Promise(() => undefined),
      )
      const tracker = bootBundle(declared)
      // Sent at once, not held for the settings.
      expect(batches().flatMap(eventTypes)).toEqual(['page_view'])
      await settle()
      tracker.track('signup')
      window.dispatchEvent(new Event('pagehide'))
      expect(batches().flatMap(eventTypes)).toContain('custom_event')
      expect(ids()[0]).toMatch(/^[a-f0-9]{32}$/)
      expect(new Set(ids()).size).toBe(1)
      expect(document.cookie).toContain(cookieName + '=' + String(ids()[0]))
    },
  )

  it('needs consent as well, and then uses the ID without waiting for settings', async () => {
    settings(() => new Promise(() => undefined))
    const tracker = bootBundle({ 'data-visitor-id': 'cookie' })
    tracker.track('before')
    tracker.flush()
    expect(ids().every((id) => id === undefined)).toBe(true)
    expect(document.cookie).toBe('')
    tracker.visitorConsent(true)
    tracker.track('after')
    tracker.flush()
    expect(ids().at(-1)).toMatch(/^[a-f0-9]{32}$/)
  })

  it('lets a cookieless site overrule the tag, and a later failure does not undo that', async () => {
    setCapabilities({ cookie: false })
    const tracker = bootBundle(declared)
    await settle()
    expect(document.cookie).toBe('')
    tracker.applyConfig({ cookie: null })
    tracker.track('after')
    tracker.flush()
    expect(ids().at(-1)).toBeUndefined()
    expect(document.cookie).toBe('')
  })

  it.each([
    ['strict storage', { 'data-storage': 'none' }],
    ['another value', { 'data-visitor-id': 'cookieless' }],
  ])('stays without an ID under %s', async (_name, extra) => {
    settings(() => new Promise(() => undefined))
    const tracker = bootBundle({ ...declared, ...extra })
    tracker.track('signup')
    window.dispatchEvent(new Event('pagehide'))
    expect(ids().length).toBeGreaterThan(0)
    expect(ids().every((id) => id === undefined)).toBe(true)
    expect(document.cookie).toBe('')
  })

  it('writes and sends nothing for a visitor whose opt-out signal is honoured', () => {
    Object.defineProperty(navigator, 'globalPrivacyControl', { value: true, configurable: true })
    try {
      bootBundle(declared).track('signup')
      window.dispatchEvent(new Event('pagehide'))
      expect(ids()).toHaveLength(0)
      expect(document.cookie).toBe('')
    } finally {
      delete (navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl
    }
  })
})

const chrome =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'
const tiktok =
  'Mozilla/5.0 (Linux; Android 14; wv) AppleWebKit/537.36 Chrome/138.0.0.0 Mobile Safari/537.36 musical_ly_2024007030 AppName/musical_ly BytedanceWebview/d8a21c6'

it.each(
  [chrome, tiktok].flatMap((agent) =>
    [true, false, undefined].map((webdriver) => ({ agent, webdriver })),
  ),
)(
  'suppresses a visitor allowed by the bot rules only for explicit WebDriver ($agent, $webdriver)',
  async ({ agent, webdriver }) => {
    expect(classifyUserAgent(agent).bot).toBe(false)
    Object.defineProperty(navigator, 'webdriver', { configurable: true, value: webdriver })
    const ua = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(agent)
    const referrer = vi
      .spyOn(document, 'referrer', 'get')
      .mockReturnValue('https://www.google.com/')
    setCapabilities({ cookie: true })
    const tracker = bootBundle({ 'data-visitor-consent': 'granted' })
    await settle()
    tracker.track('signup')
    window.dispatchEvent(new Event('pagehide'))
    ua.mockRestore()
    referrer.mockRestore()
    if (webdriver) {
      expect(sent.filter((request) => request.payload)).toHaveLength(0)
      expect(document.cookie).toBe('')
      expect(localStorage.getItem('oa.retry')).toBeNull()
    } else {
      expect(batches().flatMap(eventTypes)).toContain('page_view')
      expect(sent.some((request) => request.url.endsWith('/heartbeat'))).toBe(true)
    }
  },
)

it('keeps the public API and wire names intact in the minified browser bundle', async () => {
  setCapabilities({ cookie: true })
  const tracker = bootBundle({ 'data-visitor-consent': 'granted' })
  await settle()
  expect(JSON.parse(String(batches()[0]?.payload))).toMatchObject({
    tracking_key: TRACKING_KEY,
    client_visitor_id: expect.stringMatching(/^[a-f0-9]{32}$/),
  })
  tracker.visitorConsent(false)
  tracker.track('after_revoke')
  tracker.flush()
  expect(JSON.parse(String(batches().at(-1)?.payload))).not.toHaveProperty('client_visitor_id')
})

describe('checkout consent in the minified browser bundle', () => {
  const id = '12345678-9abc-4def-8123-456789abcdef'
  const confirmation = '/thanks?checkout_id=' + id
  const explicit = { 'data-require-consent': 'true' }
  const conversions = () =>
    batches()
      .flatMap(
        ({ payload }) => (JSON.parse(String(payload)) as { events: { type: string }[] }).events,
      )
      .filter((event) => event.type === 'conversion')

  beforeEach(() => {
    setCapabilities({ revenue: true })
    resetBrowser(confirmation)
  })

  it('never links a pre-consent checkout after an SPA navigation and a late config', async () => {
    const tracker = bootBundle(explicit)
    const ref = tracker.checkoutRef()
    window.history.pushState(null, '', '/account')
    await routeSettled()
    tracker.consent('granted')
    await settle()
    // A reference is stable for the page, even when its first use made it
    // ineligible for attribution. Asking again must not revive the link.
    expect(tracker.checkoutRef()).toBe(ref)
    tracker.flush()
    expect(conversions()).toEqual([])
    expect(JSON.stringify(sent)).not.toContain(id)
    expect(JSON.stringify(sent)).not.toContain(ref)
  })

  it.each(['before', 'after'])(
    'does not replay the confirmation when config arrives %s consent',
    async (order) => {
      const tracker = bootBundle(explicit)
      if (order === 'before') await settle()
      tracker.consent('granted')
      await settle()
      tracker.flush()
      // Consent is prospective, even on the same page. A new visit with
      // consent may link, regardless of which arrived first.
      expect(conversions()).toEqual([])
      window.history.pushState(null, '', '/account')
      window.history.pushState(null, '', confirmation)
      await routeSettled()
      expect(conversions()).toMatchObject([{ name: 'oa:purchase', properties: { order_id: id } }])
    },
  )

  it.each(['denied', 'unknown'] as const)(
    'discards links awaiting config on withdrawal (%s)',
    async (state) => {
      localStorage.setItem('oa.consent', 'granted')
      const tracker = bootBundle(explicit)
      const ref = tracker.checkoutRef()
      tracker.consent(state)
      window.history.pushState(null, '', '/account')
      await routeSettled()
      tracker.consent('granted')
      await settle()
      expect(tracker.checkoutRef()).toBe(ref)
      tracker.flush()
      expect(conversions()).toEqual([])
    },
  )

  it('forgets pending links when collection pauses and ignores checkouts during the pause', async () => {
    const tracker = bootBundle()
    tracker.applyConfig({ disabled: true })
    tracker.checkoutRef()
    window.history.pushState(null, '', '/account')
    await routeSettled()
    // The initial config re-enables collection and turns attribution on.
    await settle()
    tracker.flush()
    expect(conversions()).toEqual([])
  })

  it('still deduplicates a purchase already sent before withdrawal', async () => {
    localStorage.setItem('oa.consent', 'granted')
    const tracker = bootBundle(explicit)
    await settle()
    tracker.flush()
    expect(conversions()).toHaveLength(1)
    tracker.consent('denied')
    window.history.pushState(null, '', '/account')
    await routeSettled()
    tracker.consent('granted')
    window.history.pushState(null, '', confirmation)
    await routeSettled()
    expect(conversions()).toHaveLength(1)
  })
})

it.each(['navigation', 'stop'])(
  'clears only pending scroll timers on %s in the minified bundle',
  async (reset) => {
    const completed = document.createElement('section')
    completed.dataset['oaScroll'] = 'pricing_seen'
    const pending = document.createElement('section')
    pending.dataset['oaScroll'] = 'faq_seen'
    pending.dataset['oaScrollDelay'] = '60000'
    document.body.append(completed, pending)

    let report!: (entries: IntersectionObserverEntry[]) => void
    const entry = (target: Element, visible: boolean): IntersectionObserverEntry => ({
      target,
      isIntersecting: visible,
      intersectionRatio: visible ? 1 : 0,
      intersectionRect: new DOMRect(),
      boundingClientRect: new DOMRect(),
      rootBounds: null,
      time: 0,
    })
    const unobserve = vi.fn()
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: typeof report) {
          report = callback
        }
        observe = vi.fn()
        unobserve = unobserve
        disconnect = vi.fn()
      },
    )
    try {
      const tracker = bootBundle()
      await settle()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const schedule = vi.spyOn(globalThis, 'setTimeout')
      const cancel = vi.spyOn(globalThis, 'clearTimeout')
      report([entry(pending, false)])
      report([entry(completed, true), entry(pending, true)])
      const delay = schedule.mock.results.at(-1)?.value
      expect(delay).toBeDefined()
      vi.advanceTimersByTime(0)
      expect(unobserve).toHaveBeenCalledWith(completed)

      if (reset === 'navigation') window.history.pushState(null, '', '/next')
      else tracker.stop()
      tracker.stop()
      // In browsers clearTimeout(true) cancels timer 1, possibly the host's.
      expect(cancel.mock.calls).toEqual([[delay]])
    } finally {
      vi.restoreAllMocks()
      vi.useRealTimers()
      vi.unstubAllGlobals()
      completed.remove()
      pending.remove()
    }
  },
)
