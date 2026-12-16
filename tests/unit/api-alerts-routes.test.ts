import { randomBytes } from 'node:crypto'
import type { Auth } from '@openanalytics/auth'
import { alertChannelAad, loadServiceEnv, telegramLinkCodeHash } from '@openanalytics/domain'
import { createCredentialVault } from '@openanalytics/integrations'
import type * as PostgresModule from '@openanalytics/postgres'
import type {
  AlertChannelRecord,
  AlertRuleRecord,
  CreateAlertChannelInput,
  Database,
  RecordAlertInput,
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
    updateAlertChannel: async (
      _db: unknown,
      input: { channelId: string; enabled?: boolean; includeRevenue?: boolean; label?: string },
    ) => {
      const found = world.channels.find((c) => c.id === input.channelId)
      if (!found) return null
      const updated = {
        ...found,
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        ...(input.includeRevenue === undefined ? {} : { includeRevenue: input.includeRevenue }),
        ...(input.label === undefined ? {} : { label: input.label }),
      }
      world.channels = world.channels.map((c) => (c.id === found.id ? updated : c))
      return updated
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
    listAlertHistory: async () => [],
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

beforeEach(() => {
  world.channels = []
  world.rules = []
  world.optIns = new Set()
  world.links = []
  world.alerts = []
  world.telegram = { settings: { bot_username: 'oa_alerts_bot' }, encryptedSecret: 'ciphertext' }
  world.deploymentWrites = []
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
