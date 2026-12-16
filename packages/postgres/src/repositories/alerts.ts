import { and, asc, desc, eq, inArray, lt, sql } from 'drizzle-orm'
import type { Database, Executor } from '../client.ts'
import { newId } from '../ids.ts'
import {
  alertChannels,
  alertDeliveries,
  alertEmailRecipients,
  alertEvents,
  alertRules,
  alertTelegramLinks,
  type AlertChannelKindColumn,
  type AlertDeliveryStatusColumn,
  type AlertRuleKindColumn,
} from '../schema/alerts.ts'
import { users } from '../schema/auth.ts'
import { siteMembers, sites, type SiteRole, type SiteStatus } from '../schema/sites.ts'
import { writeAudit } from './audit.ts'

/**
 * Alerts (migration 0056): rules, channels, the email opt-in, pending Telegram
 * links, the history and its deliveries.
 *
 * Every API-facing read and write takes `siteId` and puts it in the `WHERE`,
 * so a caller authorized on one site cannot reach another's channels. A
 * channel's ciphertext is read here (the worker decrypts it) and never leaves
 * this module's callers in a response: the API renders a channel through a
 * function that names every field it returns.
 */

const rowsOf = <T>(result: unknown): T[] => (result as { rows: T[] }).rows

// --- Rules -------------------------------------------------------------------

export interface AlertRuleRecord {
  readonly siteId: string
  readonly kind: AlertRuleKindColumn
  readonly enabled: boolean
  readonly settings: Record<string, unknown>
  readonly channelIds: readonly string[] | null
  readonly state: Record<string, unknown>
  readonly armedAt: Date
  readonly evaluatedAt: Date | null
  readonly updatedAt: Date
}

export async function listAlertRules(db: Executor, siteId: string): Promise<AlertRuleRecord[]> {
  const rows = await db.select().from(alertRules).where(eq(alertRules.siteId, siteId))
  return rows.map((row) => ({ ...row, channelIds: row.channelIds ?? null }))
}

/**
 * Writes the rows a site is missing, with the defaults the caller computed, and
 * returns every rule. `ON CONFLICT DO NOTHING`, so a row somebody changed is
 * never overwritten by a default.
 */
export async function ensureAlertRules(
  db: Executor,
  siteId: string,
  defaults: readonly {
    readonly kind: AlertRuleKindColumn
    readonly enabled: boolean
    readonly settings: Record<string, unknown>
  }[],
): Promise<AlertRuleRecord[]> {
  if (defaults.length > 0) {
    await db
      .insert(alertRules)
      .values(defaults.map((rule) => ({ siteId, ...rule })))
      .onConflictDoNothing()
  }
  return await listAlertRules(db, siteId)
}

export interface SaveAlertRuleInput {
  readonly siteId: string
  readonly kind: AlertRuleKindColumn
  readonly enabled: boolean
  readonly settings: Record<string, unknown>
  readonly channelIds: readonly string[] | null
  readonly actorUserId: string
  readonly now?: Date
}

/**
 * An owner or admin's change to one rule. Switching a rule on re-arms it, so
 * whatever happened while it was off is not announced now.
 */
export async function saveAlertRule(
  db: Database,
  input: SaveAlertRuleInput,
): Promise<AlertRuleRecord> {
  const now = input.now ?? new Date()
  return await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ enabled: alertRules.enabled })
      .from(alertRules)
      .where(and(eq(alertRules.siteId, input.siteId), eq(alertRules.kind, input.kind)))
      .for('update')
    const rearm = input.enabled && existing?.enabled !== true
    const [row] = await tx
      .insert(alertRules)
      .values({
        siteId: input.siteId,
        kind: input.kind,
        enabled: input.enabled,
        settings: input.settings,
        channelIds: input.channelIds === null ? null : [...input.channelIds],
        armedAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [alertRules.siteId, alertRules.kind],
        set: {
          enabled: input.enabled,
          settings: input.settings,
          channelIds: input.channelIds === null ? null : [...input.channelIds],
          updatedAt: now,
          ...(rearm ? { armedAt: now } : {}),
        },
      })
      .returning()
    await writeAudit(tx, {
      action: 'site.alerts.rule_saved',
      actorUserId: input.actorUserId,
      siteId: input.siteId,
      targetType: 'alert_rule',
      metadata: { kind: input.kind, enabled: input.enabled },
    })
    const saved = row as typeof alertRules.$inferSelect
    return { ...saved, channelIds: saved.channelIds ?? null }
  })
}

export async function saveAlertRuleState(
  db: Executor,
  input: {
    readonly siteId: string
    readonly kind: AlertRuleKindColumn
    readonly state: Record<string, unknown>
    readonly evaluatedAt: Date
  },
): Promise<void> {
  await db
    .update(alertRules)
    .set({ state: input.state, evaluatedAt: input.evaluatedAt })
    .where(and(eq(alertRules.siteId, input.siteId), eq(alertRules.kind, input.kind)))
}

// --- Channels ----------------------------------------------------------------

export interface AlertChannelRecord {
  readonly id: string
  readonly siteId: string
  readonly kind: AlertChannelKindColumn
  readonly label: string
  readonly enabled: boolean
  readonly includeRevenue: boolean
  readonly encryptedSecret: string | null
  readonly keyVersion: string | null
  readonly detail: Record<string, unknown>
  readonly lastDeliveredAt: Date | null
  readonly lastError: string | null
  readonly createdAt: Date
  readonly updatedAt: Date
}

export async function listAlertChannels(
  db: Executor,
  siteId: string,
): Promise<AlertChannelRecord[]> {
  return await db
    .select()
    .from(alertChannels)
    .where(eq(alertChannels.siteId, siteId))
    .orderBy(asc(alertChannels.createdAt), asc(alertChannels.id))
}

export async function readAlertChannel(
  db: Executor,
  siteId: string,
  channelId: string,
): Promise<AlertChannelRecord | null> {
  const [row] = await db
    .select()
    .from(alertChannels)
    .where(and(eq(alertChannels.siteId, siteId), eq(alertChannels.id, channelId)))
    .limit(1)
  return row ?? null
}

/** Locks the site row `FOR SHARE`, the row `startSiteDeletion` locks `FOR
 * UPDATE` before it drops the channels, so a site on its way out never gains
 * one. */
async function siteAcceptsChannels(tx: Executor, siteId: string): Promise<boolean> {
  const locked = await tx.execute(sql`
    SELECT status FROM ${sites} WHERE id = ${siteId}::uuid FOR SHARE
  `)
  const status = rowsOf<{ status: SiteStatus }>(locked)[0]?.status
  return status !== undefined && status !== 'deleting' && status !== 'deleted'
}

export interface CreateAlertChannelInput {
  readonly siteId: string
  readonly kind: AlertChannelKindColumn
  readonly label: string
  readonly includeRevenue: boolean
  /** Called with the new channel's id, so the ciphertext can be AAD-bound to it. */
  readonly encrypt?: (channelId: string) => { readonly stored: string; readonly keyVersion: string }
  readonly detail?: Record<string, unknown>
  readonly actorUserId: string | null
}

export type CreateAlertChannelResult =
  | { readonly ok: true; readonly channel: AlertChannelRecord }
  | { readonly ok: false; readonly conflict: 'site_unavailable' | 'email_exists' }

export async function createAlertChannel(
  db: Database,
  input: CreateAlertChannelInput,
): Promise<CreateAlertChannelResult> {
  return await db.transaction(async (tx): Promise<CreateAlertChannelResult> => {
    if (!(await siteAcceptsChannels(tx, input.siteId))) {
      return { ok: false, conflict: 'site_unavailable' }
    }
    const id = newId()
    const secret = input.encrypt?.(id)
    const [row] = await tx
      .insert(alertChannels)
      .values({
        id,
        siteId: input.siteId,
        kind: input.kind,
        label: input.label.slice(0, 128),
        includeRevenue: input.includeRevenue,
        encryptedSecret: secret?.stored ?? null,
        keyVersion: secret?.keyVersion ?? null,
        detail: input.detail ?? {},
      })
      .onConflictDoNothing()
      .returning()
    if (row === undefined) return { ok: false, conflict: 'email_exists' }
    await writeAudit(tx, {
      action: 'site.alerts.channel_added',
      actorType: input.actorUserId === null ? 'system' : 'user',
      actorUserId: input.actorUserId,
      siteId: input.siteId,
      targetType: 'alert_channel',
      targetId: id,
      // The kind only: never a chat id, a URL or a secret.
      metadata: { kind: input.kind },
    })
    return { ok: true, channel: row }
  })
}

export interface UpdateAlertChannelInput {
  readonly siteId: string
  readonly channelId: string
  readonly enabled?: boolean
  readonly includeRevenue?: boolean
  readonly label?: string
  readonly secret?: { readonly stored: string; readonly keyVersion: string }
  readonly detail?: Record<string, unknown>
  readonly actorUserId: string
}

export async function updateAlertChannel(
  db: Database,
  input: UpdateAlertChannelInput,
): Promise<AlertChannelRecord | null> {
  return await db.transaction(async (tx) => {
    const [row] = await tx
      .update(alertChannels)
      .set({
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        ...(input.includeRevenue === undefined ? {} : { includeRevenue: input.includeRevenue }),
        ...(input.label === undefined ? {} : { label: input.label.slice(0, 128) }),
        ...(input.secret === undefined
          ? {}
          : { encryptedSecret: input.secret.stored, keyVersion: input.secret.keyVersion }),
        ...(input.detail === undefined ? {} : { detail: input.detail }),
        // A change is a fresh start for the error the card shows.
        lastError: null,
        updatedAt: new Date(),
      })
      .where(and(eq(alertChannels.siteId, input.siteId), eq(alertChannels.id, input.channelId)))
      .returning()
    if (row === undefined) return null
    await writeAudit(tx, {
      action: 'site.alerts.channel_updated',
      actorUserId: input.actorUserId,
      siteId: input.siteId,
      targetType: 'alert_channel',
      targetId: input.channelId,
      metadata: {
        kind: row.kind,
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        ...(input.includeRevenue === undefined ? {} : { include_revenue: input.includeRevenue }),
        secret_replaced: input.secret !== undefined,
      },
    })
    return row
  })
}

export async function deleteAlertChannel(
  db: Database,
  input: { readonly siteId: string; readonly channelId: string; readonly actorUserId: string },
): Promise<boolean> {
  return await db.transaction(async (tx) => {
    const removed = await tx
      .delete(alertChannels)
      .where(and(eq(alertChannels.siteId, input.siteId), eq(alertChannels.id, input.channelId)))
      .returning({ id: alertChannels.id, kind: alertChannels.kind })
    const row = removed[0]
    if (row === undefined) return false
    // Deliveries not yet sent to it have nowhere to go.
    await tx
      .update(alertDeliveries)
      .set({
        status: 'failed',
        lastError: 'channel_removed',
        leaseExpiresAt: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(alertDeliveries.siteId, input.siteId),
          sql`${alertDeliveries.channelId} IS NULL`,
          inArray(alertDeliveries.status, ['pending', 'sending']),
        ),
      )
    await writeAudit(tx, {
      action: 'site.alerts.channel_removed',
      actorUserId: input.actorUserId,
      siteId: input.siteId,
      targetType: 'alert_channel',
      targetId: input.channelId,
      metadata: { kind: row.kind },
    })
    return true
  })
}

// --- Email opt-in --------------------------------------------------------------

export async function setAlertEmailOptIn(
  db: Executor,
  input: { readonly siteId: string; readonly memberId: string; readonly subscribed: boolean },
): Promise<void> {
  if (input.subscribed) {
    await db
      .insert(alertEmailRecipients)
      .values({ memberId: input.memberId, siteId: input.siteId })
      .onConflictDoNothing()
  } else {
    await db
      .delete(alertEmailRecipients)
      .where(
        and(
          eq(alertEmailRecipients.memberId, input.memberId),
          eq(alertEmailRecipients.siteId, input.siteId),
        ),
      )
  }
}

export interface AlertEmailRecipient {
  readonly memberId: string
  readonly userId: string
  readonly email: string
  readonly role: SiteRole
}

/**
 * The opted-in members who may still receive: owners and admins only, read at
 * send time, so a demotion to viewer stops the mail without anyone touching
 * the opt-in.
 */
export async function listAlertEmailRecipients(
  db: Executor,
  siteId: string,
): Promise<AlertEmailRecipient[]> {
  return await db
    .select({
      memberId: siteMembers.id,
      userId: siteMembers.userId,
      email: users.email,
      role: siteMembers.role,
    })
    .from(alertEmailRecipients)
    .innerJoin(siteMembers, eq(siteMembers.id, alertEmailRecipients.memberId))
    .innerJoin(users, eq(users.id, siteMembers.userId))
    .where(
      and(
        eq(alertEmailRecipients.siteId, siteId),
        eq(siteMembers.siteId, siteId),
        inArray(siteMembers.role, ['owner', 'admin']),
      ),
    )
}

/** Opted-in member ids, for the settings screen (no addresses). */
export async function listAlertEmailOptIns(db: Executor, siteId: string): Promise<string[]> {
  const rows = await db
    .select({ memberId: alertEmailRecipients.memberId })
    .from(alertEmailRecipients)
    .where(eq(alertEmailRecipients.siteId, siteId))
  return rows.map((row) => row.memberId)
}

// --- Telegram links -------------------------------------------------------------

export async function createAlertTelegramLink(
  db: Executor,
  input: {
    readonly siteId: string
    readonly codeHash: string
    readonly includeRevenue: boolean
    readonly expiresAt: Date
  },
): Promise<{ readonly id: string }> {
  const id = newId()
  await db.insert(alertTelegramLinks).values({ id, ...input })
  return { id }
}

export interface AlertTelegramLinkRecord {
  readonly id: string
  readonly status: 'pending' | 'connected'
  readonly expiresAt: Date
  readonly channelId: string | null
}

export async function readAlertTelegramLink(
  db: Executor,
  siteId: string,
  linkId: string,
): Promise<AlertTelegramLinkRecord | null> {
  const [row] = await db
    .select({
      id: alertTelegramLinks.id,
      status: alertTelegramLinks.status,
      expiresAt: alertTelegramLinks.expiresAt,
      channelId: alertTelegramLinks.channelId,
    })
    .from(alertTelegramLinks)
    .where(and(eq(alertTelegramLinks.siteId, siteId), eq(alertTelegramLinks.id, linkId)))
    .limit(1)
  return row ?? null
}

/** Whether any connect code is waiting, which is what keeps the poller polling. */
export async function hasPendingAlertTelegramLinks(db: Executor, now: Date): Promise<boolean> {
  const rows = await db
    .select({ id: alertTelegramLinks.id })
    .from(alertTelegramLinks)
    .where(
      and(eq(alertTelegramLinks.status, 'pending'), sql`${alertTelegramLinks.expiresAt} > ${now}`),
    )
    .limit(1)
  return rows.length > 0
}

export interface CompleteAlertTelegramLinkInput {
  readonly codeHash: string
  readonly now: Date
  readonly chat: { readonly label: string; readonly type: string }
  /**
   * Given the site's existing Telegram channels, the id of one that already
   * points at this chat (the worker decrypts to compare), or null.
   */
  readonly findExisting: (channels: readonly AlertChannelRecord[]) => string | null
  readonly encrypt: (
    siteId: string,
    channelId: string,
  ) => { readonly stored: string; readonly keyVersion: string }
}

export type CompleteAlertTelegramLinkResult =
  | {
      readonly ok: true
      readonly siteId: string
      readonly channelId: string
      readonly reused: boolean
    }
  | { readonly ok: false; readonly reason: 'unknown_code' | 'site_unavailable' }

/**
 * A `/start <code>` the worker saw: attach the chat to the code's site, once.
 * An expired or used code is `unknown_code`, and the chat hears nothing from
 * that (the caller decides what to answer).
 */
export async function completeAlertTelegramLink(
  db: Database,
  input: CompleteAlertTelegramLinkInput,
): Promise<CompleteAlertTelegramLinkResult> {
  return await db.transaction(async (tx): Promise<CompleteAlertTelegramLinkResult> => {
    const [link] = await tx
      .select()
      .from(alertTelegramLinks)
      .where(
        and(
          eq(alertTelegramLinks.codeHash, input.codeHash),
          eq(alertTelegramLinks.status, 'pending'),
          sql`${alertTelegramLinks.expiresAt} > ${input.now}`,
        ),
      )
      .for('update')
      .limit(1)
    if (link === undefined) return { ok: false, reason: 'unknown_code' }
    if (!(await siteAcceptsChannels(tx, link.siteId)))
      return { ok: false, reason: 'site_unavailable' }

    const existing = await tx
      .select()
      .from(alertChannels)
      .where(and(eq(alertChannels.siteId, link.siteId), eq(alertChannels.kind, 'telegram')))
    const reuseId = input.findExisting(existing)
    let channelId: string
    if (reuseId !== null) {
      channelId = reuseId
      await tx
        .update(alertChannels)
        .set({
          enabled: true,
          label: input.chat.label.slice(0, 128),
          detail: { chat_type: input.chat.type },
          lastError: null,
          // Connecting again with "include revenue" widens; it never narrows a
          // choice an owner made on the existing channel.
          ...(link.includeRevenue ? { includeRevenue: true } : {}),
          updatedAt: input.now,
        })
        .where(eq(alertChannels.id, reuseId))
    } else {
      channelId = newId()
      const secret = input.encrypt(link.siteId, channelId)
      await tx.insert(alertChannels).values({
        id: channelId,
        siteId: link.siteId,
        kind: 'telegram',
        label: input.chat.label.slice(0, 128),
        includeRevenue: link.includeRevenue,
        encryptedSecret: secret.stored,
        keyVersion: secret.keyVersion,
        detail: { chat_type: input.chat.type },
      })
    }
    await tx
      .update(alertTelegramLinks)
      .set({ status: 'connected', channelId, completedAt: input.now })
      .where(eq(alertTelegramLinks.id, link.id))
    await writeAudit(tx, {
      action: 'site.alerts.channel_added',
      actorType: 'system',
      actorUserId: null,
      siteId: link.siteId,
      targetType: 'alert_channel',
      targetId: channelId,
      metadata: { kind: 'telegram', reused: reuseId !== null, chat_type: input.chat.type },
    })
    return { ok: true, siteId: link.siteId, channelId, reused: reuseId !== null }
  })
}

/** Telegram channels across every site, for following a group's migration to a
 * supergroup (the worker decrypts to find the one with the old chat id). */
export async function listTelegramAlertChannels(db: Executor): Promise<AlertChannelRecord[]> {
  return await db.select().from(alertChannels).where(eq(alertChannels.kind, 'telegram'))
}

export async function replaceAlertChannelSecret(
  db: Executor,
  input: { readonly channelId: string; readonly stored: string; readonly keyVersion: string },
): Promise<void> {
  await db
    .update(alertChannels)
    .set({ encryptedSecret: input.stored, keyVersion: input.keyVersion, updatedAt: new Date() })
    .where(eq(alertChannels.id, input.channelId))
}

// --- Alerts and deliveries -------------------------------------------------------

export interface RecordAlertInput {
  readonly siteId: string
  readonly event: string
  readonly dedupeKey: string
  readonly title: string
  readonly payload: Record<string, unknown>
  readonly isRevenue: boolean
  readonly occurredAt?: Date
  readonly channels: readonly {
    readonly id: string
    readonly kind: AlertChannelKindColumn
    readonly label: string
  }[]
}

/**
 * Records one alert and a pending delivery per channel, or nothing when the
 * site already has an alert with this dedupe key. That `ON CONFLICT DO
 * NOTHING` is the whole of "one incident sends one alert": however many
 * evaluations see the same incident, only the first insert lands.
 */
export async function recordAlert(
  db: Database,
  input: RecordAlertInput,
): Promise<{ readonly alertId: string } | null> {
  return await db.transaction(async (tx) => {
    const id = newId()
    const [inserted] = await tx
      .insert(alertEvents)
      .values({
        id,
        siteId: input.siteId,
        event: input.event,
        dedupeKey: input.dedupeKey.slice(0, 500),
        title: input.title.slice(0, 300),
        payload: input.payload,
        isRevenue: input.isRevenue,
        occurredAt: input.occurredAt ?? new Date(),
      })
      .onConflictDoNothing()
      .returning({ id: alertEvents.id })
    if (inserted === undefined) return null
    if (input.channels.length > 0) {
      await tx.insert(alertDeliveries).values(
        input.channels.map((channel) => ({
          id: newId(),
          alertId: id,
          siteId: input.siteId,
          channelId: channel.id,
          channelKind: channel.kind,
          channelLabel: channel.label,
        })),
      )
    }
    return { alertId: id }
  })
}

export interface ClaimedAlertDelivery {
  readonly id: string
  readonly alertId: string
  readonly siteId: string
  readonly siteName: string
  readonly siteSlug: string
  readonly event: string
  readonly payload: Record<string, unknown>
  readonly occurredAt: Date
  readonly attempts: number
  readonly channel: AlertChannelRecord | null
}

/**
 * Claims due deliveries with a lease, `FOR UPDATE SKIP LOCKED`, so two workers
 * never send the same one; a lease that lapsed (a worker died mid-send) is put
 * back first. At-least-once by construction, like the outbox.
 */
export async function claimDueAlertDeliveries(
  db: Database,
  input: { readonly now: Date; readonly limit: number; readonly leaseMs: number },
): Promise<ClaimedAlertDelivery[]> {
  await db.execute(sql`
    UPDATE ${alertDeliveries}
       SET status = 'pending', lease_expires_at = NULL, updated_at = ${input.now}
     WHERE status = 'sending' AND lease_expires_at < ${input.now}
  `)
  const leaseUntil = new Date(input.now.getTime() + input.leaseMs)
  const claimed = rowsOf<{ id: string }>(
    await db.execute(sql`
      UPDATE ${alertDeliveries} d
         SET status = 'sending', lease_expires_at = ${leaseUntil}, attempts = d.attempts + 1,
             updated_at = ${input.now}
       WHERE d.id IN (
         SELECT id FROM ${alertDeliveries}
          WHERE status = 'pending' AND next_attempt_at <= ${input.now}
          ORDER BY next_attempt_at, id
          LIMIT ${input.limit}
          FOR UPDATE SKIP LOCKED
       )
      RETURNING d.id
    `),
  )
  if (claimed.length === 0) return []
  const rows = await db
    .select({
      delivery: alertDeliveries,
      event: alertEvents,
      channel: alertChannels,
      site: { name: sites.name, slug: sites.slug },
    })
    .from(alertDeliveries)
    .innerJoin(alertEvents, eq(alertEvents.id, alertDeliveries.alertId))
    .innerJoin(sites, eq(sites.id, alertDeliveries.siteId))
    .leftJoin(alertChannels, eq(alertChannels.id, alertDeliveries.channelId))
    .where(
      inArray(
        alertDeliveries.id,
        claimed.map((row) => row.id),
      ),
    )
  return rows.map((row) => ({
    id: row.delivery.id,
    alertId: row.event.id,
    siteId: row.delivery.siteId,
    siteName: row.site.name,
    siteSlug: row.site.slug,
    event: row.event.event,
    payload: row.event.payload,
    occurredAt: row.event.occurredAt,
    attempts: row.delivery.attempts,
    channel: row.channel,
  }))
}

export type AlertDeliveryResult =
  | { readonly status: 'delivered'; readonly recipients?: number }
  | { readonly status: 'retry'; readonly error: string; readonly nextAttemptAt: Date }
  | { readonly status: 'failed' | 'suppressed'; readonly error: string }

export async function settleAlertDelivery(
  db: Database,
  input: {
    readonly deliveryId: string
    readonly channelId: string | null
    readonly now: Date
    readonly result: AlertDeliveryResult
  },
): Promise<void> {
  const { result, now } = input
  await db.transaction(async (tx) => {
    const status: AlertDeliveryStatusColumn = result.status === 'retry' ? 'pending' : result.status
    await tx
      .update(alertDeliveries)
      .set({
        status,
        leaseExpiresAt: null,
        updatedAt: now,
        ...(result.status === 'delivered'
          ? { deliveredAt: now, lastError: null, recipients: result.recipients ?? null }
          : { lastError: result.error }),
        ...(result.status === 'retry' ? { nextAttemptAt: result.nextAttemptAt } : {}),
      })
      .where(eq(alertDeliveries.id, input.deliveryId))
    if (input.channelId === null || result.status === 'suppressed') return
    await tx
      .update(alertChannels)
      .set(
        result.status === 'delivered'
          ? { lastDeliveredAt: now, lastError: null }
          : { lastError: result.error },
      )
      .where(eq(alertChannels.id, input.channelId))
  })
}

/** Deliveries a channel received since `since`, for its hourly ceiling. */
export async function countRecentChannelDeliveries(
  db: Executor,
  channelId: string,
  since: Date,
): Promise<number> {
  const rows = rowsOf<{ n: string }>(
    await db.execute(sql`
      SELECT count(*)::text AS n FROM ${alertDeliveries}
       WHERE channel_id = ${channelId}::uuid AND status = 'delivered' AND delivered_at >= ${since}
    `),
  )
  return Number(rows[0]?.n ?? 0)
}

export interface AlertHistoryItem {
  readonly id: string
  readonly event: string
  readonly title: string
  readonly isRevenue: boolean
  readonly occurredAt: Date
  readonly deliveries: readonly {
    readonly id: string
    readonly channelId: string | null
    readonly channelKind: AlertChannelKindColumn
    readonly channelLabel: string
    readonly status: AlertDeliveryStatusColumn
    readonly attempts: number
    readonly lastError: string | null
    readonly recipients: number | null
    readonly deliveredAt: Date | null
  }[]
}

/**
 * The newest alerts first, keyset-paged on `(occurred_at, id)`. Revenue alerts
 * only when the caller may read revenue.
 */
export async function listAlertHistory(
  db: Executor,
  input: {
    readonly siteId: string
    readonly includeRevenue: boolean
    readonly limit: number
    readonly before?: { readonly occurredAt: Date; readonly id: string }
  },
): Promise<AlertHistoryItem[]> {
  const conditions = [eq(alertEvents.siteId, input.siteId)]
  if (!input.includeRevenue) conditions.push(eq(alertEvents.isRevenue, false))
  if (input.before) {
    conditions.push(
      sql`(${alertEvents.occurredAt}, ${alertEvents.id}) < (${input.before.occurredAt}, ${input.before.id}::uuid)`,
    )
  }
  const events = await db
    .select({
      id: alertEvents.id,
      event: alertEvents.event,
      title: alertEvents.title,
      isRevenue: alertEvents.isRevenue,
      occurredAt: alertEvents.occurredAt,
    })
    .from(alertEvents)
    .where(and(...conditions))
    .orderBy(desc(alertEvents.occurredAt), desc(alertEvents.id))
    .limit(input.limit)
  if (events.length === 0) return []
  const deliveries = await db
    .select()
    .from(alertDeliveries)
    .where(
      inArray(
        alertDeliveries.alertId,
        events.map((event) => event.id),
      ),
    )
    .orderBy(asc(alertDeliveries.createdAt))
  return events.map((event) => ({
    ...event,
    deliveries: deliveries
      .filter((delivery) => delivery.alertId === event.id)
      .map((delivery) => ({
        id: delivery.id,
        channelId: delivery.channelId,
        channelKind: delivery.channelKind,
        channelLabel: delivery.channelLabel,
        status: delivery.status,
        attempts: delivery.attempts,
        lastError: delivery.lastError,
        recipients: delivery.recipients,
        deliveredAt: delivery.deliveredAt,
      })),
  }))
}

/** Prunes history older than `before`, and connect codes a day past expiry. */
export async function pruneAlertHistory(
  db: Executor,
  input: { readonly before: Date; readonly now: Date },
): Promise<number> {
  const removed = await db
    .delete(alertEvents)
    .where(lt(alertEvents.occurredAt, input.before))
    .returning({ id: alertEvents.id })
  await db
    .delete(alertTelegramLinks)
    .where(sql`${alertTelegramLinks.expiresAt} < ${new Date(input.now.getTime() - 86_400_000)}`)
  return removed.length
}

// --- What the evaluator reads -----------------------------------------------------

export interface AlertEvaluationSite {
  readonly id: string
  readonly name: string
  readonly slug: string
  readonly reportingTimezone: string
  readonly reportingCurrency: string
  readonly firstEventAt: Date | null
}

/**
 * Active sites with at least one enabled channel: the only sites the worker
 * evaluates. A site with no channel costs nothing at all, which is what "off
 * until somebody sets it up" means.
 */
export async function listAlertEvaluationSites(db: Executor): Promise<AlertEvaluationSite[]> {
  const rows = rowsOf<{
    id: string
    name: string
    slug: string
    reporting_timezone: string
    reporting_currency: string
    first_event_at: Date | string | null
  }>(
    await db.execute(sql`
      SELECT s.id, s.name, s.slug, s.reporting_timezone, s.reporting_currency, s.first_event_at
        FROM ${sites} s
       WHERE s.status = 'active'
         AND EXISTS (SELECT 1 FROM ${alertChannels} c WHERE c.site_id = s.id AND c.enabled)
       ORDER BY s.id
    `),
  )
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    slug: row.slug,
    reportingTimezone: row.reporting_timezone,
    reportingCurrency: row.reporting_currency,
    firstEventAt: row.first_event_at === null ? null : new Date(row.first_event_at),
  }))
}

export interface AlertChargeFact {
  readonly provider: string
  readonly objectId: string
  readonly status: string
  readonly currency: string
  readonly grossMinor: number
  readonly occurredAt: Date
  readonly productName: string
  readonly subscriptionId: string
  readonly orderId: string
  /** The invoice hint's `billing_reason`, or `''` when none has arrived. */
  readonly billingReason: string
  /** The invoice hint's subscription, else the charge's own. */
  readonly invoiceSubscriptionId: string
  readonly hasInvoice: boolean
  readonly firstSeenAt: Date
}

/**
 * Paid charges first seen inside `[since, seenBefore)` and occurring after
 * `occurredAfter`. The occurrence bound is what keeps a provider backfill (a
 * year of charges first seen today) out of a chat. The invoice hint is joined
 * the way the read side joins it — on the charge id, or on the order — so the
 * purchase kind is the dashboard's.
 */
export async function listAlertCharges(
  db: Executor,
  input: {
    readonly siteId: string
    readonly since: Date
    readonly seenBefore: Date
    readonly occurredAfter: Date
    readonly limit: number
  },
): Promise<AlertChargeFact[]> {
  const rows = rowsOf<{
    provider: string
    object_id: string
    status: string
    currency: string
    gross_minor: string | number
    occurred_at: string
    product_name: string | null
    subscription_id: string | null
    order_id: string | null
    billing_reason: string | null
    invoice_subscription_id: string | null
    has_invoice: boolean
    first_seen_at: Date | string
  }>(
    await db.execute(sql`
      SELECT o.provider, o.object_id,
             o.normalized->>'status' AS status,
             o.normalized->>'currency' AS currency,
             (o.normalized->>'gross_minor')::bigint AS gross_minor,
             o.normalized->>'occurred_at' AS occurred_at,
             o.normalized->>'product_name' AS product_name,
             o.normalized->>'subscription_id' AS subscription_id,
             o.normalized->>'order_id' AS order_id,
             inv.billing_reason, inv.subscription_id AS invoice_subscription_id,
             inv.billing_reason IS NOT NULL AS has_invoice,
             o.first_seen_at
        FROM revenue_objects o
        LEFT JOIN LATERAL (
          SELECT i.billing_reason, i.subscription_id
            FROM revenue_invoices i
           WHERE i.site_id = o.site_id AND i.provider = o.provider
             AND (i.charge_id = o.object_id
                  OR (i.order_id <> '' AND i.order_id = o.normalized->>'order_id')
                  OR i.invoice_id = o.object_id)
           ORDER BY i.occurred_at DESC
           LIMIT 1
        ) inv ON true
       WHERE o.site_id = ${input.siteId}::uuid
         AND o.object_kind = 'charge'
         AND o.first_seen_at >= ${input.since}
         AND o.first_seen_at < ${input.seenBefore}
         AND (o.normalized->>'status') IN ('succeeded', 'paid')
         AND (o.normalized->>'occurred_at')::timestamptz >= ${input.occurredAfter}
       ORDER BY o.first_seen_at, o.object_id
       LIMIT ${input.limit}
    `),
  )
  return rows.map((row) => ({
    provider: row.provider,
    objectId: row.object_id,
    status: row.status,
    currency: row.currency,
    grossMinor: Number(row.gross_minor),
    occurredAt: new Date(row.occurred_at),
    productName: row.product_name ?? '',
    subscriptionId: row.subscription_id ?? '',
    orderId: row.order_id ?? '',
    billingReason: row.billing_reason ?? '',
    invoiceSubscriptionId: row.invoice_subscription_id ?? row.subscription_id ?? '',
    hasInvoice: row.has_invoice,
    firstSeenAt: new Date(row.first_seen_at),
  }))
}

export interface AlertSubscriptionFact {
  readonly provider: string
  readonly subscriptionId: string
  readonly normalized: Record<string, unknown>
  readonly firstSeenAt: Date
  readonly updatedAt: Date
  /** The product name of the latest charge of this subscription, if any. */
  readonly productName: string
}

/** Subscription heads touched since `since`, with a product name borrowed from
 * their newest charge (a subscription head carries product ids only). */
export async function listAlertSubscriptions(
  db: Executor,
  input: { readonly siteId: string; readonly since: Date; readonly limit: number },
): Promise<AlertSubscriptionFact[]> {
  const rows = rowsOf<{
    provider: string
    subscription_id: string
    normalized: Record<string, unknown>
    first_seen_at: Date | string
    updated_at: Date | string
    product_name: string | null
  }>(
    await db.execute(sql`
      SELECT s.provider, s.subscription_id, s.normalized, s.first_seen_at, s.updated_at,
             (SELECT o.normalized->>'product_name'
                FROM revenue_objects o
               WHERE o.site_id = s.site_id AND o.provider = s.provider
                 AND o.object_kind = 'charge'
                 AND o.normalized->>'subscription_id' = s.subscription_id
               ORDER BY o.first_seen_at DESC LIMIT 1) AS product_name
        FROM revenue_subscriptions s
       WHERE s.site_id = ${input.siteId}::uuid AND s.updated_at >= ${input.since}
       ORDER BY s.updated_at, s.subscription_id
       LIMIT ${input.limit}
    `),
  )
  return rows.map((row) => ({
    provider: row.provider,
    subscriptionId: row.subscription_id,
    normalized: row.normalized,
    firstSeenAt: new Date(row.first_seen_at),
    updatedAt: new Date(row.updated_at),
    productName: row.product_name ?? '',
  }))
}

/** Subscriptions that started or ended inside `[from, to)`, for a summary's
 * new and churned MRR. */
export async function listSubscriptionsMovedBetween(
  db: Executor,
  input: { readonly siteId: string; readonly from: Date; readonly to: Date },
): Promise<{ readonly normalized: Record<string, unknown> }[]> {
  return rowsOf<{ normalized: Record<string, unknown> }>(
    await db.execute(sql`
      SELECT s.normalized
        FROM revenue_subscriptions s
       WHERE s.site_id = ${input.siteId}::uuid
         AND (
           ((s.normalized->>'started_at') <> '' AND (s.normalized->>'started_at')::timestamptz >= ${input.from}
             AND (s.normalized->>'started_at')::timestamptz < ${input.to})
           OR ((s.normalized->>'ended_at') IS NOT NULL AND (s.normalized->>'ended_at')::timestamptz >= ${input.from}
             AND (s.normalized->>'ended_at')::timestamptz < ${input.to})
         )
       LIMIT 5000
    `),
  )
}

/** Whether the site has a revenue provider connected, which decides whether a
 * summary has a revenue line at all (no provider is not a zero). */
export async function siteHasRevenueConnection(db: Executor, siteId: string): Promise<boolean> {
  const rows = rowsOf<{ n: number }>(
    await db.execute(sql`
      SELECT 1 AS n FROM revenue_credentials WHERE site_id = ${siteId}::uuid AND status <> 'disabled' LIMIT 1
    `),
  )
  return rows.length > 0
}

/** Drops a deleting site's channels and pending links, ciphertext and all
 * (called from `startSiteDeletion`). Returns how many channels went. */
export async function eraseSiteAlertChannels(
  tx: Executor,
  input: { readonly siteId: string },
): Promise<number> {
  await tx.delete(alertTelegramLinks).where(eq(alertTelegramLinks.siteId, input.siteId))
  const removed = await tx
    .delete(alertChannels)
    .where(eq(alertChannels.siteId, input.siteId))
    .returning({ id: alertChannels.id })
  return removed.length
}

/** The caller's own membership row id on a site, for the email opt-in. */
export async function readSiteMemberId(
  db: Executor,
  input: { readonly siteId: string; readonly userId: string },
): Promise<string | null> {
  const [row] = await db
    .select({ id: siteMembers.id })
    .from(siteMembers)
    .where(and(eq(siteMembers.siteId, input.siteId), eq(siteMembers.userId, input.userId)))
    .limit(1)
  return row?.id ?? null
}
