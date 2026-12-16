import { randomBytes } from 'node:crypto'
import type { Auth } from '@openanalytics/auth'
import { alertChannelAad, loadServiceEnv, telegramLinkCodeHash } from '@openanalytics/domain'
import { createCredentialVault, deploymentSettingAad } from '@openanalytics/integrations'
import type * as PostgresModule from '@openanalytics/postgres'
import type {
  AlertChannelRecord,
  AlertRuleRecord,
  CreateAlertChannelInput,
  Database,
  RecordAlertInput,
  UpdateAlertChannelInput,
} from '@openanalytics/postgres'
import { createServiceMetadata } from '@openanalytics/observability'
import { createCapturedLogger, testEnv } from '@openanalytics/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The alerts surface (migration 0056): who may do what, that no channel secret
 * ever comes back out, that a webhook cannot be pointed inward, and the
 * Telegram connect flow's links. The repository is faked here; the migration
 * suite runs it against Postgres.
 */

const SITE = '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77'
const OWNER = 'u-owner'
const ADMIN = 'u-admin'
const VIEWER = 'u-viewer'
const OPERATOR = OWNER
// Token-shaped for the api's check, and deliberately not Telegram's real
// shape (`<8-10 digits>:AA…`), so the leak scan never mistakes it for one.
const BOT_TOKEN = '1234567:test-bot-token-not-a-real-one-beef'
const WEBHOOK_SECRET = 'whsec_super_secret_value_123456'
const KEYRING = JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } })
const vault = createCredentialVault(KEYRING)
// A second token, for the environment, and two OAuth grants for the owner: one
// that may read revenue and one that may not.
const ENV_BOT_TOKEN = '7654321:test-env-token-not-a-real-one-cafe'
const GRANT_ANALYTICS = 'oat_analytics_only'
const GRANT_REVENUE = 'oat_with_revenue'
const GRANT_ADMIN_REVENUE = 'oat_admin_with_revenue'
const storedBot = () => ({
  settings: { bot_username: 'oa_alerts_bot' },
  encryptedSecret: vault.encrypt(BOT_TOKEN, deploymentSettingAad('telegram')).stored,
})

const memberships = new Map<string, { role: string; isBillingOwner: boolean }>([
  [OWNER, { role: 'owner', isBillingOwner: true }],
  [ADMIN, { role: 'admin', isBillingOwner: false }],
  [VIEWER, { role: 'viewer', isBillingOwner: false }],
])

const world = {
  channels: [] as AlertChannelRecord[],
  rules: [] as AlertRuleRecord[],
  optIns: new Set<string>(),
  links: [] as { id: string; codeHash: string; includeRevenue: boolean; expiresAt: Date }[],
  alerts: [] as RecordAlertInput[],
  telegram: null as null | { settings: Record<string, unknown>; encryptedSecret: string | null },
  deploymentWrites: [] as {
    scope: string
    settings: Record<string, unknown>
    encryptedSecret: string | null
  }[],
  updates: [] as UpdateAlertChannelInput[],
  historyReads: [] as { includeRevenue: boolean }[],
}

function record(input: CreateAlertChannelInput, id: string): AlertChannelRecord {
  const secret = input.encrypt?.(id)
  return {
    id,
    siteId: input.siteId,
    kind: input.kind,
    label: input.label,
    enabled: true,
    includeRevenue: input.includeRevenue,
    encryptedSecret: secret?.stored ?? null,
    keyVersion: secret?.keyVersion ?? null,
    detail: input.detail ?? {},
    lastDeliveredAt: null,
    lastError: null,
    cooldownUntil: null,
    createdAt: new Date('2026-12-16T00:00:00Z'),
    updatedAt: new Date('2026-12-16T00:00:00Z'),
  }
}

vi.mock('@openanalytics/postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof PostgresModule>()
  let next = 0
  const id = () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`
  return {
    ...actual,
    getMembership: async (_db: unknown, params: { siteId: string; userId: string }) =>
      params.siteId === SITE ? (memberships.get(params.userId) ?? null) : null,
    readSiteMemberId: async (_db: unknown, input: { userId: string }) => `m-${input.userId}`,
    deploymentOperatorUserId: async () => OPERATOR,
    readDeploymentSetting: async (_db: unknown, scope: string) =>
      scope === 'telegram' && world.telegram
        ? {
            scope,
            ...world.telegram,
            keyVersion: world.telegram.encryptedSecret ? 'k1' : null,
            secretLast4: 'saw0',
            updatedByUserId: OWNER,
            updatedAt: new Date('2026-12-16T00:00:00Z'),
          }
        : null,
    writeDeploymentSetting: async (
      _db: unknown,
      input: {
        scope: string
        settings: Record<string, unknown>
        encryptedSecret: string | null
        secretLast4: string
      },
    ) => {
      world.deploymentWrites.push(input)
      if (input.scope === 'telegram') world.telegram = input
      return {
        ...input,
        keyVersion: 'k1',
        updatedByUserId: OWNER,
        updatedAt: new Date('2026-12-16T00:00:00Z'),
      }
    },
    listAlertRules: async () => world.rules,
    listAlertChannels: async () => world.channels,
    listAlertEmailOptIns: async () => [...world.optIns],
    readAlertChannel: async (_db: unknown, _siteId: string, channelId: string) =>
      world.channels.find((c) => c.id === channelId) ?? null,
    createAlertChannel: async (_db: unknown, input: CreateAlertChannelInput) => {
      if (input.kind === 'email' && world.channels.some((c) => c.kind === 'email')) {
        return { ok: false, conflict: 'email_exists' }
      }
      const channel = record(input, id())
      world.channels.push(channel)
      return { ok: true, channel }
    },
    // The repository's contract, in memory: the owner rule is decided against
    // the row as it is at the write, and the destination is merged from it.
    updateAlertChannel: async (_db: unknown, input: UpdateAlertChannelInput) => {
      world.updates.push(input)
      const found = world.channels.find((c) => c.id === input.channelId)
      if (!found) return { ok: false, reason: 'not_found' }
      if (input.includeRevenue !== undefined && !input.actorIsOwner) {
        return { ok: false, reason: 'owner_required' }
      }
      if (input.destination !== undefined && found.includeRevenue && !input.actorIsOwner) {
        return { ok: false, reason: 'owner_required' }
      }
      const destination = input.destination?.(found)
      if (destination === null) return { ok: false, reason: 'destination_unreadable' }
      const updated = {
        ...found,
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        ...(input.includeRevenue === undefined ? {} : { includeRevenue: input.includeRevenue }),
        ...(input.label === undefined ? {} : { label: input.label }),
        ...(destination === undefined
          ? {}
          : {
              encryptedSecret: destination.stored,
              keyVersion: destination.keyVersion,
              detail: destination.detail,
            }),
      }
      world.channels = world.channels.map((c) => (c.id === found.id ? updated : c))
      return { ok: true, channel: updated }
    },
    deleteAlertChannel: async (_db: unknown, input: { channelId: string }) => {
      const before = world.channels.length
      world.channels = world.channels.filter((c) => c.id !== input.channelId)
      return world.channels.length < before
    },
    setAlertEmailOptIn: async (_db: unknown, input: { memberId: string; subscribed: boolean }) => {
      if (input.subscribed) world.optIns.add(input.memberId)
      else world.optIns.delete(input.memberId)
    },
    saveAlertRule: async (
      _db: unknown,
      input: {
        siteId: string
        kind: AlertRuleRecord['kind']
        enabled: boolean
        settings: Record<string, unknown>
        channelIds: string[] | null
      },
    ) => {
      const saved: AlertRuleRecord = {
        siteId: input.siteId,
        kind: input.kind,
        enabled: input.enabled,
        settings: input.settings,
        channelIds: input.channelIds,
        state: {},
        armedAt: new Date(),
        evaluatedAt: null,
        version: 1,
        nextEvaluationAt: new Date('2026-12-16T00:00:00Z'),
        updatedAt: new Date('2026-12-16T00:00:00Z'),
      }
      world.rules = [...world.rules.filter((r) => r.kind !== input.kind), saved]
      return saved
    },
    createAlertTelegramLink: async (
      _db: unknown,
      input: { codeHash: string; includeRevenue: boolean; expiresAt: Date },
    ) => {
      const link = { id: id(), ...input }
      world.links.push(link)
      return { id: link.id }
    },
    recordAlert: async (_db: unknown, input: RecordAlertInput) => {
      world.alerts.push(input)
      return { alertId: id() }
    },
    listAlertHistory: async (_db: unknown, input: { includeRevenue: boolean }) => {
      world.historyReads.push({ includeRevenue: input.includeRevenue })
      const sale = {
        id: '00000000-0000-4000-8000-00000000a001',
        event: 'sale',
        title: 'New sale: $49.00',
        isRevenue: true,
        occurredAt: new Date('2026-12-16T10:00:00Z'),
        deliveries: [
          {
            id: '00000000-0000-4000-8000-00000000d001',
            channelId: null,
            channelKind: 'email',
            channelLabel: 'Email',
            status: 'queued',
            attempts: 1,
            lastError: null,
            recipients: 2,
            recipientsDelivered: 1,
            deliveredAt: null,
          },
        ],
      }
      const spike = {
        ...sale,
        id: '00000000-0000-4000-8000-00000000a002',
        event: 'traffic_spike',
        title: 'Traffic spike: 200 visitors in an hour',
        isRevenue: false,
        deliveries: [],
      }
      return input.includeRevenue ? [sale, spike] : [spike]
    },
    resolveOAuthAccessToken: async (_db: unknown, token: string) => {
      const grants: Record<string, { userId: string; scopes: string }> = {
        [GRANT_ANALYTICS]: { userId: OWNER, scopes: 'site:read analytics:read' },
        [GRANT_REVENUE]: { userId: OWNER, scopes: 'site:read analytics:read revenue:read' },
        [GRANT_ADMIN_REVENUE]: { userId: ADMIN, scopes: 'site:read analytics:read revenue:read' },
      }
      const grant = grants[token]
      return grant ? { id: `grant-${token}`, clientId: 'client-1', ...grant } : null
    },
    getAuthedUserById: async (_db: unknown, userId: string) => ({
      id: userId,
      email: `${userId}@example.test`,
      emailVerified: true,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    }),
  }
})

const { createApp } = await import('../../apps/api/src/app.ts')

const auth = {
  api: {
    getSession: async ({ headers }: { headers: Headers }) => {
      const user = headers.get('x-test-user')
      if (user === null) return null
      return {
        user: {
          id: user,
          email: `${user}@example.test`,
          emailVerified: true,
          createdAt: new Date('2026-01-01'),
        },
        session: { createdAt: new Date() },
      }
    },
  },
  handler: async () => new Response(null),
} as unknown as Auth

const captured = createCapturedLogger()

function buildApp(env: Record<string, string> = {}, options: { keyring?: boolean } = {}) {
  return createApp({
    service: createServiceMetadata({ name: 'api', version: '0.0.0-test', environment: 'test' }),
    logger: captured.logger,
    env: loadServiceEnv('api', testEnv(env)),
    auth,
    db: {} as Database,
    ...(options.keyring === false ? {} : { vault }),
  })
}

const app = buildApp()
const BASE = `/v1/sites/${SITE}/alerts`

const send = (method: string, path: string, user?: string, body?: unknown, target = app) =>
  target.fetch(
    new Request(`https://api.test${path}`, {
      method,
      headers: {
        ...(user === undefined ? {} : { 'x-test-user': user }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  )

const errorOf = async (res: Response) => ((await res.json()) as { error: { code: string } }).error

const withGrant = (path: string, token: string) =>
  app.fetch(
    new Request(`https://api.test${path}`, { headers: { authorization: `Bearer ${token}` } }),
  )

beforeEach(() => {
  world.channels = []
  world.rules = []
  world.optIns = new Set()
  world.links = []
  world.alerts = []
  world.telegram = storedBot()
  world.deploymentWrites = []
  world.updates = []
  world.historyReads = []
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('alerts — who may do what', () => {
  it('refuses a viewer and an unknown site', async () => {
    expect((await send('GET', BASE, VIEWER)).status).toBe(403)
    expect(
      (await send('GET', `/v1/sites/00000000-0000-4000-8000-00000000dead/alerts`, OWNER)).status,
    ).toBe(404)
  })

  it('draws every kind with its defaults for a site nobody configured', async () => {
    const res = await send('GET', BASE, ADMIN)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      rules: { kind: string; enabled: boolean }[]
      available: Record<string, boolean>
      can_manage_revenue: boolean
      telegram_bot: { username: string } | null
    }
    expect(body.rules.map((r) => [r.kind, r.enabled])).toEqual([
      ['revenue', true],
      ['tracking_stopped', true],
      ['traffic_anomaly', true],
      ['goal', false],
      ['summary', true],
    ])
    expect(body.available).toEqual({ telegram: true, email: true, webhook: true })
    expect(body.can_manage_revenue).toBe(false)
    expect(body.telegram_bot).toEqual({ username: 'oa_alerts_bot' })
  })

  it('lets only an owner change the revenue rule', async () => {
    expect((await send('PUT', `${BASE}/rules/revenue`, ADMIN, { enabled: false })).status).toBe(403)
    expect((await send('PUT', `${BASE}/rules/revenue`, OWNER, { enabled: false })).status).toBe(200)
    expect(
      (await send('PUT', `${BASE}/rules/traffic_anomaly`, ADMIN, { enabled: false })).status,
    ).toBe(200)
  })

  it('validates settings strictly and refuses a goal with nothing to watch', async () => {
    const bad = await send('PUT', `${BASE}/rules/tracking_stopped`, OWNER, {
      enabled: true,
      settings: { hours: 0 },
    })
    expect(bad.status).toBe(400)
    const empty = await send('PUT', `${BASE}/rules/goal`, OWNER, {
      enabled: true,
      settings: { events: [] },
    })
    expect(empty.status).toBe(400)
    const ok = await send('PUT', `${BASE}/rules/goal`, OWNER, {
      enabled: true,
      settings: { events: ['signup', 'oa:outbound'], mode: 'daily_count', daily_threshold: 5 },
    })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toMatchObject({
      settings: { events: ['signup', 'oa:outbound'], mode: 'daily_count' },
    })
    expect((await send('PUT', `${BASE}/rules/nope`, OWNER, { enabled: true })).status).toBe(404)
  })

  it('refuses a channel id that is not the site’s', async () => {
    const res = await send('PUT', `${BASE}/rules/summary`, OWNER, {
      enabled: true,
      channel_ids: ['00000000-0000-4000-8000-0000000000ff'],
    })
    expect(res.status).toBe(400)
  })
})

describe('alerts — channels', () => {
  it('stores a webhook encrypted, returns only its host, and an admin cannot give it revenue', async () => {
    // An IP literal, so the address check needs no DNS.
    const res = await send('POST', `${BASE}/channels`, ADMIN, {
      kind: 'webhook',
      url: 'https://1.1.1.1/hooks/abc-token',
      signing_secret: WEBHOOK_SECRET,
      include_revenue: true,
    })
    expect(res.status).toBe(201)
    const text = await res.text()
    expect(text).not.toContain(WEBHOOK_SECRET)
    expect(text).not.toContain('abc-token')
    const body = JSON.parse(text) as {
      id: string
      include_revenue: boolean
      detail: { host: string }
    }
    expect(body.include_revenue).toBe(false)
    expect(body.detail.host).toBe('1.1.1.1')
    const stored = world.channels[0]
    const decrypted = vault.decrypt(
      stored?.encryptedSecret ?? '',
      alertChannelAad({ siteId: SITE, channelId: body.id }),
    )
    expect(decrypted.ok && JSON.parse(decrypted.plaintext)).toEqual({
      url: 'https://1.1.1.1/hooks/abc-token',
      secret: WEBHOOK_SECRET,
    })
    // An admin cannot flip it; an owner can.
    expect(
      (await send('PATCH', `${BASE}/channels/${body.id}`, ADMIN, { include_revenue: true })).status,
    ).toBe(403)
    expect(
      (await send('PATCH', `${BASE}/channels/${body.id}`, OWNER, { include_revenue: true })).status,
    ).toBe(200)
  })

  it('refuses a webhook into the private network, plain http, and a short secret', async () => {
    for (const url of [
      'https://127.0.0.1/x',
      'https://10.0.0.5/x',
      'https://169.254.169.254/latest',
      'http://1.1.1.1/x',
    ]) {
      const res = await send('POST', `${BASE}/channels`, OWNER, {
        kind: 'webhook',
        url,
        signing_secret: WEBHOOK_SECRET,
      })
      expect(res.status, url).toBe(400)
    }
    const short = await send('POST', `${BASE}/channels`, OWNER, {
      kind: 'webhook',
      url: 'https://1.1.1.1/x',
      signing_secret: 'short',
    })
    expect(short.status).toBe(400)
  })

  it('allows a LAN receiver when the operator said so', async () => {
    const lan = buildApp({ ALERTS_WEBHOOK_ALLOW_PRIVATE_NETWORKS: 'true' })
    const res = await send(
      'POST',
      `${BASE}/channels`,
      OWNER,
      { kind: 'webhook', url: 'http://192.168.1.20:5678/hook', signing_secret: WEBHOOK_SECRET },
      lan,
    )
    expect(res.status).toBe(201)
  })

  it('does not offer webhooks or Telegram without a keyring', async () => {
    const bare = buildApp({}, { keyring: false })
    const read = (await (await send('GET', BASE, OWNER, undefined, bare)).json()) as {
      available: Record<string, boolean>
    }
    expect(read.available).toEqual({ telegram: false, email: true, webhook: false })
    const res = await send(
      'POST',
      `${BASE}/channels`,
      OWNER,
      { kind: 'webhook', url: 'https://1.1.1.1/x', signing_secret: WEBHOOK_SECRET },
      bare,
    )
    expect(res.status).toBe(404)
  })

  it('opts the caller in to email, creating the channel once', async () => {
    const first = await send('PUT', `${BASE}/email/me`, ADMIN, { subscribed: true })
    expect(await first.json()).toEqual({ subscribed: true })
    await send('PUT', `${BASE}/email/me`, OWNER, { subscribed: true })
    expect(world.channels.filter((c) => c.kind === 'email')).toHaveLength(1)
    expect([...world.optIns].sort()).toEqual([`m-${ADMIN}`, `m-${OWNER}`])
    const read = (await (await send('GET', BASE, ADMIN)).json()) as { email: unknown }
    expect(read.email).toEqual({ subscribed: true, recipients: 2 })
  })

  it('queues a test send as an alert for that one channel', async () => {
    const created = (await (
      await send('POST', `${BASE}/channels`, OWNER, { kind: 'email' })
    ).json()) as { id: string }
    const res = await send('POST', `${BASE}/channels/${created.id}/test`, OWNER)
    expect(res.status).toBe(202)
    expect(world.alerts[0]).toMatchObject({
      event: 'test',
      channels: [{ id: created.id, kind: 'email' }],
    })
    expect((await send('POST', `${BASE}/channels/not-a-uuid/test`, OWNER)).status).toBe(404)
  })

  it('removes a channel, and 404s one that is not there', async () => {
    const created = (await (
      await send('POST', `${BASE}/channels`, OWNER, { kind: 'email' })
    ).json()) as { id: string }
    expect((await send('DELETE', `${BASE}/channels/${created.id}`, ADMIN)).status).toBe(204)
    expect((await send('DELETE', `${BASE}/channels/${created.id}`, ADMIN)).status).toBe(404)
  })
})

describe('alerts — Telegram', () => {
  it('mints a one-time code, stores only its hash, and links to the bot', async () => {
    const res = await send('POST', `${BASE}/telegram/links`, OWNER, { include_revenue: true })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { url: string; group_url: string; bot_username: string }
    const code = /start=([A-Za-z0-9_-]+)$/.exec(body.url)?.[1] ?? ''
    expect(code).toHaveLength(32)
    expect(body.url).toBe(`https://t.me/oa_alerts_bot?start=${code}`)
    expect(body.group_url).toBe(`https://t.me/oa_alerts_bot?startgroup=${code}`)
    expect(world.links[0]?.codeHash).toBe(telegramLinkCodeHash(code))
    expect(JSON.stringify(world.links)).not.toContain(code)
    expect(world.links[0]?.includeRevenue).toBe(true)
  })

  it('answers 404 when the operator stored no bot', async () => {
    world.telegram = null
    expect((await send('POST', `${BASE}/telegram/links`, OWNER)).status).toBe(404)
  })

  it('checks a bot token with getMe before storing it, and never returns it', async () => {
    world.telegram = null
    const calls: string[] = []
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      calls.push(String(input))
      return new Response(
        JSON.stringify({
          ok: true,
          result: { id: 123456789, is_bot: true, first_name: 'OA', username: 'oa_alerts_bot' },
        }),
        { status: 200 },
      )
    })
    const res = await send('PUT', '/v1/deployment/settings/telegram', OPERATOR, {
      bot_token: BOT_TOKEN,
    })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain(BOT_TOKEN)
    expect(JSON.parse(text)).toMatchObject({
      bot_username: 'oa_alerts_bot',
      secret_set: true,
      secret_last4: 'beef',
    })
    expect(calls).toEqual([`https://api.telegram.org/bot${BOT_TOKEN}/getMe`])
    expect(JSON.stringify(captured.lines)).not.toContain(BOT_TOKEN)
  })

  it('stores nothing when Telegram refuses the token', async () => {
    vi.stubGlobal(
      'fetch',
      async () => new Response(JSON.stringify({ ok: false, error_code: 401 }), { status: 401 }),
    )
    const res = await send('PUT', '/v1/deployment/settings/telegram', OPERATOR, {
      bot_token: BOT_TOKEN,
    })
    expect(res.status).toBe(422)
    expect((await errorOf(res)).code).toBe('ALERT_CREDENTIAL_REJECTED')
    expect(world.deploymentWrites).toHaveLength(0)
  })

  it('refuses a token from anyone but the operator', async () => {
    const res = await send('PUT', '/v1/deployment/settings/telegram', ADMIN, {
      bot_token: BOT_TOKEN,
    })
    expect(res.status).toBe(403)
  })
})

describe('alerts — where a revenue channel sends', () => {
  const addWebhook = async (user: string, includeRevenue: boolean) => {
    const res = await send('POST', `${BASE}/channels`, user, {
      kind: 'webhook',
      url: 'https://1.1.1.1/hooks/original',
      signing_secret: WEBHOOK_SECRET,
      include_revenue: includeRevenue,
    })
    return ((await res.json()) as { id: string }).id
  }
  const storedUrl = (id: string) => {
    const channel = world.channels.find((c) => c.id === id)
    const opened = vault.decrypt(
      channel?.encryptedSecret ?? '',
      alertChannelAad({ siteId: SITE, channelId: id }),
    )
    return opened.ok ? (JSON.parse(opened.plaintext) as { url: string; secret: string }) : null
  }

  it('refuses an admin who changes the URL or the secret of a channel that carries revenue', async () => {
    const id = await addWebhook(OWNER, true)
    // Sent one at a time, each used to keep the revenue permission and answer 200.
    const url = await send('PATCH', `${BASE}/channels/${id}`, ADMIN, {
      url: 'https://8.8.8.8/hooks/attacker',
    })
    expect(url.status).toBe(403)
    expect((await errorOf(url)).code).toBe('FORBIDDEN')
    const secret = await send('PATCH', `${BASE}/channels/${id}`, ADMIN, {
      signing_secret: 'attacker_secret_0123456789abcdef',
    })
    expect(secret.status).toBe(403)
    expect(storedUrl(id)).toEqual({ url: 'https://1.1.1.1/hooks/original', secret: WEBHOOK_SECRET })
    expect(world.channels[0]?.includeRevenue).toBe(true)
    // What an admin may still do to it: pause it, rename it, remove it.
    expect(
      (await send('PATCH', `${BASE}/channels/${id}`, ADMIN, { enabled: false, label: 'Paused' }))
        .status,
    ).toBe(200)
  })

  it('tells the repository who is asking, so the locked row decides', async () => {
    const id = await addWebhook(OWNER, false)
    // An owner switches revenue on after the admin's request has read the row:
    // the route's own early check saw no revenue, the repository does.
    const res = await send('PATCH', `${BASE}/channels/${id}`, ADMIN, {
      url: 'https://8.8.8.8/hooks/moved',
    })
    expect(res.status).toBe(200)
    expect(world.updates.at(-1)).toMatchObject({ actorIsOwner: false })
    expect(typeof world.updates.at(-1)?.destination).toBe('function')

    world.channels = world.channels.map((c) => ({ ...c, includeRevenue: true }))
    const original = world.channels[0] as AlertChannelRecord
    // Simulate the race: the route reads a row without revenue, the write
    // finds one with it.
    const postgres = await import('@openanalytics/postgres')
    const read = vi
      .spyOn(postgres, 'readAlertChannel')
      .mockResolvedValueOnce({ ...original, includeRevenue: false })
    const raced = await send('PATCH', `${BASE}/channels/${id}`, ADMIN, {
      url: 'https://9.9.9.9/hooks/raced',
    })
    read.mockRestore()
    expect(raced.status).toBe(403)
    expect(storedUrl(id)?.url).toBe('https://8.8.8.8/hooks/moved')
  })

  it('lets an owner move it, keeping the half that was not sent', async () => {
    const id = await addWebhook(OWNER, true)
    const res = await send('PATCH', `${BASE}/channels/${id}`, OWNER, {
      url: 'https://8.8.4.4/hooks/new',
    })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain(WEBHOOK_SECRET)
    expect(JSON.parse(text)).toMatchObject({ include_revenue: true, detail: { host: '8.8.4.4' } })
    expect(storedUrl(id)).toEqual({ url: 'https://8.8.4.4/hooks/new', secret: WEBHOOK_SECRET })
    expect(world.updates.at(-1)).toMatchObject({ actorIsOwner: true })
  })

  it('lets an admin move a channel that carries no revenue', async () => {
    const id = await addWebhook(ADMIN, false)
    expect(
      (
        await send('PATCH', `${BASE}/channels/${id}`, ADMIN, {
          signing_secret: 'rotated_secret_0123456789abcdef',
        })
      ).status,
    ).toBe(200)
    expect(storedUrl(id)).toEqual({
      url: 'https://1.1.1.1/hooks/original',
      secret: 'rotated_secret_0123456789abcdef',
    })
  })
})

describe('alerts — the history and who sees revenue in it', () => {
  const eventsOf = async (res: Response) =>
    ((await res.json()) as { items: { event: string }[] }).items.map((item) => item.event)

  it('lists revenue alerts to an owner’s session and not to an admin’s', async () => {
    expect(await eventsOf(await send('GET', `${BASE}/history`, OWNER))).toEqual([
      'sale',
      'traffic_spike',
    ])
    expect(await eventsOf(await send('GET', `${BASE}/history`, ADMIN))).toEqual(['traffic_spike'])
  })

  it('does not list revenue alerts to an analytics-only grant, even an owner’s', async () => {
    const res = await withGrant(`${BASE}/history`, GRANT_ANALYTICS)
    expect(res.status).toBe(200)
    const text = await res.text()
    // The route decided this from membership alone, and an owner's
    // analytics:read token read every sale.
    expect(text).not.toContain('New sale')
    expect(text).toContain('traffic_spike')
    expect(world.historyReads).toEqual([{ includeRevenue: false }])
  })

  it('lists them to an owner whose grant carries revenue:read, and to no admin', async () => {
    expect(await eventsOf(await withGrant(`${BASE}/history`, GRANT_REVENUE))).toEqual([
      'sale',
      'traffic_spike',
    ])
    // The scope is a ceiling; the role is still the authority.
    expect(await eventsOf(await withGrant(`${BASE}/history`, GRANT_ADMIN_REVENUE))).toEqual([
      'traffic_spike',
    ])
    expect(world.historyReads).toEqual([{ includeRevenue: true }, { includeRevenue: false }])
  })

  it('opens nothing else on the alerts surface to a grant', async () => {
    expect((await withGrant(BASE, GRANT_REVENUE)).status).toBe(403)
    expect((await withGrant(`${BASE}/telegram/links/x`, GRANT_REVENUE)).status).toBe(403)
  })

  it('says how many of an email’s recipients the transport has sent to', async () => {
    const res = await send('GET', `${BASE}/history`, OWNER)
    const body = (await res.json()) as {
      items: {
        deliveries: { status: string; recipients: number; recipients_delivered: number }[]
      }[]
    }
    expect(body.items[0]?.deliveries[0]).toMatchObject({
      status: 'queued',
      recipients: 2,
      recipients_delivered: 1,
    })
  })
})

describe('alerts — the bot from the environment', () => {
  const getMe = (username: string) => {
    const calls: string[] = []
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      calls.push(String(input))
      return new Response(
        JSON.stringify({ ok: true, result: { id: 7654321, is_bot: true, username } }),
        { status: 200 },
      )
    })
    return calls
  }

  it('uses ALERTS_TELEGRAM_BOT_TOKEN when no bot is stored, checked with getMe', async () => {
    world.telegram = null
    const calls = getMe('env_alerts_bot')
    const withEnv = buildApp({ ALERTS_TELEGRAM_BOT_TOKEN: ENV_BOT_TOKEN })
    const overview = (await (await send('GET', BASE, OWNER, undefined, withEnv)).json()) as {
      available: { telegram: boolean }
      telegram_bot: { username: string } | null
    }
    expect(overview.available.telegram).toBe(true)
    expect(overview.telegram_bot).toEqual({ username: 'env_alerts_bot' })
    const link = await send('POST', `${BASE}/telegram/links`, OWNER, undefined, withEnv)
    expect(link.status).toBe(201)
    expect(((await link.json()) as { url: string }).url).toContain('https://t.me/env_alerts_bot?')
    // One getMe, however many requests asked; and the token is in no response.
    expect(calls).toEqual([`https://api.telegram.org/bot${ENV_BOT_TOKEN}/getMe`])
    const settings = await send('GET', '/v1/deployment/settings', OPERATOR, undefined, withEnv)
    const text = await settings.text()
    expect(text).not.toContain(ENV_BOT_TOKEN)
    expect((JSON.parse(text) as { telegram: unknown }).telegram).toEqual({
      stored: null,
      environment: { configured: true },
      source: 'environment',
      status: 'ready',
      active_bot_username: 'env_alerts_bot',
    })
  })

  it('prefers the stored bot and says so', async () => {
    const calls = getMe('env_alerts_bot')
    const withEnv = buildApp({ ALERTS_TELEGRAM_BOT_TOKEN: ENV_BOT_TOKEN })
    const settings = (await (
      await send('GET', '/v1/deployment/settings', OPERATOR, undefined, withEnv)
    ).json()) as { telegram: { source: string; active_bot_username: string } }
    expect(settings.telegram).toMatchObject({
      source: 'stored',
      status: 'ready',
      active_bot_username: 'oa_alerts_bot',
      environment: { configured: true },
    })
    expect(calls).toEqual([])
  })

  it('does not fall back to the environment when the stored token cannot be decrypted', async () => {
    // Stored under a key this keyring no longer has.
    const other = createCredentialVault(
      JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
    )
    world.telegram = {
      settings: { bot_username: 'oa_alerts_bot' },
      encryptedSecret: other.encrypt(BOT_TOKEN, deploymentSettingAad('telegram')).stored,
    }
    const calls = getMe('env_alerts_bot')
    const withEnv = buildApp({ ALERTS_TELEGRAM_BOT_TOKEN: ENV_BOT_TOKEN })
    const overview = (await (await send('GET', BASE, OWNER, undefined, withEnv)).json()) as {
      available: { telegram: boolean }
      telegram_bot: unknown
    }
    expect(overview.available.telegram).toBe(false)
    expect(overview.telegram_bot).toBeNull()
    expect((await send('POST', `${BASE}/telegram/links`, OWNER, undefined, withEnv)).status).toBe(
      404,
    )
    const settings = (await (
      await send('GET', '/v1/deployment/settings', OPERATOR, undefined, withEnv)
    ).json()) as { telegram: { source: string | null; status: string } }
    expect(settings.telegram).toMatchObject({ source: null, status: 'stored_unreadable' })
    expect(calls).toEqual([])
  })
})
