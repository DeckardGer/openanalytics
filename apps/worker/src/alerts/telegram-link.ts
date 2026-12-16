import { randomUUID } from 'node:crypto'
import {
  alertChannelAad,
  escapeTelegramHtml,
  parseTelegramStartCommand,
  telegramLinkCodeHash,
} from '@openanalytics/domain'
import type { CredentialVault, TelegramUpdate } from '@openanalytics/integrations'
import type { Logger } from '@openanalytics/observability'
import {
  acquireTelegramPollerLease,
  completeAlertTelegramLink,
  getSiteBasics,
  hasPendingAlertTelegramLinks,
  listTelegramAlertChannels,
  releaseTelegramPollerLease,
  replaceAlertChannelSecret,
  saveTelegramUpdateOffset,
  type AlertChannelRecord,
  type CompleteAlertTelegramLinkInput,
  type CompleteAlertTelegramLinkResult,
  type Database,
  type TelegramPollerLease,
} from '@openanalytics/postgres'
import { alertErrorFields } from './errors.ts'
import type { TelegramBot, TelegramBotResolver } from './telegram-bot.ts'

/**
 * "Connect Telegram" (Postgres migration 0057), the worker's half.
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
 * connecting a chat holds no open request to Telegram at all.
 *
 * What `getUpdates` asks of its caller
 * (https://core.telegram.org/bots/api#getupdates), and how each is kept:
 *
 * - **"An update is considered confirmed as soon as getUpdates is called with
 *   an offset higher than its update_id."** So the offset is moved past an
 *   update only **after that update was handled**, one update at a time, and
 *   stored durably. An update whose handling failed is not acknowledged: the
 *   batch stops there and the next poll receives it again. Handling is
 *   idempotent for that reason — a `/start` whose code this same chat already
 *   used is answered as a success (`completeAlertTelegramLink`).
 * - **One consumer per bot.** A second `getUpdates` answers 409, and two
 *   callers with different offsets acknowledge each other's updates. Worker
 *   replicas therefore take a lease per bot in Postgres, and only the holder
 *   polls. A bot that already has a webhook, or that another program polls,
 *   still answers `409`, and the loop says so in the log.
 * - **The offset belongs to the bot.** It is stored under the bot's id, so
 *   replacing the bot starts from Telegram's own position rather than applying
 *   the old bot's offset to the new one.
 * - **"If there are no new updates for at least a week, then identifier of the
 *   next update will be chosen randomly instead of sequentially."** An offset
 *   older than six days is therefore dropped: kept, it could sit above the new
 *   random ids and acknowledge them unread.
 *
 * Polling only while a code waits also means updates for anything else the bot
 * sees (a message typed into a connected group) are read and dropped the next
 * time a code is pending; Telegram keeps an update at most 24 hours anyway.
 *
 * The chat id is encrypted onto the channel at once and never logged.
 */

const IDLE_CHECK_MS = 5_000
/**
 * How long until the next look for a waiting code, by how many looks in a row
 * found none: 5 s, 10 s, then 15 s. A code is typed into Telegram by a person
 * who has just been shown it, and Telegram keeps the message until it is
 * read, so the most this adds to connecting a chat is fifteen seconds before
 * the poll that reads it begins. At a flat 5 s an install where nobody is
 * connecting anything asked Postgres twelve times a minute.
 */
const IDLE_CHECK_STEPS_MS = [IDLE_CHECK_MS, IDLE_CHECK_MS * 2, IDLE_CHECK_MS * 3] as const
/**
 * How often a deployment with no usable bot is asked whether it has one now.
 * The api refuses to create a link code without a bot, so until there is one
 * there is no code to look for and the table is not read at all.
 */
const NO_BOT_CHECK_MS = IDLE_CHECK_MS * 6
const LONG_POLL_SECONDS = 20
const CONFLICT_BACKOFF_MS = 60_000
/** Longer than one long poll and its client deadline; renewed before each poll. */
const POLLER_LEASE_MS = 90_000
/** Past this without an update, Telegram may have restarted its update ids. */
const OFFSET_MAX_IDLE_MS = 6 * 86_400_000
/**
 * An update whose handling has failed this many polls in a row is skipped,
 * loudly. Without it one update that can never be handled would hold the
 * connect flow for every site until Telegram dropped it a day later.
 */
const UPDATE_MAX_FAILURES = 5

export interface TelegramLinkStore {
  hasPending(now: Date): Promise<boolean>
  complete(input: CompleteAlertTelegramLinkInput): Promise<CompleteAlertTelegramLinkResult>
  siteName(siteId: string): Promise<string | null>
  telegramChannels(): Promise<AlertChannelRecord[]>
  replaceSecret(channelId: string, stored: string, keyVersion: string): Promise<void>
  acquireLease(input: {
    botId: string
    pollerId: string
    now: Date
    leaseMs: number
  }): Promise<TelegramPollerLease | null>
  /** False when this poller no longer holds the bot's lease. */
  saveOffset(input: {
    botId: string
    pollerId: string
    offset: number | null
    now: Date
  }): Promise<boolean>
  releaseLease(input: { botId: string; pollerId: string }): Promise<void>
}

export function createTelegramLinkStore(db: Database): TelegramLinkStore {
  return {
    hasPending: (now) => hasPendingAlertTelegramLinks(db, now),
    complete: (input) => completeAlertTelegramLink(db, input),
    siteName: async (siteId) => (await getSiteBasics(db, siteId))?.name ?? null,
    telegramChannels: () => listTelegramAlertChannels(db),
    replaceSecret: (channelId, stored, keyVersion) =>
      replaceAlertChannelSecret(db, { channelId, stored, keyVersion }),
    acquireLease: (input) => acquireTelegramPollerLease(db, input),
    saveOffset: (input) => saveTelegramUpdateOffset(db, input),
    releaseLease: (input) => releaseTelegramPollerLease(db, input),
  }
}

export interface TelegramLinkDeps {
  readonly store: TelegramLinkStore
  readonly vault: CredentialVault
  readonly telegram: TelegramBotResolver
  readonly logger: Logger
  readonly now?: () => Date
  /** Names this process in the poller lease; random when omitted. */
  readonly pollerId?: string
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

interface ReplyingBot {
  readonly username: string
  readonly sendMessage: (chatId: string, text: string) => Promise<void>
}

/**
 * Handles one update. Throws only when a store call fails, which leaves the
 * update unacknowledged; a refused code, a message that is not a command and a
 * reply Telegram would not take are all *handled*.
 */
export async function handleTelegramUpdate(
  deps: TelegramLinkDeps,
  bot: ReplyingBot,
  update: TelegramUpdate,
): Promise<{ readonly connected: boolean }> {
  const now = deps.now?.() ?? new Date()
  const chat = update.chat
  if (chat === null) return { connected: false }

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
    return { connected: false }
  }

  if (update.text === null) return { connected: false }
  const code = parseTelegramStartCommand(update.text, bot.username)
  if (code === null) return { connected: false }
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
    return { connected: false }
  }
  deps.logger.info('alert_telegram_linked', {
    site_id: result.siteId,
    channel_id: result.channelId,
    reused: result.reused,
    // The same update, seen again after a crash: nothing was written this time.
    already: result.already,
    chat_type: chat.type,
  })
  const name = (await deps.store.siteName(result.siteId)) ?? 'your site'
  await bot.sendMessage(
    chat.id,
    `✅ Connected. Alerts for <b>${escapeTelegramHtml(name)}</b> will arrive in this chat. ` +
      'Choose which ones under Settings → Alerts.',
  )
  return { connected: !result.already }
}

/** Handles updates in order. Exported for the unit suite. */
export async function handleTelegramUpdates(
  deps: TelegramLinkDeps,
  bot: ReplyingBot,
  updates: readonly TelegramUpdate[],
): Promise<{ readonly connected: number }> {
  let connected = 0
  for (const update of updates) {
    if ((await handleTelegramUpdate(deps, bot, update)).connected) connected += 1
  }
  return { connected }
}

/**
 * Resolves after `ms`, or at once when `signal` aborts — and **takes its
 * listener with it either way**. The loop below sleeps every few seconds for
 * the life of the process on one signal; a listener left behind per sleep is
 * the leak this replaces.
 */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** What one turn of the loop decided: how long to wait before the next. */
export interface TelegramPollTurn {
  readonly waitMs: number
  readonly outcome:
    | 'idle'
    | 'no_bot'
    | 'not_leader'
    | 'polled'
    | 'conflict'
    | 'poll_failed'
    | 'update_failed'
    | 'lease_lost'
  readonly connected: number
}

export interface TelegramPoller {
  /** One turn. Exported so the unit suite can drive the loop without a clock. */
  turn(signal?: AbortSignal): Promise<TelegramPollTurn>
  /** Gives the lease up, if held. */
  release(): Promise<void>
}

export function createTelegramPoller(deps: TelegramLinkDeps): TelegramPoller {
  const pollerId = deps.pollerId ?? `worker-${randomUUID()}`
  const clock = () => deps.now?.() ?? new Date()
  let warnedConflict = false
  /** The bot whose lease this process last took, to release when idle. */
  let leased: string | null = null
  const failures = new Map<number, number>()
  /** Whether the last answer about the bot was that there is one. */
  let botKnown = false
  /** Looks in a row that found no code waiting. */
  let idleTurns = 0

  const release = async (): Promise<void> => {
    if (leased === null) return
    const botId = leased
    leased = null
    await deps.store.releaseLease({ botId, pollerId })
  }

  const replyWith = (bot: TelegramBot): ReplyingBot => ({
    username: bot.username,
    sendMessage: async (chatId, text) => {
      // A reply Telegram refuses does not undo the link, so it does not fail
      // the update either.
      const sent = await bot.client.sendMessage({ chatId, text })
      if (!sent.ok) deps.logger.warn('alert_telegram_reply_failed', { reason: sent.reason })
    },
  })

  const turn = async (signal?: AbortSignal): Promise<TelegramPollTurn> => {
    const now = clock()
    if (!botKnown) {
      // No bot the last time anyone looked: no code can be waiting, so only
      // the bot is asked about (the environment, or one stored setting).
      if ((await deps.telegram()) === null) {
        await release()
        return { waitMs: NO_BOT_CHECK_MS, outcome: 'no_bot', connected: 0 }
      }
      botKnown = true
    }
    if (!(await deps.store.hasPending(now))) {
      // Nothing to connect: hold no request to Telegram and no lease.
      await release()
      const waitMs = IDLE_CHECK_STEPS_MS[Math.min(idleTurns, IDLE_CHECK_STEPS_MS.length - 1)]
      idleTurns += 1
      return { waitMs: waitMs ?? IDLE_CHECK_MS, outcome: 'idle', connected: 0 }
    }
    idleTurns = 0
    const bot = await deps.telegram()
    if (bot === null) {
      // The bot was removed while a code waited.
      botKnown = false
      await release()
      return { waitMs: NO_BOT_CHECK_MS, outcome: 'no_bot', connected: 0 }
    }
    if (leased !== null && leased !== bot.botId) await release()
    const lease = await deps.store.acquireLease({
      botId: bot.botId,
      pollerId,
      now,
      leaseMs: POLLER_LEASE_MS,
    })
    // Another replica is this bot's poller.
    if (lease === null) return { waitMs: IDLE_CHECK_MS, outcome: 'not_leader', connected: 0 }
    leased = bot.botId

    let offset = lease.offset
    if (
      offset !== null &&
      lease.offsetUpdatedAt !== null &&
      now.getTime() - lease.offsetUpdatedAt.getTime() > OFFSET_MAX_IDLE_MS
    ) {
      // Telegram may have restarted its ids: start from its own position.
      deps.logger.info('alert_telegram_offset_reset', { reason: 'idle' })
      await deps.store.saveOffset({ botId: bot.botId, pollerId, offset: null, now })
      offset = null
    }

    const outcome = await bot.client.getUpdates({
      ...(offset === null ? {} : { offset }),
      timeoutSeconds: LONG_POLL_SECONDS,
      ...(signal ? { signal } : {}),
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
        return { waitMs: CONFLICT_BACKOFF_MS, outcome: 'conflict', connected: 0 }
      }
      deps.logger.warn('alert_telegram_poll_failed', { reason: outcome.reason, retryable: true })
      return {
        waitMs:
          outcome.reason === 'rate_limited'
            ? (outcome.retryAfterSeconds ?? 30) * 1000
            : IDLE_CHECK_MS * 2,
        outcome: 'poll_failed',
        connected: 0,
      }
    }
    warnedConflict = false

    let connected = 0
    const ordered = [...outcome.updates].sort((a, b) => a.updateId - b.updateId)
    for (const update of ordered) {
      try {
        if ((await handleTelegramUpdate(deps, replyWith(bot), update)).connected) connected += 1
        failures.delete(update.updateId)
      } catch (err) {
        const count = (failures.get(update.updateId) ?? 0) + 1
        failures.set(update.updateId, count)
        if (count < UPDATE_MAX_FAILURES) {
          // Not acknowledged: the offset stays where it is, and the next poll
          // is handed this update, and every one after it, again.
          deps.logger.warn('alert_telegram_update_failed', {
            ...alertErrorFields(err),
            attempt: count,
            retryable: true,
          })
          return { waitMs: IDLE_CHECK_MS * 2, outcome: 'update_failed', connected }
        }
        failures.delete(update.updateId)
        deps.logger.error('alert_telegram_update_skipped', {
          ...alertErrorFields(err),
          attempts: count,
          detail: 'an update could not be handled and was acknowledged so the rest can be read',
        })
      }
      // Only now is the update behind us.
      const saved = await deps.store.saveOffset({
        botId: bot.botId,
        pollerId,
        offset: update.updateId + 1,
        now: clock(),
      })
      if (!saved) {
        // The lease lapsed and another replica took it: it has the offset now.
        leased = null
        return { waitMs: IDLE_CHECK_MS, outcome: 'lease_lost', connected }
      }
    }
    return { waitMs: 0, outcome: 'polled', connected }
  }

  return { turn, release }
}

export function startTelegramLinkPoller(deps: TelegramLinkDeps): { stop(): Promise<void> } {
  let stopped = false
  const controller = new AbortController()
  const poller = createTelegramPoller(deps)

  const loop = async (): Promise<void> => {
    while (!stopped) {
      try {
        const turn = await poller.turn(controller.signal)
        if (turn.waitMs > 0) await abortableSleep(turn.waitMs, controller.signal)
      } catch (err) {
        if (stopped) break
        deps.logger.error('alert_telegram_poll_errored', {
          ...alertErrorFields(err),
          retryable: true,
        })
        await abortableSleep(IDLE_CHECK_MS * 2, controller.signal)
      }
    }
  }
  const done = loop()
  return {
    async stop() {
      stopped = true
      controller.abort()
      await done
      // So another replica need not wait the lease out.
      await poller.release().catch(() => undefined)
    },
  }
}
