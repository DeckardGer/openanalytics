import { PAID_CHARGE_STATUSES, ALERT_RULE_KINDS, alertRuleDefaults } from '@openanalytics/domain'
import { and, asc, desc, eq, inArray, lt, sql } from 'drizzle-orm'
import type { Database, Executor } from '../client.ts'
import { newId } from '../ids.ts'
import {
  alertChannels,
  alertDeliveries,
  alertEmailRecipients,
  alertEvents,
  alertRules,
  alertTelegramBots,
  alertTelegramLinks,
  type AlertChannelKindColumn,
  type AlertDeliveryStatusColumn,
  type AlertEmailOutcomeColumn,
  type AlertRuleKindColumn,
} from '../schema/alerts.ts'
import { users } from '../schema/auth.ts'
import { siteMembers, sites, type SiteRole, type SiteStatus } from '../schema/sites.ts'
import { writeAudit } from './audit.ts'
import { enqueueOutbox } from './outbox.ts'

/**
 * Alerts (migration 0057): rules, channels, the email opt-in, pending Telegram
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
  readonly version: number
  readonly nextEvaluationAt: Date
  readonly updatedAt: Date
}

type AlertRuleRow = typeof alertRules.$inferSelect

function ruleRecord(row: AlertRuleRow): AlertRuleRecord {
  return {
    siteId: row.siteId,
    kind: row.kind,
    enabled: row.enabled,
    settings: row.settings,
    channelIds: row.channelIds ?? null,
    state: row.state,
    armedAt: row.armedAt,
    evaluatedAt: row.evaluatedAt,
    version: row.version,
    nextEvaluationAt: row.nextEvaluationAt,
    updatedAt: row.updatedAt,
  }
}

export async function listAlertRules(db: Executor, siteId: string): Promise<AlertRuleRecord[]> {
  const rows = await db.select().from(alertRules).where(eq(alertRules.siteId, siteId))
  return rows.map(ruleRecord)
}

/**
 * A site gained an enabled channel. Writes the rule rows it is missing, with
 * each kind's defaults, and — when the site had **no** enabled channel until
 * now — re-arms every rule: nothing was being evaluated, so whatever happened
 * in the meantime is not news, and the cursors and open incidents the rules
 * remember are from before the gap.
 *
 * This is where defaults are written, once, in the transaction that adds the
 * channel. The evaluator's tick never writes them.
 */
async function armAlertRulesForChannel(
  tx: Executor,
  input: { readonly siteId: string; readonly hadEnabledChannel: boolean; readonly now: Date },
): Promise<void> {
  await tx
    .insert(alertRules)
    .values(
      ALERT_RULE_KINDS.map((kind) => {
        const defaults = alertRuleDefaults(kind)
        return {
          siteId: input.siteId,
          kind,
          enabled: defaults.enabled,
          settings: { ...defaults.settings },
          armedAt: input.now,
          nextEvaluationAt: input.now,
        }
      }),
    )
    .onConflictDoNothing()
  if (input.hadEnabledChannel) return
  await tx
    .update(alertRules)
    .set({
      armedAt: input.now,
      state: {},
      nextEvaluationAt: input.now,
      claimToken: null,
      version: sql`${alertRules.version} + 1`,
    })
    .where(eq(alertRules.siteId, input.siteId))
}

async function siteHasEnabledChannel(tx: Executor, siteId: string): Promise<boolean> {
  const rows = await tx
    .select({ id: alertChannels.id })
    .from(alertChannels)
    .where(and(eq(alertChannels.siteId, siteId), eq(alertChannels.enabled, true)))
    .limit(1)
  return rows.length > 0
}

/**
 * Writes default rules for any site that has a channel and no rules: one
 * set-based statement, run when the worker starts. A site gets its rules with
 * its first channel (`armAlertRulesForChannel`); this is the net under that,
 * for rows somebody removed by hand. Returns how many rows it wrote.
 */
export async function backfillAlertRuleDefaults(db: Executor): Promise<number> {
  let written = 0
  for (const kind of ALERT_RULE_KINDS) {
    const defaults = alertRuleDefaults(kind)
    const result = rowsOf<{ site_id: string }>(
      await db.execute(sql`
        INSERT INTO ${alertRules} (site_id, kind, enabled, settings)
        SELECT DISTINCT c.site_id, ${kind}::text, ${defaults.enabled}::boolean,
               ${JSON.stringify(defaults.settings)}::jsonb
          FROM ${alertChannels} c
         WHERE NOT EXISTS (
           SELECT 1 FROM ${alertRules} r WHERE r.site_id = c.site_id AND r.kind = ${kind}
         )
        ON CONFLICT DO NOTHING
        RETURNING site_id
      `),
    )
    written += result.length
  }
  return written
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
 * An owner or admin's change to one rule.
 *
 * Every save bumps `version`, so an evaluation that read the rule before the
 * save commits nothing. Switching a rule **on** also re-arms it: `armed_at`
 * becomes now and `state` is emptied — the open incidents, the cursors and the
 * "already sent" marks all belong to the rule's previous life, and keeping
 * them is how a re-enabled rule used to announce a recovery from an outage it
 * was never armed for.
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
        nextEvaluationAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [alertRules.siteId, alertRules.kind],
        set: {
          enabled: input.enabled,
          settings: input.settings,
          channelIds: input.channelIds === null ? null : [...input.channelIds],
          updatedAt: now,
          version: sql`${alertRules.version} + 1`,
          // Looked at again at once: a changed threshold should not wait out
          // whatever the previous settings scheduled.
          nextEvaluationAt: now,
          ...(rearm ? { armedAt: now, state: {}, claimToken: null } : {}),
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
    return ruleRecord(row as AlertRuleRow)
  })
}

export interface AlertEvaluationSite {
  readonly id: string
  readonly name: string
  readonly slug: string
  readonly reportingTimezone: string
  readonly reportingCurrency: string
  readonly firstEventAt: Date | null
}

export interface ClaimedAlertRule {
  readonly site: AlertEvaluationSite
  readonly rule: AlertRuleRecord
  /** Names this claim; `commitAlertRuleEvaluation` refuses any other. */
  readonly claimToken: string
}

/**
 * Claims a bounded batch of due rules, oldest first, in one statement.
 *
 * Only enabled rules of active sites with at least one enabled channel: a site
 * with no channel is never read, which is what "off until somebody sets it up"
 * costs. `FOR UPDATE SKIP LOCKED`, so replicas take disjoint batches.
 *
 * The claim is both the schedule and the lease. It moves `next_evaluation_at`
 * one interval on, so a rule with nothing to report needs no further write;
 * and it mints a `claim_token`, so if this worker is still evaluating when the
 * interval passes and another worker claims the rule, only the newer claim can
 * commit. Two evaluations of one rule can overlap; two commits cannot.
 */
export async function claimDueAlertRules(
  db: Executor,
  input: {
    readonly now: Date
    readonly limit: number
    readonly intervalMs: number
    /** Restricts the claim to one site (tests, and a targeted run). */
    readonly siteId?: string
  },
): Promise<ClaimedAlertRule[]> {
  const next = new Date(input.now.getTime() + input.intervalMs)
  const siteFilter = input.siteId === undefined ? sql`` : sql`AND r.site_id = ${input.siteId}::uuid`
  const rows = rowsOf<{
    site_id: string
    kind: AlertRuleKindColumn
    enabled: boolean
    settings: Record<string, unknown>
    channel_ids: string[] | null
    state: Record<string, unknown>
    armed_at: Date | string
    version: string | number
    updated_at: Date | string
    claim_token: string
    name: string
    slug: string
    reporting_timezone: string
    reporting_currency: string
    first_event_at: Date | string | null
  }>(
    await db.execute(sql`
      WITH due AS (
        SELECT r.site_id, r.kind
          FROM ${alertRules} r
          JOIN ${sites} s ON s.id = r.site_id
         WHERE r.enabled AND r.next_evaluation_at <= ${input.now}
           AND s.status = 'active'
           AND EXISTS (SELECT 1 FROM ${alertChannels} c WHERE c.site_id = r.site_id AND c.enabled)
           ${siteFilter}
         ORDER BY r.next_evaluation_at, r.site_id, r.kind
         LIMIT ${input.limit}
         FOR UPDATE OF r SKIP LOCKED
      )
      UPDATE ${alertRules} r
         SET claim_token = gen_random_uuid(), next_evaluation_at = ${next},
             evaluated_at = ${input.now}
        FROM due, ${sites} s
       WHERE r.site_id = due.site_id AND r.kind = due.kind AND s.id = r.site_id
      RETURNING r.site_id, r.kind, r.enabled, r.settings, r.channel_ids, r.state, r.armed_at,
                r.version, r.updated_at, r.claim_token,
                s.name, s.slug, s.reporting_timezone, s.reporting_currency, s.first_event_at
    `),
  )
  return rows.map((row) => ({
    site: {
      id: row.site_id,
      name: row.name,
      slug: row.slug,
      reportingTimezone: row.reporting_timezone,
      reportingCurrency: row.reporting_currency,
      firstEventAt: row.first_event_at === null ? null : new Date(row.first_event_at),
    },
    rule: {
      siteId: row.site_id,
      kind: row.kind,
      enabled: row.enabled,
      settings: row.settings,
      channelIds: row.channel_ids ?? null,
      state: row.state,
      armedAt: new Date(row.armed_at),
      evaluatedAt: input.now,
      version: Number(row.version),
      nextEvaluationAt: next,
      updatedAt: new Date(row.updated_at),
    },
    claimToken: row.claim_token,
  }))
}

/** The channels one alert goes to: the rule's chosen ones (or every enabled
 * channel when it chose none), and for a revenue event only those an owner
 * allowed revenue on. Email decides per recipient, at the transport. */
export function routeAlertChannels<
  C extends {
    readonly id: string
    readonly kind: AlertChannelKindColumn
    readonly includeRevenue: boolean
  },
>(channelIds: readonly string[] | null, enabled: readonly C[], isRevenue: boolean): C[] {
  const chosen = channelIds === null ? enabled : enabled.filter((c) => channelIds.includes(c.id))
  if (!isRevenue) return [...chosen]
  return chosen.filter((channel) => channel.kind === 'email' || channel.includeRevenue)
}

export interface AlertCandidateInput {
  readonly event: string
  readonly dedupeKey: string
  readonly title: string
  readonly payload: Record<string, unknown>
  readonly isRevenue: boolean
  readonly occurredAt?: Date
}

export interface CommitAlertRuleEvaluationInput {
  readonly siteId: string
  readonly kind: AlertRuleKindColumn
  readonly claimToken: string
  /** The rule's `version` as the evaluation read it. */
  readonly version: number
  readonly now: Date
  readonly alerts: readonly AlertCandidateInput[]
  /** The rule's new memory; omitted leaves it as it is. */
  readonly state?: Record<string, unknown>
  /** Overrides the schedule the claim set (an hourly rule sleeps to its hour). */
  readonly nextEvaluationAt?: Date
}

export type CommitAlertRuleEvaluationResult =
  | { readonly committed: true; readonly recorded: number; readonly deliveries: number }
  | { readonly committed: false; readonly reason: 'stale_claim' | 'rule_changed' }

/**
 * What one evaluation found, written **atomically**: the alerts, a pending
 * delivery per routed channel, and the rule's new state (its cursors and open
 * incidents) in one transaction, or none of it.
 *
 * It used to be two: alerts recorded, then the state saved. A crash between
 * them left the alerts in the history and the cursor where it was, and the
 * next tick announced the same facts under a dedupe key with a different
 * window end. Here the cursor cannot advance without its alerts, nor the
 * alerts land without the cursor.
 *
 * It commits only for the claim that is still the row's (`stale_claim`) and
 * only if nobody changed the rule since it was read (`rule_changed`); either
 * refusal writes nothing and the rule is simply evaluated again. Channels are
 * read here, inside the transaction, so a channel paused or removed while the
 * evaluation ran gets no delivery. `ON CONFLICT DO NOTHING` on the dedupe key
 * stays as the last line: an incident already in the history records nothing.
 */
export async function commitAlertRuleEvaluation(
  db: Database,
  input: CommitAlertRuleEvaluationInput,
): Promise<CommitAlertRuleEvaluationResult> {
  return await db.transaction(async (tx): Promise<CommitAlertRuleEvaluationResult> => {
    const [rule] = await tx
      .select({
        claimToken: alertRules.claimToken,
        version: alertRules.version,
        enabled: alertRules.enabled,
        channelIds: alertRules.channelIds,
      })
      .from(alertRules)
      .where(and(eq(alertRules.siteId, input.siteId), eq(alertRules.kind, input.kind)))
      .for('update')
    if (rule === undefined || rule.claimToken !== input.claimToken) {
      return { committed: false, reason: 'stale_claim' }
    }
    if (rule.version !== input.version || !rule.enabled) {
      return { committed: false, reason: 'rule_changed' }
    }

    let recorded = 0
    let deliveries = 0
    if (input.alerts.length > 0) {
      const channels = await tx
        .select({
          id: alertChannels.id,
          kind: alertChannels.kind,
          label: alertChannels.label,
          includeRevenue: alertChannels.includeRevenue,
        })
        .from(alertChannels)
        .where(and(eq(alertChannels.siteId, input.siteId), eq(alertChannels.enabled, true)))
        .orderBy(asc(alertChannels.createdAt), asc(alertChannels.id))
      for (const alert of input.alerts) {
        const id = newId()
        const [inserted] = await tx
          .insert(alertEvents)
          .values({
            id,
            siteId: input.siteId,
            event: alert.event,
            dedupeKey: alert.dedupeKey.slice(0, 500),
            title: alert.title.slice(0, 300),
            payload: alert.payload,
            isRevenue: alert.isRevenue,
            occurredAt: alert.occurredAt ?? input.now,
          })
          .onConflictDoNothing()
          .returning({ id: alertEvents.id })
        if (inserted === undefined) continue
        recorded += 1
        const routed = routeAlertChannels(rule.channelIds ?? null, channels, alert.isRevenue)
        if (routed.length === 0) continue
        deliveries += routed.length
        await tx.insert(alertDeliveries).values(
          routed.map((channel) => ({
            id: newId(),
            alertId: id,
            siteId: input.siteId,
            channelId: channel.id,
            channelKind: channel.kind,
            channelLabel: channel.label,
            nextAttemptAt: input.now,
          })),
        )
      }
    }

    await tx
      .update(alertRules)
      .set({
        // Single use: a second commit under the same claim is refused.
        claimToken: null,
        ...(input.state === undefined ? {} : { state: input.state }),
        ...(input.nextEvaluationAt === undefined
          ? {}
          : { nextEvaluationAt: input.nextEvaluationAt }),
      })
      .where(and(eq(alertRules.siteId, input.siteId), eq(alertRules.kind, input.kind)))
    return { committed: true, recorded, deliveries }
  })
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
  readonly cooldownUntil: Date | null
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
  readonly now?: Date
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
    const hadEnabledChannel = await siteHasEnabledChannel(tx, input.siteId)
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
    await armAlertRulesForChannel(tx, {
      siteId: input.siteId,
      hadEnabledChannel,
      now: input.now ?? new Date(),
    })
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
  /**
   * A change of where the channel sends, or of the secret it signs with.
   * Called with the **locked** row, so the merge with what is stored (a new
   * URL keeps the old secret, and the reverse) is made against the row the
   * update will replace, not against a read taken before the transaction.
   * Returns null when the stored secret cannot be read and the caller did not
   * supply both halves.
   */
  readonly destination?: (current: AlertChannelRecord) => {
    readonly stored: string
    readonly keyVersion: string
    readonly detail: Record<string, unknown>
  } | null
  readonly actorUserId: string
  /** Whether the actor may read revenue (`revenue:read`): an owner. */
  readonly actorIsOwner: boolean
  readonly now?: Date
}

export type UpdateAlertChannelResult =
  | { readonly ok: true; readonly channel: AlertChannelRecord }
  | {
      readonly ok: false
      readonly reason: 'not_found' | 'owner_required' | 'destination_unreadable'
    }

/**
 * A change to one channel, decided against the row locked `FOR UPDATE`.
 *
 * **Where a revenue-enabled channel sends is an owner's decision.** An owner
 * turned `include_revenue` on for one destination; whoever can change the URL
 * or the signing secret afterwards can point that owner's revenue anywhere. So
 * a destination change on a channel that carries revenue, like any change to
 * `include_revenue` itself, needs an owner — and the check reads the locked
 * row, so it cannot be raced by an owner switching revenue on between an
 * admin's read and write. An admin who needs to move such a webhook removes it
 * and adds a new one, which starts without revenue until an owner allows it.
 */
export async function updateAlertChannel(
  db: Database,
  input: UpdateAlertChannelInput,
): Promise<UpdateAlertChannelResult> {
  const now = input.now ?? new Date()
  return await db.transaction(async (tx): Promise<UpdateAlertChannelResult> => {
    const [current] = await tx
      .select()
      .from(alertChannels)
      .where(and(eq(alertChannels.siteId, input.siteId), eq(alertChannels.id, input.channelId)))
      .for('update')
    if (current === undefined) return { ok: false, reason: 'not_found' }
    if (input.includeRevenue !== undefined && !input.actorIsOwner) {
      return { ok: false, reason: 'owner_required' }
    }
    if (input.destination !== undefined && current.includeRevenue && !input.actorIsOwner) {
      return { ok: false, reason: 'owner_required' }
    }
    const destination = input.destination?.(current)
    if (destination === null) return { ok: false, reason: 'destination_unreadable' }
    const enabling = input.enabled === true && !current.enabled
    const hadEnabledChannel = enabling ? await siteHasEnabledChannel(tx, input.siteId) : true

    const [row] = await tx
      .update(alertChannels)
      .set({
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        ...(input.includeRevenue === undefined ? {} : { includeRevenue: input.includeRevenue }),
        ...(input.label === undefined ? {} : { label: input.label.slice(0, 128) }),
        ...(destination === undefined
          ? {}
          : {
              encryptedSecret: destination.stored,
              keyVersion: destination.keyVersion,
              detail: destination.detail,
            }),
        // A change is a fresh start for the error the card shows.
        lastError: null,
        updatedAt: now,
      })
      .where(eq(alertChannels.id, current.id))
      .returning()
    if (row === undefined) return { ok: false, reason: 'not_found' }
    if (enabling) {
      await armAlertRulesForChannel(tx, { siteId: input.siteId, hadEnabledChannel, now })
    }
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
        secret_replaced: destination !== undefined,
      },
    })
    return { ok: true, channel: row }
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
        claimToken: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(alertDeliveries.siteId, input.siteId),
          sql`${alertDeliveries.channelId} IS NULL`,
          inArray(alertDeliveries.status, ['pending', 'sending', 'queued']),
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

/**
 * Whether one queued alert email may still go out, asked by the email drain
 * the moment before it sends — and the address it goes to, read now.
 *
 * The delivery drain chose the recipients when it queued the mail; minutes can
 * pass before the transport takes it, longer when a relay is down. In that
 * time a member can be removed, demoted to viewer, opt out, or (for a message
 * that carries revenue) stop being an owner; the channel can be paused or
 * removed. Any of those and the answer is null: the queued mail is dropped.
 */
export async function authorizeAlertEmail(
  db: Executor,
  input: { readonly siteId: string; readonly memberId: string; readonly revenue: boolean },
): Promise<string | null> {
  const rows = rowsOf<{ email: string; role: SiteRole }>(
    await db.execute(sql`
      SELECT u.email, m.role
        FROM ${alertEmailRecipients} r
        JOIN ${siteMembers} m ON m.id = r.member_id AND m.site_id = r.site_id
        JOIN ${users} u ON u.id = m.user_id
       WHERE r.member_id = ${input.memberId}::uuid AND r.site_id = ${input.siteId}::uuid
         AND m.role IN ('owner', 'admin')
         AND EXISTS (
           SELECT 1 FROM ${alertChannels} c
            WHERE c.site_id = r.site_id AND c.kind = 'email' AND c.enabled
         )
       LIMIT 1
    `),
  )
  const row = rows[0]
  if (row === undefined) return null
  if (input.revenue && row.role !== 'owner') return null
  return row.email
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
      /** The code was already used, by this same chat: nothing was written. */
      readonly already: boolean
    }
  | { readonly ok: false; readonly reason: 'unknown_code' | 'site_unavailable' }

/**
 * A `/start <code>` the worker saw: attach the chat to the code's site, once.
 * An expired code, or one used by a different chat, is `unknown_code` (the
 * caller decides what to answer).
 *
 * **Seeing the same update again is not an error.** The poller acknowledges an
 * update only after handling it, so a crash between this commit and the
 * acknowledgement delivers the same `/start` a second time. A code already
 * connected to the chat that is presenting it answers `ok` with `already`,
 * having written nothing, and the chat gets its confirmation rather than "this
 * link was already used".
 */
export async function completeAlertTelegramLink(
  db: Database,
  input: CompleteAlertTelegramLinkInput,
): Promise<CompleteAlertTelegramLinkResult> {
  return await db.transaction(async (tx): Promise<CompleteAlertTelegramLinkResult> => {
    const [link] = await tx
      .select()
      .from(alertTelegramLinks)
      .where(eq(alertTelegramLinks.codeHash, input.codeHash))
      .for('update')
      .limit(1)
    if (link === undefined) return { ok: false, reason: 'unknown_code' }
    if (link.status === 'connected') {
      if (link.channelId === null) return { ok: false, reason: 'unknown_code' }
      const connected = await tx
        .select()
        .from(alertChannels)
        .where(and(eq(alertChannels.siteId, link.siteId), eq(alertChannels.id, link.channelId)))
      return input.findExisting(connected) === link.channelId
        ? { ok: true, siteId: link.siteId, channelId: link.channelId, reused: true, already: true }
        : { ok: false, reason: 'unknown_code' }
    }
    if (link.expiresAt <= input.now) return { ok: false, reason: 'unknown_code' }
    if (!(await siteAcceptsChannels(tx, link.siteId)))
      return { ok: false, reason: 'site_unavailable' }
    const hadEnabledChannel = await siteHasEnabledChannel(tx, link.siteId)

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
    await armAlertRulesForChannel(tx, { siteId: link.siteId, hadEnabledChannel, now: input.now })
    await writeAudit(tx, {
      action: 'site.alerts.channel_added',
      actorType: 'system',
      actorUserId: null,
      siteId: link.siteId,
      targetType: 'alert_channel',
      targetId: channelId,
      metadata: { kind: 'telegram', reused: reuseId !== null, chat_type: input.chat.type },
    })
    return { ok: true, siteId: link.siteId, channelId, reused: reuseId !== null, already: false }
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

// --- The Telegram bot's poll state ----------------------------------------------

export interface TelegramPollerLease {
  /** One past the last update handled, or null to start from Telegram's own. */
  readonly offset: number | null
  readonly offsetUpdatedAt: Date | null
}

/**
 * Takes, or renews, the right to poll one bot.
 *
 * Telegram allows a bot one `getUpdates` consumer, so worker replicas must not
 * all poll: a second caller gets 409 and, worse, two callers with different
 * offsets acknowledge each other's updates. The lease is a row per bot, taken
 * by whoever finds it free or lapsed and renewed before every poll. Null when
 * another worker holds it.
 */
export async function acquireTelegramPollerLease(
  db: Executor,
  input: {
    readonly botId: string
    readonly pollerId: string
    readonly now: Date
    readonly leaseMs: number
  },
): Promise<TelegramPollerLease | null> {
  const until = new Date(input.now.getTime() + input.leaseMs)
  const rows = rowsOf<{ update_offset: string | number | null; offset_updated_at: Date | null }>(
    await db.execute(sql`
      INSERT INTO ${alertTelegramBots} AS b (bot_id, poller_id, poller_lease_expires_at, updated_at)
      VALUES (${input.botId}, ${input.pollerId}, ${until}, ${input.now})
      ON CONFLICT (bot_id) DO UPDATE
         SET poller_id = EXCLUDED.poller_id,
             poller_lease_expires_at = EXCLUDED.poller_lease_expires_at,
             updated_at = EXCLUDED.updated_at
       WHERE b.poller_id IS NULL OR b.poller_id = EXCLUDED.poller_id
          OR b.poller_lease_expires_at <= ${input.now}
      RETURNING b.update_offset, b.offset_updated_at
    `),
  )
  const row = rows[0]
  if (row === undefined) return null
  return {
    offset: row.update_offset === null ? null : Number(row.update_offset),
    offsetUpdatedAt: row.offset_updated_at === null ? null : new Date(row.offset_updated_at),
  }
}

/**
 * Records that every update below `offset` has been handled (`null` forgets
 * the offset). Fenced by the poller's id: a worker that lost the lease writes
 * nothing and learns so from the `false`.
 */
export async function saveTelegramUpdateOffset(
  db: Executor,
  input: {
    readonly botId: string
    readonly pollerId: string
    readonly offset: number | null
    readonly now: Date
  },
): Promise<boolean> {
  const rows = await db
    .update(alertTelegramBots)
    .set({
      updateOffset: input.offset,
      offsetUpdatedAt: input.offset === null ? null : input.now,
      updatedAt: input.now,
    })
    .where(
      and(eq(alertTelegramBots.botId, input.botId), eq(alertTelegramBots.pollerId, input.pollerId)),
    )
    .returning({ botId: alertTelegramBots.botId })
  return rows.length > 0
}

export async function releaseTelegramPollerLease(
  db: Executor,
  input: { readonly botId: string; readonly pollerId: string },
): Promise<void> {
  await db
    .update(alertTelegramBots)
    .set({ pollerId: null, pollerLeaseExpiresAt: null })
    .where(
      and(eq(alertTelegramBots.botId, input.botId), eq(alertTelegramBots.pollerId, input.pollerId)),
    )
}

/** A bot-wide pause, shared by every worker: no Telegram delivery is claimed
 * before `until`. Only ever extended. */
export async function setTelegramBotCooldown(
  db: Executor,
  input: { readonly botId: string; readonly until: Date; readonly now: Date },
): Promise<void> {
  await db.execute(sql`
    INSERT INTO ${alertTelegramBots} AS b (bot_id, cooldown_until, updated_at)
    VALUES (${input.botId}, ${input.until}, ${input.now})
    ON CONFLICT (bot_id) DO UPDATE
       SET cooldown_until = GREATEST(COALESCE(b.cooldown_until, EXCLUDED.cooldown_until),
                                     EXCLUDED.cooldown_until)
  `)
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
          ...(input.occurredAt ? { nextAttemptAt: input.occurredAt } : {}),
        })),
      )
    }
    return { alertId: id }
  })
}

export interface ClaimedAlertDelivery {
  readonly id: string
  /** Names this claim; `settleAlertDelivery` refuses any other. */
  readonly claimToken: string
  readonly alertId: string
  readonly siteId: string
  readonly siteName: string
  readonly siteSlug: string
  readonly event: string
  readonly payload: Record<string, unknown>
  readonly occurredAt: Date
  readonly attempts: number
  /** The channel as it is now, read under its row lock at claim time. */
  readonly channel: AlertChannelRecord | null
}

/** Puts back deliveries whose lease lapsed (a worker died mid-send). Their
 * claim token goes with the lease, so the dead worker's settle, should it
 * ever arrive, matches nothing. */
export async function reclaimExpiredAlertDeliveries(db: Executor, now: Date): Promise<number> {
  const rows = rowsOf<{ id: string }>(
    await db.execute(sql`
      UPDATE ${alertDeliveries}
         SET status = 'pending', lease_expires_at = NULL, claim_token = NULL, updated_at = ${now}
       WHERE status = 'sending' AND lease_expires_at < ${now}
      RETURNING id
    `),
  )
  return rows.length
}

export type ClaimAlertDeliveryResult =
  | { readonly kind: 'claimed'; readonly delivery: ClaimedAlertDelivery }
  /** The channel's hourly ceiling was already reserved in full. */
  | {
      readonly kind: 'suppressed'
      readonly deliveryId: string
      readonly channelKind: AlertChannelKindColumn
      readonly error: 'rate_limited'
    }
  /** Another worker put the channel on cooldown first; look for the next one. */
  | { readonly kind: 'skipped' }

/**
 * Claims **one** due delivery, the moment before it is sent.
 *
 * One at a time, because a lease has to outlast the send it covers and nothing
 * else: twenty deliveries claimed together under one two-minute lease, sent in
 * turn at up to fifteen seconds each, were still being sent after the lease on
 * the last ones had lapsed and another worker had taken them.
 *
 * Everything that decides whether the send may happen is decided here, under
 * the channel's row lock, in the same transaction that takes the claim:
 *
 * - **Capacity is reserved, not observed.** The hourly ceiling counts what the
 *   channel was delivered in the last hour *plus what is being sent or queued
 *   right now*. Two workers holding the lock in turn cannot both take the last
 *   slot, which they could when each counted deliveries and then sent.
 * - **Pacing.** A channel on cooldown is not claimed for, a Telegram claim
 *   starts the chat's next cooldown, and no Telegram delivery is claimed while
 *   the bot itself is cooling down after a flood wait.
 * - **The channel is read now.** The row returned is the locked one, so a
 *   channel paused, removed or stripped of revenue since the alert was
 *   recorded is seen as it is, not as it was.
 *
 * A test send is exempt from the ceiling (and still paced).
 */
export async function claimNextAlertDelivery(
  db: Database,
  input: {
    readonly now: Date
    readonly leaseMs: number
    readonly hourlyLimit: number
    /** The gap after a send to a Telegram chat, by chat kind. */
    readonly telegramPaceMs: { readonly private: number; readonly group: number }
    /** Restricts the claim to one site (tests, and a targeted drain). */
    readonly siteId?: string
  },
): Promise<ClaimAlertDeliveryResult | null> {
  const { now } = input
  const siteFilter = input.siteId === undefined ? sql`` : sql`AND d.site_id = ${input.siteId}::uuid`
  return await db.transaction(async (tx): Promise<ClaimAlertDeliveryResult | null> => {
    const picked = rowsOf<{
      id: string
      alert_id: string
      site_id: string
      channel_id: string | null
      channel_kind: AlertChannelKindColumn
    }>(
      await tx.execute(sql`
        SELECT d.id, d.alert_id, d.site_id, d.channel_id, d.channel_kind
          FROM ${alertDeliveries} d
          LEFT JOIN ${alertChannels} c ON c.id = d.channel_id
         WHERE d.status = 'pending' AND d.next_attempt_at <= ${now}
           AND (c.cooldown_until IS NULL OR c.cooldown_until <= ${now})
           AND (d.channel_kind <> 'telegram' OR NOT EXISTS (
                 SELECT 1 FROM ${alertTelegramBots} b WHERE b.cooldown_until > ${now}))
           ${siteFilter}
         ORDER BY d.next_attempt_at, d.id
         LIMIT 1
         FOR UPDATE OF d SKIP LOCKED
      `),
    )[0]
    if (picked === undefined) return null

    let channel: AlertChannelRecord | null = null
    if (picked.channel_id !== null) {
      const [locked] = await tx
        .select()
        .from(alertChannels)
        .where(eq(alertChannels.id, picked.channel_id))
        .for('update')
      channel = locked ?? null
      // Lost a race for this chat: the worker that held the lock just sent.
      if (channel?.cooldownUntil && channel.cooldownUntil > now) return { kind: 'skipped' }
    }

    const [event] = await tx
      .select()
      .from(alertEvents)
      .where(eq(alertEvents.id, picked.alert_id))
      .limit(1)
    const [site] = await tx
      .select({ name: sites.name, slug: sites.slug })
      .from(sites)
      .where(eq(sites.id, picked.site_id))
      .limit(1)
    if (event === undefined || site === undefined) return null

    if (channel !== null && event.event !== 'test') {
      const since = new Date(now.getTime() - 3_600_000)
      const used = rowsOf<{ n: string }>(
        await tx.execute(sql`
          SELECT count(*)::text AS n FROM ${alertDeliveries}
           WHERE channel_id = ${channel.id}::uuid
             AND (status IN ('sending', 'queued')
                  OR (status = 'delivered' AND delivered_at >= ${since}))
        `),
      )
      if (Number(used[0]?.n ?? 0) >= input.hourlyLimit) {
        await tx
          .update(alertDeliveries)
          .set({ status: 'suppressed', lastError: 'rate_limited', updatedAt: now })
          .where(eq(alertDeliveries.id, picked.id))
        return {
          kind: 'suppressed',
          deliveryId: picked.id,
          channelKind: picked.channel_kind,
          error: 'rate_limited',
        }
      }
    }

    const claimToken = newId()
    const [claimed] = await tx
      .update(alertDeliveries)
      .set({
        status: 'sending',
        claimToken,
        leaseExpiresAt: new Date(now.getTime() + input.leaseMs),
        attempts: sql`${alertDeliveries.attempts} + 1`,
        updatedAt: now,
      })
      .where(eq(alertDeliveries.id, picked.id))
      .returning({ attempts: alertDeliveries.attempts })
    if (channel !== null && channel.kind === 'telegram') {
      const pace =
        channel.detail['chat_type'] === 'private'
          ? input.telegramPaceMs.private
          : input.telegramPaceMs.group
      await tx
        .update(alertChannels)
        .set({ cooldownUntil: new Date(now.getTime() + pace) })
        .where(eq(alertChannels.id, channel.id))
    }
    return {
      kind: 'claimed',
      delivery: {
        id: picked.id,
        claimToken,
        alertId: event.id,
        siteId: picked.site_id,
        siteName: site.name,
        siteSlug: site.slug,
        event: event.event,
        payload: event.payload,
        occurredAt: event.occurredAt,
        attempts: claimed?.attempts ?? 1,
        channel,
      },
    }
  })
}

export type AlertDeliveryResult =
  | { readonly status: 'delivered' }
  /** Email: handed to the outbox for this many recipients, none sent yet. */
  | { readonly status: 'queued'; readonly recipients: number }
  | { readonly status: 'retry'; readonly error: string; readonly nextAttemptAt: Date }
  | { readonly status: 'failed' | 'suppressed'; readonly error: string }

/**
 * Writes the outcome of one send, **for the claim that made it**.
 *
 * The update names the claim token and `status = 'sending'`. A worker whose
 * lease lapsed mid-send, and whose delivery another worker has since claimed
 * and delivered, matches no row: its late "failed, retry" can no longer
 * overwrite the newer success, which settling by id alone allowed. `false`
 * means exactly that — the claim was no longer ours and nothing was written,
 * the channel's status line included.
 *
 * `channelCooldownUntil` carries a provider's flood wait onto the channel, so
 * every other pending delivery of that chat waits it out too.
 */
export async function settleAlertDelivery(
  db: Database,
  input: {
    readonly deliveryId: string
    readonly claimToken: string
    readonly channelId: string | null
    readonly now: Date
    readonly result: AlertDeliveryResult
    readonly channelCooldownUntil?: Date
  },
): Promise<boolean> {
  const { result, now } = input
  return await db.transaction(async (tx) => {
    let status: AlertDeliveryStatusColumn = result.status === 'retry' ? 'pending' : result.status
    let queuedFields: { deliveredAt?: Date; lastError: string | null } = { lastError: null }
    if (result.status === 'queued') {
      // The email drain may already have sent some of these: it runs on its
      // own clock and can take a message the instant it is in the outbox.
      // Whatever it reported is on the row; count it now.
      const [current] = await tx
        .select({ outcomes: alertDeliveries.recipientOutcomes })
        .from(alertDeliveries)
        .where(
          and(
            eq(alertDeliveries.id, input.deliveryId),
            eq(alertDeliveries.claimToken, input.claimToken),
          ),
        )
        .for('update')
      const reached = emailDeliveryStatus(result.recipients, current?.outcomes ?? {})
      status = reached.status
      queuedFields = emailDeliveryFields(reached, now)
    }
    const settled = await tx
      .update(alertDeliveries)
      .set({
        status,
        leaseExpiresAt: null,
        claimToken: null,
        updatedAt: now,
        ...(result.status === 'delivered'
          ? { deliveredAt: now, lastError: null }
          : result.status === 'queued'
            ? { recipients: result.recipients, ...queuedFields }
            : { lastError: result.error }),
        ...(result.status === 'retry' ? { nextAttemptAt: result.nextAttemptAt } : {}),
      })
      .where(
        and(
          eq(alertDeliveries.id, input.deliveryId),
          eq(alertDeliveries.status, 'sending'),
          eq(alertDeliveries.claimToken, input.claimToken),
        ),
      )
      .returning({ id: alertDeliveries.id })
    if (settled.length === 0) return false
    if (input.channelId === null) return true
    const cooldown =
      input.channelCooldownUntil === undefined
        ? {}
        : {
            cooldownUntil: sql`GREATEST(COALESCE(${alertChannels.cooldownUntil}, ${input.channelCooldownUntil}), ${input.channelCooldownUntil})`,
          }
    if (status === 'delivered') {
      await tx
        .update(alertChannels)
        .set({ lastDeliveredAt: now, lastError: null, ...cooldown })
        .where(eq(alertChannels.id, input.channelId))
    } else if (result.status === 'retry' || result.status === 'failed') {
      await tx
        .update(alertChannels)
        .set({ lastError: result.error, ...cooldown })
        .where(eq(alertChannels.id, input.channelId))
    } else if (result.status === 'queued' && status === 'failed') {
      // The email drain settled every recipient first, and none got it: the
      // channel says why, as it does when the email drain settles last.
      await tx
        .update(alertChannels)
        .set({ lastError: queuedFields.lastError, ...cooldown })
        .where(eq(alertChannels.id, input.channelId))
    }
    return true
  })
}

/**
 * Where an email delivery stands, from what the transport has reported for
 * each of the recipients it was queued for: still `queued` while any is
 * outstanding, then `delivered` if anybody got it; `failed` if a transport
 * failure (`email_failed`) or a missing transport (`email_not_configured`) is
 * why nobody did; `suppressed` if alerts were switched off while it waited
 * (`alerts_disabled`) or every recipient had been dropped (left, demoted,
 * opted out) by the time it was sent (`no_recipients`).
 */
function emailDeliveryStatus(
  recipients: number,
  outcomes: Record<string, AlertEmailOutcomeColumn>,
): { status: 'queued' | 'delivered' | 'failed' | 'suppressed'; error: string | null } {
  const values = Object.values(outcomes)
  if (values.length < recipients) return { status: 'queued', error: null }
  if (values.includes('delivered')) return { status: 'delivered', error: null }
  if (values.includes('failed')) return { status: 'failed', error: 'email_failed' }
  if (values.includes('not_configured')) return { status: 'failed', error: 'email_not_configured' }
  if (values.includes('disabled')) return { status: 'suppressed', error: 'alerts_disabled' }
  return { status: 'suppressed', error: 'no_recipients' }
}

const emailDeliveryFields = (
  reached: ReturnType<typeof emailDeliveryStatus>,
  now: Date,
): { deliveredAt?: Date; lastError: string | null } =>
  reached.status === 'delivered'
    ? { deliveredAt: now, lastError: null }
    : { lastError: reached.error }

/**
 * What the email transport did with one recipient of a queued delivery.
 *
 * Keyed by membership, so a message the outbox handed out twice is counted
 * once. When every recipient the delivery was queued for has an outcome the
 * delivery leaves `queued`: `delivered` if anybody got it, `failed` if a
 * transport failure was the reason nobody did, `suppressed` if every recipient
 * had been dropped (left, demoted, opted out) by the time it was sent.
 */
export async function settleAlertEmailRecipient(
  db: Database,
  input: {
    readonly deliveryId: string
    readonly memberId: string
    readonly outcome: AlertEmailOutcomeColumn
    readonly now: Date
  },
): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        status: alertDeliveries.status,
        recipients: alertDeliveries.recipients,
        outcomes: alertDeliveries.recipientOutcomes,
        channelId: alertDeliveries.channelId,
      })
      .from(alertDeliveries)
      .where(eq(alertDeliveries.id, input.deliveryId))
      .for('update')
    if (row === undefined) return
    // A delivery that has reached its end keeps it.
    if (row.status !== 'queued' && row.status !== 'sending' && row.status !== 'pending') return
    // A delivered message stays delivered if the outbox reports it again.
    const previous = row.outcomes[input.memberId]
    const outcomes = {
      ...row.outcomes,
      [input.memberId]: previous === 'delivered' ? previous : input.outcome,
    }
    if (row.status !== 'queued') {
      // The email drain was quicker than the delivery drain: the message went
      // out before the delivery was marked `queued`. The outcome is kept, and
      // `settleAlertDelivery` counts it when it marks the delivery.
      await tx
        .update(alertDeliveries)
        .set({ recipientOutcomes: outcomes })
        .where(eq(alertDeliveries.id, input.deliveryId))
      return
    }
    const reached = emailDeliveryStatus(row.recipients ?? 0, outcomes)
    const { status } = reached
    await tx
      .update(alertDeliveries)
      .set({
        recipientOutcomes: outcomes,
        status,
        updatedAt: input.now,
        ...(status === 'queued' ? {} : emailDeliveryFields(reached, input.now)),
      })
      .where(eq(alertDeliveries.id, input.deliveryId))
    if (row.channelId === null || status === 'queued' || status === 'suppressed') return
    await tx
      .update(alertChannels)
      .set(
        status === 'delivered'
          ? { lastDeliveredAt: input.now, lastError: null }
          : { lastError: reached.error },
      )
      .where(eq(alertChannels.id, row.channelId))
  })
}

export interface AlertBacklog {
  /** Deliveries waiting to be sent, and how long the oldest has been due. */
  readonly pendingDeliveries: number
  readonly oldestPendingSeconds: number
  /** Of those, the ones on a second or later attempt. */
  readonly retryingDeliveries: number
  readonly sendingDeliveries: number
  /** Email handed to the outbox and not yet settled by the transport. */
  readonly queuedDeliveries: number
  /** Enabled rules past their evaluation time, and how far the oldest is behind. */
  readonly dueRules: number
  readonly evaluationLagSeconds: number
}

/** The gauges the worker publishes each minute: two indexed counts. */
export async function readAlertBacklog(db: Executor, now: Date): Promise<AlertBacklog> {
  const [deliveries] = rowsOf<{
    pending: string
    oldest: string | null
    retrying: string
    sending: string
    queued: string
  }>(
    await db.execute(sql`
      SELECT count(*) FILTER (WHERE status = 'pending' AND next_attempt_at <= ${now})::text AS pending,
             extract(epoch FROM ${now}::timestamptz - min(next_attempt_at)
               FILTER (WHERE status = 'pending' AND next_attempt_at <= ${now}))::text AS oldest,
             count(*) FILTER (WHERE status = 'pending' AND attempts > 0)::text AS retrying,
             count(*) FILTER (WHERE status = 'sending')::text AS sending,
             count(*) FILTER (WHERE status = 'queued')::text AS queued
        FROM ${alertDeliveries}
       WHERE status IN ('pending', 'sending', 'queued')
    `),
  )
  const [rules] = rowsOf<{ due: string; oldest: string | null }>(
    await db.execute(sql`
      SELECT count(*)::text AS due,
             extract(epoch FROM ${now}::timestamptz - min(r.next_evaluation_at))::text AS oldest
        FROM ${alertRules} r
        JOIN ${sites} s ON s.id = r.site_id AND s.status = 'active'
       WHERE r.enabled AND r.next_evaluation_at <= ${now}
         AND EXISTS (SELECT 1 FROM ${alertChannels} c WHERE c.site_id = r.site_id AND c.enabled)
    `),
  )
  const seconds = (value: string | null | undefined): number =>
    value === null || value === undefined ? 0 : Math.max(0, Math.round(Number(value)))
  return {
    pendingDeliveries: Number(deliveries?.pending ?? 0),
    oldestPendingSeconds: seconds(deliveries?.oldest),
    retryingDeliveries: Number(deliveries?.retrying ?? 0),
    sendingDeliveries: Number(deliveries?.sending ?? 0),
    queuedDeliveries: Number(deliveries?.queued ?? 0),
    dueRules: Number(rules?.due ?? 0),
    evaluationLagSeconds: seconds(rules?.oldest),
  }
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
    /** Email: how many it was queued for, and how many the transport sent. */
    readonly recipients: number | null
    readonly recipientsDelivered: number | null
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
        recipientsDelivered:
          delivery.recipients === null
            ? null
            : Object.values(delivery.recipientOutcomes).filter((value) => value === 'delivered')
                .length,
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
  // The poll state of a bot this install stopped using a month ago.
  await db
    .delete(alertTelegramBots)
    .where(sql`${alertTelegramBots.updatedAt} < ${new Date(input.now.getTime() - 30 * 86_400_000)}`)
  return removed.length
}

// --- What the evaluator reads -----------------------------------------------------

/**
 * A position in a keyset scan: a timestamp, a provider and an id.
 *
 * The timestamp travels as **text**, exactly as Postgres printed it. A
 * `timestamptz` holds microseconds and a JavaScript `Date` holds milliseconds;
 * a cursor rounded through a `Date` sorts *before* the row it came from, and
 * the scan reads that row again for ever.
 */
export interface AlertFactCursor {
  readonly at: string
  readonly provider: string
  readonly id: string
}

/** The cursor that sits before every fact at or after `instant`. */
export function alertFactCursorAt(instant: Date): AlertFactCursor {
  return { at: instant.toISOString(), provider: '', id: '' }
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
  /** Where this fact sits in the scan. */
  readonly cursor: AlertFactCursor
}

interface ChargeRow {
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
  seen_text: string
}

const chargeFact = (row: ChargeRow): AlertChargeFact => ({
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
  cursor: { at: row.seen_text, provider: row.provider, id: row.object_id },
})

const PAID_CHARGE = sql`(o.normalized->>'status') IN (${sql.join(
  PAID_CHARGE_STATUSES.map((status) => sql`${status}`),
  sql`, `,
)})`

/** The columns of a charge fact, and the invoice hint joined the way the read
 * side joins it — on the charge id, or on the order — so the purchase kind is
 * the dashboard's. */
const CHARGE_SELECT = sql`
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
         o.first_seen_at, o.updated_at::text AS seen_text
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
`

/**
 * Scan by update time so settlement after a pending observation is visible.
 * The alert key deduplicates subsequent updates to the same payment.
 *
 * A **keyset** page: the caller stores the last row's `cursor` and passes it
 * back, so each fact is read once however many share a timestamp. The scan
 * this replaces took the oldest hundred of a fixed window every tick; a
 * hundred and one charges written under one timestamp left the last one
 * unread for as long as the window held.
 *
 * The filters are in the statement, so a fact that will never be announced (a
 * failed charge, a backfilled one from last year) takes no room in a page and
 * the cursor moves past it. A page shorter than `limit` means the scan reached
 * `seenBefore`.
 */
export async function listAlertCharges(
  db: Executor,
  input: {
    readonly siteId: string
    readonly after: AlertFactCursor
    readonly seenBefore: Date
    readonly occurredFrom: Date
    readonly limit: number
  },
): Promise<AlertChargeFact[]> {
  const rows = rowsOf<ChargeRow>(
    await db.execute(sql`
      ${CHARGE_SELECT}
       WHERE o.site_id = ${input.siteId}::uuid
         AND o.object_kind = 'charge'
         AND (o.updated_at, o.provider, o.object_id)
             > (${input.after.at}::timestamptz, ${input.after.provider}, ${input.after.id})
         AND o.updated_at < ${input.seenBefore}
         AND ${PAID_CHARGE}
         AND (o.normalized->>'occurred_at')::timestamptz >= ${input.occurredFrom}
       ORDER BY o.updated_at, o.provider, o.object_id
       LIMIT ${input.limit}
    `),
  )
  return rows.map(chargeFact)
}

/** Charges by key, as they are now: the ones the evaluator read earlier and is
 * holding until their invoice hint or their attribution arrives. A charge that
 * is no longer paid is simply absent. */
export async function listAlertChargesByKey(
  db: Executor,
  input: {
    readonly siteId: string
    readonly keys: readonly { readonly provider: string; readonly objectId: string }[]
  },
): Promise<AlertChargeFact[]> {
  if (input.keys.length === 0) return []
  const pairs = sql.join(
    input.keys.map((key) => sql`(${key.provider}, ${key.objectId})`),
    sql`, `,
  )
  const rows = rowsOf<ChargeRow>(
    await db.execute(sql`
      ${CHARGE_SELECT}
       WHERE o.site_id = ${input.siteId}::uuid
         AND o.object_kind = 'charge'
         AND (o.provider, o.object_id) IN (${pairs})
         AND ${PAID_CHARGE}
    `),
  )
  return rows.map(chargeFact)
}

export interface AlertSubscriptionFact {
  readonly provider: string
  readonly subscriptionId: string
  readonly normalized: Record<string, unknown>
  readonly firstSeenAt: Date
  readonly updatedAt: Date
  /** The product name of the latest charge of this subscription, if any. */
  readonly productName: string
  readonly cursor: AlertFactCursor
}

/** The next page of subscription heads after `after`, in `(updated_at,
 * provider, subscription_id)` order, with a product name borrowed from their
 * newest charge (a subscription head carries product ids only). A head that
 * changes again moves forward in this order and is read again; the dedupe key
 * of what it would announce is what keeps that to one alert. */
export async function listAlertSubscriptions(
  db: Executor,
  input: {
    readonly siteId: string
    readonly after: AlertFactCursor
    readonly updatedBefore: Date
    readonly limit: number
  },
): Promise<AlertSubscriptionFact[]> {
  const rows = rowsOf<{
    provider: string
    subscription_id: string
    normalized: Record<string, unknown>
    first_seen_at: Date | string
    updated_at: Date | string
    updated_text: string
    product_name: string | null
  }>(
    await db.execute(sql`
      SELECT s.provider, s.subscription_id, s.normalized, s.first_seen_at, s.updated_at,
             s.updated_at::text AS updated_text,
             (SELECT o.normalized->>'product_name'
                FROM revenue_objects o
               WHERE o.site_id = s.site_id AND o.provider = s.provider
                 AND o.object_kind = 'charge'
                 AND o.normalized->>'subscription_id' = s.subscription_id
               ORDER BY o.first_seen_at DESC LIMIT 1) AS product_name
        FROM revenue_subscriptions s
       WHERE s.site_id = ${input.siteId}::uuid
         AND (s.updated_at, s.provider, s.subscription_id)
             > (${input.after.at}::timestamptz, ${input.after.provider}, ${input.after.id})
         AND s.updated_at < ${input.updatedBefore}
       ORDER BY s.updated_at, s.provider, s.subscription_id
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
    cursor: { at: row.updated_text, provider: row.provider, id: row.subscription_id },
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

/**
 * The outbox topic every email shares. The integrations package owns the
 * name (`EMAIL_OUTBOX_TOPIC`) and this package may not import it; a unit test
 * holds the two equal.
 */
export const ALERT_EMAIL_OUTBOX_TOPIC = 'email.send'

export interface EnqueueAlertEmailInput {
  readonly siteId: string
  /** The message as the mail drain reads it: `kind: 'alert'` and the
   * reference naming this site (`alertEmailRefJson`). */
  readonly payload: Record<string, unknown>
  readonly idempotencyKey: string
}

/**
 * Queue one rendered alert email, unless the site is being deleted.
 *
 * The message carries the site's name and numbers and sits in an outbox that
 * belongs to no site, so a deletion has to be able to say that it removed
 * every one (`alert_email_outbox`) and that no more can arrive. This is the
 * second half. The site row is read `FOR SHARE` in the insert's own
 * transaction, which conflicts with the `FOR UPDATE` `startSiteDeletion`
 * holds while it flips the site: either this commits first, and the row is
 * there for the purge to remove, or it waits, sees `deleting`, and queues
 * nothing. A delivery claimed a moment before the deletion started is the
 * case that needs it; the claim cannot fence it, because the send that
 * follows is outside the claim's transaction.
 *
 * False when nothing was queued because the site is not live. A repeated key
 * is the same message again and answers true.
 */
export async function enqueueAlertEmail(
  db: Database,
  input: EnqueueAlertEmailInput,
): Promise<boolean> {
  return await db.transaction(async (tx) => {
    const locked = await tx.execute(sql`
      SELECT status FROM ${sites} WHERE id = ${input.siteId}::uuid FOR SHARE
    `)
    const site = (locked as unknown as { rows: { status: SiteStatus }[] }).rows[0]
    if (!site || site.status === 'deleting' || site.status === 'deleted') return false
    await enqueueOutbox(tx, {
      topic: ALERT_EMAIL_OUTBOX_TOPIC,
      payload: input.payload,
      idempotencyKey: input.idempotencyKey,
    })
    return true
  })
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
