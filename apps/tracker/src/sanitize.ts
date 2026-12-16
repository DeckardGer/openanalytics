import {
  EVENT_NAME_MAX_LENGTH,
  MAX_PROPERTIES_PER_EVENT,
  PROPERTY_KEY_MAX_LENGTH,
  PROPERTY_VALUE_MAX_LENGTH,
  REFERRER_MAX_LENGTH,
  URL_MAX_LENGTH,
} from './constants.ts'

/**
 * Client-side sanitization.
 *
 * Docs snapshot 02 §11: the tracker must not send the raw URL — the fragment
 * and sensitive query keys are removed before the value leaves the browser. The
 * server applies the same rules again (`@openanalytics/domain`), because the
 * rule that actually holds is the server's; this side exists so the data is
 * never transmitted at all.
 *
 * Kept small and allocation-light: this runs on every pageview of a customer's
 * site.
 */

export const REDACTED = '[redacted]'

/**
 * Query keys stripped by default. Shorter than the server's list on purpose:
 * this is the fast local pass, the authoritative catalogue lives in the domain
 * package, and per-site keys arrive through tracker config.
 */
export const DEFAULT_REDACT_QUERY_KEYS: readonly string[] =
  'access_token,api_key,apikey,auth,code,email,id_token,invite,jwt,key,otp,password,phone,pwd,reset,secret,session,sid,signature,state,token'.split(
    ',',
  )

/**
 * Polar's success-page parameter. The id in it is a linking hint, sent on its
 * own as `oa:purchase` and only for a site with attributed revenue on, so it
 * is never part of a stored address: with linking off it would leave in
 * `page.url` anyway, and the next page's referrer would carry it again.
 */
export const CHECKOUT_KEY = 'checkout_id'

/** `slice` already returns the string whole when it fits; no length check needed. */
export function truncate(value: string, max: number): string {
  return value.slice(0, max)
}

/** Redact values that look like an email address, a phone/card number or a token. */
export function redactText(value: string): string {
  return value
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]{2,}/g, REDACTED)
    .replace(/\d[\d\s().+-]{6,}\d/g, (match) =>
      match.replace(/\D/g, '').length >= 9 ? REDACTED : match,
    )
}

/**
 * Redact the VALUE of any sensitive query key appearing as `key=value` inside
 * free text. Clicked-element text and selectors can quote a URL — a link whose
 * visible text is its own href, an author id carrying `?token=` — and the
 * site's configured `redact_query_keys` must hold there too, not only on
 * `page.url` (G-008, ADR-0057 D7).
 */
export function redactQueryKeyValues(value: string, extraKeys: readonly string[] = []): string {
  if (!value.includes('=')) return value

  const keys = DEFAULT_REDACT_QUERY_KEYS.concat(extraKeys.filter(Boolean)).map((key) =>
    key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
  )
  const pattern = new RegExp(`\\b(${keys.join('|')})=[^&#\\s]*`, 'gi')
  return value.replace(pattern, `$1=${REDACTED}`)
}

export function isRedactedKey(key: string, extra: readonly string[]): boolean {
  const normalized = key.toLowerCase()
  return (
    DEFAULT_REDACT_QUERY_KEYS.includes(normalized) ||
    extra.includes(normalized) ||
    /(pass(word|wd)?|secret|token|auth|session|email|phone|credential)/i.test(normalized)
  )
}

/**
 * Strip the fragment, any embedded credentials and sensitive query keys.
 *
 * The fragment goes unconditionally: it is client state, no analytics report
 * reads it, and password-reset and magic-link flows routinely put a token there.
 */
export function sanitizeUrl(rawUrl: string, redactQueryKeys: readonly string[] = []): string {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return ''
  }

  if (!/^https?:$/.test(parsed.protocol)) return ''

  parsed.hash = ''
  parsed.username = ''
  parsed.password = ''

  const kept = new URLSearchParams()
  parsed.searchParams.forEach((value, key) => {
    if (key === CHECKOUT_KEY || isRedactedKey(key, redactQueryKeys)) return
    kept.append(key, truncate(redactText(value), PROPERTY_VALUE_MAX_LENGTH))
  })

  // The setter adds the `?` itself, and an empty string clears the query.
  parsed.search = kept.toString()

  return truncate(parsed.toString(), URL_MAX_LENGTH)
}

/** The document referrer, sanitized the same way; empty when absent or internal-only. */
export function sanitizeReferrer(
  referrer: string,
  redactQueryKeys: readonly string[] = [],
): string {
  if (referrer === '') return ''
  return truncate(sanitizeUrl(referrer, redactQueryKeys), REFERRER_MAX_LENGTH)
}

export type PropertyValue = string | number | boolean | null

/**
 * Enforce the contract's property rules locally: scalar values only, reserved
 * prefix rejected, keys and values bounded, PII-shaped values redacted. A value
 * the server would reject is dropped here so one bad property cannot fail a
 * whole batch.
 */
export function sanitizeProperties(
  properties: Readonly<Record<string, unknown>> | undefined,
  redactQueryKeys: readonly string[] = [],
): Record<string, PropertyValue> | undefined {
  if (!properties) return undefined

  const out: Record<string, PropertyValue> = {}
  let count = 0

  for (const key of Object.keys(properties)) {
    if (count >= MAX_PROPERTIES_PER_EVENT) break
    if (
      key.length > PROPERTY_KEY_MAX_LENGTH ||
      /^oa_/i.test(key) ||
      !/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(key) ||
      isRedactedKey(key, redactQueryKeys)
    ) {
      continue
    }

    const value = properties[key]

    if (typeof value === 'string') {
      // A whole UUID under `order_id` is a provider's id (Polar's are UUIDs):
      // one in seven has nine digits in a row, which the number rule would cut.
      out[key] = truncate(
        key === 'order_id' && /^[\da-f-]{36}$/i.test(value) ? value : redactText(value),
        PROPERTY_VALUE_MAX_LENGTH,
      )
      count++
    } else if (typeof value === 'boolean' || value === null) {
      out[key] = value
      count++
    } else if (typeof value === 'number' && isFinite(value)) {
      out[key] = value
      count++
    }
    // Objects, arrays and non-finite numbers have no analytics column; they are
    // dropped rather than stringified into something the server cannot type.
  }

  return count === 0 ? undefined : out
}

/**
 * Event names must match the contract's pattern; an invalid name is not sent.
 *
 * `oa:` is the tracker's own namespace (`oa:outbound_link`, `oa:scroll_50`), in
 * any case, and a name in it is refused from every site-facing door — `track`,
 * `conversion`, `data-oa-event`, `data-oa-scroll` — so a site's event can never
 * be counted as one of ours. The tracker emits its own past this check, and
 * the collector refuses an `oa:` name it does not know.
 */
export function isValidEventName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length <= EVENT_NAME_MAX_LENGTH &&
    /^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(name) &&
    !/^oa:/i.test(name)
  )
}
