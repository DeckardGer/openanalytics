import { loadServiceEnv } from '@openanalytics/domain'
import type { Auth } from '@openanalytics/auth'
import type { Database } from '@openanalytics/postgres'
import type * as PostgresModule from '@openanalytics/postgres'
import type { AnalyticsGateway } from '../../apps/api/src/gateway-client.ts'
import type { IdentifyHasher } from '../../apps/api/src/identify-lookup.ts'
import { createServiceMetadata } from '@openanalytics/observability'
import { createCapturedLogger, testEnv } from '@openanalytics/testkit'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Visitor search and profiles, through both doors.
 *
 * The access rules are the point of this file:
 *
 * - **any member** reads search and profiles on the dashboard, as every
 *   per-visitor read there;
 * - **money is owner-only**: the lifetime marker, payments, subscriptions and
 *   the with-revenue browse — and for anyone else the money is never *read*,
 *   not merely not shown;
 * - on `/v1/read`, the scope is a ceiling on top of the role, and the
 *   row-level money (payments, subscriptions) is never served at all;
 * - the site's own user id is hashed through the identify lookup and never
 *   reaches the gateway, a log line or a response.
 *
 * The key refusal is in `api-read-key-routes.test.ts`, with the other
 * person-only reads.
 */

const SITE = '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77'
const OAUTH_TOKEN = 'AAAAAAAABBBBBBBBCCCCCCCCDDDDDDDD'
const OAUTH_TOKEN_REVENUE = 'IIIIIIIIJJJJJJJJKKKKKKKKLLLLLLLL'
const COOKIE = 'oa_session=live-session-value'
const USER = 'ff33a1c0-1111-4222-8333-999900001111'
const RAW_USER_ID = 'ana@customer.example'
const HASHED = 'a'.repeat(64)

const membershipRole = { value: 'owner' as 'owner' | 'admin' | 'viewer' }
const siteBasics = {
  value: {
    siteId: SITE,
    slug: 's',
    name: 'S',
    status: 'active',
    configVersion: 3,
    publishedImportRunId: null as string | null,
    importCutoverDate: null as string | null,
    reportingCurrency: 'EUR',
  },
}

vi.mock('@openanalytics/postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof PostgresModule>()
  return {
    ...actual,
    resolveReadApiKey: async () => null,
    resolveOAuthAccessToken: async (_db: unknown, token: string) => {
      if (token === OAUTH_TOKEN) {
        return { id: 'grant-1', userId: USER, scopes: 'site:read analytics:read' }
      }
      if (token === OAUTH_TOKEN_REVENUE) {
        return { id: 'grant-3', userId: USER, scopes: 'site:read analytics:read revenue:read' }
      }
      return null
    },
    getMembership: async (_db: unknown, input: { siteId: string; userId: string }) =>
      input.siteId === SITE && (input.userId === USER || input.userId === 'user-1')
        ? { role: membershipRole.value, isBillingOwner: membershipRole.value === 'owner' }
        : null,
    getSiteBasics: async () => siteBasics.value,
    getFinalizerState: async () => null,
    readCostSpent: async () => 0,
    chargeReadCost: async () => undefined,
  }
})

const { createApp } = await import('../../apps/api/src/app.ts')
const { AnalyticsService } = await import('../../apps/api/src/analytics/service.ts')

const sessionAuth = {
  api: {
    getSession: async ({ headers }: { headers: Headers }) =>
      headers.get('cookie')?.includes('oa_session=live-session-value') === true
        ? {
            user: {
              id: USER,
              email: 'a@b.test',
              emailVerified: true,
              createdAt: new Date('2026-01-01T00:00:00.000Z'),
            },
            session: { createdAt: new Date('2026-07-23T00:00:00.000Z') },
          }
        : null,
  },
  handler: async () => new Response(null),
} as unknown as Auth

let gatewayCalls: string[] = []
let gatewayParams: Record<string, Record<string, unknown>> = {}
let hashed: { siteId: string; value: string }[] = []

function rowsFor(operation: string): Record<string, unknown>[] {
  switch (operation) {
    case 'analytics.freshness':
      return [{ watermark: '2026-07-23 14:35:00.000', buckets: '5' }]
    case 'analytics.visitor_search':
    case 'analytics.visitor_search_filtered':
      return [
        {
          visitor: 'v_cookie123',
          user_id: HASHED,
          country: 'NL',
          device_type: 'desktop',
          browser: 'firefox',
          os: 'linux',
          first_seen: '2026-07-20 09:00:00.000',
          last_seen: '2026-07-23 14:00:00.000',
          pageviews: '7',
          sessions: '3',
          events: '2',
          conversions: '1',
        },
        {
          visitor: 'abc123daily',
          user_id: '',
          country: '',
          device_type: 'mobile',
          browser: 'safari',
          os: 'ios',
          first_seen: '2026-07-23 08:00:00.000',
          last_seen: '2026-07-23 08:05:00.000',
          pageviews: '1',
          sessions: '1',
          events: '0',
          conversions: '0',
        },
      ]
    case 'analytics.visitor_lifetime_revenue':
      return [
        {
          visitor_key: 'v_cookie123',
          amount_minor: '1000',
          currency: 'EUR',
          transaction_count: '1',
        },
        { visitor_key: HASHED, amount_minor: '2900', currency: 'EUR', transaction_count: '1' },
      ]
    case 'analytics.visitor_identity':
      return [
        { visitor: 'v_cookie123', user_id: HASHED, last_identified: '2026-07-23 14:00:00.000' },
        { visitor: 'older-day-id', user_id: HASHED, last_identified: '2026-07-01 10:00:00.000' },
      ]
    case 'analytics.visitor_profile':
      return [
        {
          rows: '9',
          first_seen: '2026-07-01 10:00:00.000',
          last_seen: '2026-07-23 14:02:00.000',
          pageviews: '3',
          sessions: '2',
          events: '3',
          conversions: '1',
          identifies: '2',
          country: 'NL',
          device_type: 'desktop',
          browser: 'firefox',
          os: 'linux',
          ft_at: '2026-07-01 10:00:00.000',
          ft_referrer_domain: 'google.com',
          ft_utm_source: '',
          ft_utm_medium: '',
          ft_utm_campaign: 'launch',
          ft_page_path: '/',
        },
      ]
    case 'analytics.visitor_timeline':
      return [
        {
          session_id: 's-2',
          event_id: 'e-5',
          type: 'custom_event',
          name: 'oa:outbound_link',
          occurred_at: '2026-07-23 14:02:00.000',
          page_path: '/docs',
          page_title: 'Docs',
          referrer_domain: '',
          properties: '{"url":"github.com/openlabs"}',
        },
        {
          session_id: 's-2',
          event_id: 'e-4',
          type: 'custom_event',
          name: 'oa:scroll_75',
          occurred_at: '2026-07-23 14:01:00.000',
          page_path: '/docs',
          page_title: 'Docs',
          referrer_domain: '',
          properties: '{}',
        },
        {
          session_id: 's-2',
          event_id: 'e-3',
          type: 'conversion',
          name: 'purchase',
          occurred_at: '2026-07-23 14:00:30.000',
          page_path: '/checkout',
          page_title: 'Checkout',
          referrer_domain: '',
          properties: '{"plan":"pro","seats":3}',
        },
        {
          session_id: 's-2',
          event_id: 'e-2',
          type: 'page_view',
          name: '',
          occurred_at: '2026-07-23 14:00:00.000',
          page_path: '/docs',
          page_title: 'Docs',
          referrer_domain: '',
          properties: '',
        },
        {
          session_id: 's-1',
          event_id: 'e-1',
          type: 'page_view',
          name: '',
          occurred_at: '2026-07-01 10:00:00.000',
          page_path: '/',
          page_title: 'Home',
          referrer_domain: 'google.com',
          properties: '',
        },
      ]
    case 'analytics.visitor_payments':
      return [
        {
          object_id: 'ch_secret_order',
          occurred_at: '2026-07-23 14:00:30.000',
          status: 'succeeded',
          currency: 'eur',
          gross_minor: '2900',
          reporting_currency: 'EUR',
          reporting_gross_minor: '2900',
          conversion_source: 'identity',
          subscription_id: 'sub_secret',
          product_name: 'Pro',
          purchase_kind: 'new',
          session_id: 's-2',
        },
        {
          object_id: 'ch_unconverted',
          occurred_at: '2026-07-10 10:00:00.000',
          status: 'succeeded',
          currency: 'jpy',
          gross_minor: '500',
          reporting_currency: 'EUR',
          reporting_gross_minor: '0',
          conversion_source: 'unavailable',
          subscription_id: '',
          product_name: '',
          purchase_kind: 'one_off',
          session_id: '',
        },
      ]
    case 'analytics.visitor_subscriptions':
      return [
        {
          subscription_id: 'sub_secret',
          status: 'active',
          billing_interval: 'month',
          started_at: '2026-07-23 14:00:30.000',
          updated_at: '2026-07-23 14:00:30.000',
          mrr_minor: '2900',
          currency: 'EUR',
        },
      ]
    default:
      return []
  }
}

const MONEY_OPERATIONS = [
  'analytics.visitor_lifetime_revenue',
  'analytics.visitor_payments',
  'analytics.visitor_subscriptions',
]

function buildApp(options: { hasher?: IdentifyHasher | null } = {}) {
  gatewayCalls = []
  gatewayParams = {}
  hashed = []
  const gateway: AnalyticsGateway = {
    query: <TRow = Record<string, unknown>>(operation: string, params?: unknown) => {
      gatewayCalls.push(operation)
      gatewayParams[operation] = (params ?? {}) as Record<string, unknown>
      const rows = rowsFor(operation)
      return Promise.resolve({
        operation,
        rows: rows as unknown as readonly TRow[],
        meta: { row_count: rows.length, truncated: false, elapsed_ms: 1, cached: false },
      })
    },
  }
  const hasher: IdentifyHasher = {
    hash: async (siteId, value) => {
      hashed.push({ siteId, value })
      return HASHED
    },
  }
  const captured = createCapturedLogger()
  const app = createApp({
    service: createServiceMetadata({ name: 'api', version: '0.0.0-test', environment: 'test' }),
    logger: captured.logger,
    env: loadServiceEnv('api', testEnv()),
    auth: sessionAuth,
    db: {} as Database,
    analytics: new AnalyticsService(gateway, {
      now: () => new Date('2026-07-23T15:00:00.000Z'),
      ...(options.hasher === null ? {} : { identifyHasher: options.hasher ?? hasher }),
    }),
    readKey: {
      rateLimiter: { check: () => ({ allowed: true, retryAfterSeconds: 0 }) },
      cost: { maxRangeDays: 400, dailyBudgetMs: 600_000 },
    },
  })
  return { app, records: captured }
}

const dashboard = (path: string) => `http://api.test/v1/sites/${SITE}/analytics/${path}`
const asSession = { cookie: COOKIE, origin: 'http://localhost:3000' }

const search = (
  app: ReturnType<typeof buildApp>['app'],
  url: string,
  headers: Record<string, string>,
  body: unknown,
) =>
  app.fetch(
    new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  )

beforeEach(() => {
  membershipRole.value = 'owner'
})

describe('visitor search on the dashboard', () => {
  it('lets a viewer browse, with no money read at all', async () => {
    membershipRole.value = 'viewer'
    const { app } = buildApp()
    const res = await search(app, dashboard('visitors/search'), asSession, {})
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      items: Record<string, unknown>[]
      next_cursor: string | null
      meta: { provisional: boolean; truncated: boolean }
    }
    expect(body.items.map((item) => item['visitor'])).toEqual(['v_cookie123', 'abc123daily'])
    expect(body.items[0]).toMatchObject({ id_kind: 'stable', identified: true, sessions: 3 })
    expect(body.items[1]).toMatchObject({ id_kind: 'daily', identified: false })
    for (const item of body.items) expect(item).not.toHaveProperty('revenue')
    // The fold is a join key, never a field.
    expect(JSON.stringify(body)).not.toContain(HASHED)
    expect(MONEY_OPERATIONS.filter((op) => gatewayCalls.includes(op))).toEqual([])
    expect(gatewayParams['analytics.visitor_search']).toMatchObject({
      site_id: SITE,
      kind: 'recent',
      user_ids: [],
      visitor_prefix: '',
      limit: 50,
    })
    expect(body.meta.provisional).toBe(true)
    expect(body.next_cursor).toBeNull()
  })

  it('refuses a viewer the with-revenue browse, before the gateway', async () => {
    membershipRole.value = 'viewer'
    const { app } = buildApp()
    const res = await search(app, dashboard('visitors/search'), asSession, { kind: 'revenue' })
    expect(res.status).toBe(403)
    expect(gatewayCalls.filter((op) => op.startsWith('analytics.visitor_'))).toEqual([])
  })

  it('serves an owner the lifetime marker summed over a row’s id and its identify() user', async () => {
    const { app } = buildApp()
    const res = await search(app, dashboard('visitors/search'), asSession, { kind: 'revenue' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { items: Record<string, unknown>[] }
    expect(body.items[0]!['revenue']).toEqual({
      amount_minor: 3900,
      currency: 'EUR',
      transaction_count: 2,
    })
    expect(body.items[1]).not.toHaveProperty('revenue')
    expect(gatewayParams['analytics.visitor_lifetime_revenue']!['keys']).toEqual(
      expect.arrayContaining(['v_cookie123', HASHED, 'abc123daily']),
    )
  })

  it('hashes the site’s own user id and never lets the raw value past the lookup', async () => {
    const { app, records } = buildApp()
    const res = await search(app, dashboard('visitors/search'), asSession, {
      user_id: `  ${RAW_USER_ID} `,
    })
    expect(res.status).toBe(200)
    expect(hashed).toEqual([{ siteId: SITE, value: RAW_USER_ID }])
    expect(gatewayParams['analytics.visitor_search']!['user_ids']).toEqual([HASHED])
    const everything = JSON.stringify({
      gatewayParams,
      logs: records.lines,
      body: await res.text(),
    })
    expect(everything).not.toContain(RAW_USER_ID)
  })

  it('answers user-id search as unavailable without the lookup, without quoting the id', async () => {
    const { app } = buildApp({ hasher: null })
    const res = await search(app, dashboard('visitors/search'), asSession, { user_id: RAW_USER_ID })
    expect(res.status).toBe(503)
    const text = await res.text()
    expect(text).toContain('identify_lookup_unavailable')
    expect(text).not.toContain(RAW_USER_ID)
    expect(gatewayCalls.filter((op) => op.startsWith('analytics.visitor_'))).toEqual([])
  })

  it('pages with an opaque cursor and refuses one it did not issue', async () => {
    const { app } = buildApp()
    const first = await search(app, dashboard('visitors/search'), asSession, { limit: 2 })
    const page = (await first.json()) as {
      next_cursor: string | null
      meta: { truncated: boolean }
    }
    expect(page.meta.truncated).toBe(true)
    expect(page.next_cursor).toEqual(expect.any(String))
    await search(app, dashboard('visitors/search'), asSession, {
      limit: 2,
      cursor: page.next_cursor,
    })
    expect(gatewayParams['analytics.visitor_search']).toMatchObject({
      cursor_last_seen: '2026-07-23T08:05:00.000Z',
      cursor_visitor: 'abc123daily',
    })

    const bad = await search(app, dashboard('visitors/search'), asSession, { cursor: 'nope' })
    expect(bad.status).toBe(400)
  })

  it('refuses a user id and a visitor together, an unknown field, and a bad range', async () => {
    const { app } = buildApp()
    for (const body of [
      { user_id: RAW_USER_ID, visitor: 'v_cookie123' },
      { email: RAW_USER_ID },
      { days: 93 },
      { kind: 'everyone' },
      { visitor: 'v_' },
    ]) {
      const res = await search(app, dashboard('visitors/search'), asSession, body)
      expect(res.status, JSON.stringify(Object.keys(body))).toBe(400)
      expect(await res.text()).not.toContain(RAW_USER_ID)
    }
    expect(hashed).toEqual([])
  })

  it('applies dashboard filters through the filtered operation', async () => {
    const { app } = buildApp()
    const res = await search(app, dashboard('visitors/search'), asSession, {
      filters: JSON.stringify([{ dimension: 'country', operator: 'is', values: ['NL'] }]),
    })
    expect(res.status).toBe(200)
    expect(gatewayCalls).toContain('analytics.visitor_search_filtered')
    expect(gatewayParams['analytics.visitor_search_filtered']!['filters']).toEqual([
      { dimension: 'country', operator: 'is', values: ['NL'] },
    ])
  })
})

describe('the visitor profile on the dashboard', () => {
  it('serves a viewer identity, acquisition, sessions, events and goals — and no money', async () => {
    membershipRole.value = 'viewer'
    const { app } = buildApp()
    const res = await app.fetch(
      new Request(dashboard('visitor-profile?hash=v_cookie123&days=30'), { headers: asSession }),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, any>
    expect(body['found']).toBe(true)
    expect(body['identity']).toEqual({
      id_kind: 'stable',
      identified: true,
      linked_visitors: ['older-day-id'],
      first_seen: '2026-07-01T10:00:00.000Z',
      last_seen: '2026-07-23T14:02:00.000Z',
      country: 'NL',
      device_type: 'desktop',
      browser: 'firefox',
      os: 'linux',
    })
    expect(body['acquisition']).toEqual({
      first_touch_at: '2026-07-01T10:00:00.000Z',
      referrer_domain: 'google.com',
      utm_source: '',
      utm_medium: '',
      utm_campaign: 'launch',
      entry_page: '/',
      channel: 'organic_search',
    })
    expect(body['sessions'].map((s: { session_id: string }) => s.session_id)).toEqual([
      's-2',
      's-1',
    ])
    expect(body['sessions'][0].entries.map((e: { label: string }) => e.label)).toEqual([
      '/docs',
      'Converted: purchase',
      'Scrolled 75% of the page',
      'Clicked a link to github.com/openlabs',
    ])
    expect(body['sessions'][0].entries[1].properties).toEqual({ plan: 'pro', seats: 3 })
    expect(body['goals']).toEqual([
      { name: 'purchase', count: 1, last_at: '2026-07-23T14:00:30.000Z' },
    ])
    for (const field of ['revenue', 'payments', 'subscriptions']) {
      expect(body).not.toHaveProperty(field)
    }
    expect(MONEY_OPERATIONS.filter((op) => gatewayCalls.includes(op))).toEqual([])
    // The identity set is what every profile read was asked about.
    expect(gatewayParams['analytics.visitor_timeline']!['visitors']).toEqual([
      'v_cookie123',
      'older-day-id',
    ])
    expect(JSON.stringify(body)).not.toContain(HASHED)
  })

  it('serves an owner lifetime value, payments and subscriptions, unconverted listed not summed', async () => {
    const { app } = buildApp()
    const res = await app.fetch(
      new Request(dashboard('visitor-profile?hash=v_cookie123'), { headers: asSession }),
    )
    const body = (await res.json()) as Record<string, any>
    expect(body['revenue']).toEqual({ amount_minor: 2900, currency: 'EUR', transaction_count: 1 })
    expect(body['payments'].map((p: { object_id: string }) => p.object_id)).toEqual([
      'ch_secret_order',
      'ch_unconverted',
    ])
    expect(body['payments'][1].reporting_amount_minor).toBeNull()
    expect(body['subscriptions']).toEqual([
      expect.objectContaining({ subscription_id: 'sub_secret', status: 'active', mrr_minor: 2900 }),
    ])
    // Keys: the identity set's anonymous ids and its identify() hash.
    expect(gatewayParams['analytics.visitor_payments']!['keys']).toEqual([
      'v_cookie123',
      'older-day-id',
      HASHED,
    ])
    // The default reach is 90 days, ending now.
    const range = gatewayParams['analytics.visitor_profile'] as { from: string; to: string }
    expect(Date.parse(range.to) - Date.parse(range.from)).toBe(90 * 86_400_000)
  })

  it('withholds money from an admin, who is not an owner', async () => {
    membershipRole.value = 'admin'
    const { app } = buildApp()
    const res = await app.fetch(
      new Request(dashboard('visitor-profile?hash=v_cookie123'), { headers: asSession }),
    )
    const body = (await res.json()) as Record<string, unknown>
    expect(body).not.toHaveProperty('revenue')
    expect(MONEY_OPERATIONS.filter((op) => gatewayCalls.includes(op))).toEqual([])
  })

  it('refuses a missing hash, a range past 92 days and a filter, before the gateway', async () => {
    for (const query of ['days=30', 'hash=v1&days=93', 'hash=v1&filters=%5B%5D1']) {
      const { app } = buildApp()
      const res = await app.fetch(
        new Request(dashboard(`visitor-profile?${query}`), { headers: asSession }),
      )
      expect(res.status, query).toBe(400)
      expect(gatewayCalls, query).toHaveLength(0)
    }
  })
})

describe('visitor search and profiles on /v1/read', () => {
  const asToken = (token: string) => ({ authorization: `Bearer ${token}`, 'x-oa-site': SITE })

  it('serves an owner’s token without revenue:read no money at all — the scope is a ceiling', async () => {
    const { app } = buildApp()
    const res = await search(
      app,
      'http://api.test/v1/read/analytics/visitors/search',
      asToken(OAUTH_TOKEN),
      {},
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { items: Record<string, unknown>[] }
    expect(body.items[0]).not.toHaveProperty('revenue')
    const refused = await search(
      app,
      'http://api.test/v1/read/analytics/visitors/search',
      asToken(OAUTH_TOKEN),
      { kind: 'revenue' },
    )
    expect(refused.status).toBe(403)
  })

  it('serves an owner with revenue:read the lifetime marker, never payments or subscriptions', async () => {
    const { app } = buildApp()
    const res = await app.fetch(
      new Request('http://api.test/v1/read/analytics/visitor-profile?hash=v_cookie123', {
        headers: asToken(OAUTH_TOKEN_REVENUE),
      }),
    )
    expect(res.status).toBe(200)
    const text = await res.text()
    const body = JSON.parse(text) as Record<string, unknown>
    expect(body['revenue']).toEqual({ amount_minor: 2900, currency: 'EUR', transaction_count: 1 })
    expect(body).not.toHaveProperty('payments')
    expect(body).not.toHaveProperty('subscriptions')
    expect(text).not.toContain('ch_secret_order')
    expect(gatewayCalls).not.toContain('analytics.visitor_subscriptions')
  })

  it('withholds money from an admin holding the scope — the role is the floor', async () => {
    membershipRole.value = 'admin'
    const { app } = buildApp()
    const res = await app.fetch(
      new Request('http://api.test/v1/read/analytics/visitor-profile?hash=v_cookie123', {
        headers: asToken(OAUTH_TOKEN_REVENUE),
      }),
    )
    const body = (await res.json()) as Record<string, unknown>
    expect(body).not.toHaveProperty('revenue')
    expect(MONEY_OPERATIONS.filter((op) => gatewayCalls.includes(op))).toEqual([])
  })

  it('lets a viewer’s token search by user id, hashed, as on the dashboard', async () => {
    membershipRole.value = 'viewer'
    const { app } = buildApp()
    const res = await search(
      app,
      'http://api.test/v1/read/analytics/visitors/search',
      asToken(OAUTH_TOKEN),
      { user_id: RAW_USER_ID, days: 7 },
    )
    expect(res.status).toBe(200)
    expect(hashed).toEqual([{ siteId: SITE, value: RAW_USER_ID }])
    const params = gatewayParams['analytics.visitor_search'] as Record<string, string>
    expect(params['user_ids']).toEqual([HASHED])
    expect(Date.parse(params['to']!) - Date.parse(params['from']!)).toBe(7 * 86_400_000)
  })
})

describe('the MCP tools are these routes', () => {
  async function callTool(
    app: ReturnType<typeof buildApp>['app'],
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; body: unknown }> {
    const res = await app.fetch(
      new Request('http://api.test/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${OAUTH_TOKEN}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      }),
    )
    expect(res.status).toBe(200)
    const envelope = (await res.json()) as {
      result: { content: { text: string }[]; isError: boolean }
    }
    return {
      isError: envelope.result.isError,
      body: JSON.parse(envelope.result.content[0]?.text ?? 'null'),
    }
  }

  it('visitor_search posts its body to the read route, and visitor reads the profile', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-07-23T15:00:00.000Z'))
    try {
      const found = await callTool(buildApp().app, 'visitor_search', {
        site_id: SITE,
        body: { user_id: RAW_USER_ID, days: 7 },
      })
      expect(found.isError).toBe(false)
      expect(hashed).toEqual([{ siteId: SITE, value: RAW_USER_ID }])
      const viaRoute = await search(
        buildApp().app,
        'http://api.test/v1/read/analytics/visitors/search',
        { authorization: `Bearer ${OAUTH_TOKEN}`, 'x-oa-site': SITE },
        { user_id: RAW_USER_ID, days: 7 },
      )
      expect(found.body).toEqual(await viaRoute.json())

      const profile = await callTool(buildApp().app, 'visitor', {
        site_id: SITE,
        hash: 'v_cookie123',
        days: '30',
      })
      expect(profile.isError).toBe(false)
      const profileRoute = await buildApp().app.fetch(
        new Request('http://api.test/v1/read/analytics/visitor-profile?hash=v_cookie123&days=30', {
          headers: { authorization: `Bearer ${OAUTH_TOKEN}`, 'x-oa-site': SITE },
        }),
      )
      expect(profile.body).toEqual(await profileRoute.json())
    } finally {
      vi.useRealTimers()
    }
  })
})
