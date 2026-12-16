import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { createdAt, idColumn, instant, primaryId, updatedAt } from './_shared.ts'
import { siteMembers, sites } from './sites.ts'

/**
 * Alerts (mirror of migration 0057). The SQL file carries the reasoning.
 */

export type AlertRuleKindColumn =
  'revenue' | 'tracking_stopped' | 'traffic_anomaly' | 'goal' | 'summary'
export type AlertChannelKindColumn = 'telegram' | 'email' | 'webhook'
/**
 * What became of one recipient of a queued alert email (`recipient_outcomes`):
 * `delivered` to a relay, `dropped` (no longer allowed it), `failed` at the
 * relay, `not_configured` (the install has no mail transport, so it was never
 * sent) or `disabled` (`ALERTS_ENABLED=false` while it was queued).
 */
export type AlertEmailOutcomeColumn =
  'delivered' | 'dropped' | 'failed' | 'not_configured' | 'disabled'

export type AlertDeliveryStatusColumn =
  'pending' | 'sending' | 'queued' | 'delivered' | 'failed' | 'suppressed'

export const alertRules = pgTable(
  'alert_rules',
  {
    siteId: idColumn('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<AlertRuleKindColumn>().notNull(),
    enabled: boolean('enabled').notNull(),
    settings: jsonb('settings').$type<Record<string, unknown>>().notNull().default({}),
    channelIds: uuid('channel_ids').array(),
    state: jsonb('state').$type<Record<string, unknown>>().notNull().default({}),
    armedAt: instant('armed_at').notNull().defaultNow(),
    evaluatedAt: instant('evaluated_at'),
    version: bigint('version', { mode: 'number' }).notNull().default(1),
    nextEvaluationAt: instant('next_evaluation_at').notNull().defaultNow(),
    claimToken: uuid('claim_token'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.siteId, t.kind] }),
    index('alert_rules_due_idx')
      .on(t.nextEvaluationAt)
      .where(sql`enabled`),
    check('alert_rules_version_check', sql`${t.version} >= 1`),
    check(
      'alert_rules_kind_check',
      sql`${t.kind} IN ('revenue', 'tracking_stopped', 'traffic_anomaly', 'goal', 'summary')`,
    ),
    check('alert_rules_settings_object_check', sql`jsonb_typeof(${t.settings}) = 'object'`),
    check('alert_rules_state_object_check', sql`jsonb_typeof(${t.state}) = 'object'`),
  ],
)

export const alertChannels = pgTable(
  'alert_channels',
  {
    id: primaryId(),
    siteId: idColumn('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<AlertChannelKindColumn>().notNull(),
    label: text('label').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    includeRevenue: boolean('include_revenue').notNull().default(false),
    encryptedSecret: text('encrypted_secret'),
    keyVersion: text('key_version'),
    detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default({}),
    lastDeliveredAt: instant('last_delivered_at'),
    lastError: text('last_error'),
    cooldownUntil: instant('cooldown_until'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('alert_channels_site_idx').on(t.siteId),
    uniqueIndex('alert_channels_site_email_key')
      .on(t.siteId)
      .where(sql`kind = 'email'`),
    index('alert_channels_key_version_idx')
      .on(t.keyVersion)
      .where(sql`key_version IS NOT NULL`),
    check('alert_channels_kind_check', sql`${t.kind} IN ('telegram', 'email', 'webhook')`),
    check('alert_channels_label_check', sql`char_length(${t.label}) BETWEEN 1 AND 128`),
    check(
      'alert_channels_key_version_check',
      sql`(${t.encryptedSecret} IS NULL) = (${t.keyVersion} IS NULL)`,
    ),
    check(
      'alert_channels_secret_check',
      sql`${t.kind} = 'email' OR ${t.encryptedSecret} IS NOT NULL`,
    ),
    check('alert_channels_detail_object_check', sql`jsonb_typeof(${t.detail}) = 'object'`),
  ],
)

export const alertEmailRecipients = pgTable(
  'alert_email_recipients',
  {
    memberId: idColumn('member_id')
      .primaryKey()
      .references(() => siteMembers.id, { onDelete: 'cascade' }),
    siteId: idColumn('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [index('alert_email_recipients_site_idx').on(t.siteId)],
)

export const alertTelegramLinks = pgTable(
  'alert_telegram_links',
  {
    id: primaryId(),
    siteId: idColumn('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    includeRevenue: boolean('include_revenue').notNull().default(false),
    status: text('status').$type<'pending' | 'connected'>().notNull().default('pending'),
    expiresAt: instant('expires_at').notNull(),
    channelId: idColumn('channel_id').references(() => alertChannels.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    completedAt: instant('completed_at'),
  },
  (t) => [
    unique('alert_telegram_links_code_hash_key').on(t.codeHash),
    index('alert_telegram_links_pending_idx')
      .on(t.expiresAt)
      .where(sql`status = 'pending'`),
    check('alert_telegram_links_status_check', sql`${t.status} IN ('pending', 'connected')`),
  ],
)

export const alertEvents = pgTable(
  'alert_events',
  {
    id: primaryId(),
    siteId: idColumn('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    event: text('event').notNull(),
    dedupeKey: text('dedupe_key').notNull(),
    title: text('title').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
    isRevenue: boolean('is_revenue').notNull().default(false),
    occurredAt: instant('occurred_at').notNull().defaultNow(),
  },
  (t) => [
    unique('alert_events_dedupe_key').on(t.siteId, t.dedupeKey),
    index('alert_events_site_occurred_idx').on(t.siteId, t.occurredAt.desc(), t.id.desc()),
    index('alert_events_occurred_idx').on(t.occurredAt),
    check('alert_events_title_check', sql`char_length(${t.title}) BETWEEN 1 AND 300`),
    check('alert_events_payload_object_check', sql`jsonb_typeof(${t.payload}) = 'object'`),
  ],
)

export const alertDeliveries = pgTable(
  'alert_deliveries',
  {
    id: primaryId(),
    alertId: idColumn('alert_id')
      .notNull()
      .references(() => alertEvents.id, { onDelete: 'cascade' }),
    siteId: idColumn('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    channelId: idColumn('channel_id').references(() => alertChannels.id, { onDelete: 'set null' }),
    channelKind: text('channel_kind').$type<AlertChannelKindColumn>().notNull(),
    channelLabel: text('channel_label').notNull(),
    status: text('status').$type<AlertDeliveryStatusColumn>().notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: instant('next_attempt_at').notNull().defaultNow(),
    leaseExpiresAt: instant('lease_expires_at'),
    claimToken: uuid('claim_token'),
    lastError: text('last_error'),
    recipients: integer('recipients'),
    recipientOutcomes: jsonb('recipient_outcomes')
      .$type<Record<string, AlertEmailOutcomeColumn>>()
      .notNull()
      .default({}),
    deliveredAt: instant('delivered_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('alert_deliveries_alert_channel_key').on(t.alertId, t.channelId),
    index('alert_deliveries_due_idx')
      .on(t.nextAttemptAt)
      .where(sql`status = 'pending'`),
    index('alert_deliveries_lease_idx')
      .on(t.leaseExpiresAt)
      .where(sql`status = 'sending'`),
    index('alert_deliveries_alert_idx').on(t.alertId),
    index('alert_deliveries_channel_recent_idx')
      .on(t.channelId, t.deliveredAt)
      .where(sql`status = 'delivered'`),
    index('alert_deliveries_channel_reserved_idx')
      .on(t.channelId)
      .where(sql`status IN ('sending', 'queued')`),
    index('alert_deliveries_site_idx').on(t.siteId),
    check('alert_deliveries_kind_check', sql`${t.channelKind} IN ('telegram', 'email', 'webhook')`),
    check(
      'alert_deliveries_status_check',
      sql`${t.status} IN ('pending', 'sending', 'queued', 'delivered', 'failed', 'suppressed')`,
    ),
    check(
      'alert_deliveries_claim_check',
      sql`(${t.status} = 'sending') = (${t.claimToken} IS NOT NULL)`,
    ),
    check(
      'alert_deliveries_outcomes_object_check',
      sql`jsonb_typeof(${t.recipientOutcomes}) = 'object'`,
    ),
    check(
      'alert_deliveries_lease_check',
      sql`(${t.status} = 'sending') = (${t.leaseExpiresAt} IS NOT NULL)`,
    ),
    check('alert_deliveries_attempts_check', sql`${t.attempts} >= 0`),
  ],
)

export const alertTelegramBots = pgTable(
  'alert_telegram_bots',
  {
    botId: text('bot_id').primaryKey(),
    updateOffset: bigint('update_offset', { mode: 'number' }),
    offsetUpdatedAt: instant('offset_updated_at'),
    pollerId: text('poller_id'),
    pollerLeaseExpiresAt: instant('poller_lease_expires_at'),
    cooldownUntil: instant('cooldown_until'),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('alert_telegram_bots_id_check', sql`${t.botId} ~ '^[0-9]{3,20}$'`),
    check(
      'alert_telegram_bots_lease_check',
      sql`(${t.pollerId} IS NULL) = (${t.pollerLeaseExpiresAt} IS NULL)`,
    ),
  ],
)
