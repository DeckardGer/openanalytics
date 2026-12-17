import { and, eq, inArray, sql } from 'drizzle-orm'
import {
  identitySightingReplaces,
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
 * Four rules hold for everything in this module:
 *
 * - **The site's switch is checked by the statement that writes.** Every
 *   insert joins `site_ingest_settings.customer_emails`, so an address that
 *   was in flight when the owner turned the setting off, or that a caller
 *   forgot to gate, is not stored. A site being deleted stores none either:
 *   the insert takes a share lock on the site row, which `startSiteDeletion`
 *   holds exclusively while it marks the site `deleting`, so a write either
 *   commits before the deletion starts or sees it.
 * - **A delete is a fence, not only a `DELETE`.** When the owner deletes the
 *   site's addresses some are not in a table yet: an identify() address is
 *   waiting in the queue store, which the api cannot reach, and a batch a
 *   worker already took is about to be written. `deleteSiteIdentityEmails`
 *   stamps `site_ingest_settings.customer_emails_cleared_at` in the
 *   transaction that removes the rows, and every insert here locks that
 *   settings row `FOR SHARE` and refuses an address received at or before the
 *   stamp. The row lock is what closes the race: the delete takes it
 *   exclusively first, so a write either committed before the delete (and is
 *   deleted by it) or waits, re-reads the row and sees the stamp. The stamp
 *   is the database's clock. A provider's address is compared by the same
 *   clock (`received_at`); an identify() address by the collector's, so the
 *   two have to agree, which they do on one host and to within NTP across
 *   several.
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
  /**
   * When the address was received: the collector's acceptance of the
   * identify(), or the moment a provider's address reached the inbox. It is
   * what a delete's fence is compared with, and the row's first and last seen.
   */
  readonly seenAt: Date
  /**
   * When the source says this was the person's address, which for a
   * provider is the charge's or checkout's own time and can be years before
   * `seenAt` in a backfill. It orders two sightings from the same kind of
   * source. Absent: `seenAt`.
   */
  readonly observedAt?: Date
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
 * Which sighting may overwrite which is `identitySightingReplaces`, written
 * out in the `WHERE` of the conflict branch: identify() replaces a provider's
 * whatever the times, a provider never replaces identify()'s, and between two
 * of the same kind the newer observation wins. Both live sources replace
 * a DataFast fallback. An old charge read late
 * does not put an old address back. Returns the rows written, which is fewer
 * than the input whenever a site has the setting off, an address is unchanged
 * or older than what is held, identify() already named the person, or the
 * address was received before the owner's last delete.
 */
export async function upsertIdentityEmails(
  db: Executor,
  inputs: readonly IdentityEmailInput[],
): Promise<number> {
  // One row per key: `ON CONFLICT DO UPDATE` refuses to touch a row twice in
  // one statement. Within a batch the same rule decides.
  const byKey = new Map<string, IdentityEmailInput>()
  for (const input of inputs) {
    const key = `${input.siteId}\n${input.kind}\n${input.identityHash}`
    const held = byKey.get(key)
    if (
      held === undefined ||
      identitySightingReplaces(
        { source: input.source, observedAt: input.observedAt ?? input.seenAt },
        { source: held.source, observedAt: held.observedAt ?? held.seenAt },
      )
    ) {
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
      observed_at: (input.observedAt ?? input.seenAt).toISOString(),
    })),
  )

  // The last branch of the `WHERE` is the write that is not a change of
  // address: an unchanged identify() address is rewritten once an hour and no
  // more, and a provider's newer sighting of the same address always advances
  // `observed_at`, because that column is what holds an older charge off. A
  // provider speaks once per payment, so that write is rare by nature.
  const result = await withoutParameters('upsert', () =>
    db.execute(sql`
    INSERT INTO identity_emails
      (site_id, kind, identity_hash, email, source, observed_at, first_seen_at, last_seen_at)
    SELECT v.site_id, v.kind, v.identity_hash, v.email, v.source, v.observed_at,
           v.seen_at, v.seen_at
      FROM jsonb_to_recordset(${payload}::jsonb) AS v(
             site_id uuid, kind text, identity_hash text, email text, source text,
             seen_at timestamptz, observed_at timestamptz)
      JOIN sites ON sites.id = v.site_id AND sites.status NOT IN ('deleting', 'deleted')
      JOIN site_ingest_settings settings
        ON settings.site_id = v.site_id
       AND settings.customer_emails
       AND (settings.customer_emails_cleared_at IS NULL
            OR v.seen_at > settings.customer_emails_cleared_at)
       FOR SHARE OF sites, settings
    ON CONFLICT (site_id, kind, identity_hash) DO UPDATE
       SET email = EXCLUDED.email,
           source = EXCLUDED.source,
           observed_at = EXCLUDED.observed_at,
           last_seen_at = greatest(identity_emails.last_seen_at, EXCLUDED.last_seen_at)
     WHERE ((EXCLUDED.source = 'identify' AND identity_emails.source <> 'identify')
            OR (identity_emails.source = 'datafast' AND EXCLUDED.source <> 'datafast')
            OR ((EXCLUDED.source = 'datafast') = (identity_emails.source = 'datafast')
                AND (EXCLUDED.source = 'identify') = (identity_emails.source = 'identify')
                AND EXCLUDED.observed_at >= identity_emails.observed_at))
       AND (identity_emails.email <> EXCLUDED.email
            OR identity_emails.source <> EXCLUDED.source
            OR identity_emails.last_seen_at < EXCLUDED.last_seen_at - ${LAST_SEEN_RESOLUTION}
            OR (EXCLUDED.source <> 'identify'
                AND identity_emails.observed_at < EXCLUDED.observed_at))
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
 * The owner's "delete stored emails": every address the site holds, filed or
 * waiting, and a fence behind them so that none comes back. Returns the rows
 * removed from each table.
 *
 * One transaction, in an order that matters:
 *
 * 1. **Lock the site's settings row.** Every write of an address holds it
 *    `FOR SHARE`, so this waits for the ones in flight and makes the ones
 *    behind it wait.
 * 2. **Stamp `customer_emails_cleared_at`**, after the lock, so nothing that
 *    committed ahead of step 1 is newer than the stamp.
 * 3. **Delete the filed addresses**, which now include whatever the writes
 *    step 1 waited for put there.
 * 4. **Delete the waiting ones**, skipping a row another transaction holds.
 *    That holder is a worker's drain mid-batch: it is blocked on the lock
 *    from step 1 or about to be, its write will see the stamp and file
 *    nothing, and it removes the row itself. Waiting for it instead would be
 *    a deadlock, since it holds the row and wants the lock this holds.
 *
 * What it cannot reach is the queue store, where the collector leaves
 * identify() addresses for the worker; the api has no connection to it by
 * design. Those are taken by the worker's next pass and refused by the stamp
 * (`upsertIdentityEmails`), which is the same outcome one pass later.
 *
 * A site with no settings row has never had the setting on and holds
 * nothing, so there is nothing to stamp and the deletes find nothing.
 */
export async function deleteSiteIdentityEmails(
  db: Pick<Database, 'transaction'>,
  siteId: string,
): Promise<{ readonly stored: number; readonly waiting: number }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT 1 FROM site_ingest_settings WHERE site_id = ${siteId} FOR UPDATE
    `)
    await tx.execute(sql`
      UPDATE site_ingest_settings
         SET customer_emails_cleared_at = clock_timestamp()
       WHERE site_id = ${siteId}
    `)
    await tx.execute(sql`DELETE FROM history_emails WHERE site_id=${siteId}`)
    const stored = await tx.execute(sql`
      DELETE FROM identity_emails WHERE site_id = ${siteId} RETURNING 1 AS gone
    `)
    const waiting = await tx.execute(sql`
      DELETE FROM revenue_customer_email_inbox
       WHERE (site_id, provider, customer_id) IN (
               SELECT site_id, provider, customer_id
                 FROM revenue_customer_email_inbox
                WHERE site_id = ${siteId}
                  FOR UPDATE SKIP LOCKED)
      RETURNING 1 AS gone
    `)
    return { stored: rowsOf(stored).length, waiting: rowsOf(waiting).length }
  })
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
  /** The provider's own time for what the address came with. */
  readonly observedAt: Date
}

/**
 * Queue providers' addresses for the worker, in one statement, for sites that
 * have customer emails on. Returns how many rows were written: none for a
 * site with the setting off.
 *
 * One row per customer, and the newer observation keeps it whichever arrived
 * first: a backfill reads a customer's newest charge and then older ones, and
 * a webhook can be redelivered long after the event. The `external_id` is
 * the newer one's when it carries one and otherwise whatever is known: a
 * checkout names the site's user, the order that follows may not.
 *
 * `received_at` is the database's clock and is not moved by a later event.
 * A statement that started before the owner's delete and waited for it is
 * refused like any other write: `now()` is when it started.
 */
export async function queueRevenueCustomerEmails(
  db: Executor,
  inputs: readonly RevenueCustomerEmailInput[],
): Promise<number> {
  // One row per key, for the reason `upsertIdentityEmails` gives, merged the
  // way the conflict branch below merges.
  const byKey = new Map<string, RevenueCustomerEmailInput>()
  for (const input of inputs) {
    const key = `${input.siteId}\n${input.provider}\n${input.customerId}`
    const held = byKey.get(key)
    if (held === undefined) {
      byKey.set(key, input)
    } else if (input.observedAt.getTime() >= held.observedAt.getTime()) {
      byKey.set(key, { ...input, externalId: input.externalId || held.externalId })
    } else if (held.externalId === '' && input.externalId !== '') {
      byKey.set(key, { ...held, externalId: input.externalId })
    }
  }
  if (byKey.size === 0) return 0

  const payload = JSON.stringify(
    [...byKey.values()].map((input) => ({
      site_id: input.siteId,
      provider: input.provider,
      customer_id: input.customerId,
      external_id: input.externalId,
      email: input.email,
      observed_at: input.observedAt.toISOString(),
    })),
  )

  const result = await withoutParameters('queue', () =>
    db.execute(sql`
    INSERT INTO revenue_customer_email_inbox AS held
      (site_id, provider, customer_id, external_id, email, observed_at)
    SELECT v.site_id, v.provider, v.customer_id, v.external_id, v.email, v.observed_at
      FROM jsonb_to_recordset(${payload}::jsonb) AS v(
             site_id uuid, provider text, customer_id text, external_id text, email text,
             observed_at timestamptz)
      JOIN sites ON sites.id = v.site_id AND sites.status NOT IN ('deleting', 'deleted')
      JOIN site_ingest_settings settings
        ON settings.site_id = v.site_id
       AND settings.customer_emails
       AND (settings.customer_emails_cleared_at IS NULL
            OR now() > settings.customer_emails_cleared_at)
       FOR SHARE OF sites, settings
    ON CONFLICT (site_id, provider, customer_id) DO UPDATE
       SET email = CASE WHEN EXCLUDED.observed_at >= held.observed_at
                        THEN EXCLUDED.email ELSE held.email END,
           external_id = CASE
             WHEN EXCLUDED.external_id = '' THEN held.external_id
             WHEN held.external_id = '' OR EXCLUDED.observed_at >= held.observed_at
               THEN EXCLUDED.external_id
             ELSE held.external_id END,
           observed_at = greatest(held.observed_at, EXCLUDED.observed_at)
    RETURNING 1 AS queued
  `),
  )
  return rowsOf(result).length
}

/** One address: `queueRevenueCustomerEmails`. `false` when nothing was kept. */
export async function queueRevenueCustomerEmail(
  db: Executor,
  input: RevenueCustomerEmailInput,
): Promise<boolean> {
  return (await queueRevenueCustomerEmails(db, [input])) > 0
}

/** The providers an address is accepted from (`IDENTITY_EMAIL_SOURCES`). */
const isEmailProvider = (provider: string): provider is 'polar' | 'stripe' =>
  provider === 'polar' || provider === 'stripe'

/** The longest provider id kept, the column's own bound. */
const PROVIDER_ID_MAX_LENGTH = 255

/**
 * Queue the contacts an adapter lifted out of a webhook or a backfilled page
 * (`RevenueCustomerContact`), in one statement however many there are.
 * Returns how many customers were kept: none for a site with customer emails
 * off, and none for what is not an address.
 *
 * The one entry point the webhook and the sync both use, so that "what a
 * provider's address has to look like to be kept" is decided once. `now`
 * stands in for a contact whose provider gave it no time of its own.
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
  const inputs: RevenueCustomerEmailInput[] = []
  for (const contact of input.contacts) {
    const email = normalizeCustomerEmail(contact.email)
    const customerId = contact.customerId.trim()
    if (email === null || customerId === '' || customerId.length > PROVIDER_ID_MAX_LENGTH) continue
    const externalId = contact.externalId.trim()
    inputs.push({
      siteId: input.siteId,
      provider,
      customerId,
      // An id too long to be one of the site's is dropped, not truncated: a
      // truncated id would hash to somebody else or to nobody.
      externalId: externalId.length > PROVIDER_ID_MAX_LENGTH ? '' : externalId,
      email,
      observedAt: contact.observedAt ?? input.now,
    })
  }
  return queueRevenueCustomerEmails(db, inputs)
}

export interface QueuedRevenueCustomerEmail {
  readonly siteId: string
  readonly provider: 'polar' | 'stripe'
  readonly customerId: string
  readonly externalId: string
  readonly email: string
  /** The provider's own time for what the address came with. */
  readonly observedAt: Date
  /** When the inbox first received an address for this customer. */
  readonly receivedAt: Date
}

/**
 * Take a batch off the provider inbox, file what `resolve` makes of it and
 * delete the batch, in one transaction and three statements.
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
        .orderBy(revenueCustomerEmailInbox.receivedAt)
        .limit(input.limit)
        .for('update', { skipLocked: true })
      if (taken.length === 0) return { taken: 0, written: 0 }

      const written = await upsertIdentityEmails(
        tx,
        taken.flatMap((row) => input.resolve(row)),
      )

      // The rows are locked by this transaction, so the keys name exactly
      // what was taken and nothing that arrived since.
      const keys = JSON.stringify(
        taken.map((row) => ({
          site_id: row.siteId,
          provider: row.provider,
          customer_id: row.customerId,
        })),
      )
      await tx.execute(sql`
        DELETE FROM revenue_customer_email_inbox AS held
         USING jsonb_to_recordset(${keys}::jsonb) AS taken(
                 site_id uuid, provider text, customer_id text)
         WHERE held.site_id = taken.site_id
           AND held.provider = taken.provider
           AND held.customer_id = taken.customer_id
      `)
      return { taken: taken.length, written }
    }),
  )
}

/** A private, run-scoped candidate. Use the last historical activity as the
 * observation so rebuilding a ZIP cannot bypass Delete stored emails. */
export interface HistoryEmail {
  identityHash: string
  email: string
  seenAt: Date
}

export async function stageHistoryEmails(
  db: Executor,
  siteId: string,
  runId: string,
  inputs: readonly HistoryEmail[],
) {
  const payload = JSON.stringify(
    inputs.flatMap(({ identityHash, email, seenAt }) => {
      const normalized = normalizeCustomerEmail(email)
      return normalized ? [{ hash: identityHash, email: normalized, at: seenAt.toISOString() }] : []
    }),
  )
  const result = await withoutParameters('stage history', () =>
    db.execute(sql`
    INSERT INTO history_emails (site_id,import_run_id,identity_hash,email,observed_at)
    SELECT DISTINCT ON (v.hash) r.site,r.id,v.hash,v.email,v.at
      FROM jsonb_to_recordset(${payload}::jsonb) v(hash text,email text,at timestamptz)
      CROSS JOIN (
        SELECT sites.id AS site,settings.customer_emails_cleared_at,run.id
        FROM sites
        JOIN site_ingest_settings settings ON settings.site_id=sites.id
        JOIN import_runs run ON run.site_id=sites.id
        WHERE sites.id=${siteId} AND sites.status NOT IN ('deleting','deleted')
          AND run.id=${runId} AND run.provider='datafast'
          AND run.state IN ('processing','ready_for_review')
          AND settings.customer_emails
        FOR SHARE OF sites,settings,run
      ) r
      WHERE (r.customer_emails_cleared_at IS NULL OR v.at>r.customer_emails_cleared_at)
        AND NOT EXISTS (SELECT 1 FROM identity_emails i WHERE i.site_id=r.site
          AND i.kind='user' AND i.identity_hash=v.hash AND i.source<>'datafast')
      ORDER BY v.hash,v.at DESC,v.email
    ON CONFLICT (site_id,import_run_id,identity_hash) DO UPDATE
    SET email=EXCLUDED.email,observed_at=EXCLUDED.observed_at
    WHERE EXCLUDED.observed_at > history_emails.observed_at
    RETURNING 1
  `),
  )
  return rowsOf(result).length
}

export async function countHistoryEmails(db: Executor, siteId: string, runId: string) {
  const result = await db.execute(sql`
    SELECT count(*)::int AS n FROM history_emails h
    JOIN site_ingest_settings s USING(site_id)
    WHERE h.site_id=${siteId} AND h.import_run_id=${runId} AND s.customer_emails
      AND NOT EXISTS (SELECT 1 FROM identity_emails i WHERE i.site_id=h.site_id
        AND i.kind='user' AND i.identity_hash=h.identity_hash AND i.source<>'datafast')
  `)
  return rowsOf<{ n: number }>(result)[0]!.n
}

/** Called only while holding the publication lock on the site. A conflict
 * here is always a live source and belongs to it regardless of timestamp. */
export async function swapHistoryEmails(db: Executor, siteId: string, runId: string | null) {
  await withoutParameters('publish history', async () => {
    await db.execute(sql`SELECT 1 FROM site_ingest_settings WHERE site_id=${siteId} FOR SHARE`)
    await db.execute(sql`DELETE FROM identity_emails WHERE site_id=${siteId} AND source='datafast'`)
    if (!runId) return
    await db.execute(sql`
      INSERT INTO identity_emails(site_id,kind,identity_hash,email,source,observed_at,first_seen_at,last_seen_at)
      SELECT h.site_id,'user',h.identity_hash,h.email,'datafast',h.observed_at,h.observed_at,h.observed_at
      FROM history_emails h JOIN site_ingest_settings s USING(site_id)
      WHERE h.site_id=${siteId} AND h.import_run_id=${runId}
        AND s.customer_emails AND (s.customer_emails_cleared_at IS NULL OR h.observed_at>s.customer_emails_cleared_at)
      ON CONFLICT DO NOTHING
    `)
  })
}
