import { and, asc, eq, lte, or, sql } from 'drizzle-orm'
import {
  searchConsoleErrorStopsSync,
  type SearchConsoleError,
  type SearchConsolePermissionLevel,
  type SearchConsoleStatus,
} from '@openanalytics/domain'
import type { Database, Executor } from '../client.ts'
import { writeAudit } from './audit.ts'
import { searchConsoleConnections } from '../schema/search-console.ts'
import { siteMembers, sites, type SiteStatus } from '../schema/sites.ts'

/**
 * Google Search Console (migration 0053): a site's connection to one Google
 * account and one property, and the worker's sync state.
 *
 * Every read and write takes `siteId` and puts it in the `WHERE`, so a caller
 * authorized on one site cannot reach another's connection.
 *
 * The refresh token's ciphertext is read here (the worker and the API decrypt
 * it) and never leaves this module's callers in a response: the API renders
 * the connection through a function that names every field it returns, and
 * the ciphertext is not one of them. Audit metadata carries neither the token
 * nor the property.
 *
 * **The connection is one person's Google account.** `authorizedByUserId` is
 * the owner who went through Google's consent screen, and the token reads
 * every property that account can read. So a save is refused unless its actor
 * is an owner of the site, only the authorizer changes the property, and the
 * row is deleted by a trigger on `site_members` in the transaction that ends
 * their ownership (migration 0053): removal, demotion, a successor's cutover,
 * an account deletion.
 */

export interface SearchConsoleConnectionRecord {
  readonly siteId: string
  readonly property: string | null
  readonly permissionLevel: SearchConsolePermissionLevel | null
  readonly encryptedRefreshToken: string
  readonly keyVersion: string
  readonly status: SearchConsoleStatus
  /** The owner whose Google account the token is. */
  readonly authorizedByUserId: string
  readonly connectedAt: Date
  readonly nextSyncAt: Date
  readonly lastAttemptedAt: Date | null
  readonly lastSyncedAt: Date | null
  /** `YYYY-MM-DD`, Pacific: the newest day stored. */
  readonly syncedThrough: string | null
  /** `YYYY-MM-DD`, Pacific: the oldest day stored. */
  readonly backfillCursor: string | null
  readonly backfillComplete: boolean
  readonly lastError: SearchConsoleError | null
}

export async function readSearchConsoleConnection(
  db: Executor,
  siteId: string,
): Promise<SearchConsoleConnectionRecord | null> {
  const [row] = await db
    .select()
    .from(searchConsoleConnections)
    .where(eq(searchConsoleConnections.siteId, siteId))
    .limit(1)
  return (row as SearchConsoleConnectionRecord | undefined) ?? null
}

export interface SaveSearchConsoleAuthorizationInput {
  readonly siteId: string
  readonly encryptedRefreshToken: string
  readonly keyVersion: string
  /**
   * The property to keep, when the site had one and the new grant can still
   * read it (the API checks with the grant's own access token). Null puts the
   * connection in `needs_property`.
   */
  readonly keepProperty: {
    readonly property: string
    readonly permissionLevel: SearchConsolePermissionLevel
  } | null
  readonly actorUserId: string
  readonly now?: Date
}

export type SaveSearchConsoleAuthorizationResult =
  | { readonly ok: true; readonly connection: SearchConsoleConnectionRecord }
  | { readonly ok: false; readonly conflict: 'site_unavailable' | 'not_owner' }

/**
 * Store a new refresh token from the OAuth callback: a first connect, or a
 * reconnect after Google refused the old one.
 *
 * One transaction that starts by reading the site row `FOR SHARE`, the row
 * `startSiteDeletion` locks `FOR UPDATE` before it drops the token: either
 * this commits first and the deletion drops what it wrote, or the deletion
 * commits first and this reads `deleting` and stores nothing.
 *
 * The actor becomes the connection's authorizer, and must be an owner of the
 * site as of this transaction: their membership row is read `FOR SHARE`, so a
 * removal, a demotion or an account deletion racing this either waits and then
 * drops what this wrote (the `site_members` trigger), or commits first and
 * this stores nothing. Without the lock the two could pass each other and
 * leave a token whose owner is gone.
 *
 * A reconnect that keeps the same property keeps the stored run of days, so
 * only what is missing is read again; anything else starts over. The rows in
 * ClickHouse are keyed by property, so a changed property can never show the
 * old one's numbers.
 */
export async function saveSearchConsoleAuthorization(
  db: Database,
  input: SaveSearchConsoleAuthorizationInput,
): Promise<SaveSearchConsoleAuthorizationResult> {
  const now = input.now ?? new Date()
  return await db.transaction(async (tx): Promise<SaveSearchConsoleAuthorizationResult> => {
    const locked = await tx.execute(sql`
      SELECT status FROM ${sites} WHERE id = ${input.siteId}::uuid FOR SHARE
    `)
    const siteStatus = (locked as unknown as { rows: { status: SiteStatus }[] }).rows[0]?.status
    if (siteStatus === undefined || siteStatus === 'deleting' || siteStatus === 'deleted') {
      return { ok: false, conflict: 'site_unavailable' }
    }
    const [owner] = await tx
      .select({ id: siteMembers.id })
      .from(siteMembers)
      .where(
        and(
          eq(siteMembers.siteId, input.siteId),
          eq(siteMembers.userId, input.actorUserId),
          eq(siteMembers.role, 'owner'),
        ),
      )
      .for('share')
      .limit(1)
    if (owner === undefined) return { ok: false, conflict: 'not_owner' }
    const [existing] = await tx
      .select()
      .from(searchConsoleConnections)
      .where(eq(searchConsoleConnections.siteId, input.siteId))
      .for('update')
      .limit(1)
    const keep =
      input.keepProperty !== null &&
      existing !== undefined &&
      existing.property === input.keepProperty.property
    const values = {
      siteId: input.siteId,
      property: input.keepProperty?.property ?? null,
      permissionLevel: input.keepProperty?.permissionLevel ?? null,
      encryptedRefreshToken: input.encryptedRefreshToken,
      keyVersion: input.keyVersion,
      authorizedByUserId: input.actorUserId,
      status: (input.keepProperty === null ? 'needs_property' : 'active') as SearchConsoleStatus,
      connectedAt: now,
      nextSyncAt: now,
      lastAttemptedAt: null,
      lastSyncedAt: keep ? existing.lastSyncedAt : null,
      syncedThrough: keep ? existing.syncedThrough : null,
      backfillCursor: keep ? existing.backfillCursor : null,
      backfillComplete: keep ? existing.backfillComplete : false,
      lastError: null,
    }
    const [row] = await tx
      .insert(searchConsoleConnections)
      .values(values)
      .onConflictDoUpdate({ target: searchConsoleConnections.siteId, set: values })
      .returning()
    await writeAudit(tx, {
      action:
        existing === undefined
          ? 'site.search_console.connected'
          : 'site.search_console.reconnected',
      actorUserId: input.actorUserId,
      siteId: input.siteId,
      targetType: 'search_console_connection',
      metadata: { kept_property: keep },
    })
    return { ok: true, connection: row as SearchConsoleConnectionRecord }
  })
}

/**
 * The authorizing owner's pick of a property. A different property than the
 * stored one starts the history over; the same one keeps it. Either way the
 * connection is active, its error cleared and due now.
 *
 * Null when the site has no connection, or when the connection is somebody
 * else's Google account: `actorUserId` must be the user who authorized it.
 * Checked here under the row lock as well as in the route, so a reconnect by
 * another owner between the route's read and this write cannot be overwritten
 * with a property from the previous account's list.
 */
export async function selectSearchConsoleProperty(
  db: Database,
  input: {
    readonly siteId: string
    readonly property: string
    readonly permissionLevel: SearchConsolePermissionLevel
    readonly actorUserId: string
    readonly now?: Date
  },
): Promise<SearchConsoleConnectionRecord | null> {
  const now = input.now ?? new Date()
  return await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(searchConsoleConnections)
      .where(eq(searchConsoleConnections.siteId, input.siteId))
      .for('update')
      .limit(1)
    if (existing === undefined || existing.authorizedByUserId !== input.actorUserId) return null
    const same = existing.property === input.property
    const [row] = await tx
      .update(searchConsoleConnections)
      .set({
        property: input.property,
        permissionLevel: input.permissionLevel,
        status: 'active',
        nextSyncAt: now,
        lastError: null,
        ...(same
          ? {}
          : {
              lastSyncedAt: null,
              syncedThrough: null,
              backfillCursor: null,
              backfillComplete: false,
            }),
      })
      .where(eq(searchConsoleConnections.siteId, input.siteId))
      .returning()
    await writeAudit(tx, {
      action: 'site.search_console.property_selected',
      actorUserId: input.actorUserId,
      siteId: input.siteId,
      targetType: 'search_console_connection',
      metadata: { property_changed: !same },
    })
    return row as SearchConsoleConnectionRecord
  })
}

/**
 * Disconnect: the row goes, and the token's ciphertext with it. Returns the
 * ciphertext that was deleted so the API can ask Google to revoke the grant
 * after the commit; the rows already read stay in ClickHouse, hidden (every
 * read is keyed by the connection's property), until the site is deleted or
 * the same property is connected again.
 */
export async function deleteSearchConsoleConnection(
  db: Database,
  input: { readonly siteId: string; readonly actorUserId: string },
): Promise<
  { readonly deleted: false } | { readonly deleted: true; readonly encryptedRefreshToken: string }
> {
  return await db.transaction(async (tx) => {
    const removed = await tx
      .delete(searchConsoleConnections)
      .where(eq(searchConsoleConnections.siteId, input.siteId))
      .returning({ encryptedRefreshToken: searchConsoleConnections.encryptedRefreshToken })
    const [row] = removed
    if (row === undefined) return { deleted: false as const }
    await writeAudit(tx, {
      action: 'site.search_console.disconnected',
      actorUserId: input.actorUserId,
      siteId: input.siteId,
      targetType: 'search_console_connection',
      metadata: {},
    })
    return { deleted: true as const, encryptedRefreshToken: row.encryptedRefreshToken }
  })
}

/**
 * Drop a site's connection, and with it the refresh token, when the site's
 * deletion starts: a site being erased must not hold a usable grant to
 * somebody's Search Console for the hours until the purge.
 */
export async function eraseSiteSearchConsoleConnection(
  tx: Executor,
  input: { readonly siteId: string },
): Promise<number> {
  const removed = await tx
    .delete(searchConsoleConnections)
    .where(eq(searchConsoleConnections.siteId, input.siteId))
    .returning({ siteId: searchConsoleConnections.siteId })
  return removed.length
}

/**
 * Connections the worker should sync now: active, due, on an active site;
 * soonest first. `needs_property` and `needs_reconnect` are never listed.
 *
 * `includeUndecryptable` also lists, due or not, every connection whose last
 * sync could not decrypt its token; the worker passes it on its first tick
 * after a start, the only moment its keyring can have changed. The same goes
 * for `misconfigured`: the client secret is read at start too.
 */
export async function listDueSearchConsoleConnections(
  db: Database,
  input: {
    readonly now: Date
    readonly limit: number
    readonly includeUndecryptable?: boolean
  },
): Promise<SearchConsoleConnectionRecord[]> {
  const due = lte(searchConsoleConnections.nextSyncAt, input.now)
  const rows = await db
    .select({ connection: searchConsoleConnections })
    .from(searchConsoleConnections)
    .innerJoin(sites, eq(sites.id, searchConsoleConnections.siteId))
    .where(
      and(
        eq(searchConsoleConnections.status, 'active'),
        eq(sites.status, 'active'),
        input.includeUndecryptable === true
          ? or(
              due,
              eq(searchConsoleConnections.lastError, 'credential_undecryptable'),
              eq(searchConsoleConnections.lastError, 'misconfigured'),
            )
          : due,
      ),
    )
    .orderBy(asc(searchConsoleConnections.nextSyncAt), asc(searchConsoleConnections.siteId))
    .limit(input.limit)
  return rows.map((row) => row.connection as SearchConsoleConnectionRecord)
}

/** Which connection a sync read: a reconnect or a new property in between moves one of these. */
export interface SearchConsoleSyncIdentity {
  readonly siteId: string
  readonly connectedAt: Date
  readonly property: string
}

function sameConnection(input: SearchConsoleSyncIdentity) {
  return and(
    eq(searchConsoleConnections.siteId, input.siteId),
    eq(searchConsoleConnections.connectedAt, input.connectedAt),
    eq(searchConsoleConnections.property, input.property),
  )
}

/**
 * Whether the connection a sync started from may still be written for: the
 * same connection (not removed, reconnected or pointed at another property),
 * still `active`, on a site that is still `active`.
 *
 * The worker asks this while holding the site's lease, immediately before each
 * insert into ClickHouse. A site deletion's first transaction marks the site
 * `deleting` and deletes the connection, so from that commit on this is false
 * and the sync writes nothing more.
 */
export async function isSearchConsoleConnectionLive(
  db: Executor,
  input: SearchConsoleSyncIdentity,
): Promise<boolean> {
  const rows = await db
    .select({ siteId: searchConsoleConnections.siteId })
    .from(searchConsoleConnections)
    .innerJoin(sites, eq(sites.id, searchConsoleConnections.siteId))
    .where(
      and(
        sameConnection(input),
        eq(searchConsoleConnections.status, 'active'),
        eq(sites.status, 'active'),
      ),
    )
    .limit(1)
  return rows.length > 0
}

/**
 * Move the stored run after the worker wrote a day's rows: the run grows by
 * exactly the days that were read in full. False when the connection is no
 * longer the one the sync read; the worker then stops.
 */
export async function advanceSearchConsoleRange(
  db: Database,
  input: SearchConsoleSyncIdentity & {
    readonly syncedThrough: string
    readonly backfillCursor: string
    readonly backfillComplete: boolean
  },
): Promise<boolean> {
  const updated = await db
    .update(searchConsoleConnections)
    .set({
      syncedThrough: input.syncedThrough,
      backfillCursor: input.backfillCursor,
      backfillComplete: input.backfillComplete,
    })
    .where(sameConnection(input))
    .returning({ siteId: searchConsoleConnections.siteId })
  return updated.length > 0
}

/**
 * Record a sync's outcome. `unauthorized`, `forbidden` and `scope_missing` flip the connection
 * to `needs_reconnect`, which stops polling until the owner connects again.
 * Returns false when the connection changed (or went) since it was read.
 */
export async function recordSearchConsoleSync(
  db: Database,
  input: SearchConsoleSyncIdentity & {
    readonly at: Date
    readonly error: SearchConsoleError | null
    readonly nextSyncAt: Date
  },
): Promise<boolean> {
  const stops = input.error !== null && searchConsoleErrorStopsSync(input.error)
  const updated = await db
    .update(searchConsoleConnections)
    .set({
      lastAttemptedAt: input.at,
      lastError: input.error,
      nextSyncAt: input.nextSyncAt,
      ...(input.error === null ? { lastSyncedAt: input.at } : {}),
      ...(stops ? { status: 'needs_reconnect' as const } : {}),
    })
    .where(sameConnection(input))
    .returning({ siteId: searchConsoleConnections.siteId })
  return updated.length > 0
}
