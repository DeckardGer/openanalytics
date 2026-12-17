import type { Redis } from 'ioredis'
import { identityEmailInboxKey, IDENTITY_EMAIL_INBOX_SITES_KEY } from './keys.ts'

/**
 * The collector's hand-off of `identify()` email addresses to the worker.
 *
 * The collector may not write Postgres on the ingest path, and an address has
 * no business in the event stream: the stream is what becomes ClickHouse rows,
 * it is retained for the dedup window and its entries are copied to the
 * dead-letter stream. So an address travels beside the stream instead, in a
 * structure that holds nothing else and is emptied within seconds:
 *
 * - `identity_email_inbox:{site}`: a HASH of identify() hash to
 *   `<seen ms>|<address>`. A hash and not a list on purpose: a signed-in
 *   visitor says the same thing on every page load, and the same field
 *   overwritten is one pending entry, not one per page view.
 * - `identity_email_inbox_sites`: the SET of sites with anything pending, so
 *   the worker never scans.
 *
 * It lives on the durable queue instance (no eviction), and the site's key is
 * a deletion target (`identity_email_inbox`).
 *
 * **Not exactly-once, and it does not need to be.** `take` removes what it
 * returns in the same script, so a worker that dies before its Postgres write
 * drops that batch. The address comes back with the person's next
 * `identify()`; nothing else is derived from it.
 */

/** Pending addresses one site may hold. Past it a new person's is dropped. */
export const IDENTITY_EMAIL_INBOX_MAX_PER_SITE = 50_000

const VALUE_SEPARATOR = '|'

export const PUSH_IDENTITY_EMAIL_SCRIPT = `
if redis.call('HEXISTS', KEYS[1], ARGV[2]) == 0
   and redis.call('HLEN', KEYS[1]) >= tonumber(ARGV[4]) then
  return 0
end
redis.call('HSET', KEYS[1], ARGV[2], ARGV[3])
redis.call('SADD', KEYS[2], ARGV[1])
return 1
`

export const TAKE_IDENTITY_EMAILS_SCRIPT = `
local taken = redis.call('HRANDFIELD', KEYS[1], tonumber(ARGV[2]), 'WITHVALUES')
for i = 1, #taken, 2 do
  redis.call('HDEL', KEYS[1], taken[i])
end
if redis.call('HLEN', KEYS[1]) == 0 then
  redis.call('SREM', KEYS[2], ARGV[1])
end
return taken
`

export interface PendingIdentityEmail {
  readonly siteId: string
  /** The identify() hash (`externalUserIdHash`). */
  readonly userHash: string
  /** Normalized (`normalizeCustomerEmail`). */
  readonly email: string
  readonly seenAt: Date
}

export interface IdentityEmailInbox {
  /** `false` when the site's inbox is full and this person is not in it. */
  push(entry: PendingIdentityEmail): Promise<boolean>
  /** The sites with anything pending. */
  pendingSites(): Promise<string[]>
  /** Remove and return up to `limit` of a site's pending addresses. */
  take(siteId: string, limit: number): Promise<PendingIdentityEmail[]>
  /** Drop everything a site has pending. Returns the entries dropped. */
  dropSite(siteId: string): Promise<number>
}

export function encodeIdentityEmailValue(seenAt: Date, email: string): string {
  return `${String(seenAt.getTime())}${VALUE_SEPARATOR}${email}`
}

/** `null` for a value this module did not write. */
export function decodeIdentityEmailValue(
  value: string,
): { readonly seenAt: Date; readonly email: string } | null {
  const at = value.indexOf(VALUE_SEPARATOR)
  if (at <= 0) return null
  const ms = Number(value.slice(0, at))
  const email = value.slice(at + 1)
  if (!Number.isSafeInteger(ms) || email === '') return null
  return { seenAt: new Date(ms), email }
}

export function createIdentityEmailInbox(options: {
  readonly client: Redis
  readonly maxPerSite?: number
}): IdentityEmailInbox {
  const { client } = options
  const maxPerSite = options.maxPerSite ?? IDENTITY_EMAIL_INBOX_MAX_PER_SITE

  return {
    async push(entry) {
      const reply = await client.eval(
        PUSH_IDENTITY_EMAIL_SCRIPT,
        2,
        identityEmailInboxKey(entry.siteId),
        IDENTITY_EMAIL_INBOX_SITES_KEY,
        entry.siteId,
        entry.userHash,
        encodeIdentityEmailValue(entry.seenAt, entry.email),
        String(maxPerSite),
      )
      return Number(reply) === 1
    },

    async pendingSites() {
      return client.smembers(IDENTITY_EMAIL_INBOX_SITES_KEY)
    },

    async take(siteId, limit) {
      const reply = (await client.eval(
        TAKE_IDENTITY_EMAILS_SCRIPT,
        2,
        identityEmailInboxKey(siteId),
        IDENTITY_EMAIL_INBOX_SITES_KEY,
        siteId,
        String(limit),
      )) as unknown
      if (!Array.isArray(reply)) return []
      const entries: PendingIdentityEmail[] = []
      for (let index = 0; index + 1 < reply.length; index += 2) {
        const decoded = decodeIdentityEmailValue(String(reply[index + 1]))
        if (decoded === null) continue
        entries.push({ siteId, userHash: String(reply[index]), ...decoded })
      }
      return entries
    },

    async dropSite(siteId) {
      const key = identityEmailInboxKey(siteId)
      const pending = await client.hlen(key)
      await client.multi().del(key).srem(IDENTITY_EMAIL_INBOX_SITES_KEY, siteId).exec()
      return pending
    },
  }
}
