import {
  ALERT_CHANNEL_HOURLY_LIMIT,
  ALERT_DELIVERY_MAX_ATTEMPTS,
  TELEGRAM_GROUP_CHAT_PACE_MS,
  TELEGRAM_PRIVATE_CHAT_PACE_MS,
  alertChannelAad,
  alertPayloadForChannel,
  alertRetryDelayMs,
  composeAlertMessage,
  isAlertEvent,
  isRevenueAlertEvent,
  renderAlertEmail,
  renderAlertTelegram,
  webhookPayloadFor,
  type AlertEvent,
} from '@openanalytics/domain'
import {
  alertEmailRefJson,
  type AlertEmailRef,
  type AlertWebhookSender,
  type CredentialVault,
} from '@openanalytics/integrations'
import type { Logger, Metrics } from '@openanalytics/observability'
import {
  claimNextAlertDelivery,
  enqueueAlertEmail,
  listAlertEmailRecipients,
  reclaimExpiredAlertDeliveries,
  replaceAlertChannelSecret,
  setTelegramBotCooldown,
  settleAlertDelivery,
  type AlertDeliveryResult,
  type AlertEmailRecipient,
  type ClaimAlertDeliveryResult,
  type ClaimedAlertDelivery,
  type Database,
} from '@openanalytics/postgres'
import { startIdleBackoffLoop } from '../idle-backoff.ts'
import { alertErrorFields } from './errors.ts'
import { ALERT_METRICS } from './metrics.ts'
import type { TelegramBotResolver } from './telegram-bot.ts'

/**
 * The alert delivery drain (Postgres migration 0057).
 *
 * Every few seconds it takes due deliveries **one at a time**: claim one,
 * send it, settle it, claim the next. A failure is a category on the row —
 * `rate_limited`, `chat_unavailable`, `blocked_address`, `webhook_5xx` — never
 * a provider's message, and never a chat id, an address, a URL or a secret in
 * a log line (a thrown error is logged as `alertErrorFields`, not as itself).
 *
 * - **The lease covers one send.** A claim is made the moment before its send
 *   and holds a sixty-second lease, against sends bounded at fifteen seconds
 *   (Telegram) and ten (a webhook, DNS included). The settle names the claim's
 *   token, so if a lease does lapse and another worker takes the delivery, the
 *   first worker's late result is discarded rather than written over the
 *   second's.
 * - **The channel is checked at the claim, not at the recording.** The claim
 *   returns the channel as it is now and reserves its hourly capacity under
 *   the channel's row lock (`claimNextAlertDelivery`), so a paused channel,
 *   one stripped of revenue, or one already at its ceiling is seen as such by
 *   every worker.
 * - **Retries are scheduled from when the attempt ended**, not from when the
 *   tick began: `alertRetryDelayMs` (30s, 2m, 10m, 30m, 2h) up to
 *   `ALERT_DELIVERY_MAX_ATTEMPTS`, then `failed`. Telegram's flood wait
 *   (`retry_after`) replaces the schedule when it is longer, is counted from
 *   the moment Telegram said it, and is put on the channel so the chat's other
 *   pending deliveries wait it out too; the bot as a whole pauses a second.
 * - **Email** goes through the existing outbox, one message per opted-in owner
 *   or admin, and the delivery is `queued` — not `delivered` — until the email
 *   drain has dealt with each one. The queued message carries no address: the
 *   drain reads it, and whether the member may still receive the message, the
 *   moment before it sends. A revenue alert goes to owners only; a summary's
 *   revenue lines likewise.
 * - **Telegram** groups that became supergroups are followed: the new chat id
 *   is re-encrypted onto the channel and the delivery retried at once.
 */

/**
 * The wait between turns: 5 s after a turn that delivered something, then
 * 15 s, then 30 s for as long as nothing is due (`startIdleBackoffLoop`).
 *
 * So a delivery this loop was not told about waits at most 30 s for an idle
 * worker to see it: a test message queued by the api, an alert another
 * worker recorded, a retry whose time came. An alert this worker's own
 * evaluator records does not wait at all, because the evaluator wakes the
 * loop. Before this the loop asked every 5 s, which on an install with no
 * alert pending was 52 statements a minute that found nothing.
 */
const DEFAULT_DELAYS_MS = [5_000, 15_000, 30_000] as const
/**
 * How often expired leases are looked for. A lease is a minute long, so a
 * delivery whose worker died mid-send is picked up between one and two
 * minutes later, plus the wait above; looking on every turn bought nothing
 * but an UPDATE that matched no row.
 */
const RECLAIM_INTERVAL_MS = 60_000
/** One send's lease. Every send is bounded well inside it. */
const LEASE_MS = 60_000
/** Deliveries one tick takes before yielding, and how long it may run. */
const BATCH = 20
const TICK_BUDGET_MS = 45_000
/** The bot-wide breather after any flood wait, across every worker. */
const BOT_COOLDOWN_MS = 1_000
const SUMMARY_EVENTS: readonly AlertEvent[] = ['summary_daily', 'summary_weekly']

export interface AlertEmailToQueue {
  readonly ref: AlertEmailRef
  readonly subject: string
  readonly html: string
  readonly text: string
}

export interface AlertsDeliveryStore {
  reclaim(now: Date): Promise<number>
  claim(now: Date): Promise<ClaimAlertDeliveryResult | null>
  /** False when the claim was no longer ours: nothing was written. */
  settle(input: {
    deliveryId: string
    claimToken: string
    channelId: string | null
    now: Date
    result: AlertDeliveryResult
    channelCooldownUntil?: Date
  }): Promise<boolean>
  recipients(siteId: string): Promise<AlertEmailRecipient[]>
  /** False when nothing was queued because the site is being deleted. */
  enqueueEmail(email: AlertEmailToQueue, idempotencyKey: string): Promise<boolean>
  replaceSecret(channelId: string, stored: string, keyVersion: string): Promise<void>
  coolBotDown(botId: string, until: Date, now: Date): Promise<void>
}

export function createAlertsDeliveryStore(db: Database): AlertsDeliveryStore {
  return {
    reclaim: (now) => reclaimExpiredAlertDeliveries(db, now),
    claim: (now) =>
      claimNextAlertDelivery(db, {
        now,
        leaseMs: LEASE_MS,
        hourlyLimit: ALERT_CHANNEL_HOURLY_LIMIT,
        telegramPaceMs: {
          private: TELEGRAM_PRIVATE_CHAT_PACE_MS,
          group: TELEGRAM_GROUP_CHAT_PACE_MS,
        },
      }),
    settle: (input) => settleAlertDelivery(db, input),
    recipients: (siteId) => listAlertEmailRecipients(db, siteId),
    // Fenced on the site: a rendered message is not left in the outbox of a
    // site whose deletion has started (`enqueueAlertEmail`).
    enqueueEmail: (email, idempotencyKey) =>
      enqueueAlertEmail(db, {
        siteId: email.ref.siteId,
        // No address: the email drain reads it when it sends.
        payload: {
          kind: 'alert',
          to: '',
          subject: email.subject,
          html: email.html,
          text: email.text,
          alert: alertEmailRefJson(email.ref),
        },
        idempotencyKey,
      }),
    replaceSecret: (channelId, stored, keyVersion) =>
      replaceAlertChannelSecret(db, { channelId, stored, keyVersion }),
    coolBotDown: (botId, until, now) => setTelegramBotCooldown(db, { botId, until, now }),
  }
}

export interface AlertsDeliveryDeps {
  readonly store: AlertsDeliveryStore
  readonly vault: CredentialVault | undefined
  readonly telegram: TelegramBotResolver
  readonly webhook: AlertWebhookSender
  readonly logger: Logger
  readonly metrics?: Metrics
  readonly appBaseUrl: string | undefined
  readonly now?: () => Date
}

type SendResult =
  | { readonly kind: 'delivered' }
  | { readonly kind: 'queued'; readonly recipients: number }
  | {
      readonly kind: 'retry'
      readonly error: string
      /** A wait the provider asked for; `0` is "retry now". */
      readonly afterMs?: number
      /** The provider's flood wait, to put on the channel and the bot. */
      readonly flood?: { readonly ms: number; readonly botId: string }
    }
  | { readonly kind: 'failed'; readonly error: string }
  | { readonly kind: 'suppressed'; readonly error: string }

function readSecret(
  vault: CredentialVault | undefined,
  delivery: ClaimedAlertDelivery,
): Record<string, unknown> | 'no_keyring' | 'credential_undecryptable' {
  const channel = delivery.channel
  if (channel === null || channel.encryptedSecret === null) return 'credential_undecryptable'
  if (vault === undefined) return 'no_keyring'
  const outcome = vault.decrypt(
    channel.encryptedSecret,
    alertChannelAad({ siteId: channel.siteId, channelId: channel.id }),
  )
  if (!outcome.ok) return 'credential_undecryptable'
  try {
    const parsed = JSON.parse(outcome.plaintext) as unknown
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : 'credential_undecryptable'
  } catch {
    return 'credential_undecryptable'
  }
}

async function send(deps: AlertsDeliveryDeps, delivery: ClaimedAlertDelivery): Promise<SendResult> {
  // The channel as the claim read it, under its row lock, a moment ago.
  const channel = delivery.channel
  if (channel === null) return { kind: 'failed', error: 'channel_removed' }
  if (!isAlertEvent(delivery.event)) return { kind: 'failed', error: 'invalid_alert' }
  const event: AlertEvent = delivery.event
  if (!channel.enabled && event !== 'test') return { kind: 'suppressed', error: 'channel_disabled' }
  const revenue = isRevenueAlertEvent(event)
  // An owner may have taken revenue off the channel since the alert was routed.
  if (revenue && channel.kind !== 'email' && !channel.includeRevenue) {
    return { kind: 'suppressed', error: 'revenue_not_allowed' }
  }
  const site = { id: delivery.siteId, name: delivery.siteName, slug: delivery.siteSlug }
  const compose = (includeRevenue: boolean) =>
    composeAlertMessage({
      event,
      payload: alertPayloadForChannel(event, delivery.payload, includeRevenue),
      site,
      appBaseUrl: deps.appBaseUrl,
      includeRevenue,
    })

  switch (channel.kind) {
    case 'telegram': {
      const secret = readSecret(deps.vault, delivery)
      if (typeof secret === 'string') return { kind: 'retry', error: secret }
      const chatId = typeof secret['chat_id'] === 'string' ? secret['chat_id'] : null
      if (chatId === null) return { kind: 'failed', error: 'credential_undecryptable' }
      const bot = await deps.telegram()
      if (bot === null) return { kind: 'retry', error: 'telegram_not_configured' }
      const outcome = await bot.client.sendMessage({
        chatId,
        text: renderAlertTelegram(compose(channel.includeRevenue)),
      })
      if (outcome.ok) return { kind: 'delivered' }
      switch (outcome.reason) {
        case 'migrated': {
          if (outcome.migrateToChatId !== undefined && deps.vault !== undefined) {
            const encrypted = deps.vault.encrypt(
              JSON.stringify({ chat_id: outcome.migrateToChatId }),
              alertChannelAad({ siteId: channel.siteId, channelId: channel.id }),
            )
            await deps.store.replaceSecret(channel.id, encrypted.stored, encrypted.keyVersion)
            deps.logger.info('alert_telegram_chat_migrated', { channel_id: channel.id })
          }
          return { kind: 'retry', error: 'chat_migrated', afterMs: 0 }
        }
        case 'rate_limited': {
          const ms = (outcome.retryAfterSeconds ?? 30) * 1000
          return {
            kind: 'retry',
            error: 'rate_limited',
            afterMs: ms,
            flood: { ms, botId: bot.botId },
          }
        }
        case 'chat_unavailable':
          return { kind: 'failed', error: 'chat_unavailable' }
        case 'invalid':
          return { kind: 'failed', error: 'telegram_rejected' }
        case 'unauthorized':
          return { kind: 'retry', error: 'telegram_token_rejected' }
        default:
          return { kind: 'retry', error: 'telegram_unavailable' }
      }
    }
    case 'webhook': {
      const secret = readSecret(deps.vault, delivery)
      if (typeof secret === 'string') return { kind: 'retry', error: secret }
      const url = typeof secret['url'] === 'string' ? secret['url'] : null
      const signing = typeof secret['secret'] === 'string' ? secret['secret'] : null
      if (url === null || signing === null)
        return { kind: 'failed', error: 'credential_undecryptable' }
      const message = compose(channel.includeRevenue)
      const body = JSON.stringify(
        webhookPayloadFor({
          alertId: delivery.alertId,
          deliveryId: delivery.id,
          event,
          occurredAt: delivery.occurredAt,
          message,
          payload: alertPayloadForChannel(event, delivery.payload, channel.includeRevenue),
        }),
      )
      const outcome = await deps.webhook({
        url,
        secret: signing,
        body,
        deliveryId: delivery.id,
        event,
      })
      if (outcome.ok) return { kind: 'delivered' }
      const error =
        outcome.status !== undefined
          ? `webhook_${String(outcome.status)}`
          : `webhook_${outcome.reason}`
      return outcome.retryable ? { kind: 'retry', error } : { kind: 'failed', error }
    }
    case 'email': {
      const all = await deps.store.recipients(delivery.siteId)
      // Revenue is owner-only: an admin who opted in gets every other alert.
      const recipients = revenue ? all.filter((r) => r.role === 'owner') : all
      if (recipients.length === 0) return { kind: 'suppressed', error: 'no_recipients' }
      for (const recipient of recipients) {
        const owner = recipient.role === 'owner'
        const rendered = renderAlertEmail(compose(owner))
        const queued = await deps.store.enqueueEmail(
          {
            ref: {
              deliveryId: delivery.id,
              siteId: delivery.siteId,
              memberId: recipient.memberId,
              // What the email drain must see again before it sends: this
              // message has money in it, so its reader must still be an owner.
              revenue: revenue || (owner && SUMMARY_EVENTS.includes(event)),
            },
            subject: rendered.subject,
            html: rendered.html,
            text: rendered.text,
          },
          // Stable per (delivery, member): a reclaimed delivery queues nothing twice.
          `alert:${delivery.id}:${recipient.memberId}`,
        )
        // The site's deletion started after this delivery was claimed. Nothing
        // was queued for this recipient and nothing will be for the rest; what
        // an earlier recipient got queued goes with the site's purge.
        if (!queued) return { kind: 'suppressed', error: 'site_deleting' }
      }
      return { kind: 'queued', recipients: recipients.length }
    }
  }
}

export interface DeliverResult {
  readonly claimed: number
  readonly delivered: number
  readonly queued: number
  readonly suppressed: number
}

export async function deliverAlertsOnce(
  deps: AlertsDeliveryDeps & {
    /** False skips the expired-lease sweep this turn. Default true. */
    readonly reclaim?: boolean
  },
): Promise<DeliverResult> {
  const clock = () => deps.now?.() ?? new Date()
  const startedAt = clock()
  const reclaimed = deps.reclaim === false ? 0 : await deps.store.reclaim(startedAt)
  if (reclaimed > 0) {
    deps.logger.warn('alert_delivery_leases_reclaimed', { deliveries: reclaimed })
    deps.metrics?.increment(ALERT_METRICS.deliveryLeaseReclaimed, {}, reclaimed)
  }
  let claimed = 0
  let delivered = 0
  let queued = 0
  let suppressed = 0
  // Bounded twice over, so one tick cannot run for ever on a channel a
  // cooldown keeps handing back (`skipped`).
  for (let looked = 0; looked < BATCH * 2 && claimed < BATCH; looked += 1) {
    const now = clock()
    if (now.getTime() - startedAt.getTime() > TICK_BUDGET_MS) break
    const next = await deps.store.claim(now)
    if (next === null) break
    if (next.kind === 'skipped') continue
    if (next.kind === 'suppressed') {
      suppressed += 1
      deps.metrics?.increment(ALERT_METRICS.deliveryAttempts, { outcome: 'suppressed' })
      deps.logger.info('alert_delivery_not_delivered', {
        delivery_id: next.deliveryId,
        channel_kind: next.channelKind,
        status: 'suppressed',
        error: next.error,
      })
      continue
    }
    const delivery = next.delivery
    claimed += 1

    let result: SendResult
    try {
      result = await send(deps, delivery)
    } catch (err) {
      // The category and the delivery, never the error: a failed statement's
      // message carries its parameters, which here are an email's contents.
      deps.logger.warn('alert_delivery_errored', {
        delivery_id: delivery.id,
        channel_kind: delivery.channel?.kind ?? null,
        ...alertErrorFields(err),
        retryable: true,
      })
      result = { kind: 'retry', error: 'internal' }
    }
    // When the attempt ended, which is what a retry is counted from: a send
    // can take fifteen seconds, and the tick began before the one before it.
    const completedAt = clock()

    let settled: AlertDeliveryResult
    let channelCooldownUntil: Date | undefined
    if (result.kind === 'delivered') {
      settled = { status: 'delivered' }
    } else if (result.kind === 'queued') {
      settled = { status: 'queued', recipients: result.recipients }
    } else if (result.kind === 'retry') {
      if (result.flood !== undefined) {
        channelCooldownUntil = new Date(completedAt.getTime() + result.flood.ms)
        try {
          await deps.store.coolBotDown(
            result.flood.botId,
            new Date(completedAt.getTime() + Math.min(result.flood.ms, BOT_COOLDOWN_MS)),
            completedAt,
          )
        } catch (err) {
          deps.logger.warn('alert_telegram_cooldown_not_saved', { ...alertErrorFields(err) })
        }
      }
      if (delivery.attempts >= ALERT_DELIVERY_MAX_ATTEMPTS) {
        settled = { status: 'failed', error: result.error }
      } else {
        // `afterMs: 0` is "retry now" (a followed supergroup migration);
        // otherwise the schedule, or a longer wait the provider asked for.
        const wait =
          result.afterMs === 0
            ? 0
            : Math.max(result.afterMs ?? 0, alertRetryDelayMs(delivery.attempts))
        settled = {
          status: 'retry',
          error: result.error,
          nextAttemptAt: new Date(completedAt.getTime() + wait),
        }
      }
    } else {
      settled = { status: result.kind, error: result.error }
    }

    const applied = await deps.store.settle({
      deliveryId: delivery.id,
      claimToken: delivery.claimToken,
      channelId: delivery.channel?.id ?? null,
      now: completedAt,
      result: settled,
      ...(channelCooldownUntil === undefined ? {} : { channelCooldownUntil }),
    })
    if (!applied) {
      // The lease lapsed mid-send and another worker took the delivery. Its
      // result stands; ours is dropped.
      deps.metrics?.increment(ALERT_METRICS.deliveryClaimLost)
      deps.logger.warn('alert_delivery_claim_lost', {
        delivery_id: delivery.id,
        channel_kind: delivery.channel?.kind ?? null,
        attempted: settled.status,
      })
      continue
    }
    deps.metrics?.increment(ALERT_METRICS.deliveryAttempts, { outcome: settled.status })
    if (settled.status === 'delivered') delivered += 1
    else if (settled.status === 'queued') queued += 1
    else {
      if (settled.status === 'suppressed') suppressed += 1
      // Categories and ids only: never a chat id, an address or a URL.
      deps.logger.info('alert_delivery_not_delivered', {
        delivery_id: delivery.id,
        channel_kind: delivery.channel?.kind ?? null,
        status: settled.status,
        error: settled.error,
        attempts: delivery.attempts,
      })
    }
  }
  return { claimed, delivered, queued, suppressed }
}

export function startAlertsDelivery(
  deps: AlertsDeliveryDeps & {
    /** The waits of `startIdleBackoffLoop`. Default 5 s, 15 s, 30 s. */
    readonly delaysMs?: readonly [number, ...number[]]
  },
): {
  stop(): Promise<void>
  /** Look for a delivery now: an alert was just recorded. */
  wake(): void
} {
  let lastReclaimAt = Number.NEGATIVE_INFINITY
  return startIdleBackoffLoop({
    delaysMs: deps.delaysMs ?? DEFAULT_DELAYS_MS,
    tick: async () => {
      const startedAt = performance.now()
      const reclaim = startedAt - lastReclaimAt >= RECLAIM_INTERVAL_MS
      const result = await deliverAlertsOnce({ ...deps, reclaim })
      // Only once the sweep has run: a turn that failed looks again next time.
      if (reclaim) lastReclaimAt = startedAt
      if (result.claimed > 0 || result.suppressed > 0) {
        deps.logger.info('alert_deliveries_drained', { ...result })
        return true
      }
      return false
    },
    onError: (err) => {
      deps.logger.error('alert_delivery_drain_failed', {
        ...alertErrorFields(err),
        retryable: true,
      })
    },
  })
}
