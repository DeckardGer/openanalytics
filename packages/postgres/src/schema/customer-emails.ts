import { sql } from 'drizzle-orm'
import { check, index, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core'
import { idColumn } from './_shared.ts'
import { importRuns } from './imports.ts'
import { sites } from './sites.ts'

/**
 * Customer emails (mirror of migration 0064).
 *
 * The one place an address of somebody a site measures is kept, and only for
 * a site with `site_ingest_settings.customer_emails` on. `identityHash` is a
 * hash the analytics store already holds: the identify() hash for `user`, the
 * payment customer's hash for `customer`. The rules are in
 * `packages/domain/src/customer-email.ts`.
 */
export const identityEmails = pgTable(
  'identity_emails',
  {
    siteId: idColumn('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['user', 'customer'] }).notNull(),
    identityHash: text('identity_hash').notNull(),
    email: text('email').notNull(),
    source: text('source', { enum: ['identify', 'polar', 'stripe', 'datafast'] }).notNull(),
    // When the source says this was the person's address; orders two
    // sightings from the same kind of source.
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull().defaultNow(),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.siteId, t.kind, t.identityHash] }),
    check('identity_emails_kind_check', sql`${t.kind} IN ('user', 'customer')`),
    check('identity_emails_identity_hash_check', sql`${t.identityHash} ~ '^[0-9a-f]{64}$'`),
    check(
      'identity_emails_source_check',
      sql`${t.source} IN ('identify', 'polar', 'stripe', 'datafast')`,
    ),
    check('identity_emails_email_length_check', sql`char_length(${t.email}) BETWEEN 3 AND 254`),
    check(
      'identity_emails_email_normalized_check',
      sql`${t.email} = lower(btrim(${t.email})) AND ${t.email} !~ '\\s' AND ${t.email} LIKE '%_@_%'`,
    ),
  ],
)

/**
 * Addresses a payment provider sent, waiting for the worker to hash them into
 * `identity_emails` (mirror of migration 0064). A row lives for seconds.
 */
export const revenueCustomerEmailInbox = pgTable(
  'revenue_customer_email_inbox',
  {
    siteId: idColumn('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    provider: text('provider', { enum: ['polar', 'stripe'] }).notNull(),
    customerId: text('customer_id').notNull(),
    externalId: text('external_id').notNull().default(''),
    email: text('email').notNull(),
    // The provider's own time for what the address came with.
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull().defaultNow(),
    // When this database first received it: the drain's order and what the
    // delete's fence is compared with.
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.siteId, t.provider, t.customerId] }),
    index('revenue_customer_email_inbox_received_idx').on(t.receivedAt),
    check('revenue_customer_email_inbox_provider_check', sql`${t.provider} IN ('polar', 'stripe')`),
    check(
      'revenue_customer_email_inbox_customer_id_check',
      sql`char_length(${t.customerId}) BETWEEN 1 AND 255`,
    ),
    check(
      'revenue_customer_email_inbox_external_id_check',
      sql`char_length(${t.externalId}) <= 255`,
    ),
    check(
      'revenue_customer_email_inbox_email_length_check',
      sql`char_length(${t.email}) BETWEEN 3 AND 254`,
    ),
  ],
)

export const historyEmails = pgTable(
  'history_emails',
  {
    siteId: idColumn('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    importRunId: idColumn('import_run_id')
      .notNull()
      .references(() => importRuns.id, { onDelete: 'cascade' }),
    identityHash: text('identity_hash').notNull(),
    email: text('email').notNull(),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.siteId, t.importRunId, t.identityHash] }),
    check('history_emails_identity_hash_check', sql`${t.identityHash} ~ '^[0-9a-f]{64}$'`),
    check('history_emails_email_check', sql`char_length(${t.email}) BETWEEN 3 AND 254`),
  ],
)
