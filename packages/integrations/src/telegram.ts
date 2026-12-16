/**
 * The Telegram Bot API client the alerts use (Postgres migration 0056).
 *
 * Three methods of https://core.telegram.org/bots/api, all `POST` with a JSON
 * body to `https://api.telegram.org/bot<token>/METHOD_NAME`:
 *
 * - `getMe`, "a simple method for testing your bot's authentication token" —
 *   the deployment settings route calls it before it stores a token, and keeps
 *   the bot's username for the `t.me` deep link;
 * - `getUpdates`, long polling, which the worker runs only while a connect code
 *   is waiting. "This method will not work if an outgoing webhook is set up",
 *   so a bot already used with a webhook elsewhere answers `409` here, which is
 *   reported as `conflict` rather than retried as an outage;
 * - `sendMessage`, with `parse_mode: HTML` and link previews off.
 *
 * The rules this file keeps:
 *
 * - **The token is in the URL, because that is the API.** So no URL, no thrown
 *   error's message and no response `description` ever leaves this module: a
 *   failure is a category and a detail built from the HTTP status only.
 * - **Chat ids are strings outside this file.** Telegram says they "may have
 *   more than 32 significant bits" but "at most 52", so a JSON number carries
 *   them exactly; the rest of the system stores the decimal string and never
 *   does arithmetic on it.
 * - **It never throws.** It runs in the worker beside the other drains.
 */

const API_BASE = 'https://api.telegram.org'
const FETCH_TIMEOUT_MS = 15_000
/** A response body larger than this is not one this client asked for. */
const MAX_BODY_BYTES = 1_000_000

export type TelegramFailureReason =
  /** 401: the token was revoked or never valid. */
  | 'unauthorized'
  /** 403, or 400 "chat not found": the bot was blocked, removed or the chat is gone. */
  | 'chat_unavailable'
  /** 400 with `migrate_to_chat_id`: a group became a supergroup under a new id. */
  | 'migrated'
  /** 429 with `retry_after`. */
  | 'rate_limited'
  /** 409: another consumer is polling this bot, or a webhook is set. */
  | 'conflict'
  /** Any other 4xx: the request was refused as malformed. */
  | 'invalid'
  /** 5xx, a timeout, a network failure or an unreadable body. */
  | 'unavailable'

export interface TelegramFailure {
  readonly ok: false
  readonly reason: TelegramFailureReason
  readonly detail: string
  readonly retryAfterSeconds?: number
  readonly migrateToChatId?: string
}

export interface TelegramChat {
  readonly id: string
  readonly type: string
  readonly label: string
}

/** An update, reduced to what the connect flow reads. */
export interface TelegramUpdate {
  readonly updateId: number
  readonly chat: TelegramChat | null
  readonly text: string | null
  readonly migrateToChatId: string | null
}

export interface TelegramBotClient {
  getMe(): Promise<
    | { readonly ok: true; readonly bot: { readonly id: string; readonly username: string } }
    | TelegramFailure
  >
  getUpdates(input: {
    readonly offset?: number
    readonly timeoutSeconds: number
    readonly signal?: AbortSignal
  }): Promise<{ readonly ok: true; readonly updates: readonly TelegramUpdate[] } | TelegramFailure>
  sendMessage(input: {
    readonly chatId: string
    readonly text: string
  }): Promise<{ readonly ok: true } | TelegramFailure>
}

export interface TelegramBotClientConfig {
  readonly token: string
  readonly fetchImpl?: typeof fetch
  /** For tests and a self-hosted Bot API server; defaults to Telegram's. */
  readonly apiBase?: string
}

/** A chat's display name: a group's title, or a private chat's first name. */
export function telegramChatLabel(chat: {
  readonly type?: unknown
  readonly title?: unknown
  readonly first_name?: unknown
}): string {
  if (typeof chat.title === 'string' && chat.title.trim() !== '')
    return chat.title.trim().slice(0, 128)
  if (typeof chat.first_name === 'string' && chat.first_name.trim() !== '') {
    return chat.first_name.trim().slice(0, 128)
  }
  return chat.type === 'private' ? 'Private chat' : 'Telegram chat'
}

const idString = (value: unknown): string | null =>
  typeof value === 'number' && Number.isSafeInteger(value)
    ? String(value)
    : typeof value === 'string' && /^-?\d{1,20}$/u.test(value)
      ? value
      : null

function parseChat(value: unknown): TelegramChat | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const id = idString(record['id'])
  if (id === null) return null
  return {
    id,
    type: typeof record['type'] === 'string' ? record['type'] : 'unknown',
    label: telegramChatLabel(record),
  }
}

function parseUpdate(value: unknown): TelegramUpdate | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const updateId = record['update_id']
  if (typeof updateId !== 'number' || !Number.isSafeInteger(updateId)) return null
  const message = record['message']
  if (typeof message !== 'object' || message === null) {
    return { updateId, chat: null, text: null, migrateToChatId: null }
  }
  const m = message as Record<string, unknown>
  return {
    updateId,
    chat: parseChat(m['chat']),
    text: typeof m['text'] === 'string' ? m['text'] : null,
    migrateToChatId: idString(m['migrate_to_chat_id']),
  }
}

function classify(status: number, body: Record<string, unknown> | null): TelegramFailure {
  const detail = `telegram responded ${String(status)}`
  const parameters =
    body !== null && typeof body['parameters'] === 'object' && body['parameters'] !== null
      ? (body['parameters'] as Record<string, unknown>)
      : {}
  const migrateTo = idString(parameters['migrate_to_chat_id'])
  if (migrateTo !== null)
    return { ok: false, reason: 'migrated', migrateToChatId: migrateTo, detail }
  if (status === 429) {
    const retry = parameters['retry_after']
    return {
      ok: false,
      reason: 'rate_limited',
      retryAfterSeconds: typeof retry === 'number' && retry > 0 ? Math.ceil(retry) : 30,
      detail,
    }
  }
  if (status === 401) return { ok: false, reason: 'unauthorized', detail }
  if (status === 403) return { ok: false, reason: 'chat_unavailable', detail }
  if (status === 409) return { ok: false, reason: 'conflict', detail }
  // The description is read for one fixed phrase and never copied: a chat that
  // was deleted, or that the bot was never in, answers 400 with it.
  const description =
    body !== null && typeof body['description'] === 'string' ? body['description'] : ''
  if (status === 400 && /chat not found/iu.test(description)) {
    return { ok: false, reason: 'chat_unavailable', detail }
  }
  if (status >= 400 && status < 500) return { ok: false, reason: 'invalid', detail }
  return { ok: false, reason: 'unavailable', detail }
}

/**
 * The bot's numeric id, which is the part of a token before the colon
 * (`<bot id>:<secret>`). An identifier, not a credential: it is what a poll
 * offset and a poller lease are keyed by, so replacing the bot starts both
 * afresh. Null for something that is not shaped like a token.
 */
export function telegramBotIdFromToken(token: string): string | null {
  const match = /^(\d{3,20}):/u.exec(token)
  return match === null ? null : (match[1] as string)
}

export function createTelegramBotClient(config: TelegramBotClientConfig): TelegramBotClient {
  const fetchImpl = config.fetchImpl ?? fetch
  const base = (config.apiBase ?? API_BASE).replace(/\/+$/u, '')

  const call = async (
    method: string,
    payload: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ ok: true; result: unknown } | TelegramFailure> => {
    // One controller per call, with a timer and a listener that are both
    // taken down when the call ends. `AbortSignal.any([signal, timeout])` on a
    // signal that lives as long as the poller leaves a dependent signal behind
    // for every poll.
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const onAbort = () => controller.abort()
    if (signal?.aborted) controller.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    let response: Response
    let body: Record<string, unknown> | null = null
    try {
      try {
        response = await fetchImpl(`${base}/bot${config.token}/${method}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal,
        })
      } catch {
        // A thrown fetch error can carry the request URL, and the URL carries
        // the token, so nothing of it is kept.
        return { ok: false, reason: 'unavailable', detail: 'telegram request failed' }
      }
      try {
        const text = await response.text()
        if (text.length <= MAX_BODY_BYTES) {
          const parsed = JSON.parse(text) as unknown
          if (typeof parsed === 'object' && parsed !== null)
            body = parsed as Record<string, unknown>
        }
      } catch {
        body = null
      }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    if (response.ok && body !== null && body['ok'] === true) {
      return { ok: true, result: body['result'] }
    }
    if (response.ok) {
      return { ok: false, reason: 'unavailable', detail: 'telegram answered without a result' }
    }
    return classify(response.status, body)
  }

  return {
    async getMe() {
      const outcome = await call('getMe', {}, FETCH_TIMEOUT_MS)
      if (!outcome.ok) return outcome
      const result = outcome.result as Record<string, unknown> | null
      const id = idString(result?.['id'])
      const username = result?.['username']
      if (id === null || typeof username !== 'string' || username === '') {
        return { ok: false, reason: 'unavailable', detail: 'telegram getMe had no username' }
      }
      return { ok: true, bot: { id, username } }
    },

    async getUpdates(input) {
      const outcome = await call(
        'getUpdates',
        {
          ...(input.offset === undefined ? {} : { offset: input.offset }),
          timeout: input.timeoutSeconds,
          limit: 100,
          // Only messages: `/start CODE`, and the service message that says a
          // group became a supergroup.
          allowed_updates: ['message'],
        },
        // The long poll holds the request open for `timeout` seconds, so the
        // client's own deadline sits past it.
        input.timeoutSeconds * 1000 + FETCH_TIMEOUT_MS,
        input.signal,
      )
      if (!outcome.ok) return outcome
      if (!Array.isArray(outcome.result)) {
        return { ok: false, reason: 'unavailable', detail: 'telegram getUpdates was not a list' }
      }
      const updates = outcome.result
        .map(parseUpdate)
        .filter((update): update is TelegramUpdate => update !== null)
      return { ok: true, updates }
    },

    async sendMessage(input) {
      const outcome = await call(
        'sendMessage',
        {
          chat_id: Number(input.chatId),
          text: input.text,
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
        },
        FETCH_TIMEOUT_MS,
      )
      return outcome.ok ? { ok: true } : outcome
    },
  }
}
