import { OPAQUE_ID_PROPERTY_KEYS } from './event-sanitize.ts'

/**
 * What a read may return of one event's properties.
 *
 * The ingest sanitizer keeps some keys on purpose that no reader should be
 * shown: `order_id` is kept so the attribution matcher can join a conversion
 * to a payment (`OPAQUE_ID_PROPERTY_KEYS`, ADR-0033 D6), and a checkout
 * reference travels the same way. Those values are *linking hints* — each one
 * ties a pseudonymous visitor to a record on a payment provider's side, which
 * names a customer. Storing them is what attribution needs; returning them to
 * a viewer, an `analytics:read` token or an assistant is not.
 *
 * So every read that returns per-event properties — a visitor profile's
 * timeline, a custom event's sample properties, a property breakdown — puts
 * them through this one function, at read time. Read time rather than ingest
 * time because the rows already stored (and every row the matcher still
 * needs) carry them, and a rule that only held for new rows would leave the
 * history readable.
 *
 * The policy:
 *
 * 1. **Linking hints are dropped**, matched on the key case- and
 *    spelling-insensitively (`orderId`, `Order-ID`, `internal_order_id`,
 *    `orderid`): the
 *    ingest exemption list, checkout and payment ids, reference ids, and every
 *    `oa_*` key (reserved for the tracker, and stripped at ingest since it was
 *    reserved — older and server-sent rows may still carry one).
 * 2. **A checkout-reference value is dropped under any key**: `oa_` and a
 *    UUID is what `oa.checkoutRef()` mints, and it is a linking hint whatever
 *    the property is called, alone or inside a longer value (a note, a URL).
 * 3. **A declared allowlist narrows further.** An event definition that
 *    declares its properties (`property_schema`) decides which keys any read
 *    shows; the hint rule still applies to a key it declares.
 * 4. **Only scalars.** Strings, finite numbers and booleans, as the contract
 *    types the bag. `null`, objects and arrays are not returned.
 *
 * **Selection is output.** A read that may *compare against* a property
 * returns it by membership: filter the visitor list on `order_id = 10042` and
 * the one visitor left is the one who placed that order, which is exactly the
 * link rules 1 and 2 withhold. So the same two rules decide what a predicate
 * may name (`linkingHintPredicateRefusal`): the filter grammar's `where` and
 * a funnel step's conditions both refuse a linking-hint key and a
 * checkout-reference value, on every read, and the query gateway repeats the
 * refusal before it binds. Refused rather than made to match nothing: the
 * rule is a fixed one about the key's name and the value's shape, so the
 * refusal says nothing about the data, and a filter that silently selected
 * nothing would put an empty answer under a heading that claims otherwise.
 */

/** Key endings that name a provider-side record, after normalization. */
const LINKING_HINT_SUFFIXES: readonly string[] = [
  ...OPAQUE_ID_PROPERTY_KEYS,
  'order_ref',
  'order_reference',
  'order_number',
  'checkout_id',
  'checkout_ref',
  'checkout_reference',
  'checkout_session',
  'checkout_session_id',
  'client_reference',
  'client_reference_id',
  'reference_id',
  'ref_id',
  'payment_id',
  'payment_intent',
  'payment_intent_id',
  'transaction_id',
  'invoice_id',
  'charge_id',
  'subscription_id',
  'customer_id',
]

/** `orderId`, `Order-ID`, ` order id ` → `order_id`. */
function normalizeKey(key: string): string {
  return key
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

/** The suffixes with their separators removed: `orderid`, `checkoutsessionid`. */
const COMPACT_LINKING_HINT_SUFFIXES: ReadonlySet<string> = new Set(
  LINKING_HINT_SUFFIXES.map((suffix) => suffix.replace(/_/g, '')),
)

/** Whether a property key carries a linking hint and is never returned. */
export function isLinkingHintPropertyKey(key: string): boolean {
  const normalized = normalizeKey(key)
  if (normalized.startsWith('oa_') || normalized === 'oa') return true
  if (
    LINKING_HINT_SUFFIXES.some(
      (suffix) => normalized === suffix || normalized.endsWith(`_${suffix}`),
    )
  ) {
    return true
  }
  // The same names run together (`orderid`, `internal_orderid`): any trailing
  // run of whole words, joined, that spells one. Whole words, so `border_id`
  // and `href_id` are not mistaken for `order_id` and `ref_id`.
  const words = normalized.split('_')
  for (let start = 0; start < words.length; start += 1) {
    if (COMPACT_LINKING_HINT_SUFFIXES.has(words.slice(start).join(''))) return true
  }
  return false
}

/**
 * What `oa.checkoutRef()` mints, `oa_` and a UUID, anywhere in a value: on its
 * own, or inside a note or a thank-you URL. Not inside a longer word or hex
 * run, which is something else.
 */
const CHECKOUT_REFERENCE_VALUE =
  /(?:^|[^a-z0-9])oa_[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}(?![0-9a-z])/i

/** Whether a property value is a linking hint whatever its key is called. */
export function isLinkingHintPropertyValue(value: string): boolean {
  return CHECKOUT_REFERENCE_VALUE.test(value.trim())
}

/**
 * Why a predicate may not compare this property with this value, or null
 * when it may.
 *
 * The reason names the key and never the value: the value is the reference
 * itself, and a refusal reaches a response body and a log line.
 */
export function linkingHintPredicateRefusal(key: string, value: string): string | null {
  if (isLinkingHintPropertyKey(key)) {
    return `property ${key} is a linking hint: it is stored for attribution and cannot be filtered on`
  }
  if (isLinkingHintPropertyValue(value)) {
    return `the value compared with property ${key} is a checkout reference, a linking hint: it is stored for attribution and cannot be filtered on`
  }
  return null
}

/** Keys that would write to an object's prototype rather than to the object. */
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export type OutputPropertyValue = string | number | boolean

export interface PropertyOutputOptions {
  /**
   * The keys the event's definition declares, or null/undefined when no
   * allowlist applies (no definition, or one that declares no property).
   */
  readonly allowedKeys?: readonly string[] | null
}

/**
 * One event's properties as a read may return them. Never throws; anything
 * that is not a plain bag answers an empty one.
 */
export function propertiesForOutput(
  properties: Readonly<Record<string, unknown>> | null | undefined,
  options: PropertyOutputOptions = {},
): Record<string, OutputPropertyValue> {
  const out = Object.create(null) as Record<string, OutputPropertyValue>
  if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) {
    return out
  }
  const allowed =
    options.allowedKeys === null || options.allowedKeys === undefined
      ? null
      : new Set(options.allowedKeys)
  for (const [key, value] of Object.entries(properties)) {
    if (PROTOTYPE_KEYS.has(key)) continue
    if (allowed !== null && !allowed.has(key)) continue
    if (isLinkingHintPropertyKey(key)) continue
    if (typeof value === 'string') {
      if (isLinkingHintPropertyValue(value)) continue
      out[key] = value
    } else if (typeof value === 'boolean') {
      out[key] = value
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value
    }
  }
  return out
}

/**
 * Whether one `(key, value)` of a property breakdown may be returned: the
 * same rule, for reads that carry properties as rows rather than as a bag.
 */
export function propertyEntryForOutput(
  key: string,
  value: string,
  options: PropertyOutputOptions = {},
): boolean {
  if (PROTOTYPE_KEYS.has(key)) return false
  if (options.allowedKeys !== null && options.allowedKeys !== undefined) {
    if (!options.allowedKeys.includes(key)) return false
  }
  if (isLinkingHintPropertyKey(key)) return false
  return !isLinkingHintPropertyValue(value)
}
