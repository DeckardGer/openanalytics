import type { CredentialVault } from './credential-vault.ts'
import { resolveStoredSecret, type StoredDeploymentSetting } from './deployment-settings.ts'
import type { EmailLogFn } from './email.ts'
import {
  createTelegramBotClient,
  telegramBotIdFromToken,
  type TelegramBotClient,
  type TelegramFailureReason,
} from './telegram.ts'

/**
 * Which Telegram bot delivers this install's alerts, and where its token came
 * from (Postgres migration 0056).
 *
 * Two places, in this order:
 *
 * 1. **The token the operator stored** in Account → Deployment
 *    (`deployment_settings`, scope `telegram`), through the credential vault.
 * 2. **`ALERTS_TELEGRAM_BOT_TOKEN`**, for an install that configures itself
 *    from its environment (`DEPLOYMENT_SETTINGS=disabled`) or simply has not
 *    stored one. Checked with `getMe` before it is used — "a simple method for
 *    testing your bot's authentication token" — which is also where its
 *    username comes from.
 *
 * The stored one wins, for the reason the mail relay gives: the operator typed
 * it into a screen and can see it there.
 *
 * **A stored token that cannot be read is not replaced by the environment's.**
 * That is the opposite of what the mail relay does, on purpose. A relay is a
 * pipe; a bot is an identity — chats were connected to *that* bot, and another
 * bot cannot write to them. Falling back would turn "rotate the keyring back"
 * into every Telegram delivery failing with `chat_unavailable` while the
 * settings screen still shows the stored bot. So the answer is
 * `stored_unreadable`, nothing is sent, and the log says why.
 */

export type TelegramBotSource = 'stored' | 'environment'

export interface ResolvedTelegramBot {
  readonly client: TelegramBotClient
  readonly username: string
  /** The numeric id before the token's colon: an identifier, not a secret. */
  readonly botId: string
  readonly source: TelegramBotSource
}

export type TelegramBotResolution =
  | { readonly status: 'ready'; readonly bot: ResolvedTelegramBot }
  | { readonly status: 'not_configured' }
  | { readonly status: 'stored_unreadable' }
  | { readonly status: 'environment_rejected'; readonly reason: TelegramFailureReason }

export interface TelegramBotResolutionDeps {
  /**
   * Reads the stored row. Omitted on an install with
   * `DEPLOYMENT_SETTINGS=disabled`, which never reads that table.
   */
  readonly readStored?: () => Promise<StoredDeploymentSetting | null>
  readonly vault: CredentialVault | undefined
  readonly envToken: string | undefined
  readonly clientFactory?: (token: string) => TelegramBotClient
  readonly log?: EmailLogFn
  /** Milliseconds; injectable for tests. */
  readonly now?: () => number
}

/** How long a refused or unanswered environment token is left alone. */
const ENV_RETRY_MS = 5 * 60_000

export function createTelegramBotResolution(
  deps: TelegramBotResolutionDeps,
): () => Promise<TelegramBotResolution> {
  const factory = deps.clientFactory ?? ((token: string) => createTelegramBotClient({ token }))
  const now = deps.now ?? (() => Date.now())
  let stored: { fingerprint: string; bot: ResolvedTelegramBot } | null = null
  let environment:
    | { ok: true; bot: ResolvedTelegramBot }
    | { ok: false; reason: TelegramFailureReason; at: number }
    | null = null

  const fromEnvironment = async (): Promise<TelegramBotResolution> => {
    const token = deps.envToken
    if (token === undefined || token === '') return { status: 'not_configured' }
    if (environment?.ok) return { status: 'ready', bot: environment.bot }
    if (environment !== null && now() - environment.at < ENV_RETRY_MS) {
      return { status: 'environment_rejected', reason: environment.reason }
    }
    const botId = telegramBotIdFromToken(token)
    if (botId === null) {
      environment = { ok: false, reason: 'invalid', at: now() }
      return { status: 'environment_rejected', reason: 'invalid' }
    }
    const client = factory(token)
    const me = await client.getMe()
    if (!me.ok) {
      environment = { ok: false, reason: me.reason, at: now() }
      // The reason is a category; the token and Telegram's text are not here.
      deps.log?.('alerts_telegram_env_token_rejected', { reason: me.reason })
      return { status: 'environment_rejected', reason: me.reason }
    }
    environment = {
      ok: true,
      bot: { client, username: me.bot.username, botId, source: 'environment' },
    }
    return { status: 'ready', bot: environment.bot }
  }

  return async () => {
    const row = deps.readStored === undefined ? null : await deps.readStored()
    if (row === null || row.encryptedSecret === null) {
      stored = null
      return await fromEnvironment()
    }
    const username =
      typeof row.settings['bot_username'] === 'string' ? row.settings['bot_username'] : ''
    const fingerprint = `${row.encryptedSecret}:${username}`
    if (stored?.fingerprint === fingerprint) return { status: 'ready', bot: stored.bot }
    if (deps.vault === undefined) return { status: 'stored_unreadable' }
    const token = resolveStoredSecret({
      row,
      scope: 'telegram',
      vault: deps.vault,
      ...(deps.log ? { log: deps.log } : {}),
    })
    const botId = token === undefined ? null : telegramBotIdFromToken(token)
    if (token === undefined || botId === null || username === '') {
      return { status: 'stored_unreadable' }
    }
    stored = { fingerprint, bot: { client: factory(token), username, botId, source: 'stored' } }
    return { status: 'ready', bot: stored.bot }
  }
}
