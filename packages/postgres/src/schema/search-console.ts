import { sql } from 'drizzle-orm'
import { boolean, check, date, index, pgTable, text, timestamp } from 'drizzle-orm/pg-core'
import { idColumn, instant } from './_shared.ts'
import { sites } from './sites.ts'
import { users } from './auth.ts'

/**
 * Google Search Console (mirror of migration 0053).
 *
 * One row per site that connected a Google account: the property it reads,
 * the refresh token's ciphertext and the sync state. The Search Analytics rows
 * themselves are in ClickHouse (`search_console_rows`, migration 0032).
 */

export type SearchConsoleStatusColumn = 'needs_property' | 'active' | 'needs_reconnect'
export type SearchConsoleErrorColumn =
  | 'unauthorized'
  | 'forbidden'
  | 'scope_missing'
  | 'misconfigured'
  | 'credential_undecryptable'
  | 'rate_limited'
  | 'unavailable'
  | 'invalid_response'
export type SearchConsolePermissionColumn = 'siteOwner' | 'siteFullUser' | 'siteRestrictedUser'

export const searchConsoleConnections = pgTable(
  'search_console_connections',
  {
    siteId: idColumn('site_id')
      .primaryKey()
      .references(() => sites.id, { onDelete: 'cascade' }),
    property: text('property'),
    permissionLevel: text('permission_level').$type<SearchConsolePermissionColumn>(),
    encryptedRefreshToken: text('encrypted_refresh_token').notNull(),
    keyVersion: text('key_version').notNull(),
    authorizedByUserId: idColumn('authorized_by_user_id')
      .notNull()
      .references(() => users.id),
    status: text('status').$type<SearchConsoleStatusColumn>().notNull().default('needs_property'),
    connectedAt: timestamp('connected_at', { withTimezone: true }).notNull().defaultNow(),
    nextSyncAt: timestamp('next_sync_at', { withTimezone: true }).notNull().defaultNow(),
    lastAttemptedAt: instant('last_attempted_at'),
    lastSyncedAt: instant('last_synced_at'),
    syncedThrough: date('synced_through'),
    backfillCursor: date('backfill_cursor'),
    backfillComplete: boolean('backfill_complete').notNull().default(false),
    lastError: text('last_error').$type<SearchConsoleErrorColumn>(),
  },
  (t) => [
    index('search_console_connections_due_idx')
      .on(t.nextSyncAt, t.siteId)
      .where(sql`status = 'active'`),
    index('search_console_connections_key_version_idx').on(t.keyVersion),
    index('search_console_connections_authorizer_idx').on(t.authorizedByUserId),
    check(
      'search_console_connections_property_check',
      sql`${t.property} IS NULL OR (char_length(${t.property}) <= 2048 AND (${t.property} ~ '^sc-domain:[a-z0-9.-]+$' OR ${t.property} ~ '^https?://[^?#]+/$'))`,
    ),
    check(
      'search_console_connections_permission_check',
      sql`${t.permissionLevel} IS NULL OR ${t.permissionLevel} IN ('siteOwner', 'siteFullUser', 'siteRestrictedUser')`,
    ),
    check(
      'search_console_connections_status_check',
      sql`${t.status} IN ('needs_property', 'active', 'needs_reconnect')`,
    ),
    check(
      'search_console_connections_active_property_check',
      sql`${t.status} <> 'active' OR ${t.property} IS NOT NULL`,
    ),
    check(
      'search_console_connections_range_check',
      sql`(${t.syncedThrough} IS NULL) = (${t.backfillCursor} IS NULL) AND (${t.syncedThrough} IS NULL OR ${t.backfillCursor} <= ${t.syncedThrough})`,
    ),
    check(
      'search_console_connections_last_error_check',
      sql`${t.lastError} IS NULL OR ${t.lastError} IN ('unauthorized', 'forbidden', 'scope_missing', 'misconfigured', 'credential_undecryptable', 'rate_limited', 'unavailable', 'invalid_response')`,
    ),
  ],
)
