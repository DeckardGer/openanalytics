import {
  createTelegramBotResolution,
  type CredentialVault,
  type ResolvedTelegramBot,
  type TelegramBotClient,
  type TelegramBotResolution,
} from '@openanalytics/integrations'
import type { Logger } from '@openanalytics/observability'
import { readDeploymentSetting, type Database } from '@openanalytics/postgres'

/**
 * The deployment's Telegram bot, for the worker (Postgres migration 0057):
 * the token the operator stored in Account → Deployment, else
 * `ALERTS_TELEGRAM_BOT_TOKEN`. `createTelegramBotResolution` holds the rules,
 * including the one that matters most here: a stored token that cannot be
 * decrypted is **not** replaced by the environment's.
 *
 * Re-read on every call, like the stored mail relay, so a token the operator
 * replaces is used on the next delivery without a restart; the client is
 * rebuilt only when the stored ciphertext changes. Why there is no bot is
 * logged when the reason changes, not on every call.
 */

export type TelegramBot = ResolvedTelegramBot

export type TelegramBotResolver = () => Promise<TelegramBot | null>

export function createTelegramBotResolver(deps: {
  readonly db: Database
  readonly vault: CredentialVault | undefined
  readonly logger: Logger
  /** `ALERTS_TELEGRAM_BOT_TOKEN`. */
  readonly envToken: string | undefined
  /** False on `DEPLOYMENT_SETTINGS=disabled`: the table is then never read. */
  readonly readStored: boolean
  readonly clientFactory?: (token: string) => TelegramBotClient
}): TelegramBotResolver {
  const resolve = createTelegramBotResolution({
    ...(deps.readStored
      ? { readStored: async () => await readDeploymentSetting(deps.db, 'telegram') }
      : {}),
    vault: deps.vault,
    envToken: deps.envToken,
    ...(deps.clientFactory ? { clientFactory: deps.clientFactory } : {}),
    log: (event, fields) => deps.logger.warn(event, fields),
  })
  let lastStatus: string | null = null
  return async () => {
    const resolution: TelegramBotResolution = await resolve()
    const status =
      resolution.status === 'ready' ? `ready:${resolution.bot.source}` : resolution.status
    if (status !== lastStatus) {
      lastStatus = status
      if (resolution.status === 'ready') {
        deps.logger.info('alerts_telegram_bot_selected', { source: resolution.bot.source })
      } else if (resolution.status === 'stored_unreadable') {
        deps.logger.warn('alerts_telegram_bot_unavailable', {
          reason: 'stored_unreadable',
          detail:
            'the stored bot token cannot be decrypted; ALERTS_TELEGRAM_BOT_TOKEN is deliberately not used in its place. Store the token again in Account → Deployment, or remove the stored one.',
        })
      } else if (resolution.status === 'environment_rejected') {
        deps.logger.warn('alerts_telegram_bot_unavailable', {
          reason: 'environment_rejected',
          telegram_reason: resolution.reason,
        })
      }
    }
    return resolution.status === 'ready' ? resolution.bot : null
  }
}
