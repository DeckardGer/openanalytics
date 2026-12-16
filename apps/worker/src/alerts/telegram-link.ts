import {
  alertChannelAad,
  escapeTelegramHtml,
  parseTelegramStartCommand,
  telegramLinkCodeHash,
} from '@openanalytics/domain'
import type { CredentialVault, TelegramUpdate } from '@openanalytics/integrations'
import type { Logger } from '@openanalytics/observability'
import {
  completeAlertTelegramLink,
  getSiteBasics,
  hasPendingAlertTelegramLinks,
  listTelegramAlertChannels,
  replaceAlertChannelSecret,
  type AlertChannelRecord,
  type CompleteAlertTelegramLinkInput,
  type CompleteAlertTelegramLinkResult,
  type Database,
} from '@openanalytics/postgres'
import type { TelegramBotResolver } from './telegram-bot.ts'

/**
 * "Connect Telegram" (Postgres migration 0056), the worker's half.
 *
 * The API mints a one-time code and hands the dashboard
 * `https://t.me/<bot>?start=<code>` (or `?startgroup=<code>` for a group).
 * Pressing Start makes Telegram deliver `/start <code>` — `/start@<bot> <code>`
 * in a group (https://core.telegram.org/bots/features#deep-linking) — and this
 * loop reads it with `getUpdates` long polling, attaches the chat to the code's
 * site, and answers in the chat.
 *
 * **Long polling, not a webhook**, because it is the one that works on every
 * self-hosted install: it needs no public HTTPS endpoint on a port Telegram
 * accepts, no certificate and no inbound rule. And it polls **only while a code
 * is waiting** (codes live fifteen minutes), so an install that is not
 * connecting a chat holds no open request to Telegram at all. The cost is that
 * one bot can have one consumer: a bot that already has a webhook, or that
 * another program polls, answers `409`, and the loop says so in the log.
 *
 * Polling only while a code waits also means updates for anything else the bot
 * sees (a message typed into a connected group) are read and dropped the next
 * time a code is pending; Telegram keeps an update at most 24 hours anyway.
 *
 * The chat id is encrypted onto the channel at once and never logged.
 */

const IDLE_CHECK_MS = 5_000
const LONG_POLL_SECONDS = 20
const CONFLICT_BACKOFF_MS = 60_000

export interface TelegramLinkStore {
  hasPending(now: Date): Promise<boolean>
  complete(input: CompleteAlertTelegramLinkInput): Promise<CompleteAlertTelegramLinkResult>
  siteName(siteId: string): Promise<string | null>
  telegramChannels(): Promise<AlertChannelRecord[]>
  replaceSecret(channelId: string, stored: string, keyVersion: string): Promise<void>
}

export function createTelegramLinkStore(db: Database): TelegramLinkStore {
  return {
    hasPending: (now) => hasPendingAlertTelegramLinks(db, now),
    complete: (input) => completeAlertTelegramLink(db, input),
    siteName: async (siteId) => (await getSiteBasics(db, siteId))?.name ?? null,
    telegramChannels: () => listTelegramAlertChannels(db),
    replaceSecret: (channelId, stored, keyVersion) =>
      replaceAlertChannelSecret(db, { channelId, stored, keyVersion }),
  }
}

export interface TelegramLinkDeps {
  readonly store: TelegramLinkStore
  readonly vault: CredentialVault
  readonly telegram: TelegramBotResolver
  readonly logger: Logger
  readonly now?: () => Date
}

function chatIdOf(vault: CredentialVault, channel: AlertChannelRecord): string | null {
  if (channel.encryptedSecret === null) return null
  const outcome = vault.decrypt(
    channel.encryptedSecret,
    alertChannelAad({ siteId: channel.siteId, channelId: channel.id }),
  )
  if (!outcome.ok) return null
  try {
    const parsed = JSON.parse(outcome.plaintext) as { chat_id?: unknown }
    return typeof parsed.chat_id === 'string' ? parsed.chat_id : null
  } catch {
    return null
  }
}

/** Handles one batch of updates. Exported for the unit suite. */
export async function handleTelegramUpdates(
  deps: TelegramLinkDeps,
  bot: {
    readonly username: string
    readonly sendMessage: (chatId: string, text: string) => Promise<void>
  },
  updates: readonly TelegramUpdate[],
): Promise<{ readonly connected: number }> {
  const now = deps.now?.() ?? new Date()
  let connected = 0
  for (const update of updates) {
    const chat = update.chat
    if (chat === null) continue

    if (update.migrateToChatId !== null) {
      // A group became a supergroup: follow it, so its alerts keep arriving.
      for (const channel of await deps.store.telegramChannels()) {
        if (chatIdOf(deps.vault, channel) !== chat.id) continue
        const encrypted = deps.vault.encrypt(
          JSON.stringify({ chat_id: update.migrateToChatId }),
          alertChannelAad({ siteId: channel.siteId, channelId: channel.id }),
        )
        await deps.store.replaceSecret(channel.id, encrypted.stored, encrypted.keyVersion)
        deps.logger.info('alert_telegram_chat_migrated', { channel_id: channel.id })
      }
      continue
    }

    if (update.text === null) continue
    const code = parseTelegramStartCommand(update.text, bot.username)
    if (code === null) continue
    const result = await deps.store.complete({
      codeHash: telegramLinkCodeHash(code),
      now,
      chat: { label: chat.label, type: chat.type },
      findExisting: (channels) =>
        channels.find((channel) => chatIdOf(deps.vault, channel) === chat.id)?.id ?? null,
      encrypt: (siteId, channelId) =>
        deps.vault.encrypt(
          JSON.stringify({ chat_id: chat.id }),
          alertChannelAad({ siteId, channelId }),
        ),
    })
    if (!result.ok) {
      deps.logger.info('alert_telegram_link_refused', {
        reason: result.reason,
        chat_type: chat.type,
      })
      await bot.sendMessage(
        chat.id,
        'This link has expired or was already used. Create a new one under Settings → Alerts.',
      )
      continue
    }
    connected += 1
    deps.logger.info('alert_telegram_linked', {
      site_id: result.siteId,
      channel_id: result.channelId,
      reused: result.reused,
      chat_type: chat.type,
    })
    const name = (await deps.store.siteName(result.siteId)) ?? 'your site'
    await bot.sendMessage(
      chat.id,
      `✅ Connected. Alerts for <b>${escapeTelegramHtml(name)}</b> will arrive in this chat. ` +
        'Choose which ones under Settings → Alerts.',
    )
  }
  return { connected }
}

export function startTelegramLinkPoller(deps: TelegramLinkDeps): { stop(): Promise<void> } {
  let stopped = false
  const controller = new AbortController()
  let offset: number | undefined
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms)
      timer.unref()
      controller.signal.addEventListener('abort', () => {
        clearTimeout(timer)
        resolve()
      })
    })

  const loop = async (): Promise<void> => {
    let warnedConflict = false
    while (!stopped) {
      try {
        const now = deps.now?.() ?? new Date()
        if (!(await deps.store.hasPending(now))) {
          await sleep(IDLE_CHECK_MS)
          continue
        }
        const bot = await deps.telegram()
        if (bot === null) {
          await sleep(IDLE_CHECK_MS * 6)
          continue
        }
        const outcome = await bot.client.getUpdates({
          ...(offset === undefined ? {} : { offset }),
          timeoutSeconds: LONG_POLL_SECONDS,
          signal: controller.signal,
        })
        if (!outcome.ok) {
          if (outcome.reason === 'conflict') {
            if (!warnedConflict) {
              deps.logger.warn('alert_telegram_poll_conflict', {
                detail:
                  'the bot has a webhook set, or another program polls it; Connect Telegram cannot complete until it does not',
              })
              warnedConflict = true
            }
            await sleep(CONFLICT_BACKOFF_MS)
          } else {
            deps.logger.warn('alert_telegram_poll_failed', {
              reason: outcome.reason,
              retryable: true,
            })
            await sleep(
              outcome.reason === 'rate_limited'
                ? (outcome.retryAfterSeconds ?? 30) * 1000
                : IDLE_CHECK_MS * 2,
            )
          }
          continue
        }
        warnedConflict = false
        for (const update of outcome.updates) {
          offset = Math.max(offset ?? 0, update.updateId + 1)
        }
        await handleTelegramUpdates(
          deps,
          {
            username: bot.username,
            sendMessage: async (chatId, text) => {
              const sent = await bot.client.sendMessage({ chatId, text })
              if (!sent.ok) deps.logger.warn('alert_telegram_reply_failed', { reason: sent.reason })
            },
          },
          outcome.updates,
        )
      } catch (err) {
        if (stopped) break
        deps.logger.error('alert_telegram_poll_errored', { err, retryable: true })
        await sleep(IDLE_CHECK_MS * 2)
      }
    }
  }
  const done = loop()
  return {
    async stop() {
      stopped = true
      controller.abort()
      await done
    },
  }
}
