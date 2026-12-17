/**
 * Customer emails: the one place the product keeps a person's address, and
 * only for a site that turned it on.
 *
 * Everything else about a visitor is a pseudonym. `oa.identify(id)` is stored
 * as a site-scoped hash and a payment customer by a hash of the provider's
 * customer id. A site owner who wants to see who those people are turns on
 * "Show customer emails" (`site_ingest_settings.customer_emails`, off by
 * default), and from then on:
 *
 * - `oa.identify(id, { email })` and the email a payment provider sends with
 *   an order are kept in Postgres (`identity_emails`), keyed by the same
 *   hashes the analytics store already holds;
 * - ClickHouse, the event stream and every rollup still hold hashes only. The
 *   api joins an address on at read time, for a caller who may see one.
 *
 * With the setting off nothing is captured and nothing is shown, whatever a
 * browser or a provider sends.
 *
 * This file is the rules that have to be the same in every service: what
 * counts as an address, which source wins, and who may read one.
 */

/** RFC 5321's ceiling on an address. The contract's `emailMaxLength`. */
export const CUSTOMER_EMAIL_MAX_LENGTH = 254

/**
 * One `local@domain.tld`, with no whitespace, no second `@` and no control
 * characters. Deliberately a shape check and not a validator: the address is
 * shown to the site's owner and never mailed, so the only job here is to keep
 * what is plainly not an address out of the table.
 */
const EMAIL_SHAPE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@.<>()[\]\\,;:"]+$/

/** C0, DEL and C1: nothing an address or a search for one contains. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true
  }
  return false
}

/**
 * The stored form of an address: trimmed and lowercased, or `null` when the
 * value is not one. Lowercased whole, local part included. A mailbox is
 * case-insensitive at every provider a customer is likely to use, and two
 * spellings of one address must find each other in a search.
 */
export function normalizeCustomerEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const email = value.trim().toLowerCase()
  if (email === '' || email.length > CUSTOMER_EMAIL_MAX_LENGTH) return null
  if (hasControlCharacter(email) || !EMAIL_SHAPE.test(email)) return null
  if (email.includes('..')) return null
  return email
}

/**
 * What an address is filed under.
 *
 * - `user`: the `identify()` hash (`externalUserIdHash`). Visitors, profiles
 *   and a payment whose customer carries the site's user id all join on it.
 * - `customer`: the payment customer's hash (`revenueCustomerHash`). It is
 *   what a payment joins on when the provider knows the customer by no id of
 *   the site's.
 */
export const IDENTITY_EMAIL_KINDS = ['user', 'customer'] as const
export type IdentityEmailKind = (typeof IDENTITY_EMAIL_KINDS)[number]

/** Where an address came from. `identify` is the site's own word for its user. */
export const IDENTITY_EMAIL_SOURCES = ['identify', 'polar', 'stripe', 'datafast'] as const
export type IdentityEmailSource = (typeof IDENTITY_EMAIL_SOURCES)[number]

/**
 * Whether an address from `incoming` may replace one stored from `stored`.
 *
 * **`identify` wins.** The address a site passes for its own signed-in user is
 * the account's address, and the site says it again on every visit. A payment
 * provider's is whatever was typed at checkout: often the same, sometimes a
 * finance mailbox or an old address. So a provider fills in a person nobody
 * has identified with an email yet, and never overwrites one that `identify`
 * supplied. Between two providers, and for `identify` over anything, the
 * latest wins. DataFast is a fallback below both live sources.
 */
export function identityEmailReplaces(
  incoming: IdentityEmailSource,
  stored: IdentityEmailSource,
): boolean {
  return (
    incoming === 'identify' ||
    stored === 'datafast' ||
    (incoming !== 'datafast' && stored !== 'identify')
  )
}

/** One source saying, at one time, that this is a person's address. */
export interface IdentityEmailSighting {
  readonly source: IdentityEmailSource
  /**
   * When the source says the address was the person's: the collector's
   * acceptance of an `identify()`, or the charge's or checkout's own time at
   * the provider. Not when it reached us; a backfill reads a year-old charge
   * today.
   */
  readonly observedAt: Date
}

/**
 * Whether one sighting may replace another: `identityEmailReplaces`, and then
 * time.
 *
 * Between `identify` and a provider the source decides and time does not:
 * `identify` replaces a provider's address however old its own sighting is,
 * and a provider never replaces `identify`'s. Between two of the same kind
 * the newer observation wins, and an equal one too, so a redelivery is
 * idempotent. That is what keeps a backfill, which reads a customer's newest
 * charge first and an older page afterwards, from ending on the oldest
 * address the customer ever paid with.
 */
export function identitySightingReplaces(
  incoming: IdentityEmailSighting,
  stored: IdentityEmailSighting,
): boolean {
  if (!identityEmailReplaces(incoming.source, stored.source)) return false
  if (!identityEmailReplaces(stored.source, incoming.source)) return true
  return incoming.observedAt.getTime() >= stored.observedAt.getTime()
}

/** The longest search term. An address cannot be longer. */
export const CUSTOMER_EMAIL_SEARCH_MAX_LENGTH = CUSTOMER_EMAIL_MAX_LENGTH
/** The shortest: fewer characters match too much of a customer list to be a search. */
export const CUSTOMER_EMAIL_SEARCH_MIN_LENGTH = 3

/**
 * A search term, normalized the way a stored address is: trimmed and
 * lowercased. `null` when it is too short or too long to search with. It need
 * not be a whole address, since a search matches any part of one.
 */
export function normalizeCustomerEmailSearch(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const term = value.trim().toLowerCase()
  if (
    term.length < CUSTOMER_EMAIL_SEARCH_MIN_LENGTH ||
    term.length > CUSTOMER_EMAIL_SEARCH_MAX_LENGTH
  ) {
    return null
  }
  if (/\s/.test(term) || hasControlCharacter(term)) return null
  return term
}
