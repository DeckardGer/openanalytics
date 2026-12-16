import { on } from './dom.ts'
import { attributeProperties } from './rules.ts'
import type { PropertyValue } from './sanitize.ts'
import { isValidEventName } from './sanitize.ts'

/**
 * Scroll goals and scroll depth.
 *
 * **Scroll goals** are the site's own events, declared in markup:
 *
 * ```html
 * <section data-oa-scroll="pricing_seen"
 *          data-oa-scroll-threshold="0.5"
 *          data-oa-scroll-delay="0"
 *          data-oa-prop-variant="b">
 * ```
 *
 * The goal fires as an ordinary `custom_event` named by the attribute — the
 * same event `oa.track("pricing_seen")` sends, so it is a goal, a funnel step
 * and an MCP row with nothing further to set up — once per element per
 * pageview, when the element is visible past its threshold (default half of
 * it) for its delay (default none; a visitor who scrolls past first does not
 * count). Properties are the `data-oa-prop-*` attributes on the same element,
 * read exactly as `data-oa-event` reads them.
 *
 * "Visible past the threshold" is the larger of two shares: of the element, and
 * of the viewport the element fills. The second is what lets a section taller
 * than twice the screen count at all — its own visible share never reaches a
 * half, and a pricing table on a phone is exactly that section.
 *
 * The first goal creates one shared `IntersectionObserver`. A child-list
 * observer checks inserted subtrees because even the first goal can arrive
 * after the page loads, without a route change. No scroll listener, layout
 * read or polling for goals. Browsers without `IntersectionObserver` skip
 * scroll goals.
 *
 * **Scroll depth** is opt-in (`data-scroll-depth` on the script tag): the
 * reserved events `oa:scroll_25`, `oa:scroll_50`, `oa:scroll_75` and
 * `oa:scroll_100`, each once per pageview, when the bottom of the viewport has
 * passed that share of the document. It is evaluated on scroll only, so a page
 * too short to scroll reports none — and a page that needs one wheel turn to
 * reach its end reports all four at once, which is the truth about it.
 */

const ATTRIBUTE = 'data-oa-scroll'

export interface ScrollDeps {
  readonly window: Window & typeof globalThis
  /** The site opted into scroll depth with `data-scroll-depth`. */
  readonly scrollDepth?: boolean | undefined
  readonly redactQueryKeys: () => readonly string[]
  readonly emit: (name: string, properties?: Record<string, PropertyValue>) => void
}

export function createScroll(deps: ScrollDeps) {
  const win = deps.window
  const doc = win.document
  /**
   * Per marked element, for the current pageview: its pending delay timer, or
   * `true` once it has fired. One map rather than a map and a set — and no
   * entry at all for an element that is not (or no longer) in view.
   */
  const state = new Map<Element, ReturnType<typeof setTimeout> | true>()
  let depths: number[] = []
  let total: number | undefined
  let observer: IntersectionObserver | undefined
  let mutations: MutationObserver | undefined
  let offScroll: (() => void) | undefined

  /**
   * A numeric attribute; absent or not a number reads as zero. So a threshold
   * of `0` is the default half too — "any pixel" is spelled `0.01` — which is
   * the price of not carrying a parser for one value nobody means.
   */
  const read = (element: Element, suffix: string): number =>
    +(element.getAttribute(ATTRIBUTE + suffix) as string) || 0

  const onEntries = (entries: IntersectionObserverEntry[]): void => {
    for (const entry of entries) {
      const element = entry.target
      const bounds = entry.rootBounds
      const current = state.get(element)
      if (current === true) continue
      if (
        entry.isIntersecting &&
        Math.max(
          entry.intersectionRatio,
          bounds?.height ? entry.intersectionRect.height / bounds.height : 0,
        ) >= (read(element, '-threshold') || 0.5)
      ) {
        // Started once and not restarted by the next report: the observer
        // reports every threshold crossing, and a delay that restarted on each
        // would measure the last scroll tick rather than the time in view.
        if (current === undefined) {
          state.set(
            element,
            setTimeout(
              () => {
                state.set(element, true)
                ;(observer as IntersectionObserver).unobserve(element)
                const name = element.getAttribute(ATTRIBUTE)
                if (isValidEventName(name)) {
                  deps.emit(name, attributeProperties(element, deps.redactQueryKeys()))
                }
              },
              read(element, '-delay'),
            ),
          )
        }
      } else if (current !== undefined) {
        clearTimeout(current)
        state.delete(element)
      }
    }
  }

  const observe = (element: Element): void => {
    if (state.get(element) === true) return
    // Tenths: a threshold is met within 10% of itself, and a long scroll
    // is not a callback per pixel.
    observer ??= new win.IntersectionObserver(onEntries, {
      threshold: [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1],
    })
    observer.observe(element)
  }

  const scan = (node: Node): void => {
    if (!(node instanceof win.Element) || !node.isConnected) return
    if (node.getAttribute(ATTRIBUTE)) observe(node)
    if (node.firstElementChild) node.querySelectorAll(`[${ATTRIBUTE}]`).forEach(observe)
  }

  const onScroll = (): void => {
    if (!depths.length) return
    // Share the height until the next frame, but check each position so a
    // quick reversal or immediate navigation cannot lose a milestone.
    if (total === undefined) {
      total = doc.documentElement.scrollHeight
      win.requestAnimationFrame(() => {
        total = undefined
      })
    }
    if (!total) return
    const reached = ((win.scrollY + win.innerHeight) / total) * 100
    while ((depths[0] as number) <= reached) deps.emit('oa:scroll_' + depths.shift())
  }

  const reset = (): void => {
    // Browsers would coerce a completed goal's `true` to the host's timer 1.
    for (const timer of state.values()) if (timer !== true) clearTimeout(timer)
    state.clear()
  }

  return {
    start(): void {
      if (deps.scrollDepth) offScroll = on(win, 'scroll', onScroll, { passive: true })
      if (win.IntersectionObserver) {
        // Only search new branches. Text edits and removals need no query,
        // and the whole page is searched just once per pageview.
        mutations = new win.MutationObserver((records) => {
          for (const record of records) record.addedNodes.forEach(scan)
        })
        mutations.observe(doc.documentElement, { childList: true, subtree: true })
      }
    },

    /** A new pageview: every goal and milestone may fire again. */
    onPageView(): void {
      reset()
      total = undefined
      depths = deps.scrollDepth ? [25, 50, 75, 100] : []
      // Disconnect and observe again, so an element already in view is
      // reported afresh for the new pageview.
      observer?.disconnect()
      if (mutations) scan(doc.documentElement)
    },

    stop(): void {
      offScroll?.()
      observer?.disconnect()
      observer = undefined
      mutations?.disconnect()
      mutations = undefined
      reset()
    },
  }
}
