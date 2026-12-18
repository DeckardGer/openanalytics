import {
  ACTION_ID_MAX_LENGTH,
  EMAIL_MAX_LENGTH,
  EXTERNAL_USER_ID_MAX_LENGTH,
  HEARTBEAT_INTERVAL_SECONDS,
  PAGE_TITLE_MAX_LENGTH,
  ROUTE_SETTLE_MS,
  TRACKER_SDK,
  TRACKER_VERSION,
} from './constants.ts'
import { on } from './dom.ts'
import { createEngagement } from './engagement.ts'
import { createHeartbeat } from './heartbeat.ts'
import { createInteractions } from './interaction.ts'
import { OUTBOUND_EVENT, createOutbound } from './outbound.ts'
import {
  DEFAULT_PRIVACY_POLICY,
  createPrivacyGate,
  stripLinkingHints,
  type PrivacyPolicy,
} from './privacy.ts'
import { createRules, type NoCodeRule, type Spot } from './rules.ts'
import {
  isValidEventName,
  sanitizeProperties,
  CHECKOUT_KEY,
  sanitizeReferrer,
  sanitizeUrl,
  truncate,
} from './sanitize.ts'
import { createScroll } from './scroll.ts'
import { createRetryQueue, createSessionTracker, memoryStorage, safeStorage } from './storage.ts'
import { createTransport } from './transport.ts'
import type {
  EngagementPayload,
  InteractionPayload,
  TrackerContext,
  TrackerEvent,
  TrackerEventType,
  TrackerPage,
  WebVitalPayload,
} from './types.ts'
import { visitorToken } from './visitor.ts'
import { uuidV7 } from './uuid.ts'
import { createWebVitals, type ObserverHost } from './vitals.ts'

/**
 * The tracker runtime.
 *
 * Wiring only: every rule lives in the module that owns it. What this file is
 * responsible for is the order things happen in —
 *
 * - the `event_id` is minted here, before the event reaches the transport, so a
 *   retry carries the same id (docs snapshot 02 §7.1);
 * - every signal passes the privacy gate before it becomes an event, and a
 *   linking hint additionally passes the site's own switch (ADR-0064);
 * - an SPA route change ends the previous route's engagement, resets the
 *   interaction ceiling and starts a new pageview — but not a new session
 *   (§10). The pageview takes the URL at the route change and the title
 *   `ROUTE_SETTLE_MS` later, because a router renders the new route — and only
 *   then sets its title — after the URL has changed;
 * - the way out (`pagehide`, first `hidden`) reports vitals, collects final
 *   engagement and flushes with `sendBeacon`.
 */

export interface TrackerRuntimeConfig {
  /** null suspends token use on network failure. Only an explicit false clears it. */
  readonly cookie: boolean | null
  /**
   * The site's origin allowlist, mirrored from the config response (ADR-0081).
   *
   * The runtime does not branch on it — `browser.ts` does, because the check
   * needs a `location` and this file is deliberately ignorant of one. It lives
   * here so the value travels with every other piece of configuration, which is
   * what makes it re-checked on each apply, including the re-fetch a SPA route
   * change triggers (ADR-0034, D4). Empty means unconfigured: every host counts.
   */
  readonly allowedDomains: readonly string[]
  readonly redactQueryKeys: readonly string[]
  readonly interactionSampling: number
  readonly heartbeatIntervalSeconds: number
  /** Published (or previewed) no-code rules the runtime evaluates (ADR-0034). */
  readonly noCodeRules: readonly NoCodeRule[]
  /**
   * Whether this site opted into attributed revenue (ADR-0064, D4a).
   *
   * The second half of the linking gate, and the half that is the site's choice
   * rather than the visitor's: off, the `order_id` hint is not sent at all, from
   * anybody, consent or no consent. The rule it enforces is that the choice
   * lives at the signal — a site that has not turned attribution on should not
   * have a browser sending the hint that would make it work.
   */
  readonly attributedRevenue: boolean
  /**
   * Nothing this page sends would be accepted, so it sends nothing.
   *
   * Three sources, all of them a refusal the tracker can see coming: a
   * config-endpoint 404 — the site is deleted, or blocked by expiring the key
   * (ADR-0074); the site's own `collection_paused`; and a host the site's
   * allowlist excludes (ADR-0081, D1). `emit` is the single gate that honours
   * it, so no signal path can quietly bypass it, and `flush` honours it too so
   * that events stranded by an earlier page load are not carried to a door that
   * is now closed.
   */
  readonly disabled: boolean
  readonly features: {
    readonly web_vitals: boolean
    readonly engagement: boolean
    readonly interactions: boolean
    readonly heartbeat: boolean
  }
}

/**
 * A partial configuration update. `features` is patchable field by field, so a
 * site (or the config endpoint) can turn one signal off without restating the
 * rest.
 */
export type TrackerConfigPatch = Partial<Omit<TrackerRuntimeConfig, 'features'>> & {
  readonly features?: Partial<TrackerRuntimeConfig['features']>
}

export const DEFAULT_RUNTIME_CONFIG: TrackerRuntimeConfig = {
  cookie: false,
  allowedDomains: [],
  redactQueryKeys: [],
  interactionSampling: 1,
  heartbeatIntervalSeconds: HEARTBEAT_INTERVAL_SECONDS,
  noCodeRules: [],
  disabled: false,
  features: { web_vitals: true, engagement: true, interactions: true, heartbeat: true },
  // Off until the site's configuration says otherwise, which matters most on the
  // first page load — configuration arrives after the first pageview, so the
  // conservative value is the one a visitor is served before anything is known.
  attributedRevenue: false,
}

export interface TrackerOptions {
  readonly visitorConsent?: boolean
  readonly trackingKey: string
  readonly collectorUrl: string
  /** Defaults to the ambient window; injected in tests. */
  readonly window?: Window & typeof globalThis
  readonly debug?: boolean | undefined
  /**
   * `'none'` runs the tracker memory-only (ADR-0064, D5): nothing is written to
   * `localStorage` or `sessionStorage`, so a visitor's device carries no byte of
   * ours between page loads.
   *
   * What it costs, stated where the option is declared rather than in a release
   * note: the client session hint resets on every page load, so a multi-page
   * visit is stitched by the server's sessionizer alone; the offline retry queue
   * cannot survive a page it was queued on; and `oa.consent()` holds for the
   * current page only, so a site in this mode must re-assert consent on each
   * one. `'auto'` is the default and is the ordinary behaviour.
   */
  readonly storage?: 'auto' | 'none' | undefined
  readonly privacyPolicy?: Partial<PrivacyPolicy>
  readonly config?: TrackerConfigPatch
  readonly now?: () => number
  readonly random?: () => number
  readonly schedule?: (task: () => void, delayMs: number) => void
  readonly setIntervalImpl?: (task: () => void, ms: number) => unknown
  readonly clearIntervalImpl?: (handle: unknown) => void
  readonly fetchImpl?: ((url: string, init: RequestInit) => Promise<Response>) | undefined
  readonly beaconImpl?: ((url: string, body: string) => boolean) | undefined
  /**
   * Called after each SPA route change, once the pageview has been emitted.
   *
   * It exists for one caller: the config revalidation ADR-0034 D4 requires.
   * Configuration is fetched once, at `start()`, so a long-lived single-page app
   * tab would never revalidate at any TTL — the five-minute cache would expire
   * and nothing would ever ask again. A route change is the one moment a SPA
   * reliably offers, and the tracker is already there for the pageview.
   *
   * The callback decides whether that costs a request; `loadTrackerConfig`
   * returns from cache without touching the network inside the TTL.
   */
  readonly onRouteChange?: () => void
  /** `false` turns off outbound-link clicks (`data-outbound-links="false"`). */
  readonly outboundLinks?: boolean | undefined
  /** Opts into the `oa:scroll_*` depth milestones (`data-scroll-depth`). */
  readonly scrollDepth?: boolean | undefined
  /**
   * `false` turns off the success-page link (`data-auto-purchase="false"`):
   * no `oa:purchase` is sent for a `checkout_id` in the address. For a site
   * that links its payments another way and wants no second signal.
   */
  readonly autoPurchase?: boolean | undefined
}

export interface Tracker {
  /** `oa.track("signup_started", { plan: "growth" })` */
  track(name: string, properties?: Record<string, unknown>, options?: { actionId?: string }): void
  /**
   * `oa.identify("customer-internal-id")` — hashed site-scoped by the server.
   *
   * `oa.identify("customer-internal-id", { email })` also sends the user's
   * email address. The server keeps it only for a site that turned "Show
   * customer emails" on, and drops it otherwise; the id is hashed either way.
   *
   * Sends whenever collection is allowed at all. It carries a consent obligation
   * for the site that calls it, which the documentation states and the tracker
   * does not enforce (ADR-0064).
   */
  identify(externalUserId: string, traits?: { email?: string }): void
  /**
   * `oa.conversion("purchase", { order_id, value, currency })`
   *
   * The event is measurement and is always sent; its `order_id` — the property
   * the revenue matcher joins on — is a linking hint and is dropped unless the
   * site turned attributed revenue on (ADR-0064 D4a).
   */
  conversion(name: string, properties?: Record<string, unknown>): void
  /**
   * `oa.checkoutRef()` — a reference for a payment provider's checkout
   * metadata (`oa_` + UUIDv7, one per page load: every call on a page returns
   * the same value, so it is not single-use), recorded against this visitor as
   * an `oa:checkout` conversion so the payment links even if the buyer never
   * reaches the success page. Recorded only for a site with attributed revenue
   * on, once its configuration says so; the reference is returned either way.
   */
  checkoutRef(): string
  /**
   * Manual pageview, for frameworks that route in ways history patching misses.
   * Handled exactly like a patched route change: the URL now, the title once
   * the route has had `ROUTE_SETTLE_MS` to set it.
   */
  pageview(): void
  consent(state: 'granted' | 'denied' | 'unknown'): void
  /** Page-scoped permission for a persistent visitor id only. */
  visitorConsent(granted: boolean): void
  applyConfig(config: TrackerConfigPatch): void
  flush(): void
  stop(): void
  readonly version: string
}

export function createTracker(options: TrackerOptions): Tracker {
  const win = options.window ?? (globalThis as unknown as Window & typeof globalThis)
  const doc = win.document
  const now = options.now ?? (() => Date.now())
  const random = options.random ?? (() => Math.random())

  let config: TrackerRuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    ...options.config,
    features: { ...DEFAULT_RUNTIME_CONFIG.features, ...options.config?.features },
  }

  // Strict mode (ADR-0064, D5): `data-storage="none"` and the tracker writes
  // nothing to the device — not the session hint, not the retry queue, not the
  // consent state. It is one branch here rather than a flag threaded through
  // three modules, because "nothing is written" is only credible if there is a
  // single place a write could come from.
  const strict = options.storage === 'none'
  const localStore = strict ? memoryStorage() : safeStorage(() => win.localStorage)
  const sessionStore = strict ? memoryStorage() : safeStorage(() => win.sessionStorage)
  const queue = createRetryQueue(localStore)
  const session = createSessionTracker(sessionStore, uuidV7)
  const privacy = createPrivacyGate(win, localStore, {
    ...DEFAULT_PRIVACY_POLICY,
    ...options.privacyPolicy,
  })

  const context: TrackerContext = {
    sdk: TRACKER_SDK,
    sdk_version: TRACKER_VERSION,
  }

  let granted = options.visitorConsent === true
  // Only pages with advance consent wait for the first config. Once the view
  // leaves cookieless, retire that page's advance grant so a late response
  // cannot split its events. This never deletes a returning visitor's token.
  let waiting = granted && !options.config && !strict
  const token = (clear = false) =>
    strict ? undefined : visitorToken(win, localStore, options.trackingKey, now(), clear)
  // Keep the public API installed for automated page tests. The browser's
  // explicit signal stays local and suppresses events, retries and presence.
  const automated = win.navigator?.webdriver === true
  const blocked = () => automated || config.disabled || !privacy.mayCollect()
  const visitorId = () => (granted && config.cookie && !blocked() ? token() : undefined)
  const transport = createTransport({
    blocked,
    waiting: () => waiting,
    visitorId,
    collectorUrl: options.collectorUrl,
    trackingKey: options.trackingKey,
    context,
    queue,
    now,
    fetchImpl: options.fetchImpl,
    beaconImpl: options.beaconImpl,
    schedule: options.schedule,
    ...(options.debug === true
      ? {
          onError: (reason: string) => {
            win.console?.debug?.('[oa]', reason)
          },
        }
      : {}),
  })

  const pageOf = (url: string, title: string): TrackerPage | undefined =>
    url === ''
      ? undefined
      : title === ''
        ? { url }
        : { url, title: truncate(title, PAGE_TITLE_MAX_LENGTH) }
  const urlOf = (spot: Spot): string => sanitizeUrl(spot.href, config.redactQueryKeys)
  const here = (): Spot => win.location ?? { href: '', pathname: '', search: '' }
  const currentPage = (): TrackerPage | undefined => pageOf(urlOf(here()), doc?.title ?? '')

  let lastPage: TrackerPage | undefined

  const emit = (
    type: TrackerEventType,
    extras: Partial<TrackerEvent> = {},
    options_: { immediate?: boolean; at?: number | undefined } = {},
  ): void => {
    // A gone site sends nothing at all — not to the network and not to the
    // retry queue, where a refused event would only wait to be refused again.
    // Guarded here for the same reason `mayCollect` is: one funnel, no bypass.
    if (blocked()) return

    // The site's attributed-revenue switch (ADR-0064 D4a), applied here rather
    // than at each caller for the same reason `mayCollect` is: one place to
    // change, and no path that quietly bypasses it. There are exactly two
    // client-origin linking hints, audited against ADR-0033 D6 — the
    // `external_user_id` an `identify` carries, and the `order_id` property the
    // matcher joins a conversion on (D6 signal 1); signals 2 and 3 originate in
    // the site's own Stripe integration and never in this bundle.
    //
    // Only the second is switchable here, and by the **site** rather than by the
    // visitor. The consent obligation that comes with linking is real and it is
    // the site's to meet as controller; a gate on a consent state we cannot
    // verify would refuse a customer's own instruction on their behalf, which is
    // why `identify()` is not gated at all (ADR-0064, Alternatives).
    const withoutHints = stripLinkingHints(extras, config.attributedRevenue)

    const page = withoutHints.page ?? currentPage()
    const at = options_.at ?? now()
    const event: TrackerEvent = {
      // Minted before the first attempt: a retry after a lost response must
      // carry the same id or the collector cannot deduplicate it (§7.1).
      event_id: uuidV7(),
      type,
      occurred_at: new Date(at).toISOString(),
      client_session_id: session.current(at),
      page,
      ...withoutHints,
    }

    transport.enqueue(event, options_)
  }

  // Checkout linking: conversions whose `order_id` ties this visitor to a
  // payment. They wait for a configuration with attributed revenue on (the
  // hint would be stripped before it), then go once per id.
  // id → the event name while it waits, '' once sent.
  const links: Record<string, string> = {}
  const discardPendingLinks = (): void => {
    // Preserve the once-per-id marker for conversions already sent.
    for (const id in links) if (links[id]) delete links[id]
  }
  const sendLinks = (): void => {
    if (config.attributedRevenue)
      for (const id in links) {
        const name = links[id]
        links[id] = ''
        // The success-page id is a query value. A site that redacts
        // `checkout_id` has said it must not leave the page, and the
        // configuration that says so is the same one this waited for.
        if (name && (name !== 'oa:purchase' || !config.redactQueryKeys.includes(CHECKOUT_KEY)))
          emit('conversion', { name, properties: { order_id: id } })
      }
  }
  const link = (name: string, id: string): void => {
    if (links[id] === undefined) {
      links[id] = name
      sendLinks()
    }
  }
  let ref = ''

  /**
   * A pageview for `spot` — a location captured when the page became current,
   * which on an SPA is not necessarily the one the browser shows now.
   */
  const emitPageview = (
    referrer: string,
    spot: Spot = here(),
    title = doc?.title ?? '',
    at?: number,
    immediate = true,
  ): void => {
    const page = pageOf(urlOf(spot), title)
    if (!page) return
    lastPage = page
    // Polar's success page: `checkout_id={CHECKOUT_ID}` on the URL.
    // A UUID's length and alphabet; the matcher compares the whole id anyway.
    const checkout =
      options.autoPurchase !== false &&
      !blocked() &&
      /[?&]checkout_id=([\da-f-]{36})(&|$)/.exec(spot.search)
    if (checkout) link('oa:purchase', checkout[1] as string)

    emit(
      'page_view',
      { page, referrer: referrer || undefined },
      // Docs snapshot 02 §7.3: the critical pageview leaves at the first
      // opportunity instead of waiting for a batching window — unless the page
      // is being left, when the unload beacon right behind it carries it.
      { immediate, at },
    )

    // After the pageview, so a `url_pattern` rule and the pageview it
    // accompanies describe the same page in the same order every time.
    rules.onPageView(spot, title)
  }

  const engagement = createEngagement({ document: doc, window: win, now })
  const vitals = createWebVitals({
    host: win as unknown as ObserverHost,
    emit: (payload: WebVitalPayload) => emit('web_vital', { web_vital: payload }),
  })
  const interactions = createInteractions({
    document: doc,
    window: win,
    now,
    random,
    sampling: () => (config.features.interactions ? config.interactionSampling : 0),
    redactQueryKeys: () => config.redactQueryKeys,
    emit: (payload: InteractionPayload) => emit('interaction', { interaction: payload }),
  })
  /**
   * The no-code rule runtime (ADR-0034).
   *
   * Deliberately NOT gated on `features.interactions` and deliberately not
   * sampled. `interaction_sampling` throttles a passive, high-volume heatmap
   * signal that never bills; a rule produces a semantic, billable event, and
   * sampling one of those would make a customer's usage — and their conversion
   * counts — a dice roll.
   */
  const rules = createRules({
    document: doc,
    location: here,
    rules: () => config.noCodeRules,
    redactQueryKeys: () => config.redactQueryKeys,
    // `performance.now()` in production -- monotonic and sub-millisecond, which
    // a 2 ms budget needs -- but an explicitly injected clock always wins, so
    // the budget is assertable in a test rather than only in theory.
    now: options.now ?? (win.performance?.now ? () => win.performance.now() : now),
    newActionId: uuidV7,
    emit: (match, actionId) => {
      emit('custom_event', {
        name: match.name,
        // Absent for an attribute-marked event (ADR-0037): there is no rule,
        // and the server classifies the event `client_sdk` by that absence.
        rule_id: match.ruleId || undefined,
        action_id: actionId,
        properties: match.properties,
      })
    },
  })

  // Outbound links and scroll goals (outbound.ts, scroll.ts). Both produce
  // ordinary custom events through `emit`, so consent, a disabled site and the
  // attributed-revenue switch apply to them as to everything else.
  const outbound = createOutbound({
    document: doc,
    pageHost: () => win.location?.hostname ?? '',
    allowedDomains: () => config.allowedDomains,
    emit: (properties) =>
      emit('custom_event', { name: OUTBOUND_EVENT, properties }, { immediate: true }),
  })
  const scroll = createScroll({
    window: win,
    scrollDepth: options.scrollDepth,
    redactQueryKeys: () => config.redactQueryKeys,
    emit: (name, properties) => emit('custom_event', { name, properties }),
  })

  const heartbeat = createHeartbeat({
    document: doc,
    intervalSeconds: () => config.heartbeatIntervalSeconds,
    send: () => {
      if (waiting || blocked()) return
      const page = currentPage()
      transport.sendHeartbeat({
        context,
        client_session_id: session.current(now()),
        page,
      })
    },
    setIntervalImpl: options.setIntervalImpl,
    clearIntervalImpl: options.clearIntervalImpl,
  })

  const collectEngagement = (): void => {
    if (!config.features.engagement) return
    const payload: EngagementPayload | null = engagement.collect()
    if (payload) emit('engagement', { page: lastPage, engagement: payload })
  }

  /**
   * The route-change pageview waiting for its title.
   *
   * An SPA router changes the URL first and sets `document.title` once the new
   * route has rendered, so a pageview read at the route change carries the
   * previous page's title. The pageview therefore keeps what the route change
   * knew — the location, the time and the referrer — and reads the title
   * `ROUTE_SETTLE_MS` later, when `settle` sends it. Only one is ever pending.
   *
   * It is sent early, never dropped, when the page is left first: on the next
   * route change (A → B → C quickly records B and C, each with its own URL),
   * and on `pagehide` or the first `hidden`. A page left early sends the title
   * only if it changed since the route change — otherwise the title is still
   * the previous page's, and no title is better than a wrong one. A redirect
   * that replaces the URL before the route ever renders is that case.
   */
  let pending: { s: Spot; t: string; at: number; r: string } | undefined
  const schedule = options.schedule ?? ((task: () => void, ms: number) => win.setTimeout(task, ms))

  const settle = (early?: boolean): void => {
    const p = pending
    if (!p) return
    pending = undefined
    const title = doc?.title ?? ''
    emitPageview(p.r, p.s, early && title === p.t ? '' : title, p.at, !early)

    // After the pageview, never before it: a revalidation that arrived first
    // could apply a new rule set to a route the visitor has already left.
    options.onRouteChange?.()
  }

  const onRouteChange = (): void => {
    const l = here()
    const s: Spot = { href: l.href, pathname: l.pathname, search: l.search }
    const url = urlOf(s)
    if (url === '' || url === (pending ? urlOf(pending.s) : lastPage?.url)) return

    // The page being left, if it is still waiting for its title.
    settle(true)

    // Duration belongs to the route it was spent on, so the previous route's
    // engagement closes before the new pageview opens.
    collectEngagement()
    interactions.onRouteChange()
    // Scroll goals and depth re-arm with the route, not with its title: what the
    // visitor scrolls from here on is the new page's, pageview sent or not.
    scroll.onPageView()

    const p = (pending = { s, t: doc?.title ?? '', at: now(), r: lastPage?.url ?? '' })
    schedule(() => {
      if (pending === p) settle()
    }, ROUTE_SETTLE_MS)
  }

  const cleanups: (() => void)[] = []

  const patchHistory = (): void => {
    const history = win.history
    if (!history) return
    for (const key of ['pushState', 'replaceState'] as const) {
      const original = history[key]
      history[key] = (...args: Parameters<History['pushState']>) => {
        const result = original.apply(history, args)
        onRouteChange()
        return result
      }
      cleanups.push(() => {
        history[key] = original
      })
    }
  }

  const onVisibility = (): void => {
    if (doc?.visibilityState === 'hidden') {
      leave()
      return
    }
    // Back on the site: say so now rather than at the next interval, so the
    // realtime board shows them again within a second instead of up to 15
    // (ADR-0035, D10). Still no ping while hidden, at any cadence — `ping`
    // re-checks visibility itself, so an event on the wrong edge sends nothing.
    heartbeat.ping()
  }

  /**
   * KNOWN DEFECT, parked with a reason rather than fixed (ADR-0035, D10).
   *
   * `left` is a one-way latch, so the **first** `hidden` ends the visit for data
   * purposes. On Chrome and Safari a window *occlusion* — another window simply
   * covering the tab — fires `visibilitychange`, so a visitor who alt-tabs at
   * second 10 and then reads for twenty minutes reports **ten seconds of
   * engagement and never reports again**.
   *
   * It is not fixed here because fixing it increases engagement-event volume,
   * and that worsens the separate, already-open "more visitors than pageviews in
   * a bucket" symptom — a metric-definition question. Decide the two together or
   * the fix for one will be read as the cause of the other.
   *
   * Presence is unaffected: `heartbeat.ping()` above is not gated on this latch,
   * so the occluded-then-returning visitor is still on the realtime board.
   */
  let left = false
  const leave = (): void => {
    // A route-change pageview still waiting for its title goes now, on every
    // way out — including one after the latch below has closed, or a visitor
    // who switched tabs once would lose the pageview of the last page they saw.
    const p = pending
    settle(true)
    if (left) {
      if (p) transport.flush({ beacon: true })
      return
    }
    left = true
    if (waiting) {
      granted = false
      waiting = false
    }

    if (config.features.web_vitals) vitals.report()
    collectEngagement()
    // Both calls above go through `emit`, so a disabled tracker has buffered
    // nothing — but the retry queue can still hold events from before it was
    // disabled, and the unload flush would carry them to a door that is now
    // known to be shut. "Sends nothing further" (ADR-0081 D1) has to mean the
    // queue too, or a page on an excluded host ends its life with one last
    // refused batch.
    transport.flush({ beacon: true })
  }

  const visitorConsent = (allow: boolean) => {
    // Drain older events without attaching the new permission to them.
    if (!granted && allow === true) transport.flush()
    granted = allow === true
    if (granted) visitorId()
    else {
      waiting = false
      token(true)
      transport.flush()
    }
  }

  const resume = () => {
    if (!waiting) return
    waiting = false
    if (!config.cookie) granted = false
    transport.flush()
    heartbeat.ping()
  }

  if (config.features.engagement) engagement.start()
  if (config.features.web_vitals) vitals.start()
  if (config.features.interactions) interactions.start()
  rules.start()
  if (options.outboundLinks !== false) outbound.start()
  scroll.start()

  patchHistory()
  cleanups.push(
    on(win, 'popstate', onRouteChange),
    on(win, 'pagehide', leave),
    on(doc, 'visibilitychange', onVisibility),
  )

  emitPageview(sanitizeReferrer(doc?.referrer ?? '', config.redactQueryKeys))
  scroll.onPageView()

  if (config.features.heartbeat) heartbeat.start()

  // Anything stranded by a previous page load goes out with this one.
  transport.flush()
  if (waiting) win.setTimeout(resume, 10_000)

  return {
    track(name, properties, trackOptions) {
      if (!isValidEventName(name)) return
      const sanitized = sanitizeProperties(properties, config.redactQueryKeys)
      // An explicit id wins; otherwise the call inherits whatever browser action
      // is dispatching right now (ADR-0034, D5). That inheritance is what makes
      // the D-101 collapse reachable at all: a site's own `onClick` handler
      // calls `track()` synchronously inside the click, and no real caller has
      // ever passed `actionId` by hand.
      const actionId = trackOptions?.actionId ?? rules.actionId()
      emit('custom_event', {
        name,
        properties: sanitized,
        action_id: actionId ? truncate(actionId, ACTION_ID_MAX_LENGTH) : undefined,
      })
    },

    identify(externalUserId, traits) {
      if (typeof externalUserId !== 'string' || externalUserId === '') return
      // Sent as given, or not at all: an address that is not a string or is
      // longer than one can be is left out rather than cut, and the server
      // drops it unless the site turned customer emails on.
      const email = traits?.email
      emit('identify', {
        external_user_id: truncate(externalUserId, EXTERNAL_USER_ID_MAX_LENGTH),
        email: typeof email === 'string' && email.length <= EMAIL_MAX_LENGTH ? email : undefined,
      })
    },

    conversion(name, properties) {
      if (!isValidEventName(name)) return
      const sanitized = sanitizeProperties(properties, config.redactQueryKeys)
      emit('conversion', { name, properties: sanitized })
    },

    checkoutRef() {
      // Keep the public reference stable, but only its creation can link it.
      if (!ref) {
        ref = 'oa_' + uuidV7()
        if (!blocked()) link('oa:checkout', ref)
      }
      return ref
    },

    pageview: onRouteChange,

    consent(state) {
      privacy.setConsent(state)
      if (state !== 'granted') {
        discardPendingLinks()
        visitorConsent(false)
      }
    },

    visitorConsent,

    applyConfig(next) {
      if (next.cookie === false) token(true)
      const previousInterval = config.heartbeatIntervalSeconds
      config = {
        ...config,
        ...next,
        features: { ...config.features, ...next.features },
      }
      if (!config.features.heartbeat || config.disabled) heartbeat.stop()
      else if (config.heartbeatIntervalSeconds !== previousInterval) heartbeat.restart()
      else heartbeat.start()
      resume()
      if (blocked()) discardPendingLinks()
      else sendLinks()
    },

    flush: () => transport.flush(),

    stop() {
      waiting = false
      // A stopped tracker sends nothing more, so a pageview still waiting for
      // its title is dropped with it.
      pending = undefined
      engagement.stop()
      vitals.stop()
      interactions.stop()
      rules.stop()
      outbound.stop()
      scroll.stop()
      heartbeat.stop()
      for (const cleanup of cleanups.splice(0)) cleanup()
    },

    version: TRACKER_VERSION,
  }
}
