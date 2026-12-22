/**
 * Tracker constants.
 *
 * These mirror `EVENT_LIMITS` and `EVENT_SCHEMA_VERSION` in
 * `@openanalytics/contracts`. They are copied rather than imported on purpose:
 * this bundle ships to third-party sites and must stay dependency-free, and
 * importing the contract package would pull a schema validator into every
 * visitor's browser.
 *
 * The copy is not left to trust — `tests/tracker/contract-alignment.test.ts`
 * fails if any value here drifts from the contract, and the tracker's own
 * payloads are validated against the real schemas there.
 */

export const TRACKER_SCHEMA_VERSION = 1
export const TRACKER_SDK = 'web'
export const TRACKER_VERSION = '2.0.0'

export const EVENT_NAME_MAX_LENGTH = 64
export const PROPERTY_KEY_MAX_LENGTH = 40
export const PROPERTY_VALUE_MAX_LENGTH = 256
export const MAX_PROPERTIES_PER_EVENT = 32
export const URL_MAX_LENGTH = 1024
export const REFERRER_MAX_LENGTH = 1024
export const PAGE_TITLE_MAX_LENGTH = 256
export const SELECTOR_MAX_LENGTH = 256
export const ELEMENT_TEXT_MAX_LENGTH = 128
export const EXTERNAL_USER_ID_MAX_LENGTH = 128
/** RFC 5321's ceiling on an address. A longer string is not one. */
export const EMAIL_MAX_LENGTH = 254
export const CLIENT_SESSION_ID_MAX_LENGTH = 64
export const ACTION_ID_MAX_LENGTH = 64
export const MAX_EVENTS_PER_BATCH = 100
export const MAX_BATCH_BYTES = 262_144

/**
 * Retry horizon. Docs snapshot 02 §7.3: the offline queue is bounded and TTL'd,
 * and it never outlives the server's 24h acceptance boundary — an event the
 * collector would reject is dropped here rather than retried forever.
 *
 * A few minutes short of the 24 hours, for the time the request spends on the
 * way: one event over the line costs every other event in its batch.
 */
export const RETRY_TTL_MS = 86_000_000

/** Hard cap on stored events, so a long offline period cannot fill storage. */
export const RETRY_MAX_EVENTS = 200

/** Analytics session inactivity window (docs snapshot 02 §10). */
export const SESSION_INACTIVITY_MS = 1_800_000

/** How long non-critical events wait to be batched with their neighbours. */
export const BATCH_DELAY_MS = 1_000
/**
 * How long an SPA route-change pageview waits before it reads `document.title`.
 * A router sets the title after it renders the new route, which is after the
 * URL changed; long enough for that, short enough that realtime barely notices.
 */
export const ROUTE_SETTLE_MS = 500

/** Minimum gap between two reported heatmap clicks. */
export const INTERACTION_THROTTLE_MS = 250

/** Per-pageview ceiling on heatmap clicks, before sampling. */
export const INTERACTION_MAX_PER_PAGE = 100

/** Default realtime presence interval; tracker config may override it. */
export const HEARTBEAT_INTERVAL_SECONDS = 15

/**
 * Engagement heuristic: a visitor counts as active for this long after an
 * interaction, while the page is visible (docs snapshot 02 §10 — "visible and
 * active time", not wall-clock time on page).
 */
export const ACTIVITY_WINDOW_MS = 5_000

export const CONFIG_CACHE_TTL_MS = 300_000
export const SITE_GONE_TTL_MS = 3_600_000
export const RULE_BUDGET_MS = 2

export const VIEWPORT_MOBILE_MAX = 640
export const VIEWPORT_TABLET_MAX = 1024
export const VIEWPORT_DESKTOP_MAX = 1600

/** Mirrors `EVENT_LIMITS`. Enforced client-side so a bad call fails locally. */
export const LIMITS = {
  eventNameMaxLength: EVENT_NAME_MAX_LENGTH,
  propertyKeyMaxLength: PROPERTY_KEY_MAX_LENGTH,
  propertyValueMaxLength: PROPERTY_VALUE_MAX_LENGTH,
  maxPropertiesPerEvent: MAX_PROPERTIES_PER_EVENT,
  urlMaxLength: URL_MAX_LENGTH,
  referrerMaxLength: REFERRER_MAX_LENGTH,
  pageTitleMaxLength: PAGE_TITLE_MAX_LENGTH,
  selectorMaxLength: SELECTOR_MAX_LENGTH,
  elementTextMaxLength: ELEMENT_TEXT_MAX_LENGTH,
  externalUserIdMaxLength: EXTERNAL_USER_ID_MAX_LENGTH,
  emailMaxLength: EMAIL_MAX_LENGTH,
  clientSessionIdMaxLength: CLIENT_SESSION_ID_MAX_LENGTH,
  actionIdMaxLength: ACTION_ID_MAX_LENGTH,
  maxEventsPerBatch: MAX_EVENTS_PER_BATCH,
  maxBatchBytes: MAX_BATCH_BYTES,
} as const

/** Viewport class breakpoints, in CSS pixels. */
export const VIEWPORT_BREAKPOINTS = {
  mobile: VIEWPORT_MOBILE_MAX,
  tablet: VIEWPORT_TABLET_MAX,
  desktop: VIEWPORT_DESKTOP_MAX,
} as const
