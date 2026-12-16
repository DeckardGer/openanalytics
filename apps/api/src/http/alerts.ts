import { randomBytes } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { ApiError } from '@openanalytics/contracts'
import {
  ALERT_RULE_KINDS,
  TELEGRAM_LINK_TTL_MINUTES,
  alertChannelAad,
  alertRuleDefaults,
  isAlertEvent,
  isAlertRuleKind,
  parseAlertRuleSettings,
  roleHasCapability,
  telegramLinkCodeHash,
  validateAlertRuleSettings,
  type AlertRuleKind,
} from '@openanalytics/domain'
import {
  isBlockedWebhookAddress,
  normalizeAlertWebhookUrl,
  type CredentialVault,
} from '@openanalytics/integrations'
import {
  createAlertChannel,
  createAlertTelegramLink,
  deleteAlertChannel,
  listAlertChannels,
  listAlertEmailOptIns,
  listAlertHistory,
  listAlertRules,
  newId,
  readAlertChannel,
  readAlertTelegramLink,
  readDeploymentSetting,
  readSiteMemberId,
  recordAlert,
  saveAlertRule,
  setAlertEmailOptIn,
  updateAlertChannel,
  type AlertChannelRecord,
  type AlertHistoryItem,
  type AlertRuleRecord,
  type Database,
} from '@openanalytics/postgres'
import { Hono, type Context } from 'hono'
import { requireCapability, siteMembership, type ApiVariables } from './middleware.ts'
import type { RateLimiter } from './rate-limit.ts'

/**
 * Alerts (migration 0056): a site's rules, channels, the email opt-in, the
 * Telegram connect flow, test sends and the history.
 *
 * **Owner or admin** on every route (`site:settings`): alerts are site
 * configuration. Two things inside are owner-only, because they are statements
 * about money (`revenue:read`): the `revenue` rule, and a channel's
 * `include_revenue`. A channel an admin adds gets no revenue until an owner
 * allows it, and the history lists revenue alerts to owners only.
 *
 * **Session-only.** No `GRANT_WRITE_ALLOWLIST` row: which chat or URL this
 * install posts a site's numbers to is not something an OAuth client may read
 * or change. The read-only MCP tool reads the history through its own route.
 *
 * **A channel's secret goes in and never comes out.** A Telegram chat id is
 * captured by the worker and encrypted there; a webhook's URL and signing
 * secret are encrypted here with the credential keyring, AAD-bound to the site
 * and the channel, and every read renders a channel through `channelJson`,
 * which names its fields. Logs and audit rows carry kinds and ids only.
 *
 * **Nothing is delivered from a request.** A test send records an alert and a
 * pending delivery; the worker sends it, exactly as it sends a real one.
 */

type Env = { Variables: ApiVariables }

const HISTORY_DEFAULT_LIMIT = 25
const HISTORY_MAX_LIMIT = 100
const SIGNING_SECRET_MIN = 24
const SIGNING_SECRET_MAX = 256

export interface AlertsRoutesDeps {
  readonly db: Database
  /** `ALERTS_ENABLED`: reported, so the screen can say alerts are off. */
  readonly enabled: boolean
  /** `ALERTS_WEBHOOK_ALLOW_PRIVATE_NETWORKS`. */
  readonly allowPrivateNetworks: boolean
  /** Absent without a keyring: webhooks and Telegram are then not offered. */
  readonly vault?: CredentialVault
  /** Test sends and connect codes, keyed by caller. */
  readonly rateLimiter: RateLimiter
  /** DNS, injectable for tests. */
  readonly resolveHost?: (host: string) => Promise<readonly { address: string }[]>
  readonly now?: () => Date
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

/** A path id, or a 404 for something that cannot be one (no query is made). */
function idParam(value: string, what: string): string {
  if (!UUID.test(value)) throw new ApiError('NOT_FOUND', `No such ${what}`)
  return value.toLowerCase()
}

function validationFailed(message: string, field: string): never {
  throw new ApiError('VALIDATION_FAILED', message, {
    details: { issues: [{ field, code: 'invalid', message }] },
  })
}

async function readObject(c: Context<Env>, optional = false): Promise<Record<string, unknown>> {
  const text = await c.req.text()
  if (text.trim() === '' && optional) return {}
  try {
    const body = JSON.parse(text) as unknown
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Error('shape')
    return body as Record<string, unknown>
  } catch {
    throw new ApiError('VALIDATION_FAILED', 'A JSON request body is required')
  }
}

const isoOrNull = (value: Date | null): string | null => value?.toISOString() ?? null

export interface AlertChannelJson {
  readonly id: string
  readonly kind: 'telegram' | 'email' | 'webhook'
  readonly label: string
  readonly enabled: boolean
  readonly include_revenue: boolean
  readonly detail: Record<string, string>
  readonly last_delivered_at: string | null
  readonly last_error: string | null
  readonly created_at: string
}

/** The wire shape of a channel. Names every field it returns; never the secret. */
export function channelJson(row: AlertChannelRecord): AlertChannelJson {
  const detail: Record<string, string> = {}
  if (typeof row.detail['chat_type'] === 'string') detail['chat_type'] = row.detail['chat_type']
  if (typeof row.detail['host'] === 'string') detail['host'] = row.detail['host']
  return {
    id: row.id,
    kind: row.kind,
    label: row.label,
    enabled: row.enabled,
    include_revenue: row.includeRevenue,
    detail,
    last_delivered_at: isoOrNull(row.lastDeliveredAt),
    last_error: row.lastError,
    created_at: row.createdAt.toISOString(),
  }
}

function ruleJson(kind: AlertRuleKind, row: AlertRuleRecord | undefined) {
  if (row === undefined) {
    const defaults = alertRuleDefaults(kind)
    return {
      kind,
      enabled: defaults.enabled,
      settings: defaults.settings,
      channel_ids: null,
      updated_at: null,
    }
  }
  return {
    kind,
    enabled: row.enabled,
    settings: parseAlertRuleSettings(kind, row.settings),
    channel_ids: row.channelIds === null ? null : [...row.channelIds],
    updated_at: row.updatedAt.toISOString(),
  }
}

function historyJson(item: AlertHistoryItem) {
  return {
    id: item.id,
    event: isAlertEvent(item.event) ? item.event : 'test',
    title: item.title,
    occurred_at: item.occurredAt.toISOString(),
    deliveries: item.deliveries.map((delivery) => ({
      id: delivery.id,
      channel_id: delivery.channelId,
      channel_kind: delivery.channelKind,
      channel_label: delivery.channelLabel,
      status: delivery.status,
      attempts: delivery.attempts,
      error: delivery.lastError,
      recipients: delivery.recipients,
      delivered_at: isoOrNull(delivery.deliveredAt),
    })),
  }
}

function encodeCursor(item: AlertHistoryItem): string {
  return Buffer.from(`${item.occurredAt.toISOString()}|${item.id}`).toString('base64url')
}

function decodeCursor(raw: string): { occurredAt: Date; id: string } {
  const text = Buffer.from(raw, 'base64url').toString('utf8')
  const [at, id] = text.split('|')
  const occurredAt = new Date(at ?? '')
  if (Number.isNaN(occurredAt.getTime()) || id === undefined || !/^[0-9a-f-]{36}$/iu.test(id)) {
    validationFailed('The cursor is not one this endpoint issued.', 'cursor')
  }
  return { occurredAt, id }
}

export function createAlertRoutes(deps: AlertsRoutesDeps): Hono<Env> {
  const { db } = deps
  const app = new Hono<Env>()
  const now = () => deps.now?.() ?? new Date()
  const resolveHost =
    deps.resolveHost ?? (async (host: string) => await lookup(host, { all: true, verbatim: true }))

  app.use('/sites/:site_id/alerts', siteMembership(db), requireCapability('site:settings'))
  app.use('/sites/:site_id/alerts/*', siteMembership(db), requireCapability('site:settings'))

  const isOwner = (c: Context<Env>) => roleHasCapability(c.get('membership').role, 'revenue:read')

  /** The bot, when the operator stored one and this build can decrypt. */
  const telegramBot = async (): Promise<{ username: string } | null> => {
    if (deps.vault === undefined) return null
    const row = await readDeploymentSetting(db, 'telegram')
    const username = row?.settings['bot_username']
    if (
      row === null ||
      row.encryptedSecret === null ||
      typeof username !== 'string' ||
      username === ''
    ) {
      return null
    }
    return { username }
  }

  const memberId = async (c: Context<Env>): Promise<string> => {
    const id = await readSiteMemberId(db, {
      siteId: c.get('membership').siteId,
      userId: c.get('user').id,
    })
    if (id === null) throw new ApiError('SITE_NOT_FOUND', 'No such site')
    return id
  }

  const limit = (c: Context<Env>, bucket: string) => {
    const window = deps.rateLimiter.check(`${bucket}:${c.get('user').id}`)
    if (!window.allowed) {
      throw new ApiError('RATE_LIMITED', 'Wait a moment before trying again.', {
        details: { retry_after_seconds: window.retryAfterSeconds },
      })
    }
  }

  /**
   * A webhook URL in its stored form, refused when it cannot be reached
   * safely. The worker checks the addresses again before every send; this
   * check is for an answer now rather than a failed delivery later.
   */
  const checkWebhookUrl = async (raw: unknown): Promise<string> => {
    const url = normalizeAlertWebhookUrl(raw, deps.allowPrivateNetworks)
    if (url === null) {
      validationFailed(
        deps.allowPrivateNetworks
          ? 'Enter an http or https URL with no username or password in it.'
          : 'Enter an https URL with no username or password in it.',
        'url',
      )
    }
    if (!deps.allowPrivateNetworks) {
      const host = new URL(url).hostname.replace(/^\[|\]$/gu, '')
      let addresses: readonly { address: string }[]
      try {
        addresses = await resolveHost(host)
      } catch {
        validationFailed('That host does not resolve.', 'url')
      }
      if (addresses.length === 0 || addresses.some((a) => isBlockedWebhookAddress(a.address))) {
        validationFailed(
          'That host resolves to a private or reserved address. The operator can allow those with ALERTS_WEBHOOK_ALLOW_PRIVATE_NETWORKS.',
          'url',
        )
      }
    }
    return url
  }

  const readSigningSecret = (raw: unknown): string => {
    if (
      typeof raw !== 'string' ||
      raw.length < SIGNING_SECRET_MIN ||
      raw.length > SIGNING_SECRET_MAX
    ) {
      validationFailed(
        `A signing secret is ${String(SIGNING_SECRET_MIN)} to ${String(SIGNING_SECRET_MAX)} characters.`,
        'signing_secret',
      )
    }
    if (/\s/u.test(raw))
      validationFailed('A signing secret cannot contain spaces.', 'signing_secret')
    return raw
  }

  app.get('/sites/:site_id/alerts', async (c) => {
    const { siteId } = c.get('membership')
    const [rules, channels, optIns, bot, member] = await Promise.all([
      listAlertRules(db, siteId),
      listAlertChannels(db, siteId),
      listAlertEmailOptIns(db, siteId),
      telegramBot(),
      memberId(c),
    ])
    const byKind = new Map(rules.map((rule) => [rule.kind, rule]))
    return c.json({
      alerts_enabled: deps.enabled,
      available: {
        telegram: deps.enabled && bot !== null,
        email: deps.enabled,
        webhook: deps.enabled && deps.vault !== undefined,
      },
      telegram_bot: bot,
      can_manage_revenue: isOwner(c),
      rules: ALERT_RULE_KINDS.map((kind) => ruleJson(kind, byKind.get(kind))),
      channels: channels.map(channelJson),
      email: { subscribed: optIns.includes(member), recipients: optIns.length },
    })
  })

  app.put('/sites/:site_id/alerts/rules/:kind', async (c) => {
    const { siteId } = c.get('membership')
    const kind = c.req.param('kind')
    if (!isAlertRuleKind(kind)) throw new ApiError('NOT_FOUND', 'No such alert kind')
    if (kind === 'revenue' && !isOwner(c)) {
      throw new ApiError('FORBIDDEN', 'Only an owner can change revenue alerts')
    }
    const body = await readObject(c)
    if (typeof body['enabled'] !== 'boolean')
      validationFailed('Say whether the alert is on.', 'enabled')
    const validated = validateAlertRuleSettings(kind, body['settings'] ?? {})
    if (!validated.ok) {
      throw new ApiError('VALIDATION_FAILED', 'The alert settings are not valid', {
        details: { issues: validated.issues.map((issue) => ({ ...issue, code: 'invalid' })) },
      })
    }
    if (kind === 'goal' && body['enabled'] === true) {
      const events = (validated.settings as { events: readonly string[] }).events
      if (events.length === 0)
        validationFailed('Pick at least one event to watch.', 'settings.events')
    }
    let channelIds: string[] | null = null
    const rawIds = body['channel_ids']
    if (rawIds !== undefined && rawIds !== null) {
      if (
        !Array.isArray(rawIds) ||
        rawIds.length > 50 ||
        rawIds.some((id) => typeof id !== 'string')
      ) {
        validationFailed('channel_ids is a list of channel ids, or null.', 'channel_ids')
      }
      const owned = new Set((await listAlertChannels(db, siteId)).map((channel) => channel.id))
      channelIds = [...new Set(rawIds as string[])]
      if (channelIds.some((id) => !owned.has(id))) {
        validationFailed('A channel in channel_ids is not one of this site’s.', 'channel_ids')
      }
    }
    const saved = await saveAlertRule(db, {
      siteId,
      kind,
      enabled: body['enabled'],
      settings: { ...validated.settings },
      channelIds,
      actorUserId: c.get('user').id,
      now: now(),
    })
    c.get('logger')?.info('alert_rule_saved', { site_id: siteId, kind, enabled: saved.enabled })
    return c.json(ruleJson(kind, saved))
  })

  app.post('/sites/:site_id/alerts/channels', async (c) => {
    const { siteId } = c.get('membership')
    const body = await readObject(c)
    const kind = body['kind']
    const includeRevenue = isOwner(c) && body['include_revenue'] === true
    const rawLabel = typeof body['label'] === 'string' ? body['label'].trim() : ''
    if (rawLabel.length > 128) validationFailed('A label is at most 128 characters.', 'label')

    if (kind === 'email') {
      // Email is gated per recipient (owners only for revenue) at delivery,
      // so the channel itself carries revenue.
      const created = await createAlertChannel(db, {
        siteId,
        kind: 'email',
        label: rawLabel === '' ? 'Email' : rawLabel,
        includeRevenue: true,
        actorUserId: c.get('user').id,
      })
      if (!created.ok) {
        if (created.conflict === 'email_exists') {
          throw new ApiError('IDEMPOTENCY_CONFLICT', 'This site already has an email channel')
        }
        throw new ApiError('SITE_NOT_FOUND', 'No such site')
      }
      await setAlertEmailOptIn(db, { siteId, memberId: await memberId(c), subscribed: true })
      return c.json(channelJson(created.channel), 201)
    }

    if (kind === 'webhook') {
      const vault = deps.vault
      if (vault === undefined) {
        throw new ApiError(
          'NOT_FOUND',
          'This deployment cannot store a webhook secret (no credential keyring)',
        )
      }
      const url = await checkWebhookUrl(body['url'])
      const secret = readSigningSecret(body['signing_secret'])
      const host = new URL(url).host
      const created = await createAlertChannel(db, {
        siteId,
        kind: 'webhook',
        label: rawLabel === '' ? host : rawLabel,
        includeRevenue,
        detail: { host },
        encrypt: (channelId) =>
          vault.encrypt(JSON.stringify({ url, secret }), alertChannelAad({ siteId, channelId })),
        actorUserId: c.get('user').id,
      })
      if (!created.ok) throw new ApiError('SITE_NOT_FOUND', 'No such site')
      c.get('logger')?.info('alert_channel_added', { site_id: siteId, kind: 'webhook' })
      return c.json(channelJson(created.channel), 201)
    }

    validationFailed('kind is email or webhook. Telegram chats are connected with a link.', 'kind')
  })

  app.patch('/sites/:site_id/alerts/channels/:channel_id', async (c) => {
    const { siteId } = c.get('membership')
    const channelId = idParam(c.req.param('channel_id'), 'channel')
    const existing = await readAlertChannel(db, siteId, channelId)
    if (existing === null) throw new ApiError('NOT_FOUND', 'No such channel')
    const body = await readObject(c)
    if (body['enabled'] !== undefined && typeof body['enabled'] !== 'boolean') {
      validationFailed('enabled is true or false.', 'enabled')
    }
    if (body['include_revenue'] !== undefined) {
      if (typeof body['include_revenue'] !== 'boolean') {
        validationFailed('include_revenue is true or false.', 'include_revenue')
      }
      if (!isOwner(c))
        throw new ApiError(
          'FORBIDDEN',
          'Only an owner can change whether a channel receives revenue',
        )
      if (existing.kind === 'email') {
        validationFailed(
          'Email sends revenue to owners only, whatever this says.',
          'include_revenue',
        )
      }
    }
    let label: string | undefined
    if (body['label'] !== undefined) {
      label = typeof body['label'] === 'string' ? body['label'].trim() : ''
      if (label === '' || label.length > 128)
        validationFailed('A label is 1 to 128 characters.', 'label')
    }
    let secret: { stored: string; keyVersion: string } | undefined
    let detail: Record<string, unknown> | undefined
    if (body['url'] !== undefined || body['signing_secret'] !== undefined) {
      if (existing.kind !== 'webhook')
        validationFailed('Only a webhook has a URL and a secret.', 'url')
      const vault = deps.vault
      if (vault === undefined || existing.encryptedSecret === null) {
        throw new ApiError(
          'NOT_FOUND',
          'This deployment cannot store a webhook secret (no credential keyring)',
        )
      }
      const aad = alertChannelAad({ siteId, channelId })
      const current = vault.decrypt(existing.encryptedSecret, aad)
      const stored = current.ok
        ? (JSON.parse(current.plaintext) as { url?: string; secret?: string })
        : {}
      const url = body['url'] === undefined ? stored.url : await checkWebhookUrl(body['url'])
      const signing =
        body['signing_secret'] === undefined
          ? stored.secret
          : readSigningSecret(body['signing_secret'])
      if (url === undefined || signing === undefined) {
        validationFailed(
          'The stored webhook cannot be read; enter both the URL and the secret again.',
          'url',
        )
      }
      secret = vault.encrypt(JSON.stringify({ url, secret: signing }), aad)
      detail = { host: new URL(url).host }
    }
    const updated = await updateAlertChannel(db, {
      siteId,
      channelId,
      ...(typeof body['enabled'] === 'boolean' ? { enabled: body['enabled'] } : {}),
      ...(typeof body['include_revenue'] === 'boolean'
        ? { includeRevenue: body['include_revenue'] }
        : {}),
      ...(label === undefined ? {} : { label }),
      ...(secret === undefined ? {} : { secret }),
      ...(detail === undefined ? {} : { detail }),
      actorUserId: c.get('user').id,
    })
    if (updated === null) throw new ApiError('NOT_FOUND', 'No such channel')
    return c.json(channelJson(updated))
  })

  app.delete('/sites/:site_id/alerts/channels/:channel_id', async (c) => {
    const { siteId } = c.get('membership')
    const removed = await deleteAlertChannel(db, {
      siteId,
      channelId: idParam(c.req.param('channel_id'), 'channel'),
      actorUserId: c.get('user').id,
    })
    if (!removed) throw new ApiError('NOT_FOUND', 'No such channel')
    return c.body(null, 204)
  })

  app.post('/sites/:site_id/alerts/channels/:channel_id/test', async (c) => {
    const { siteId } = c.get('membership')
    const channel = await readAlertChannel(
      db,
      siteId,
      idParam(c.req.param('channel_id'), 'channel'),
    )
    if (channel === null) throw new ApiError('NOT_FOUND', 'No such channel')
    limit(c, 'alert-test')
    const saved = await recordAlert(db, {
      siteId,
      event: 'test',
      // A fresh key every press: "send another" means another.
      dedupeKey: `test:${newId()}`,
      title: 'Test alert',
      payload: {},
      isRevenue: false,
      occurredAt: now(),
      channels: [{ id: channel.id, kind: channel.kind, label: channel.label }],
    })
    if (saved === null) throw new ApiError('INTERNAL_ERROR', 'The test could not be queued')
    c.get('logger')?.info('alert_test_queued', { site_id: siteId, channel_kind: channel.kind })
    return c.json({ alert_id: saved.alertId }, 202)
  })

  app.post('/sites/:site_id/alerts/telegram/links', async (c) => {
    const { siteId } = c.get('membership')
    const bot = deps.enabled ? await telegramBot() : null
    if (bot === null) {
      throw new ApiError('NOT_FOUND', 'This deployment has no Telegram bot configured')
    }
    const body = await readObject(c, true)
    limit(c, 'alert-telegram-link')
    // 24 random bytes, base64url: 32 characters of `A-Za-z0-9_-`, inside the
    // deep-link payload's alphabet and its 64-character limit.
    const code = randomBytes(24).toString('base64url')
    const expiresAt = new Date(now().getTime() + TELEGRAM_LINK_TTL_MINUTES * 60_000)
    const link = await createAlertTelegramLink(db, {
      siteId,
      codeHash: telegramLinkCodeHash(code),
      includeRevenue: isOwner(c) && body['include_revenue'] === true,
      expiresAt,
    })
    const base = `https://t.me/${encodeURIComponent(bot.username)}`
    return c.json(
      {
        id: link.id,
        url: `${base}?start=${code}`,
        group_url: `${base}?startgroup=${code}`,
        bot_username: bot.username,
        expires_at: expiresAt.toISOString(),
      },
      201,
    )
  })

  app.get('/sites/:site_id/alerts/telegram/links/:link_id', async (c) => {
    const { siteId } = c.get('membership')
    const link = await readAlertTelegramLink(db, siteId, idParam(c.req.param('link_id'), 'link'))
    if (link === null) throw new ApiError('NOT_FOUND', 'No such link')
    if (link.status === 'connected') {
      const channel =
        link.channelId === null ? null : await readAlertChannel(db, siteId, link.channelId)
      return c.json({
        status: 'connected',
        channel: channel === null ? null : channelJson(channel),
      })
    }
    return c.json({ status: link.expiresAt <= now() ? 'expired' : 'pending', channel: null })
  })

  app.put('/sites/:site_id/alerts/email/me', async (c) => {
    const { siteId } = c.get('membership')
    const body = await readObject(c)
    if (typeof body['subscribed'] !== 'boolean')
      validationFailed('subscribed is true or false.', 'subscribed')
    const subscribed = body['subscribed']
    if (subscribed) {
      const channels = await listAlertChannels(db, siteId)
      if (!channels.some((channel) => channel.kind === 'email')) {
        const created = await createAlertChannel(db, {
          siteId,
          kind: 'email',
          label: 'Email',
          includeRevenue: true,
          actorUserId: c.get('user').id,
        })
        if (!created.ok && created.conflict === 'site_unavailable') {
          throw new ApiError('SITE_NOT_FOUND', 'No such site')
        }
      }
    }
    await setAlertEmailOptIn(db, { siteId, memberId: await memberId(c), subscribed })
    return c.json({ subscribed })
  })

  app.get('/sites/:site_id/alerts/history', async (c) => {
    const { siteId } = c.get('membership')
    const rawLimit = c.req.query('limit')
    const pageSize = rawLimit === undefined ? HISTORY_DEFAULT_LIMIT : Number(rawLimit)
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > HISTORY_MAX_LIMIT) {
      validationFailed(`limit is 1 to ${String(HISTORY_MAX_LIMIT)}.`, 'limit')
    }
    const cursor = c.req.query('cursor')
    const items = await listAlertHistory(db, {
      siteId,
      includeRevenue: isOwner(c),
      limit: pageSize + 1,
      ...(cursor === undefined ? {} : { before: decodeCursor(cursor) }),
    })
    const page = items.slice(0, pageSize)
    const last = page[page.length - 1]
    return c.json({
      items: page.map(historyJson),
      next_cursor: items.length > pageSize && last !== undefined ? encodeCursor(last) : null,
    })
  })

  return app
}
