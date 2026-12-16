import { randomBytes } from 'node:crypto'
import {
  createCredentialVault,
  createTelegramBotResolution,
  deploymentSettingAad,
  type TelegramBotClient,
} from '@openanalytics/integrations'
import { describe, expect, it } from 'vitest'

/**
 * Where the alerts bot comes from: the token the operator stored in Account →
 * Deployment, or `ALERTS_TELEGRAM_BOT_TOKEN` on an install that does not use
 * that screen. The stored one wins; an unreadable stored one never silently
 * becomes the environment's bot.
 */

const keyring = () =>
  createCredentialVault(
    JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
  )
const STORED_TOKEN = '111111111:AAstoredstoredstoredstoredstored01'
const ENV_TOKEN = '222222222:AAenvenvenvenvenvenvenvenvenvenv02'

function clients(getMe: (token: string) => Awaited<ReturnType<TelegramBotClient['getMe']>>) {
  const calls: string[] = []
  const factory = (token: string): TelegramBotClient => ({
    getMe: async () => {
      calls.push(token)
      return getMe(token)
    },
    getUpdates: async () => ({ ok: true, updates: [] }),
    sendMessage: async () => ({ ok: true }),
  })
  return { factory, calls }
}

const storedRow = (vault: ReturnType<typeof keyring>, token = STORED_TOKEN) => {
  const encrypted = vault.encrypt(token, deploymentSettingAad('telegram'))
  return {
    settings: { bot_username: 'stored_bot' },
    encryptedSecret: encrypted.stored,
    keyVersion: encrypted.keyVersion,
    secretLast4: token.slice(-4),
  }
}

describe('the alerts Telegram bot', () => {
  it('is the stored bot when one is stored, whatever the environment says', async () => {
    const vault = keyring()
    const { factory, calls } = clients(() => ({ ok: true, bot: { id: '2', username: 'env_bot' } }))
    const resolve = createTelegramBotResolution({
      readStored: async () => storedRow(vault),
      vault,
      envToken: ENV_TOKEN,
      clientFactory: factory,
    })
    const resolution = await resolve()
    expect(resolution).toMatchObject({
      status: 'ready',
      bot: { username: 'stored_bot', botId: '111111111', source: 'stored' },
    })
    // The stored username was verified when it was stored: no call is spent.
    expect(calls).toEqual([])
  })

  it('falls back to the environment token, verified with getMe, once', async () => {
    const { factory, calls } = clients(() => ({
      ok: true,
      bot: { id: '222222222', username: 'env_bot' },
    }))
    const resolve = createTelegramBotResolution({
      readStored: async () => null,
      vault: keyring(),
      envToken: ENV_TOKEN,
      clientFactory: factory,
    })
    expect(await resolve()).toMatchObject({
      status: 'ready',
      bot: { username: 'env_bot', botId: '222222222', source: 'environment' },
    })
    await resolve()
    await resolve()
    expect(calls).toEqual([ENV_TOKEN])
  })

  it('works from the environment alone when the settings screen is disabled', async () => {
    const { factory } = clients(() => ({ ok: true, bot: { id: '222222222', username: 'env_bot' } }))
    const resolve = createTelegramBotResolution({
      vault: undefined,
      envToken: ENV_TOKEN,
      clientFactory: factory,
    })
    expect(await resolve()).toMatchObject({ status: 'ready', bot: { source: 'environment' } })
  })

  it('does not fall back to the environment when the stored token cannot be decrypted', async () => {
    const { factory, calls } = clients(() => ({ ok: true, bot: { id: '2', username: 'env_bot' } }))
    const logged: string[] = []
    // Stored under one keyring, read under another: a rotated-away key.
    const resolve = createTelegramBotResolution({
      readStored: async () => storedRow(keyring()),
      vault: keyring(),
      envToken: ENV_TOKEN,
      clientFactory: factory,
      log: (event) => logged.push(event),
    })
    expect(await resolve()).toEqual({ status: 'stored_unreadable' })
    expect(calls).toEqual([])
    expect(logged).toContain('deployment_setting_secret_unreadable')
    // Nor when there is no keyring to read it with at all.
    const noRing = createTelegramBotResolution({
      readStored: async () => storedRow(keyring()),
      vault: undefined,
      envToken: ENV_TOKEN,
      clientFactory: factory,
    })
    expect(await noRing()).toEqual({ status: 'stored_unreadable' })
  })

  it('reports an environment token Telegram refuses, and asks again later rather than every call', async () => {
    let now = 0
    const { factory, calls } = clients(() => ({
      ok: false,
      reason: 'unauthorized',
      detail: 'telegram responded 401',
    }))
    const resolve = createTelegramBotResolution({
      readStored: async () => null,
      vault: keyring(),
      envToken: ENV_TOKEN,
      clientFactory: factory,
      now: () => now,
    })
    expect(await resolve()).toEqual({ status: 'environment_rejected', reason: 'unauthorized' })
    await resolve()
    expect(calls).toHaveLength(1)
    now += 10 * 60_000
    await resolve()
    expect(calls).toHaveLength(2)
  })

  it('is not configured with neither', async () => {
    const { factory } = clients(() => ({ ok: true, bot: { id: '1', username: 'x' } }))
    const resolve = createTelegramBotResolution({
      readStored: async () => null,
      vault: keyring(),
      envToken: undefined,
      clientFactory: factory,
    })
    expect(await resolve()).toEqual({ status: 'not_configured' })
  })
})
