import {
  externalUserIdHash,
  normalizeCustomerEmail,
  revenueCustomerHash,
  type IdentityKey,
} from '@openanalytics/domain'
import type { Logger, Metrics } from '@openanalytics/observability'
import {
  drainRevenueCustomerEmailInbox,
  upsertIdentityEmails,
  type Database,
  type IdentityEmailInput,
  type QueuedRevenueCustomerEmail,
} from '@openanalytics/postgres'
import type { IdentityEmailInbox } from '@openanalytics/redis'

/**
 * Files the email addresses that wait in the two inboxes
 * (`packages/domain/src/customer-email.ts`).
 *
 * - **identify().** The collector leaves `oa.identify(id, { email })` in the
 *   queue store, already keyed by the identify() hash
 *   (`packages/redis/src/identity-email-inbox.ts`). This loop moves it to
 *   Postgres.
 * - **Payment providers.** The api leaves the address a provider sent under
 *   the provider's own customer id (`revenue_customer_email_inbox`), because
 *   it cannot hash. This loop holds the identity secret, derives the
 *   customer's hash and, when the provider knows the site's id for the
 *   customer, the identify() hash too, and files the address under both.
 *
 * The site's switch is checked by the statement that writes
 * (`upsertIdentityEmails`), so an address that was in flight when the owner
 * turned the setting off is dropped here, not stored. The same statement
 * refuses an address received before the owner's last "delete stored emails":
 * the api cannot reach the queue store, so this loop taking what waited there
 * and filing none of it is how that inbox is emptied by a delete.
 *
 * **Nothing in this file logs an address, and nothing logs an error object.**
 * A driver error quotes its parameters, and the parameters are addresses. A
 * failure is logged as a count and an error name.
 */

const DEFAULT_INTERVAL_MS = 5_000
const DEFAULT_LIMIT = 500
const HASH = /^[0-9a-f]{64}$/

export const CUSTOMER_EMAIL_METRICS = {
  /** Addresses taken off an inbox, by `source` (`identify` or `provider`). */
  taken: 'worker_customer_emails_taken',
  /** Rows written to `identity_emails`. Fewer than taken whenever an address
   * is unchanged, the site has the setting off, identify() already named the
   * person, or the address was waiting when the owner deleted the site's. */
  written: 'worker_customer_emails_written',
  /** A batch that could not be filed. An identify() batch is gone (the
   * address returns with the next identify()); a provider batch stays queued. */
  failed: 'worker_customer_emails_failed',
} as const

export interface CustomerEmailDrainDeps {
  readonly db: Database
  /** The collector's hand-off. Absent without the queue instance. */
  readonly inbox?: IdentityEmailInbox | undefined
  /** Absent without `ANONYMOUS_IDENTITY_SECRET`: provider addresses wait. */
  readonly identityKey?: IdentityKey | undefined
  readonly logger: Logger
  readonly metrics?: Metrics | undefined
  readonly intervalMs?: number
  readonly limit?: number
}

export interface CustomerEmailDrainResult {
  readonly identify: { readonly taken: number; readonly written: number }
  readonly provider: { readonly taken: number; readonly written: number }
}

const errorName = (error: unknown): string =>
  error instanceof Error ? error.name : 'unknown_error'

/**
 * A provider's address, filed under what the analytics store knows the person
 * by: always the customer's hash, and the identify() hash when the provider
 * carries the site's own id for the customer. The second is what makes a
 * paying customer and a signed-in visitor the same row.
 */
export function identityEmailsOf(
  row: QueuedRevenueCustomerEmail,
  key: IdentityKey,
): IdentityEmailInput[] {
  const email = normalizeCustomerEmail(row.email)
  if (email === null) return []
  // Received when the inbox got it, which is what a delete's fence is
  // compared with; observed when the provider says, which is what orders it
  // against another address for the same person.
  const base = {
    siteId: row.siteId,
    email,
    source: row.provider,
    seenAt: row.receivedAt,
    observedAt: row.observedAt,
  }
  const entries: IdentityEmailInput[] = [
    {
      ...base,
      kind: 'customer',
      identityHash: revenueCustomerHash({ siteId: row.siteId, customerId: row.customerId, key })
        .customerHash,
    },
  ]
  if (row.externalId.trim() !== '') {
    entries.push({
      ...base,
      kind: 'user',
      identityHash: externalUserIdHash({
        siteId: row.siteId,
        externalUserId: row.externalId,
        key,
      }).userId,
    })
  }
  return entries
}

/** One pass over both inboxes. Never throws: each half fails on its own. */
export async function drainCustomerEmails(
  deps: CustomerEmailDrainDeps,
): Promise<CustomerEmailDrainResult> {
  const limit = deps.limit ?? DEFAULT_LIMIT
  const identify = { taken: 0, written: 0 }
  const provider = { taken: 0, written: 0 }

  if (deps.inbox) {
    try {
      for (const siteId of await deps.inbox.pendingSites()) {
        const pending = await deps.inbox.take(siteId, limit)
        if (pending.length === 0) continue
        identify.taken += pending.length
        // Re-checked on the way in. The store is ours, but a row that failed a
        // CHECK would fail the whole batch, and the batch is already taken.
        const inputs: IdentityEmailInput[] = []
        for (const entry of pending) {
          const email = normalizeCustomerEmail(entry.email)
          if (email === null || !HASH.test(entry.userHash)) continue
          inputs.push({
            siteId: entry.siteId,
            kind: 'user',
            identityHash: entry.userHash,
            email,
            source: 'identify',
            seenAt: entry.seenAt,
          })
        }
        identify.written += await upsertIdentityEmails(deps.db, inputs)
      }
    } catch (error) {
      deps.metrics?.increment(CUSTOMER_EMAIL_METRICS.failed, { source: 'identify' })
      deps.logger.warn('customer_email_drain_failed', {
        source: 'identify',
        reason: errorName(error),
        retryable: true,
      })
    }
  }

  const key = deps.identityKey
  if (key) {
    try {
      const drained = await drainRevenueCustomerEmailInbox(deps.db, {
        limit,
        resolve: (row) => identityEmailsOf(row, key),
      })
      provider.taken = drained.taken
      provider.written = drained.written
    } catch (error) {
      deps.metrics?.increment(CUSTOMER_EMAIL_METRICS.failed, { source: 'provider' })
      deps.logger.warn('customer_email_drain_failed', {
        source: 'provider',
        reason: errorName(error),
        retryable: true,
      })
    }
  }

  for (const [source, counts] of [
    ['identify', identify],
    ['provider', provider],
  ] as const) {
    if (counts.taken > 0) {
      deps.metrics?.increment(CUSTOMER_EMAIL_METRICS.taken, { source }, counts.taken)
    }
    if (counts.written > 0) {
      deps.metrics?.increment(CUSTOMER_EMAIL_METRICS.written, { source }, counts.written)
    }
  }
  return { identify, provider }
}

export interface CustomerEmailDrain {
  stop(): Promise<void>
}

export function startCustomerEmailDrain(deps: CustomerEmailDrainDeps): CustomerEmailDrain {
  let running = false
  let stopped = false

  const tick = async (): Promise<void> => {
    if (running || stopped) return
    running = true
    try {
      await drainCustomerEmails(deps)
    } finally {
      running = false
    }
  }

  const timer = setInterval(() => void tick(), deps.intervalMs ?? DEFAULT_INTERVAL_MS)
  // The drain must not by itself keep the process alive.
  timer.unref()

  return {
    async stop() {
      stopped = true
      clearInterval(timer)
      while (running) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    },
  }
}
