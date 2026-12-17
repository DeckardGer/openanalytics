import { and, eq, inArray, sql } from 'drizzle-orm'
import {
  identityEmailReplaces,
  normalizeCustomerEmail,
  type IdentityEmailKind,
  type IdentityEmailSource,
  type RevenueCustomerContact,
} from '@openanalytics/domain'
import type { Database } from '../client.ts'
import { identityEmails, revenueCustomerEmailInbox } from '../schema/customer-emails.ts'

/**
 * Customer emails (migration 0064).
 *
 * Three rules hold for everything in this module:
 *
 * - **The site's switch is checked by the statement that writes.** Every
 *   insert joins `site_ingest_settings.customer_emails`, so an address that
 *   was in flight when the owner turned the setting off, or that a caller
 *   forgot to gate, is not stored. A site being deleted stores none either:
 *   the insert takes a share lock on the site row, which `startSiteDeletion`
 *   holds exclusively while it marks the site `deleting`, so a write either
 *   commits before the deletion starts or sees it.
 * - **Every read and delete is by `site_id`.** A hash is site-scoped by
 *   construction, and the query says so too.
 * - **Nothing here logs, and no error carries an address.** Callers log
 *   counts.
 */

type Executor = Pick<Database, 'execute'>

/**
 * What a failed statement of this module throws, in place of the driver's
 * error.
 *
 * The driver's message quotes the statement's parameters, and here a
 * parameter is somebody's email address or a search for one. A caller that
 * logged the original, which is what every error handler does, would write
 * the address to the log. So the original is dropped on the floor, cause and
 * all, and only the SQLSTATE survives.
 */
export class CustomerEmailStoreError extends Error {
  readonly code: string | null

  constructor(operation: string, code: string | null) {
    super(`customer email store: ${operation} failed${code === null ? '' : ` (${code})`}`)
    this.name = 'CustomerEmailStoreError'
    this.code = code
  }
}

function sqlStateOf(error: unknown): string | null {
  for (let current = error, depth = 0; depth < 4 && current; depth += 1) {
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code
    current = (current as { cause?: unknown }).cause
  }
  return null
}

async function withoutParameters<T>(operation: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof CustomerEmailStoreError) throw error
    throw new CustomerEmailStoreError(operation, sqlStateOf(error))
  }
}

/** One address to file. `email` is already normalized (`normalizeCustomerEmail`). */
export interface IdentityEmailInput {
  readonly siteId: string
  readonly kind: IdentityEmailKind
  readonly identityHash: string
  readonly email: string
  readonly source: IdentityEmailSource
  readonly seenAt: Date
}

/**
 * How long an unchanged address goes without its `last_seen_at` being
 * rewritten. A signed-in visitor's every page load says the same thing, and a
 * row write per page view would be the busiest write in the database for no
 * information.
 */
const LAST_SEEN_RESOLUTION = sql`interval '1 hour'`

const rowsOf = <T>(result: unknown): T[] => (result as { rows: T[] }).rows

/**
 * File addresses, for sites that have customer emails on.
 *
 * Which source may overwrite which is `identityEmailReplaces`, written out in
 * the `WHERE` of the conflict branch: identify() replaces anything, a payment
 * provider replaces only another provider's. Returns the rows written, which
 * is fewer than the input whenever a site has the setting off, an address is
 * unchanged, or identify() already named the person.
 */
export async function upsertIdentityEmails(
  db: Executor,
  inputs: readonly IdentityEmailInput[],
): Promise<number> {
  // One row per key: `ON CONFLICT DO UPDATE` refuses to touch a row twice in
  // one statement. Within a batch the precedence rule decides, then the later
  // sighting.
  const byKey = new Map<string, IdentityEmailInput>()
  for (const input of inputs) {
    const key = `${input.siteId}\n${input.kind}\n${input.identityHash}`
    const held = byKey.get(key)
    if (held === undefined || identityEmailReplaces(input.source, held.source)) {
      byKey.set(key, input)
    }
  }
  if (byKey.size === 0) return 0

  const payload = JSON.stringify(
    [...byKey.values()].map((input) => ({
      site_id: input.siteId,
      kind: input.kind,
      identity_hash: input.identityHash,
      email: input.email,
      source: input.source,
      seen_at: input.seenAt.toISOString(),
    })),
  )

  const result = await withoutParameters('upsert', () =>
    db.execute(sql`
    INSERT INTO identity_emails
      (site_id, kind, identity_hash, email, source, first_seen_at, last_seen_at)
    SELECT v.site_id, v.kind, v.identity_hash, v.email, v.source, v.seen_at, v.seen_at
      FROM jsonb_to_recordset(${payload}::jsonb) AS v(
             site_id uuid, kind text, identity_hash text, email text, source text,
             seen_at timestamptz)
      JOIN sites ON sites.id = v.site_id AND sites.status NOT IN ('deleting', 'deleted')
      JOIN site_ingest_settings settings
        ON settings.site_id = v.site_id AND settings.customer_emails
       FOR SHARE OF sites
    ON CONFLICT (site_id, kind, identity_hash) DO UPDATE
       SET email = EXCLUDED.email,
           source = EXCLUDED.source,
           last_seen_at = greatest(identity_emails.last_seen_at, EXCLUDED.last_seen_at)
     WHERE (EXCLUDED.source = 'identify' OR identity_emails.source <> 'identify')
       AND (identity_emails.email <> EXCLUDED.email
            OR identity_emails.source <> EXCLUDED.source
            OR identity_emails.last_seen_at < EXCLUDED.last_seen_at - ${LAST_SEEN_RESOLUTION})
    RETURNING 1 AS written
  `),
  )
  return rowsOf(result).length
}

/** The addresses filed under these hashes, by hash. Missing hashes are absent. */
export async function findIdentityEmails(
  db: Pick<Database, 'select'>,
  input: {
    readonly siteId: string
    readonly kind: IdentityEmailKind
    readonly hashes: readonly string[]
  },
): Promise<Map<string, string>> {
  const hashes = [...new Set(input.hashes.filter((hash) => hash !== ''))]
  const found = new Map<string, string>()
  if (hashes.length === 0) return found
  const rows = await db
    .select({ hash: identityEmails.identityHash, email: identityEmails.email })
    .from(identityEmails)
    .where(
      and(
        eq(identityEmails.siteId, input.siteId),
        eq(identityEmails.kind, input.kind),
        inArray(identityEmails.identityHash, hashes),
      ),
    )
  for (const row of rows) found.set(row.hash, row.email)
  return found
}

export interface IdentityEmailMatch {
  readonly kind: IdentityEmailKind
  readonly identityHash: string
}

/**
 * The identities whose address contains `term`, most recently seen first.
 *
 * `term` is already normalized (`normalizeCustomerEmailSearch`). It is matched
 * literally: `%` and `_` in it are escaped, so a search for `a_b` finds
 * that and not `axb`. Returns `limit + 1` rows at most, so a caller can tell
 * "exactly `limit`" from "more than this".
 */
export async function searchIdentityEmails(
  db: Executor,
  input: {
    readonly siteId: string
    readonly term: string
    readonly limit: number
    /** Only identities of this kind. Absent: both. */
    readonly kind?: IdentityEmailKind
  },
): Promise<IdentityEmailMatch[]> {
  const pattern = `%${input.term.replace(/[!%_]/g, (char) => `!${char}`)}%`
  const result = await withoutParameters('search', () =>
    db.execute(sql`
    SELECT kind, identity_hash
      FROM identity_emails
     WHERE site_id = ${input.siteId}
       AND email LIKE ${pattern} ESCAPE '!'
       AND (${input.kind ?? null}::text IS NULL OR kind = ${input.kind ?? null})
     ORDER BY last_seen_at DESC, identity_hash
     LIMIT ${input.limit + 1}
  `),
  )
  return rowsOf<{ kind: IdentityEmailKind; identity_hash: string }>(result).map((row) => ({
    kind: row.kind,
    identityHash: row.identity_hash,
  }))
}

/** How many people a site holds an address for. The settings page's number. */
export async function countSiteIdentityEmails(db: Executor, siteId: string): Promise<number> {
  const result = await db.execute(sql`
    SELECT count(*)::int AS stored FROM identity_emails WHERE site_id = ${siteId}
  `)
  return Number(rowsOf<{ stored: number }>(result)[0]?.stored ?? 0)
}

/**
 * Delete every address a site holds, filed or waiting. The owner's "delete
 * stored emails" and the site purge both end here. Returns the rows removed
 * from each table.
 */
export async function deleteSiteIdentityEmails(
  db: Executor,
  siteId: string,
): Promise<{ readonly stored: number; readonly waiting: number }> {
  const stored = await db.execute(sql`
    DELETE FROM identity_emails WHERE site_id = ${siteId} RETURNING 1 AS gone
  `)
  const waiting = await db.execute(sql`
    DELETE FROM revenue_customer_email_inbox WHERE site_id = ${siteId} RETURNING 1 AS gone
  `)
  return { stored: rowsOf(stored).length, waiting: rowsOf(waiting).length }
}

/** An address a payment provider sent with an order, a checkout or a charge. */
export interface RevenueCustomerEmailInput {
  readonly siteId: string
  readonly provider: 'polar' | 'stripe'
  /** The provider's opaque customer id. */
  readonly customerId: string
  /** The site's own id for the customer, raw, or ''. */
  readonly externalId: string
  /** Already normalized. */
  readonly email: string
  readonly observedAt: Date
}

/**
 * Queue a provider's address for the worker, for a site that has customer
 * emails on. `false` when the site has it off (nothing was kept).
 *
 * One row per customer. A later event replaces the address, and keeps an
 * `external_id` an earlier one carried when it carries none itself: a
 * checkout names the site's user, the order that follows may not.
 */
export async function queueRevenueCustomerEmail(
  db: Executor,
  input: RevenueCustomerEmailInput,
): Promise<boolean> {
  const result = await withoutParameters('queue', () =>
    db.execute(sql`
    INSERT INTO revenue_customer_email_inbox
      (site_id, provider, customer_id, external_id, email, observed_at)
    SELECT sites.id, ${input.provider}, ${input.customerId}, ${input.externalId},
           ${input.email}, ${input.observedAt.toISOString()}::timestamptz
      FROM sites
      JOIN site_ingest_settings settings
        ON settings.site_id = sites.id AND settings.customer_emails
     WHERE sites.id = ${input.siteId}
       AND sites.status NOT IN ('deleting', 'deleted')
       FOR SHARE OF sites
    ON CONFLICT (site_id, provider, customer_id) DO UPDATE
       SET email = EXCLUDED.email,
           external_id = CASE WHEN EXCLUDED.external_id = ''
                              THEN revenue_customer_email_inbox.external_id
                              ELSE EXCLUDED.external_id END,
           observed_at = EXCLUDED.observed_at
    RETURNING 1 AS queued
  `),
  )
  return rowsOf(result).length > 0
}

/** The providers an address is accepted from (`IDENTITY_EMAIL_SOURCES`). */
const isEmailProvider = (provider: string): provider is 'polar' | 'stripe' =>
  provider === 'polar' || provider === 'stripe'

/** The longest provider id kept, the column's own bound. */
const PROVIDER_ID_MAX_LENGTH = 255

/**
 * Queue the contacts an adapter lifted out of a webhook or a backfilled page
 * (`RevenueCustomerContact`). Returns how many were kept: none for a site
 * with customer emails off, and none for what is not an address.
 *
 * The one entry point the webhook and the sync both use, so that "what a
 * provider's address has to look like to be kept" is decided once.
 */
export async function queueRevenueCustomerContacts(
  db: Executor,
  input: {
    readonly siteId: string
    readonly provider: string
    readonly contacts: readonly RevenueCustomerContact[]
    readonly now: Date
  },
): Promise<number> {
  const provider = input.provider
  if (!isEmailProvider(provider)) return 0
  let queued = 0
  for (const contact of input.contacts) {
    const email = normalizeCustomerEmail(contact.email)
    const customerId = contact.customerId.trim()
    if (email === null || customerId === '' || customerId.length > PROVIDER_ID_MAX_LENGTH) continue
    const externalId = contact.externalId.trim()
    const kept = await queueRevenueCustomerEmail(db, {
      siteId: input.siteId,
      provider,
      customerId,
      // An id too long to be one of the site's is dropped, not truncated: a
      // truncated id would hash to somebody else or to nobody.
      externalId: externalId.length > PROVIDER_ID_MAX_LENGTH ? '' : externalId,
      email,
      observedAt: input.now,
    })
    if (kept) queued += 1
  }
  return queued
}

export interface QueuedRevenueCustomerEmail {
  readonly siteId: string
  readonly provider: 'polar' | 'stripe'
  readonly customerId: string
  readonly externalId: string
  readonly email: string
  readonly observedAt: Date
}

/**
 * Take a batch off the provider inbox, file what `resolve` makes of it and
 * delete the batch, in one transaction.
 *
 * `resolve` is the worker's: it holds the identity secret and turns a
 * provider customer id and a site user id into the two hashes. Rows are
 * locked `SKIP LOCKED`, so two workers take different batches, and a crash
 * anywhere rolls the whole batch back into the inbox.
 */
export async function drainRevenueCustomerEmailInbox(
  db: Database,
  input: {
    readonly limit: number
    readonly resolve: (row: QueuedRevenueCustomerEmail) => readonly IdentityEmailInput[]
  },
): Promise<{ readonly taken: number; readonly written: number }> {
  return withoutParameters('drain', () =>
    db.transaction(async (tx) => {
      const taken = await tx
        .select()
        .from(revenueCustomerEmailInbox)
        .orderBy(revenueCustomerEmailInbox.observedAt)
        .limit(input.limit)
        .for('update', { skipLocked: true })
      if (taken.length === 0) return { taken: 0, written: 0 }

      const written = await upsertIdentityEmails(
        tx,
        taken.flatMap((row) => input.resolve(row)),
      )

      for (const row of taken) {
        await tx
          .delete(revenueCustomerEmailInbox)
          .where(
            and(
              eq(revenueCustomerEmailInbox.siteId, row.siteId),
              eq(revenueCustomerEmailInbox.provider, row.provider),
              eq(revenueCustomerEmailInbox.customerId, row.customerId),
            ),
          )
      }
      return { taken: taken.length, written }
    }),
  )
}
