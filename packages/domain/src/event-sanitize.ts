import { isIP } from 'node:net'
import { EVENT_LIMITS, type EventProperties } from '@openanalytics/contracts'

/**
 * URL, property and text sanitization for stored analytics data.
 *
 * Docs snapshot 02 §11 and §25: the tracker must not send a raw URL, and the
 * server must not trust that it did not. Fragments and sensitive query keys are
 * removed on both sides — the browser rule is a courtesy to the visitor, the
 * server rule is the one that holds.
 *
 * This is deliberately separate from `@openanalytics/observability`'s log
 * scrubbing. That one protects log storage from credentials; this one decides
 * what is allowed to become durable analytics data, and its default is stricter:
 * a value that merely *looks* like an email, a phone number or a token is
 * redacted even under a harmless key.
 *
 * What counts as sensitive is a default here, not a final privacy policy — G-008
 * closes the privacy defaults before launch, and the per-site
 * `redact_query_keys` from tracker config extends this list at runtime.
 */

/** Query keys whose value never becomes analytics data. */
export const DEFAULT_REDACTED_QUERY_KEYS: readonly string[] = [
  'access_token',
  'api_key',
  'apikey',
  'auth',
  'authorization',
  'card',
  'code',
  'confirm',
  'confirmation',
  'credential',
  'cvv',
  'e_mail',
  'email',
  'iban',
  'id_token',
  'invite',
  'invitation',
  'jwt',
  'key',
  'mail',
  'otp',
  'passwd',
  'password',
  'phone',
  'pwd',
  'refresh_token',
  'reset',
  'reset_token',
  'secret',
  'session',
  'sessionid',
  'sid',
  'sig',
  'signature',
  'ssn',
  'state',
  'tel',
  'token',
  'unsubscribe',
]

/**
 * Attribution parameters the server reads; never dropped by the default rule.
 *
 * The click-id half of this list is widened by ADR-0075 D-C1 to the platforms
 * whose landing URLs actually reach us. They are the same KIND of value as the
 * three that were already here — a platform-minted, opaque, per-click id that
 * says which paid placement a visit came from — so keeping one and dropping the
 * next was an accident of when each platform was noticed rather than a rule.
 *
 * Being on this list only means the key survives the *drop* rule. The VALUE is
 * still run through `redactSensitiveText`, and a click id is long, spaceless and
 * mixed-alphabet, so it is stored as `[redacted]`. That is deliberate and stays
 * (D-C2): the presence of the key is the whole of the signal D-C1 needs, and an
 * exemption would be a permanent widening of a privacy rule bought against a
 * hypothetical future conversion API. `clickIdSourceOf` in `./click-id.ts`
 * therefore reads the key set and never the values.
 */
export const ATTRIBUTION_QUERY_KEYS: readonly string[] = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_content',
  'utm_term',
  'gclid',
  'gclsrc',
  'fbclid',
  'msclkid',
  'twclid',
  'ttclid',
  'li_fat_id',
  'igshid',
  'yclid',
  'ref',
]

export const PII_REDACTED = '[redacted]'

const EMAIL_PATTERN = /[\w.+-]+@[\w-]+\.[\w.-]{2,}/g

/**
 * Phone numbers, card numbers and national ids: a run of at least nine actual
 * digits, allowing the usual separators. The digits are counted rather than
 * matched by length, so `2026-07-20` — eight digits and a date — survives.
 */
const DIGIT_RUN_CANDIDATE = /\d[\d\s().+-]{6,}\d/g

function redactDigitRuns(value: string): string {
  return value.replace(DIGIT_RUN_CANDIDATE, (match) =>
    match.replace(/\D/g, '').length >= 9 ? PII_REDACTED : match,
  )
}
/**
 * Values that are a known secret by SHAPE, not by length.
 *
 * These are the rules that survive every exemption below, because they identify
 * a credential rather than merely something long. `rk_` is Stripe's restricted
 * key -- the exact secret M12 asks a customer to paste into the connect form,
 * and therefore the exact one somebody will eventually paste into the wrong box.
 * `Bearer ...` is here because it is the one credential shape that carries a
 * space, which makes it invisible to the opaque-token rule below.
 */
const TOKEN_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|pk|rk|whsec|re|ghp|xox[baprs])_[A-Za-z0-9_-]{8,}/g,
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]+/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
]

/** A long, mixed-alphabet run with no spaces — the shape of an opaque token. */
function looksLikeOpaqueToken(value: string): boolean {
  if (value.length < 24 || /\s/.test(value)) return false
  const hasDigit = /\d/.test(value)
  const hasAlpha = /[A-Za-z]/.test(value)
  return hasDigit && hasAlpha && /^[A-Za-z0-9._~+/=-]+$/.test(value)
}

/**
 * The property keys whose whole purpose is to carry an opaque provider id, and
 * which are therefore exempt from the GENERIC opaque-token rule above.
 *
 * One key, and it is not a convenience. `order_id` is the documented property of
 * the `conversion` event (event catalog, "Revenue matching"; ADR-0033 D6 signal
 * 1): the customer fires `oa.conversion('purchase', { order_id })` on their
 * success page with a Stripe Checkout Session, PaymentIntent or charge id, and
 * the attribution matcher joins that value against the revenue fact. **Every
 * real Stripe id trips `looksLikeOpaqueToken`** -- `pi_...` is 27 characters,
 * `ch_...` 27, `cs_test_...` 38, all mixed alphanumerics with no spaces -- so
 * the generic rule stored `[redacted]` and the documented recipe could never
 * match anything. It was found in production rather than in CI, because every
 * fixture used a short synthetic id, which is exactly the length the rule
 * ignores.
 *
 * The exemption is as narrow as it can be made:
 *
 * - **one key**, matched case-insensitively, with nothing inferred from a
 *   substring -- `internal_order_id` is not exempt, because the convention this
 *   serves names one property and a fuzzy match would quietly widen it;
 * - **the explicit rules still run.** A value that is a known secret by shape
 *   (`sk_`/`rk_`/`whsec_`/a JWT/a `Bearer` header), an email address, or a long
 *   digit run is redacted under this key exactly as under any other. What is
 *   lifted is only "this is long and mixed-case, so it might be a token";
 * - **bounded length.** Above `OPAQUE_ID_MAX_LENGTH` the generic rule applies
 *   again. A provider id is tens of characters, and a thousand-character value
 *   under this key is not an order id -- the exemption must not be a hole
 *   somebody can post a document through.
 *
 * It also re-aligns the two halves of the pipeline: the tracker's own
 * client-side `redactText` has never had an opaque-token rule, so until now the
 * browser sent the real id and the collector destroyed it on arrival.
 *
 * **The same list carries a second rule (ADR-0064 D4a).** A key is exempt here
 * *because* its value is a provider id that ties a visitor to a record on the
 * provider's side — which is precisely what makes it a linking hint, so
 * `stripLinkingHints` reads this list rather than declaring a second one that
 * would drift from it. The tracker's `LINKING_HINT_PROPERTY_KEYS`
 * (`apps/tracker/src/privacy.ts`) is the one unavoidable copy: that package is
 * dependency-free by design and cannot import this one, so the two are pinned
 * equal by a test instead (`tests/tracker/privacy.test.ts`). Should a key ever
 * need one role without the other, split the list at that moment and not
 * before — two lists that are always equal are one list with two chances to be
 * edited badly.
 */
export const OPAQUE_ID_PROPERTY_KEYS: readonly string[] = ['order_id']

/** The longest value the `order_id` exemption covers. */
export const OPAQUE_ID_MAX_LENGTH = 128

/** A whole UUID, optionally with the tracker's `oa_` checkout-reference prefix. */
const OPAQUE_UUID_PATTERN =
  /^(?:oa_)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Whether this property key carries an opaque provider id by convention. */
export function isOpaqueIdPropertyKey(key: string): boolean {
  return OPAQUE_ID_PROPERTY_KEYS.includes(key.trim().toLowerCase())
}

export interface RedactOptions {
  /**
   * Skip the generic opaque-token rule, keeping every explicit rule.
   *
   * Two callers, both structural rather than a free choice: `sanitizeProperties`
   * for a key in `OPAQUE_ID_PROPERTY_KEYS` (the exemption is a property of the
   * KEY, and a flag that travelled with the value alone would let any caller
   * switch the rule off), and `sanitizeInteraction` for a CSS selector — whose
   * dot-joined utility-class chains (`div.px-4.py-2.text-sm`) are exactly the
   * long, spaceless, mixed-alphabet shape the generic rule matches.
   */
  readonly allowOpaqueId?: boolean
}

/**
 * Redact PII- and credential-shaped substrings from a value that is about to be
 * stored. Conservative by design: a false positive costs one blurred dimension
 * value, a false negative is a permanent privacy incident.
 */
export function redactSensitiveText(value: string, options: RedactOptions = {}): string {
  if (options.allowOpaqueId !== true && looksLikeOpaqueToken(value)) return PII_REDACTED
  // A whole UUID under an opaque-id key is kept as it is. Polar's order and
  // checkout ids are UUIDs, and so is the tracker's checkout reference
  // (`oa_` + UUIDv7): in hex a decimal digit is ten chances in sixteen, so a
  // run of nine through the dashes is common, and the digit-run rule below cut
  // those ids in half so they could never match. Nothing secret or personal is
  // written in the 8-4-4-4-12 shape, so no explicit rule has anything to find.
  if (options.allowOpaqueId === true && OPAQUE_UUID_PATTERN.test(value)) return value

  return redactExplicitPatterns(value)
}

function redactExplicitPatterns(value: string): string {
  let out = value.replace(EMAIL_PATTERN, PII_REDACTED)
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, PII_REDACTED)
  return redactDigitRuns(out)
}

export function containsSensitiveText(value: string): boolean {
  return redactSensitiveText(value) !== value
}

function isRedactedQueryKey(key: string, extra: readonly string[]): boolean {
  const normalized = key.trim().toLowerCase()
  if (ATTRIBUTION_QUERY_KEYS.includes(normalized)) return false
  if (DEFAULT_REDACTED_QUERY_KEYS.includes(normalized)) return true
  if (extra.some((entry) => entry.trim().toLowerCase() === normalized)) return true
  // Compound names like `user_email`, `auth-token`, `csrfToken`.
  return /(pass(word|wd)?|secret|token|auth|session|email|phone|credential|signature)/i.test(
    normalized,
  )
}

/**
 * Query keys whose value is a payment-linking hint, never part of a stored
 * address: Polar's success-page `checkout_id`.
 *
 * The tracker sends the id on its own, as `oa:purchase`, and only for a site
 * with attributed revenue on. Left in the address it would be stored with
 * linking OFF too, in `page.url` and again in the next page's referrer, which
 * is exactly what the switch says does not happen. Dropped here as well as in
 * the tracker, because this is the half that holds for a client that is not
 * the tracker. It is not a sensitive PROPERTY key: a site's own
 * `{ checkout_id }` property is the site's to send.
 */
export const LINKING_QUERY_KEYS: readonly string[] = ['checkout_id']

function isLinkingQueryKey(key: string): boolean {
  return LINKING_QUERY_KEYS.includes(key.trim().toLowerCase())
}

export interface SanitizedUrl {
  /** The URL as it may be stored: no fragment, no credentials, filtered query. */
  readonly url: string
  readonly host: string
  readonly path: string
  readonly query: Readonly<Record<string, string>>
  /** Query keys removed, for a degradation counter — never their values. */
  readonly droppedQueryKeys: readonly string[]
}

// Inspect decoded segments, but preserve the original escaping and separators.
// Only a complete UUID in a page path is public by shape. In particular the
// tracker's oa_ checkout reference and non-path labels get no exemption.
const UUID_IN_PATH = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

// Dates, versions and product numbers are common in slugs, and so are
// CamelCase names, but a token is built from short random pieces. Split each
// word into its natural pieces (`Get|User|Profile`, `i|Phone`, `16`) and count
// only the breaks that touch a piece of one or two characters: `aB3dE5` is
// all such breaks, `iPhone-16-Pro` has one. `.` and `~` join token parts the
// way `-` joins a slug, so a signed token is read as one run.
const PATH_RUN = /[A-Za-z0-9._~+/=-]{20,}/g
const WORD_PIECE = /[A-Z]?[a-z]+|[A-Z]+(?![a-z])|[0-9]+/g

function shortBreaks(word: string): number {
  const pieces = word.match(WORD_PIECE) ?? [word]
  let breaks = 0
  for (let i = 1; i < pieces.length; i++)
    if (pieces[i - 1]!.length <= 2 || pieces[i]!.length <= 2) breaks++
  return breaks
}

function looksLikePathToken(value: string): boolean {
  if (UUID_IN_PATH.test(value) || /[a-f0-9]{32}/i.test(value)) return true
  for (const [run] of value.matchAll(PATH_RUN)) {
    // Standard base64 carries `/` (decoded %2F) and ends in `=` padding.
    if (/\/|={1,2}$/.test(run) && /[0-9]/.test(run)) return true
    const words = run.match(/[A-Za-z0-9]+/g) ?? []
    // Hex split into chunks: no slug word of eight or more is a-f letters alone.
    const hex = words.filter((word) => word.length >= 8 && /^[0-9a-f]+$/i.test(word)).join('')
    if (hex.length >= 24 && /[a-f]/i.test(hex) && /[0-9]/.test(hex)) return true
    let breaks = 0
    for (const word of words) {
      const own = shortBreaks(word)
      if (word.length >= 16 && /[a-z]/i.test(word) && /[0-9]/.test(word)) {
        const letterDigit = (word.match(/[A-Za-z]+|[0-9]+/g)?.length ?? 1) - 1
        // A random lowercase run has consonant clusters no English word has.
        if (letterDigit >= 4 || own >= 4 || /[bcdfghjklmnpqrstvwxz]{5}/.test(word)) return true
      }
      breaks += own
    }
    if (breaks >= 5) return true
  }
  return false
}

// A path is read more literally than free text: an address has a letter in
// its top-level domain, so `react@18.3.1` is a package version, and a CVE id
// is not a phone number. Every other explicit rule still applies.
const PATH_EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}(?![\w-])/
const CVE_ID = /\bcve-\d{4}-\d{4,7}\b/gi

function pathSegmentHasSecret(plain: string): boolean {
  if (PATH_EMAIL.test(plain)) return true
  const rest = plain.replace(/@/g, ' ').replace(CVE_ID, 'cve')
  return redactExplicitPatterns(rest) !== rest
}

export function redactPathSegments(value: string, keepPageUuids = false): string {
  const pathLike = keepPageUuids || value.startsWith('/')
  return value
    .split('/')
    .map((part) => {
      if (!part) return part
      let plain = part
      try {
        plain = decodeURIComponent(part)
      } catch {
        // Inspect valid ASCII escapes even next to a malformed escape.
        plain = part.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) =>
          String.fromCharCode(parseInt(hex, 16)),
        )
      }
      if (keepPageUuids && plain.length === 36 && UUID_IN_PATH.test(plain)) return part
      if (isIP(plain.replace(/^\[|\]$/g, ''))) return PII_REDACTED
      const sensitive = pathLike
        ? looksLikePathToken(plain) || pathSegmentHasSecret(plain)
        : containsSensitiveText(plain)
      return sensitive ? PII_REDACTED : part
    })
    .join('/')
}

export function sanitizePagePath(path: string): string {
  return redactPathSegments(path, true)
}

/**
 * Sanitize a page URL.
 *
 * Removes the fragment outright (it is client state and routinely carries reset
 * tokens), removes any userinfo, drops sensitive query keys and redacts values
 * that look like PII even under an innocuous key. Returns `null` for anything
 * that is not a parseable http(s) URL — an unparseable URL is a validation
 * failure, not a value to store as-is.
 */
export function sanitizeUrl(
  rawUrl: string,
  options: { redactQueryKeys?: readonly string[] } = {},
): SanitizedUrl | null {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null

  parsed.hash = ''
  parsed.username = ''
  parsed.password = ''
  parsed.pathname = sanitizePagePath(parsed.pathname)

  const extra = options.redactQueryKeys ?? []
  const droppedQueryKeys: string[] = []
  const query: Record<string, string> = {}

  const kept = new URLSearchParams()
  for (const [key, value] of [...parsed.searchParams.entries()]) {
    if (isRedactedQueryKey(key, extra) || isLinkingQueryKey(key)) {
      droppedQueryKeys.push(key)
      continue
    }
    const redacted = redactSensitiveText(value).slice(0, EVENT_LIMITS.propertyValueMaxLength)
    kept.append(key, redacted)
    query[key] = redacted
  }

  parsed.search = kept.toString() === '' ? '' : `?${kept.toString()}`

  return {
    url: parsed.toString().slice(0, EVENT_LIMITS.urlMaxLength),
    host: parsed.host,
    path: parsed.pathname.slice(0, EVENT_LIMITS.urlMaxLength),
    query,
    droppedQueryKeys,
  }
}

// A referrer is *not* split here. It has one more rule than a URL does — the
// site's own hosts are not a source — so the whole of it lives in `referrer.ts`
// (ADR-0028), which builds on `sanitizeUrl` above. Two functions that both
// answered "what is the referrer domain" is exactly how a grouping key drifts.

export interface AttributionFields {
  readonly utm_source: string | null
  readonly utm_medium: string | null
  readonly utm_campaign: string | null
  readonly utm_content: string | null
  readonly utm_term: string | null
}

/**
 * Attribution comes from the URL the server sanitized, never from a client-set
 * field: a request cannot state `source` at all (contract), so a forged campaign
 * has nowhere to enter.
 */
export function attributionFrom(sanitized: SanitizedUrl | null): AttributionFields {
  const value = (key: string): string | null => {
    const found = sanitized?.query[key]
    return found === undefined || found === '' ? null : found.slice(0, 128)
  }

  return {
    utm_source: value('utm_source'),
    utm_medium: value('utm_medium'),
    utm_campaign: value('utm_campaign'),
    utm_content: value('utm_content'),
    utm_term: value('utm_term'),
  }
}

export interface SanitizedProperties {
  readonly properties: EventProperties
  /** Keys removed by name or count. Values are never reported. */
  readonly dropped: readonly string[]
}

/**
 * Sanitize caller-defined properties.
 *
 * Keys that name a secret are dropped whole; string values are PII-redacted and
 * truncated; the map is capped at the contract's key count. Order is the
 * caller's insertion order, so the same input always yields the same output.
 */
export function sanitizeProperties(
  properties: Readonly<Record<string, unknown>>,
  options: { redactQueryKeys?: readonly string[] } = {},
): SanitizedProperties {
  const out: Record<string, string | number | boolean | null> = {}
  const dropped: string[] = []
  const extra = options.redactQueryKeys ?? []

  for (const [key, value] of Object.entries(properties)) {
    if (Object.keys(out).length >= EVENT_LIMITS.maxPropertiesPerEvent) {
      dropped.push(key)
      continue
    }
    if (isRedactedQueryKey(key, extra) || key.toLowerCase().startsWith('oa_')) {
      dropped.push(key)
      continue
    }

    if (typeof value === 'string') {
      // The KEY decides, not the value. `order_id` exists to carry an opaque
      // provider id, and the generic "long and mixed-case" rule destroys every
      // real one. Every explicit rule still runs on it, and the exemption stops
      // at OPAQUE_ID_MAX_LENGTH.
      const allowOpaqueId = isOpaqueIdPropertyKey(key) && value.length <= OPAQUE_ID_MAX_LENGTH
      out[key] = redactSensitiveText(value, { allowOpaqueId }).slice(
        0,
        EVENT_LIMITS.propertyValueMaxLength,
      )
      continue
    }
    if (typeof value === 'boolean' || value === null) {
      out[key] = value
      continue
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value
      continue
    }

    // Objects, arrays, functions and non-finite numbers have no analytics
    // column; dropping is the contract's answer, not coercion to a string.
    dropped.push(key)
  }

  return { properties: out, dropped }
}

/**
 * Remove the linking hints from an event's properties unless the site allows
 * them (ADR-0064 D4a, server half).
 *
 * The tracker already strips these before sending, and nothing enforces that a
 * client is the tracker: a modified script, a cached bundle from before the flag
 * existed, or anything posting to `/v1/events` with a valid write key can send
 * `order_id` for a site that never turned attributed revenue on. D4a is
 * described as a control in the published privacy notice, and a control that
 * only holds when the browser cooperates is not one — the same reasoning that
 * put a server backstop behind the client-side GPC gate (ADR-0057 D5) and behind
 * the tracker's own interaction redaction (D6).
 *
 * This does not reopen D4a's rejected alternative. That alternative was to let
 * the hint flow and filter it *here instead of* in the browser; the browser rule
 * still stands and remains the one that keeps the hint off the wire. This is the
 * second half of the same rule, and the counter its caller increments is what
 * makes the difference between the two halves visible rather than assumed.
 *
 * **The event itself is never dropped**: a conversion is a measurement signal
 * and stays one, whatever the flag says. What it loses is the property that
 * would tie the visitor to an order. An event left with nothing keeps the empty
 * bag the envelope already uses for "no properties" — the server envelope's
 * `properties` is always an object, so there is no bagless shape to produce here
 * and no way to tell a stripped event from one that never carried a hint.
 *
 * Returns the input map untouched when there is nothing to remove, which is
 * every ordinary event.
 */
export function stripLinkingHints(
  properties: EventProperties,
  allowed: boolean,
): SanitizedProperties {
  if (allowed) return { properties, dropped: [] }

  const kept: Record<string, string | number | boolean | null> = {}
  const dropped: string[] = []

  for (const [key, value] of Object.entries(properties)) {
    // Case-insensitively, like the tracker and like the redaction exemption
    // above: `Order_Id` is the same hint, and the matcher's own lowercase read
    // is not what decides whether the hint was meant.
    if (isOpaqueIdPropertyKey(key)) {
      dropped.push(key)
      continue
    }
    kept[key] = value
  }

  return dropped.length === 0 ? { properties, dropped } : { properties: kept, dropped }
}

/**
 * Sanitize element text captured with a heatmap `interaction` signal.
 *
 * Collapses whitespace, redacts PII and truncates to the contract limit. The
 * value of an input is never captured anywhere in the system, so there is no
 * function here that could sanitize one (G-008 scope, 02 §8).
 */
export function sanitizeElementText(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return redactSensitiveText(collapsed).slice(0, EVENT_LIMITS.elementTextMaxLength)
}

/**
 * Sanitize a whole heatmap `interaction` payload server-side (G-008, ADR-0057
 * D6).
 *
 * The tracker redacts text and selector before sending; this is the pass that
 * does not trust it. Without it, a modified tracker — or any client posting
 * `type: 'interaction'` with a valid write key — could put arbitrary text into
 * `oa_text` and `oa_selector`, bounded only by the contract's length limits.
 *
 * The selector skips only the generic opaque-token rule (see `RedactOptions`):
 * every explicit rule — email, digit runs, credential shapes — still runs on
 * it. Redaction substitutes rather than removes, so a contract-valid non-empty
 * selector stays non-empty. Text that sanitizes to nothing is dropped, which is
 * the contract's own answer for an absent optional field.
 */
export function sanitizeInteraction<
  T extends { readonly selector: string; readonly text?: string | undefined },
>(payload: T): T {
  const selector = redactSensitiveText(payload.selector, { allowOpaqueId: true }).slice(
    0,
    EVENT_LIMITS.selectorMaxLength,
  )

  if (payload.text === undefined) return { ...payload, selector }

  const text = sanitizeElementText(payload.text)
  if (text !== '') return { ...payload, selector, text }

  const withoutText: Record<string, unknown> = { ...payload, selector }
  delete withoutText['text']
  return withoutText as T
}
