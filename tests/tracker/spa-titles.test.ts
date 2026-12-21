import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHarness, resetBrowser, settle } from './harness.ts'

/**
 * SPA route changes and `document.title`.
 *
 * A single-page app changes the URL first and the title afterwards, once the
 * new route has rendered. A pageview that reads the title at the moment the
 * URL changes records the PREVIOUS page's title against the new URL — every
 * in-app navigation one page behind. So the URL is taken when the route
 * changes, and the title a short, bounded time later.
 */

type Event = Record<string, unknown>
const page = (event: Event | undefined) => event?.['page'] as Record<string, unknown> | undefined

/** Change the URL the way a browser's back button does: no patched method runs. */
const goBackTo = (url: string): void => {
  History.prototype.replaceState.call(window.history, null, '', url)
  window.dispatchEvent(new PopStateEvent('popstate'))
}

beforeEach(() => {
  resetBrowser()
  document.title = 'Pricing'
})

afterEach(() => {
  document.title = ''
})

describe('route-change pageview titles', () => {
  it('records the title the new route sets after the URL changes', () => {
    const h = createHarness()
    expect(page(h.eventsOfType('page_view')[0])?.['title']).toBe('Pricing')

    window.history.pushState(null, '', '/features')
    // The router renders the route, and only then sets its title.
    document.title = 'Features'
    h.runTimers()

    const views = h.eventsOfType('page_view')
    expect(views).toHaveLength(2)
    expect(page(views[1])).toEqual({ url: 'https://shop.example.com/features', title: 'Features' })
    expect(views[1]?.['referrer']).toBe('https://shop.example.com/pricing?utm_source=google')
    h.stop()
  })

  it('dates the pageview at the route change, not when the title is read', () => {
    const h = createHarness()
    const changedAt = h.now()

    window.history.pushState(null, '', '/features')
    h.advance(400)
    document.title = 'Features'
    h.runTimers()

    const view = h.eventsOfType('page_view')[1]
    expect(view?.['occurred_at']).toBe(new Date(changedAt).toISOString())
    h.stop()
  })

  it('closes the previous route’s engagement before the new pageview', () => {
    const h = createHarness()
    h.advance(5_000)

    window.history.pushState(null, '', '/features')
    document.title = 'Features'
    h.runTimers()

    const types = h
      .events()
      .filter((event) => event['type'] === 'engagement' || event['type'] === 'page_view')
      .map((event) => [event['type'], page(event)?.['url']])
    expect(types).toEqual([
      ['page_view', 'https://shop.example.com/pricing?utm_source=google'],
      ['engagement', 'https://shop.example.com/pricing?utm_source=google'],
      ['page_view', 'https://shop.example.com/features'],
    ])
    h.stop()
  })

  it('records the title on popstate too', () => {
    const h = createHarness()

    goBackTo('/blog')
    document.title = 'Blog'
    h.runTimers()

    expect(page(h.eventsOfType('page_view')[1])).toEqual({
      url: 'https://shop.example.com/blog',
      title: 'Blog',
    })
    h.stop()
  })

  it('does not let a same-URL replaceState settle the pageview early', () => {
    // Routers store scroll state with replaceState on the URL they just pushed.
    const h = createHarness()

    window.history.pushState(null, '', '/features')
    window.history.replaceState({ scroll: 0 }, '', '/features')
    document.title = 'Features'
    h.runTimers()

    const views = h.eventsOfType('page_view')
    expect(views).toHaveLength(2)
    expect(page(views[1])?.['title']).toBe('Features')
    h.stop()
  })

  it('evaluates url_pattern rules against the settled title', async () => {
    const h = createHarness({
      config: {
        noCodeRules: [
          {
            rule_id: 'r_url',
            name: 'docs_reached',
            version: 1,
            trigger: 'url_pattern',
            url_pattern: '/docs/*',
            properties: [{ key: 'title', source: 'page_title' }],
          },
        ] as never,
      },
    })

    window.history.pushState(null, '', '/docs/start')
    document.title = 'Getting started'
    h.runTimers()
    h.tracker.flush()
    await settle()

    const [rule] = h.eventsOfType('custom_event')
    expect(rule).toMatchObject({ name: 'docs_reached', properties: { title: 'Getting started' } })
    expect(page(rule)?.['url']).toBe('https://shop.example.com/docs/start')
    h.stop()
  })
})

describe('rapid navigation', () => {
  it('coalesces pushes inside the debounce window', () => {
    const h = createHarness()

    window.history.pushState(null, '', '/b')
    document.title = 'B'
    window.history.pushState(null, '', '/c')
    document.title = 'C'
    h.runTimers()

    const views = h.eventsOfType('page_view').map((view) => [page(view), view['referrer']])
    expect(views.slice(1)).toEqual([
      [
        { url: 'https://shop.example.com/c', title: 'C' },
        'https://shop.example.com/pricing?utm_source=google',
      ],
    ])
    h.stop()
  })

  it('records only the final path after a 10 ms redirect', () => {
    // A redirect: /login is pushed and replaced before it ever renders.
    const h = createHarness()

    window.history.pushState(null, '', '/login')
    h.advance(10)
    window.history.replaceState(null, '', '/dashboard')
    document.title = 'Dashboard'
    h.runTimers()

    const views = h.eventsOfType('page_view').map(page)
    expect(views.slice(1)).toEqual([
      { url: 'https://shop.example.com/dashboard', title: 'Dashboard' },
    ])
    h.stop()
  })

  it('sends one pageview per route, however the timers interleave', () => {
    const h = createHarness()

    window.history.pushState(null, '', '/b')
    window.history.pushState(null, '', '/c')
    h.runTimers()
    h.runTimers()
    window.history.pushState(null, '', '/c')
    h.runTimers()

    const urls = h.eventsOfType('page_view').map((view) => page(view)?.['url'])
    expect(urls).toEqual([
      'https://shop.example.com/pricing?utm_source=google',
      'https://shop.example.com/c',
    ])
    h.stop()
  })
})

describe('leaving with a pageview pending', () => {
  it('sends the pending pageview in the pagehide beacon', () => {
    const h = createHarness()

    window.history.pushState(null, '', '/features')
    document.title = 'Features'
    window.dispatchEvent(new Event('pagehide'))

    const beacon = h.batches().filter((request) => request.via === 'beacon')
    const events = beacon.flatMap((request) => request.body['events'] as Event[])
    const view = events.find((event) => event['type'] === 'page_view')
    expect(page(view)).toEqual({ url: 'https://shop.example.com/features', title: 'Features' })

    // The deferred read that was still scheduled must not send it twice.
    h.runTimers()
    expect(h.eventsOfType('page_view')).toHaveLength(2)
    h.stop()
  })

  it('sends it when the tab is hidden', () => {
    const h = createHarness()

    window.history.pushState(null, '', '/features')
    document.title = 'Features'
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    try {
      document.dispatchEvent(new Event('visibilitychange'))
    } finally {
      delete (document as unknown as Record<string, unknown>)['visibilityState']
    }

    expect(page(h.eventsOfType('page_view')[1])).toEqual({
      url: 'https://shop.example.com/features',
      title: 'Features',
    })
    h.stop()
  })
})

it('records a manual pageview only when the pathname changes', () => {
  const h = createHarness()
  try {
    // Bypass the patched history method, as a router the tracker missed would.
    History.prototype.replaceState.call(window.history, null, '', '/pricing?plan=annual')
    h.tracker.pageview()
    h.runTimers()
    History.prototype.replaceState.call(window.history, null, '', '/checkout')
    h.tracker.pageview()
    h.runTimers()
    h.tracker.pageview()
    h.runTimers()
    expect(h.eventsOfType('page_view').map((event) => page(event)?.['url'])).toEqual([
      'https://shop.example.com/pricing?utm_source=google',
      'https://shop.example.com/checkout',
    ])
  } finally {
    h.stop()
  }
})

it('counts pathname transitions, using the URL at debounce time and current event URLs', () => {
  const h = createHarness()
  try {
    window.history.pushState(null, '', '?q=one')
    window.history.replaceState(null, '', '?tags=two')
    goBackTo('/pricing?q=one#section')
    window.history.pushState(null, '', '/bookmarks?utm_source=arrival')
    window.history.replaceState(null, '', '?utm_source=later&ref=x&gclid=y&token=secret#section')
    document.title = 'Bookmarks'
    h.runTimers()
    h.tracker.track('saved')
    h.runTimers()
    goBackTo('/pricing')
    h.runTimers()
    expect(h.eventsOfType('page_view').map((e) => page(e)?.['url'])).toEqual([
      'https://shop.example.com/pricing?utm_source=google',
      'https://shop.example.com/bookmarks?utm_source=later&ref=x&gclid=y',
      'https://shop.example.com/pricing',
    ])
    expect(page(h.eventsOfType('custom_event')[0])?.['url']).toBe(
      'https://shop.example.com/bookmarks?utm_source=later&ref=x&gclid=y',
    )
  } finally {
    h.stop()
  }
})

it('beacons a buffered goal after a hide and return, without sending an empty batch', () => {
  const h = createHarness()
  try {
    for (const value of ['hidden', 'visible']) {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value })
      document.dispatchEvent(new Event('visibilitychange'))
    }
    h.tracker.track('saved')
    window.dispatchEvent(new Event('pagehide'))
    expect(h.batches().at(-1)).toMatchObject({
      via: 'beacon',
      body: { events: [{ name: 'saved' }] },
    })
    const count = h.sent.length
    window.dispatchEvent(new Event('pagehide'))
    h.runTimers()
    expect(h.sent).toHaveLength(count)
  } finally {
    delete (document as unknown as Record<string, unknown>)['visibilityState']
    h.stop()
  }
})

it('freezes the URL at 100 ms while waiting for the title and ignores a later replace', () => {
  const timers = new Map<number, () => void>()
  const h = createHarness({
    schedule(task, ms) {
      timers.set(ms, task)
    },
  })
  try {
    window.history.pushState(null, '', '/settings')
    window.history.replaceState(null, '', '/settings/account')
    timers.get(100)!()
    window.history.replaceState(null, '', '/ignored')
    document.title = 'Account'
    timers.get(500)!()
    expect(page(h.eventsOfType('page_view')[1])).toEqual({
      url: 'https://shop.example.com/settings/account',
      title: 'Account',
    })
  } finally {
    h.stop()
  }
})
