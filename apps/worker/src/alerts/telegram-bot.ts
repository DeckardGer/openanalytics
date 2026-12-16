import {
  createTelegramBotClient,
  resolveStoredSecret,
  type CredentialVault,
  type TelegramBotClient,
} from '@openanalytics/integrations'
import type { Logger } from '@openanalytics/observability'
import { readDeploymentSetting, type Database } from '@openanalytics/postgres'

/**
 * The deployment's Telegram bot, as the operator stored it in Account →
 * Deployment (`deployment_settings` scope `telegram`, migration 0056): the
 * token through the credential vault, the username in `settings`.
 *
 * Re-read on every call, like the stored mail relay, so a token the operator
 * replaces is used on the next delivery without a restart; the client is
 * rebuilt only when the stored ciphertext changes.
 */

export interface TelegramBot {
  readonly client: TelegramBotClient
  readonly username: string
}

export type TelegramBotResolver = () => Promise<TelegramBot | null>

export function createTelegramBotResolver(deps: {
  readonly db: Database
  readonly vault: CredentialVault | undefined
  readonly logger: Logger
  readonly clientFactory?: (token: string) => TelegramBotClient
}): TelegramBotResolver {
  let cached: { fingerprint: string; bot: TelegramBot } | null = null
  const factory = deps.clientFactory ?? ((token: string) => createTelegramBotClient({ token }))
  return async () => {
    if (deps.vault === undefined) return null
    const row = await readDeploymentSetting(deps.db, 'telegram')
    if (row === null || row.encryptedSecret === null) {
      cached = null
      return null
    }
    const username =
      typeof row.settings['bot_username'] === 'string' ? row.settings['bot_username'] : ''
    const fingerprint = `${row.encryptedSecret}:${username}`
    if (cached?.fingerprint === fingerprint) return cached.bot
    const token = resolveStoredSecret({
      row,
      scope: 'telegram',
      vault: deps.vault,
      log: (event, fields) => deps.logger.warn(event, fields),
    })
    if (token === undefined || username === '') return null
    cached = { fingerprint, bot: { client: factory(token), username } }
    return cached.bot
  }
}
