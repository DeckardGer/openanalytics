import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHarness, resetBrowser, settle, type Harness } from './harness.ts'

/**
 * Scroll goals and scroll depth, in a real DOM.
 *
 * happy-dom has no layout, so visibility is driven by hand: a stand-in
 * `IntersectionObserver` records what the tracker observes and lets a test say
 * "this element is now 60% visible", and scroll depth is driven by defining the
 * three numbers the tracker reads (`scrollY`, `innerHeight`, `scrollHeight`).
 * What is asserted is still the wire.
 */

interface FakeObserver {
  readonly callback: IntersectionObserverCallback
  readonly targets: Set<Element>
}

let observers: FakeObserver[] = []
const original = Object.getOwnPropertyDescriptor(window, 'IntersectionObserver')

class FakeIntersectionObserver {
  readonly record: FakeObserver
  constructor(callback: IntersectionObserverCallback) {
    this.record = { callback, targets: new Set() }
    observers.push(this.record)
  }
  observe(target: Element): void {
    this.record.targets.add(target)
  }
  unobserve(target: Element): void {
    this.record.targets.delete(target)
  }
  disconnect(): void {
    this.record.targets.clear()
  }
  takeRecords(): IntersectionObserverEntry[] {
    return []
  }
}

/** Reports `target` at `ratio` to every live observer watching it. */
function show(target: Element | null, ratio: number, viewportShare = ratio): void {
  if (!target) throw new Error('no target')
  for (const observer of observers) {
    if (!observer.targets.has(target)) continue
    observer.callback(
      [
        {
          target,
          isIntersecting: ratio > 0,
          intersectionRatio: ratio,
          // The element's visible height as a share of a 1000px viewport.
          intersectionRect: { height: viewportShare * 1000 } as DOMRectReadOnly,
          rootBounds: { height: 1000 } as DOMRectReadOnly,
          boundingClientRect: {} as DOMRectReadOnly,
          time: 0,
        } as IntersectionObserverEntry,
      ],
      {} as IntersectionObserver,
    )
  }
}

function html(markup: string): void {
  document.body.innerHTML = markup
}

function names(h: Harness): unknown[] {
  return h.eventsOfType('custom_event').map((event) => event['name'])
}

async function drain(h: Harness): Promise<void> {
  await settle()
  h.tracker.flush()
  await settle()
}

const EVENT_BASE = ['event_id', 'type', 'occurred_at', 'client_session_id', 'page']

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('scroll goals (data-oa-scroll)', () => {
  beforeEach(() => {
    resetBrowser('/pricing')
    html('')
    observers = []
    Object.defineProperty(window, 'IntersectionObserver', {
      configurable: true,
      writable: true,
      value: FakeIntersectionObserver,
    })
  })

  afterEach(() => {
    html('')
    if (original) Object.defineProperty(window, 'IntersectionObserver', original)
  })

  it('fires the named goal once the element is half visible, once per pageview', async () => {
    html('<section id="pricing" data-oa-scroll="pricing_seen" data-oa-prop-plan="pro"></section>')
    const h = createHarness()
    const section = document.querySelector('#pricing')

    show(section, 0.3)
    await drain(h)
    expect(names(h)).toEqual([])

    show(section, 0.6)
    show(section, 0)
    show(section, 0.9)
    await drain(h)

    const events = h.eventsOfType('custom_event')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ name: 'pricing_seen', properties: { plan: 'pro' } })
    h.stop()
  })

  it('sends a goal with no properties as a name and nothing optional', async () => {
    // Pinned on the wire: an absent property bag is no `properties` key at
    // all, as for a bare `oa.track()` (tests/tracker/wire-shape.test.ts).
    html('<section id="faq" data-oa-scroll="faq_seen"></section>')
    const h = createHarness()

    show(document.getElementById('faq'), 0.6)
    await sleep(5)
    await drain(h)

    const [event] = h.eventsOfType('custom_event')
    expect(Object.keys(event ?? {})).toEqual([...EVENT_BASE, 'name'])
    h.stop()
  })

  it('honours a threshold, and counts a section taller than the screen once it fills it', async () => {
    html(
      [
        '<div id="hero" data-oa-scroll="hero_seen" data-oa-scroll-threshold="0.9"></div>',
        '<div id="tall" data-oa-scroll="docs_read"></div>',
      ].join(''),
    )
    const h = createHarness()

    show(document.querySelector('#hero'), 0.8)
    // A section three screens tall can never be half visible; it counts once
    // it covers half of the viewport.
    show(document.querySelector('#tall'), 0.2, 0.6)
    await drain(h)
    expect(names(h)).toEqual(['docs_read'])

    show(document.querySelector('#hero'), 0.95)
    await drain(h)
    expect(names(h)).toEqual(['docs_read', 'hero_seen'])
    h.stop()
  })

  it('waits for the delay, and a visitor who scrolls past first does not count', async () => {
    html('<div id="cta" data-oa-scroll="cta_seen" data-oa-scroll-delay="40"></div>')
    const h = createHarness()
    const cta = document.querySelector('#cta')

    show(cta, 1)
    await sleep(10)
    show(cta, 0)
    await sleep(60)
    await drain(h)
    expect(names(h)).toEqual([])

    show(cta, 1)
    await sleep(60)
    await drain(h)
    expect(names(h)).toEqual(['cta_seen'])
    h.stop()
  })

  it('ignores an invalid or reserved goal name', async () => {
    html(
      [
        '<div id="a" data-oa-scroll="has spaces"></div>',
        '<div id="b" data-oa-scroll="oa:scroll_50"></div>',
        '<div id="c" data-oa-scroll=""></div>',
      ].join(''),
    )
    const h = createHarness()

    for (const id of ['#a', '#b', '#c']) show(document.querySelector(id), 1)
    await drain(h)

    expect(names(h)).toEqual([])
    h.stop()
  })

  it('skips document rescans and visibility tracking during unrelated DOM churn', async () => {
    const h = createHarness()
    const documentScan = vi.spyOn(document, 'querySelectorAll')
    const rootScan = vi.spyOn(document.documentElement, 'querySelectorAll')
    try {
      for (let i = 0; i < 20; i++) {
        const row = document.createElement('div')
        document.body.append(row)
        row.textContent = String(i)
        row.remove()
      }
      // Allow enough time for the former quarter-second rescan.
      await sleep(350)
      expect(documentScan).not.toHaveBeenCalledWith('[data-oa-scroll]')
      expect(rootScan).not.toHaveBeenCalledWith('[data-oa-scroll]')
      expect(observers).toHaveLength(0)
    } finally {
      documentScan.mockRestore()
      rootScan.mockRestore()
      h.stop()
    }
  })

  it('finds the first goal nested in a subtree inserted on an existing route', async () => {
    html('<main></main>')
    const h = createHarness()
    const wrapper = document.createElement('div')
    wrapper.innerHTML = '<section data-oa-scroll="late_nested"></section>'
    document.querySelector('main')!.append(wrapper)
    await settle()
    show(wrapper.firstElementChild, 1)
    await drain(h)
    h.stop()
    expect(names(h)).toEqual(['late_nested'])
  })

  it('observes an element that is rendered after the tracker started', async () => {
    const h = createHarness()
    const late = document.createElement('div')
    late.setAttribute('data-oa-scroll', 'late_section')
    document.body.appendChild(late)
    await settle()

    show(late, 1)
    await drain(h)
    expect(names(h)).toEqual(['late_section'])
    h.stop()
  })

  it('fires again on the next SPA pageview', async () => {
    html('<div id="faq" data-oa-scroll="faq_seen"></div>')
    const h = createHarness()

    show(document.querySelector('#faq'), 1)
    // The goal's (zero) delay runs out before the visitor navigates.
    await sleep(5)
    window.history.pushState({}, '', '/pricing/annual')
    show(document.querySelector('#faq'), 1)
    await drain(h)

    expect(names(h)).toEqual(['faq_seen', 'faq_seen'])
    h.stop()
  })

  it('does nothing without IntersectionObserver', async () => {
    Object.defineProperty(window, 'IntersectionObserver', {
      configurable: true,
      writable: true,
      value: undefined,
    })
    html('<div data-oa-scroll="x_seen"></div>')
    const h = createHarness()
    await drain(h)

    expect(h.eventsOfType('page_view')).toHaveLength(1)
    expect(names(h)).toEqual([])
    h.stop()
  })

  it('does not observe queued insertions after stop()', async () => {
    const h = createHarness()
    const late = document.createElement('div')
    late.setAttribute('data-oa-scroll', 'after_stop')
    document.body.appendChild(late)
    h.stop()
    await settle()
    window.history.pushState({}, '', '/next')
    h.tracker.pageview()
    expect(observers).toHaveLength(0)

    show(late, 1)
    await drain(h)
    expect(names(h)).toEqual([])
  })

  it('still fires a goal when rootBounds.height is zero', async () => {
    html('<div id="zero-root" data-oa-scroll="zero_root_seen"></div>')
    const h = createHarness()
    const target = document.querySelector('#zero-root')
    for (const observer of observers) {
      if (!target || !observer.targets.has(target)) continue
      observer.callback(
        [
          {
            target,
            isIntersecting: true,
            intersectionRatio: 0.8,
            intersectionRect: { height: 0 } as DOMRectReadOnly,
            rootBounds: { height: 0 } as DOMRectReadOnly,
            boundingClientRect: {} as DOMRectReadOnly,
            time: 0,
          } as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver,
      )
    }
    await sleep(5)
    await drain(h)
    expect(names(h)).toEqual(['zero_root_seen'])
    h.stop()
  })
})

describe('scroll depth (data-scroll-depth)', () => {
  const html = document.documentElement
  let scrollY = 0

  beforeEach(() => {
    resetBrowser('/blog/post')
    scrollY = 0
    Object.defineProperty(window, 'scrollY', { configurable: true, get: () => scrollY })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 1000 })
    Object.defineProperty(html, 'scrollHeight', { configurable: true, value: 4000 })
  })

  function scrollTo(y: number): void {
    scrollY = y
    window.dispatchEvent(new Event('scroll'))
  }

  it('is off unless the site opts in', async () => {
    const h = createHarness()
    scrollTo(3000)
    await drain(h)
    expect(names(h)).toEqual([])
    h.stop()
  })

  it('reads scrollHeight once per frame and keeps a milestone crossed before scrolling back', async () => {
    const height = vi.fn(() => 4000)
    Object.defineProperty(html, 'scrollHeight', { configurable: true, get: height })
    const h = createHarness({ scrollDepth: true })
    try {
      scrollTo(0)
      scrollTo(2000)
      scrollTo(0)
      await new Promise(requestAnimationFrame)
      await drain(h)
      expect(height).toHaveBeenCalledTimes(1)
      expect(names(h)).toEqual(['oa:scroll_25', 'oa:scroll_50', 'oa:scroll_75'])

      height.mockReturnValue(5000)
      scrollTo(3000)
      await new Promise(requestAnimationFrame)
      await drain(h)
      expect(height).toHaveBeenCalledTimes(2)
      expect(names(h)).toHaveLength(3)
    } finally {
      h.stop()
    }
  })

  it('stops reading layout at 100% and re-arms on the next SPA pageview', async () => {
    const height = vi.fn(() => 4000)
    Object.defineProperty(html, 'scrollHeight', { configurable: true, get: height })
    const h = createHarness({ scrollDepth: true })
    try {
      scrollTo(3000)
      await new Promise(requestAnimationFrame)
      scrollTo(0)
      scrollTo(3000)
      await new Promise(requestAnimationFrame)
      expect(height).toHaveBeenCalledTimes(1)
      window.history.pushState({}, '', '/blog/next')
      scrollTo(0)
      await new Promise(requestAnimationFrame)
      await drain(h)
      expect(height).toHaveBeenCalledTimes(2)
      expect(names(h)).toEqual([
        'oa:scroll_25',
        'oa:scroll_50',
        'oa:scroll_75',
        'oa:scroll_100',
        'oa:scroll_25',
      ])
    } finally {
      h.stop()
    }
  })

  it('reports each milestone once, as reserved oa:scroll_* events', async () => {
    const h = createHarness({ scrollDepth: true })

    scrollTo(0) // 25% of the page is on screen without scrolling at all
    scrollTo(1100) // 52.5%
    scrollTo(900)
    scrollTo(1200)
    await drain(h)
    expect(names(h)).toEqual(['oa:scroll_25', 'oa:scroll_50'])

    scrollTo(3000)
    await drain(h)
    expect(names(h)).toEqual(['oa:scroll_25', 'oa:scroll_50', 'oa:scroll_75', 'oa:scroll_100'])
    h.stop()
  })

  it('sends a milestone as a name and nothing optional', async () => {
    const h = createHarness({ scrollDepth: true })
    scrollTo(0)
    await drain(h)

    const [event] = h.eventsOfType('custom_event')
    expect(Object.keys(event ?? {})).toEqual([...EVENT_BASE, 'name'])
    h.stop()
  })

  it('starts again on the next SPA pageview', async () => {
    const h = createHarness({ scrollDepth: true })
    scrollTo(1100)
    window.history.pushState({}, '', '/blog/next')
    scrollTo(0)
    scrollTo(1100)
    await drain(h)

    expect(names(h)).toEqual(['oa:scroll_25', 'oa:scroll_50', 'oa:scroll_25', 'oa:scroll_50'])
    h.stop()
  })

  it('reports no scroll depth milestones when scrollHeight is zero', async () => {
    Object.defineProperty(html, 'scrollHeight', { configurable: true, value: 0 })
    const h = createHarness({ scrollDepth: true })
    scrollTo(0)
    await drain(h)

    expect(names(h)).toEqual([])
    h.stop()
  })
})
