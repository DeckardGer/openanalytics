import { parseTelegramStartCommand } from '@openanalytics/domain'
import { createTelegramBotClient, telegramChatLabel } from '@openanalytics/integrations'
import { describe, expect, it } from 'vitest'

const TOKEN = '123456:ABCdefGhIJKlmNoPQRstuVWxyz0123456789'

function fakeFetch(
  respond: (url: string, body: Record<string, unknown>) => { status: number; json: unknown },
) {
  const calls: { url: string; body: Record<string, unknown> }[] = []
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    calls.push({ url, body })
    const { status, json } = respond(url, body)
    return new Response(JSON.stringify(json), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  return { impl, calls }
}

describe('telegram start command', () => {
  it('reads the code from a private chat and from a group addressed to this bot', () => {
    const code = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345'
    expect(parseTelegramStartCommand(`/start ${code}`, 'oa_alerts_bot')).toBe(code)
    expect(parseTelegramStartCommand(`/start@OA_Alerts_Bot ${code}`, 'oa_alerts_bot')).toBe(code)
  })

  it('ignores a command for another bot, a bare /start and a malformed code', () => {
    const code = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345'
    expect(parseTelegramStartCommand(`/start@other_bot ${code}`, 'oa_alerts_bot')).toBeNull()
    expect(parseTelegramStartCommand('/start', 'oa_alerts_bot')).toBeNull()
    expect(parseTelegramStartCommand('/start <script>', 'oa_alerts_bot')).toBeNull()
    expect(parseTelegramStartCommand('hello', 'oa_alerts_bot')).toBeNull()
  })
})

describe('telegram bot client', () => {
  it('sends HTML with link previews off, to the chat it was given', async () => {
    const fetch = fakeFetch(() => ({ status: 200, json: { ok: true, result: { message_id: 7 } } }))
    const client = createTelegramBotClient({ token: TOKEN, fetchImpl: fetch.impl })
    const outcome = await client.sendMessage({ chatId: '-1001234567890', text: '<b>hi</b>' })
    expect(outcome).toEqual({ ok: true })
    expect(fetch.calls[0]?.url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`)
    expect(fetch.calls[0]?.body).toMatchObject({
      chat_id: -1001234567890,
      text: '<b>hi</b>',
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    })
  })

  it('reports a group that became a supergroup with its new id', async () => {
    const fetch = fakeFetch(() => ({
      status: 400,
      json: {
        ok: false,
        error_code: 400,
        description: 'Bad Request: group chat was upgraded to a supergroup chat',
        parameters: { migrate_to_chat_id: -1009876543210 },
      },
    }))
    const client = createTelegramBotClient({ token: TOKEN, fetchImpl: fetch.impl })
    expect(await client.sendMessage({ chatId: '-123', text: 'x' })).toEqual({
      ok: false,
      reason: 'migrated',
      migrateToChatId: '-1009876543210',
      detail: 'telegram responded 400',
    })
  })

  it('carries flood control’s wait, and never the description or the token', async () => {
    const fetch = fakeFetch(() => ({
      status: 429,
      json: {
        ok: false,
        error_code: 429,
        description: 'Too Many Requests',
        parameters: { retry_after: 31 },
      },
    }))
    const client = createTelegramBotClient({ token: TOKEN, fetchImpl: fetch.impl })
    const outcome = await client.sendMessage({ chatId: '1', text: 'x' })
    expect(outcome).toEqual({
      ok: false,
      reason: 'rate_limited',
      retryAfterSeconds: 31,
      detail: 'telegram responded 429',
    })
    expect(JSON.stringify(outcome)).not.toContain(TOKEN)
  })

  it('names a refused token and a chat the bot can no longer write to apart', async () => {
    const unauthorized = createTelegramBotClient({
      token: TOKEN,
      fetchImpl: fakeFetch(() => ({ status: 401, json: { ok: false, error_code: 401 } })).impl,
    })
    expect((await unauthorized.sendMessage({ chatId: '1', text: 'x' })).ok).toBe(false)
    expect(await unauthorized.getMe()).toMatchObject({ ok: false, reason: 'unauthorized' })

    const blocked = createTelegramBotClient({
      token: TOKEN,
      fetchImpl: fakeFetch(() => ({
        status: 403,
        json: { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' },
      })).impl,
    })
    expect(await blocked.sendMessage({ chatId: '1', text: 'x' })).toMatchObject({
      ok: false,
      reason: 'chat_unavailable',
    })
  })

  it('reads the bot’s username from getMe', async () => {
    const client = createTelegramBotClient({
      token: TOKEN,
      fetchImpl: fakeFetch(() => ({
        status: 200,
        json: {
          ok: true,
          result: { id: 42, is_bot: true, first_name: 'OA', username: 'oa_alerts_bot' },
        },
      })).impl,
    })
    expect(await client.getMe()).toEqual({ ok: true, bot: { id: '42', username: 'oa_alerts_bot' } })
  })

  it('reduces updates to the fields the connect flow reads', async () => {
    const fetch = fakeFetch(() => ({
      status: 200,
      json: {
        ok: true,
        result: [
          {
            update_id: 10,
            message: {
              message_id: 1,
              date: 1,
              chat: { id: 555, type: 'private', first_name: 'Ada' },
              from: { id: 555, is_bot: false, first_name: 'Ada' },
              text: '/start abc',
            },
          },
          { update_id: 11, edited_message: { chat: { id: 1, type: 'private' } } },
          {
            update_id: 12,
            message: {
              chat: { id: -100, type: 'group', title: 'Team' },
              migrate_to_chat_id: -1001,
            },
          },
        ],
      },
    }))
    const client = createTelegramBotClient({ token: TOKEN, fetchImpl: fetch.impl })
    const outcome = await client.getUpdates({ offset: 10, timeoutSeconds: 25 })
    expect(fetch.calls[0]?.body).toMatchObject({
      offset: 10,
      timeout: 25,
      allowed_updates: ['message'],
    })
    expect(outcome).toEqual({
      ok: true,
      updates: [
        {
          updateId: 10,
          chat: { id: '555', type: 'private', label: 'Ada' },
          text: '/start abc',
          migrateToChatId: null,
        },
        { updateId: 11, chat: null, text: null, migrateToChatId: null },
        {
          updateId: 12,
          chat: { id: '-100', type: 'group', label: 'Team' },
          text: null,
          migrateToChatId: '-1001',
        },
      ],
    })
  })

  it('labels a chat by its title, or a private chat by the first name', () => {
    expect(telegramChatLabel({ type: 'supergroup', title: 'Growth' })).toBe('Growth')
    expect(telegramChatLabel({ type: 'private', first_name: 'Ada' })).toBe('Ada')
    expect(telegramChatLabel({ type: 'private' })).toBe('Private chat')
  })

  it('never throws on a network failure', async () => {
    const client = createTelegramBotClient({
      token: TOKEN,
      fetchImpl: (async () => {
        throw new Error(`connect ECONNREFUSED https://api.telegram.org/bot${TOKEN}`)
      }) as typeof fetch,
    })
    const outcome = await client.sendMessage({ chatId: '1', text: 'x' })
    expect(outcome).toMatchObject({ ok: false, reason: 'unavailable' })
    expect(JSON.stringify(outcome)).not.toContain(TOKEN)
  })
})
