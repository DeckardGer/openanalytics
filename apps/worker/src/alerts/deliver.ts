import {
  ALERT_CHANNEL_HOURLY_LIMIT,
  ALERT_DELIVERY_MAX_ATTEMPTS,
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
  EMAIL_OUTBOX_TOPIC,
  type AlertWebhookSender,
  type CredentialVault,
  type EmailOutboxPayload,
} from '@openanalytics/integrations'
import type { Logger } from '@openanalytics/observability'
import {
  claimDueAlertDeliveries,
  countRecentChannelDeliveries,
  enqueueOutbox,
  listAlertEmailRecipients,
  replaceAlertChannelSecret,
  settleAlertDelivery,
  type AlertDeliveryResult,
  type AlertEmailRecipient,
  type ClaimedAlertDelivery,
  type Database,
} from '@openanalytics/postgres'
import type { TelegramBotResolver } from './telegram-bot.ts'

/**
 * The alert delivery drain (Postgres migration 0056).
 *
 * Every few seconds it claims due deliveries under a lease and sends each to
 * its channel. A failure is a category on the row — `rate_limited`,
 * `chat_unavailable`, `blocked_address`, `webhook_5xx` — never a provider's
 * message, and never a chat id, URL or secret in a log line.
 *
 * - **Retries** follow `alertRetryDelayMs` (30s, 2m, 10m, 30m, 2h) up to
 *   `ALERT_DELIVERY_MAX_ATTEMPTS`, then the delivery is `failed`. Telegram's
 *   flood control wait (`retry_after`) replaces the schedule when it is longer.
 * - **Per-channel ceiling**: a channel that already took
 *   `ALERT_CHANNEL_HOURLY_LIMIT` alerts in the last hour has the rest
 *   `suppressed` (a test send is exempt). Shown as such in the history.
 * - **Email** goes through the existing outbox, one message per opted-in owner
 *   or admin, so it is delivered by the same transport (stored relay, Resend or
 *   SMTP) and retried by the same drain as every other mail. A revenue alert
 *   goes to owners only; a summary's revenue lines likewise.
 * - **Telegram** groups that became supergroups are followed: the new chat id
 *   is re-encrypted onto the channel and the delivery retried at once.
 */

const DEFAULT_INTERVAL_MS = 5_000
const LEASE_MS = 2 * 60_000
const BATCH = 20

export interface AlertsDeliveryStore {
  claim(now: Date): Promise<ClaimedAlertDelivery[]>
  settle(input: {
    deliveryId: string
    channelId: string | null
    now: Date
    result: AlertDeliveryResult
  }): Promise<void>
  recentDeliveries(channelId: string, since: Date): Promise<number>
  recipients(siteId: string): Promise<AlertEmailRecipient[]>
  enqueueEmail(payload: EmailOutboxPayload, idempotencyKey: string): Promise<void>
  replaceSecret(channelId: string, stored: string, keyVersion: string): Promise<void>
}

export function createAlertsDeliveryStore(db: Database): AlertsDeliveryStore {
  return {
    claim: (now) => claimDueAlertDeliveries(db, { now, limit: BATCH, leaseMs: LEASE_MS }),
    settle: (input) => settleAlertDelivery(db, input),
    recentDeliveries: (channelId, since) => countRecentChannelDeliveries(db, channelId, since),
    recipients: (siteId) => listAlertEmailRecipients(db, siteId),
    enqueueEmail: async (payload, idempotencyKey) => {
      await enqueueOutbox(db, {
        topic: EMAIL_OUTBOX_TOPIC,
        payload: { ...payload },
        idempotencyKey,
      })
    },
    replaceSecret: (channelId, stored, keyVersion) =>
      replaceAlertChannelSecret(db, { channelId, stored, keyVersion }),
  }
}

export interface AlertsDeliveryDeps {
  readonly store: AlertsDeliveryStore
  readonly vault: CredentialVault | undefined
  readonly telegram: TelegramBotResolver
  readonly webhook: AlertWebhookSender
  readonly logger: Logger
  readonly appBaseUrl: string | undefined
  readonly now?: () => Date
}

type SendResult =
  | { readonly kind: 'delivered'; readonly recipients?: number }
  | { readonly kind: 'retry'; readonly error: string; readonly afterMs?: number }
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

async function send(
  deps: AlertsDeliveryDeps,
  delivery: ClaimedAlertDelivery,
  now: Date,
): Promise<SendResult> {
  const channel = delivery.channel
  if (channel === null) return { kind: 'failed', error: 'channel_removed' }
  if (!isAlertEvent(delivery.event)) return { kind: 'failed', error: 'invalid_alert' }
  const event: AlertEvent = delivery.event
  if (!channel.enabled && event !== 'test') return { kind: 'suppressed', error: 'channel_disabled' }
  const revenue = isRevenueAlertEvent(event)
  // Checked again here, not only at routing: an owner may have taken revenue
  // off the channel between the two.
  if (revenue && channel.kind !== 'email' && !channel.includeRevenue) {
    return { kind: 'suppressed', error: 'revenue_not_allowed' }
  }
  if (event !== 'test') {
    const recent = await deps.store.recentDeliveries(
      channel.id,
      new Date(now.getTime() - 3_600_000),
    )
    if (recent >= ALERT_CHANNEL_HOURLY_LIMIT) return { kind: 'suppressed', error: 'rate_limited' }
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
        case 'rate_limited':
          return {
            kind: 'retry',
            error: 'rate_limited',
            afterMs: (outcome.retryAfterSeconds ?? 30) * 1000,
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
        const rendered = renderAlertEmail(compose(recipient.role === 'owner'))
        await deps.store.enqueueEmail(
          {
            kind: 'alert',
            to: recipient.email,
            subject: rendered.subject,
            html: rendered.html,
            text: rendered.text,
          },
          // Stable per (delivery, member): a reclaimed delivery queues nothing twice.
          `alert:${delivery.id}:${recipient.memberId}`,
        )
      }
      return { kind: 'delivered', recipients: recipients.length }
    }
  }
}

export async function deliverAlertsOnce(
  deps: AlertsDeliveryDeps,
): Promise<{ claimed: number; delivered: number }> {
  const now = deps.now?.() ?? new Date()
  const claimed = await deps.store.claim(now)
  let delivered = 0
  for (const delivery of claimed) {
    let result: SendResult
    try {
      result = await send(deps, delivery, now)
    } catch (err) {
      deps.logger.warn('alert_delivery_errored', { delivery_id: delivery.id, err, retryable: true })
      result = { kind: 'retry', error: 'internal' }
    }
    let settled: AlertDeliveryResult
    if (result.kind === 'delivered') {
      delivered += 1
      settled = {
        status: 'delivered',
        ...(result.recipients === undefined ? {} : { recipients: result.recipients }),
      }
    } else if (result.kind === 'retry') {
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
          nextAttemptAt: new Date(now.getTime() + wait),
        }
      }
    } else {
      settled = { status: result.kind, error: result.error }
    }
    await deps.store.settle({
      deliveryId: delivery.id,
      channelId: delivery.channel?.id ?? null,
      now,
      result: settled,
    })
    if (settled.status !== 'delivered') {
      // Categories and ids only: never a chat id, an address or a URL.
      deps.logger.info('alert_delivery_not_delivered', {
        delivery_id: delivery.id,
        channel_kind: delivery.channel?.kind ?? null,
        status: settled.status,
        error: 'error' in settled ? settled.error : null,
        attempts: delivery.attempts,
      })
    }
  }
  return { claimed: claimed.length, delivered }
}

export function startAlertsDelivery(deps: AlertsDeliveryDeps & { readonly intervalMs?: number }): {
  stop(): Promise<void>
} {
  let running = false
  let stopped = false
  const tick = async (): Promise<void> => {
    if (running || stopped) return
    running = true
    try {
      const result = await deliverAlertsOnce(deps)
      if (result.claimed > 0) deps.logger.info('alert_deliveries_drained', { ...result })
    } catch (err) {
      deps.logger.error('alert_delivery_drain_failed', { err, retryable: true })
    } finally {
      running = false
    }
  }
  const timer = setInterval(() => void tick(), deps.intervalMs ?? DEFAULT_INTERVAL_MS)
  timer.unref()
  return {
    async stop() {
      stopped = true
      clearInterval(timer)
      while (running) await new Promise((resolve) => setTimeout(resolve, 20))
    },
  }
}
