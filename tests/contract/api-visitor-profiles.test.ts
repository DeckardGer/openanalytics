import { createHash } from 'node:crypto'
import { loadServiceEnv } from '@openanalytics/domain'
import type { Auth } from '@openanalytics/auth'
import type { Database } from '@openanalytics/postgres'
import type * as PostgresModule from '@openanalytics/postgres'
import type { components } from '@openanalytics/contracts'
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

type Profile = components['schemas']['AnalyticsVisitorProfileResponse']
const HASHED = 'a'.repeat(64)

const membershipRole = { value: 'owner' as 'owner' | 'admin' | 'viewer' }
/** Declared property allowlists by event name (`listEventPropertyAllowlists`). */
const allowlists = { value: new Map<string, string[]>() }
/** Per-test gateway rows, replacing `rowsFor`'s defaults for one operation. */
let overrides: Record<string, Record<string, unknown>[]> = {}
/** Operations the fake gateway reports as cut at their cap. */
let truncatedOps = new Set<string>()
const ORDER_REF = 'pi_3PqSecretOrderReference'
const CHECKOUT_REF = '0b6c6c8e-6d0e-4b8e-9a43-3f1f8a7f0c11'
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
    listEventPropertyAllowlists: async () => allowlists.value,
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
          user_hashes: '1',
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
    case 'analytics.visitor_accounts':
      return [rowsFor('analytics.visitor_search')[0]!]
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
        {
          visitor: 'v_cookie123',
          user_id: HASHED,
          last_identified: '2026-07-23 14:00:00.000',
          user_hashes: '1',
        },
        {
          visitor: 'older-day-id',
          user_id: HASHED,
          last_identified: '2026-07-01 10:00:00.000',
          user_hashes: '1',
        },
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
          properties: `{"plan":"pro","seats":3,"order_id":"${ORDER_REF}","CheckoutId":"${CHECKOUT_REF}","oa_ref":"oa_${CHECKOUT_REF}"}`,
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

function buildApp(
  options: {
    hasher?: IdentifyHasher | null
    maxRangeDays?: number
    visitorSearchRateLimiter?: {
      check: (key: string) => { allowed: boolean; retryAfterSeconds: number }
    }
  } = {},
) {
  gatewayCalls = []
  gatewayParams = {}
  hashed = []
  const gateway: AnalyticsGateway = {
    query: <TRow = Record<string, unknown>>(operation: string, params?: unknown) => {
      gatewayCalls.push(operation)
      gatewayParams[operation] = (params ?? {}) as Record<string, unknown>
      const rows = overrides[operation] ?? rowsFor(operation)
      return Promise.resolve({
        operation,
        rows: rows as unknown as readonly TRow[],
        meta: {
          row_count: rows.length,
          truncated: truncatedOps.has(operation),
          elapsed_ms: 1,
          cached: false,
        },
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
      cost: { maxRangeDays: options.maxRangeDays ?? 400, dailyBudgetMs: 600_000 },
    },
    ...(options.visitorSearchRateLimiter === undefined
      ? {}
      : { visitorSearchRateLimiter: options.visitorSearchRateLimiter }),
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
  allowlists.value = new Map()
  overrides = {}
  truncatedOps = new Set()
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
      { name: RAW_USER_ID },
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
  it('includes a previous anonymous cookie in the timeline and payment keys without inventing a sign-in', async () => {
    overrides['analytics.visitor_identity'] = [
      {
        visitor: 'v_seed123',
        user_id: '',
        user_hashes: 0,
        browser_ids: ['v_seed123', 'v_cookie123'],
      },
    ]
    overrides['analytics.visitor_profile'] = [{ rows: 2, identifies: 0 }]
    const { app } = buildApp()
    const res = await app.fetch(
      new Request(dashboard('visitor-profile?hash=v_cookie123'), { headers: asSession }),
    )
    const body = (await res.json()) as Profile
    expect(body.identity).toMatchObject({
      identified: false,
      is_account: false,
      linked_visitors: ['v_seed123'],
    })
    expect(gatewayParams['analytics.visitor_timeline']!['visitors']).toEqual([
      'v_cookie123',
      'v_seed123',
    ])
    expect(gatewayParams['analytics.visitor_payments']!['keys']).toEqual([
      'v_cookie123',
      'v_seed123',
    ])
  })

  it('labels one identified visitor as an account even without other browser ids', async () => {
    const visitor = 'imported123'
    overrides['analytics.visitor_identity'] = [
      { visitor, user_id: HASHED, user_hashes: '1', imported: 1 },
    ]
    const { app } = buildApp()
    for (const suffix of ['', `&context=${contextOf(HASHED)}`]) {
      const res = await app.fetch(
        new Request(dashboard(`visitor-profile?hash=${visitor}${suffix}`), { headers: asSession }),
      )
      expect(res.status).toBe(200)
      const body = (await res.json()) as Profile
      expect(body.visitor).toBe(visitor)
      expect(body.identity).toMatchObject({
        id_kind: 'daily',
        is_account: true,
        linked_visitors: [],
      })
      expect(JSON.stringify(body)).not.toContain(HASHED)
    }
  })

  it('requires a resolved user even when the summary contains sign-ins', async () => {
    overrides['analytics.visitor_identity'] = []
    const { app } = buildApp()
    const res = await app.fetch(
      new Request(dashboard('visitor-profile?hash=v_cookie123'), { headers: asSession }),
    )
    const body = (await res.json()) as Profile
    expect(body.identity).toMatchObject({ identified: true, is_account: false })
  })

  it('serves a viewer identity, acquisition, sessions, events and goals — and no money', async () => {
    membershipRole.value = 'viewer'
    const { app } = buildApp()
    const res = await app.fetch(
      new Request(dashboard('visitor-profile?hash=v_cookie123&days=30'), { headers: asSession }),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as Profile
    expect(body['found']).toBe(true)
    expect(body['identity']).toEqual({
      id_kind: 'stable',
      is_account: true,
      identified: true,
      linked_visitors: ['older-day-id'],
      ambiguous: false,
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
    expect(body.sessions.map((s) => s.session_id)).toEqual(['s-2', 's-1'])
    expect(body.sessions[0]!.entries.map((e) => e.label)).toEqual([
      '/docs',
      'Converted: purchase',
      'Scrolled 75% of the page',
      'Clicked a link to github.com/openlabs',
    ])
    expect(body.sessions[0]!.entries[1]!.properties).toEqual({ plan: 'pro', seats: 3 })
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
    const body = (await res.json()) as Profile
    // Lifetime value is the lifetime read's, summed over every key — never a
    // sum of the (capped) payment rows.
    expect(body['revenue']).toEqual({ amount_minor: 3900, currency: 'EUR', transaction_count: 2 })
    expect(body.payments?.map((p) => p.object_id)).toEqual(['ch_secret_order', 'ch_unconverted'])
    expect(body.payments?.[1]?.reporting_amount_minor).toBeNull()
    expect(body['subscriptions']).toEqual([
      expect.objectContaining({ subscription_id: 'sub_secret', status: 'active', mrr_minor: 2900 }),
    ])
    // Keys: the identity set's anonymous ids and its identify() hash.
    expect(gatewayParams['analytics.visitor_payments']!['keys']).toEqual([
      'v_cookie123',
      'older-day-id',
      HASHED,
    ])
    expect(gatewayParams['analytics.visitor_timeline']!['from']).toBe('2026-07-01T10:00:00.000Z')
  })

  it('starts at the first live or imported event across linked IDs and honors explicit ranges', async () => {
    const saved = siteBasics.value
    siteBasics.value = Object.assign(
      { ...saved },
      {
        publishedImportRunId: SITE,
        historyTimezone: 'Asia/Tokyo',
        importCutoverDate: '2026-06-30',
        historyStartDate: '2026-01-01',
      },
    )
    try {
      const { app } = buildApp()
      const profile = (days = '') =>
        app.fetch(
          new Request(dashboard('visitor-profile?hash=v_cookie123' + days), { headers: asSession }),
        )
      const live = await profile()
      expect(live.status).toBe(200)
      const body = await live.json()
      expect(body.meta).not.toHaveProperty('reconstructed')
      expect(body.meta).not.toHaveProperty('data_sources')
      expect(gatewayParams['analytics.visitor_timeline']!['from']).toBe('2026-07-01T10:00:00.000Z')
      overrides['analytics.visitor_profile'] = [
        { ...rowsFor('analytics.visitor_profile')[0], first_seen: '2026-03-02 08:00:00.000' },
      ]
      expect(await (await profile()).json()).toMatchObject({
        meta: { reconstructed: true, data_sources: ['live', 'imported'] },
      })
      expect(gatewayParams['analytics.visitor_timeline']!['from']).toBe('2026-03-02T08:00:00.000Z')
      expect((await profile('&days=180')).status).toBe(200)
      const range = gatewayParams['analytics.visitor_profile'] as { from: string; to: string }
      expect(Date.parse(range.to) - Date.parse(range.from)).toBe(180 * 86_400_000)
    } finally {
      siteBasics.value = saved
    }
  })

  it('skips the all-time timeline for a visitor with no events', async () => {
    overrides['analytics.visitor_profile'] = [{ rows: 0, first_seen: '1970-01-01 00:00:00.000' }]
    const { app } = buildApp()
    const res = await app.fetch(
      new Request(dashboard('visitor-profile?hash=v_cookie123'), { headers: asSession }),
    )
    expect(gatewayCalls).not.toContain('analytics.visitor_timeline')
    expect(await res.json()).toMatchObject({
      found: false,
      sessions: [],
      truncation: { timeline: false },
    })
  })

  it('labels each payment by its stored purchase kind, a trial start included', async () => {
    const base = rowsFor('analytics.visitor_payments')[0]!
    overrides = {
      'analytics.visitor_payments': (
        ['trial', 'new', 'renewal', 'plan_change', 'one_off', '', 'mystery'] as const
      ).map((kind, index) => ({
        ...base,
        object_id: `ch_${index}`,
        purchase_kind: kind,
      })),
    }
    const { app } = buildApp()
    const res = await app.fetch(
      new Request(dashboard('visitor-profile?hash=v_cookie123'), { headers: asSession }),
    )
    const body = (await res.json()) as Profile
    // A trial's zero-value start order is a trial, never a one-off sale; a
    // kind the build does not know reads as the one-off it always did.
    expect(body.payments?.map((p) => p.purchase_kind)).toEqual([
      'trial',
      'new',
      'renewal',
      'plan_change',
      'one_off',
      'one_off',
      'one_off',
    ])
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

  it('refuses a missing hash, a non-positive range and a filter, before the gateway', async () => {
    for (const query of ['days=30', 'hash=v1&days=0', 'hash=v1&filters=%5B%5D1']) {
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
    expect(body['revenue']).toEqual({ amount_minor: 3900, currency: 'EUR', transaction_count: 2 })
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

const contextOf = (hash: string) =>
  createHash('sha256').update(`oa-identity-context:${hash}`).digest('hex')

describe('order and checkout references never reach a reader', () => {
  const asToken = (token: string) => ({ authorization: `Bearer ${token}`, 'x-oa-site': SITE })
  const linking = (text: string) => {
    expect(text).not.toContain(ORDER_REF)
    expect(text).not.toContain(CHECKOUT_REF)
    expect(text).not.toMatch(/order_id|checkoutid|oa_ref/i)
  }

  for (const role of ['viewer', 'owner'] as const) {
    it(`strips them from a ${role}’s profile timeline on the dashboard`, async () => {
      membershipRole.value = role
      const { app } = buildApp()
      const res = await app.fetch(
        new Request(dashboard('visitor-profile?hash=v_cookie123'), { headers: asSession }),
      )
      expect(res.status).toBe(200)
      const text = await res.text()
      linking(text)
      const body = JSON.parse(text) as Profile
      expect(body.sessions[0]!.entries[1]!.properties).toEqual({ plan: 'pro', seats: 3 })
    })
  }

  it('strips them for an OAuth token, revenue scope or not', async () => {
    for (const token of [OAUTH_TOKEN, OAUTH_TOKEN_REVENUE]) {
      const { app } = buildApp()
      const res = await app.fetch(
        new Request('http://api.test/v1/read/analytics/visitor-profile?hash=v_cookie123', {
          headers: asToken(token),
        }),
      )
      expect(res.status).toBe(200)
      linking(await res.text())
    }
  })

  it('strips them through the MCP visitor tool', async () => {
    const { app } = buildApp()
    const res = await app.fetch(
      new Request('http://api.test/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${OAUTH_TOKEN}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'visitor', arguments: { site_id: SITE, hash: 'v_cookie123' } },
        }),
      }),
    )
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).toContain('Converted: purchase')
    linking(text)
  })

  it('applies an event definition’s declared properties as an allowlist', async () => {
    allowlists.value = new Map([['purchase', ['plan', 'order_id']]])
    const { app } = buildApp()
    const res = await app.fetch(
      new Request(dashboard('visitor-profile?hash=v_cookie123'), { headers: asSession }),
    )
    const body = (await res.json()) as Profile
    // `seats` is not declared; `order_id` is, and is still a linking hint.
    expect(body.sessions[0]!.entries[1]!.properties).toEqual({ plan: 'pro' })
  })

  it('shows the tracker’s checkout linking signals as words, never as goals or with their ids', async () => {
    // What the tracker sends to link a payment (revenue linking): a
    // conversion named `oa:purchase` carrying Polar's checkout id, and one
    // named `oa:checkout` carrying an `oa.checkoutRef()` reference, each as
    // `order_id`. They are linking signals, not conversions the site tracked.
    const polarCheckout = '7f3c2a10-5b6d-4e8f-9a01-23456789abcd'
    const checkoutRef = `oa_${CHECKOUT_REF}`
    const linkingRow = (eventId: string, name: string, orderId: string, at: string) => ({
      session_id: 's-9',
      event_id: eventId,
      type: 'conversion',
      name,
      occurred_at: at,
      page_path: '/thanks',
      page_title: 'Thanks',
      referrer_domain: '',
      properties: JSON.stringify({ order_id: orderId }),
    })
    overrides['analytics.visitor_timeline'] = [
      {
        ...linkingRow('e-12', 'datafast_alias', '', '2026-07-24 10:03:00.000'),
        type: 'custom_event',
        properties: '{"df_sha256":"masked"}',
      },
      linkingRow('e-11', 'oa:purchase', polarCheckout, '2026-07-24 10:02:00.000'),
      linkingRow('e-10', 'oa:checkout', checkoutRef, '2026-07-24 10:01:00.000'),
      {
        session_id: 's-9',
        event_id: 'e-9',
        type: 'conversion',
        name: 'purchase',
        occurred_at: '2026-07-24 10:00:30.000',
        page_path: '/checkout',
        page_title: 'Checkout',
        referrer_domain: '',
        properties: '{"plan":"pro"}',
      },
    ]
    const { app } = buildApp()
    const res = await app.fetch(
      new Request(dashboard('visitor-profile?hash=v_cookie123'), { headers: asSession }),
    )
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain(polarCheckout)
    expect(text).not.toContain(checkoutRef)
    expect(text).not.toContain(CHECKOUT_REF)
    const body = JSON.parse(text) as Profile
    expect(body.sessions).toEqual([])
    const entries = body.event_groups![0]!.entries
    expect(entries.map((entry) => entry.label)).toEqual([
      'Converted: purchase',
      'Started a checkout',
      'Returned from a checkout',
    ])
    expect(entries.map((entry) => entry.properties)).toEqual([{ plan: 'pro' }, {}, {}])
    // The site's own conversion is a goal; the linking signals are not.
    expect(body.goals.map((goal) => goal.name)).toEqual(['purchase'])
  })
})

describe('a shared anonymous id is never one person', () => {
  const SHARED_IDENTITY = [
    {
      visitor: 'v_cookie123',
      user_id: HASHED,
      last_identified: '2026-07-23 14:00:00.000',
      user_hashes: '2',
    },
    {
      visitor: 'v_cookie123',
      user_id: 'b'.repeat(64),
      last_identified: '2026-07-22 14:00:00.000',
      user_hashes: '2',
    },
    {
      visitor: 'older-day-id',
      user_id: HASHED,
      last_identified: '2026-07-01 10:00:00.000',
      user_hashes: '1',
    },
    {
      visitor: 'other-account-id',
      user_id: 'b'.repeat(64),
      last_identified: '2026-07-02 10:00:00.000',
      user_hashes: '1',
    },
  ]

  it('does not expand an id that signed in as two users, and says so', async () => {
    overrides['analytics.visitor_identity'] = SHARED_IDENTITY
    const { app } = buildApp()
    const res = await app.fetch(
      new Request(dashboard('visitor-profile?hash=v_cookie123'), { headers: asSession }),
    )
    const body = (await res.json()) as Profile
    expect(body.identity.ambiguous).toBe(true)
    expect(body.identity.is_account).toBe(false)
    expect(body.identity.linked_visitors).toEqual([])
    expect(gatewayParams['analytics.visitor_timeline']!['visitors']).toEqual(['v_cookie123'])
    // No account's identify() hash is a revenue key of a shared id.
    for (const op of ['analytics.visitor_payments', 'analytics.visitor_lifetime_revenue']) {
      expect(gatewayParams[op]!['keys'], op).toEqual(['v_cookie123'])
    }
    expect(gatewayParams['analytics.visitor_identity']!['context']).toBe('')
  })

  it('expands only through the user a search result was opened for', async () => {
    overrides['analytics.visitor_identity'] = SHARED_IDENTITY.filter(
      (row) => row.user_id === HASHED,
    )
    const { app } = buildApp()
    const context = contextOf(HASHED)
    const res = await app.fetch(
      new Request(dashboard(`visitor-profile?hash=v_cookie123&context=${context}`), {
        headers: asSession,
      }),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as Profile
    expect(gatewayParams['analytics.visitor_identity']!['context']).toBe(context)
    expect(body.identity.ambiguous).toBe(true)
    expect(body.identity.is_account).toBe(false)
    expect(body.identity.linked_visitors).toEqual(['older-day-id'])
    expect(gatewayParams['analytics.visitor_payments']!['keys']).toEqual([
      'v_cookie123',
      'older-day-id',
      HASHED,
    ])
  })

  it('never links through an id that is itself shared', async () => {
    overrides['analytics.visitor_identity'] = [
      { visitor: 'v_cookie123', user_id: HASHED, last_identified: '2026-07-23', user_hashes: '1' },
      { visitor: 'older-day-id', user_id: HASHED, last_identified: '2026-07-01', user_hashes: '1' },
      { visitor: 'kiosk', user_id: HASHED, last_identified: '2026-07-02', user_hashes: '3' },
    ]
    const { app } = buildApp()
    const res = await app.fetch(
      new Request(dashboard('visitor-profile?hash=v_cookie123'), { headers: asSession }),
    )
    const body = (await res.json()) as Profile
    expect(body.identity.ambiguous).toBe(false)
    expect(body.identity.linked_visitors).toEqual(['older-day-id'])
  })

  it('refuses a context that is not a digest, before the gateway', async () => {
    const { app } = buildApp()
    const res = await app.fetch(
      new Request(dashboard('visitor-profile?hash=v_cookie123&context=abc'), {
        headers: asSession,
      }),
    )
    expect(res.status).toBe(400)
    expect(gatewayCalls.filter((op) => op.startsWith('analytics.visitor_'))).toEqual([])
  })

  it('gives user-id search rows the context to open them with, and nothing else does', async () => {
    const { app } = buildApp()
    const found = await search(app, dashboard('visitors/search'), asSession, {
      user_id: RAW_USER_ID,
    })
    const body = (await found.json()) as { items: Record<string, unknown>[] }
    for (const item of body.items) expect(item['identity_context']).toBe(contextOf(HASHED))
    expect(JSON.stringify(body)).not.toContain(HASHED)

    const browse = await search(app, dashboard('visitors/search'), asSession, {})
    const browsed = (await browse.json()) as { items: Record<string, unknown>[] }
    for (const item of browsed.items) expect(item['identity_context']).toBeNull()
  })

  it('does not fold a shared row’s latest account into its revenue marker', async () => {
    overrides['analytics.visitor_search'] = [
      { ...rowsFor('analytics.visitor_search')[0], user_hashes: '2' },
    ]
    const { app } = buildApp()
    const res = await search(app, dashboard('visitors/search'), asSession, {})
    const body = (await res.json()) as { items: Record<string, unknown>[] }
    expect(gatewayParams['analytics.visitor_lifetime_revenue']!['keys']).toEqual(['v_cookie123'])
    expect(body.items[0]!['revenue']).toEqual({
      amount_minor: 1000,
      currency: 'EUR',
      transaction_count: 1,
    })
  })
})

describe('profile money and caps', () => {
  it('reads lifetime value from the lifetime read even when payments are cut', async () => {
    truncatedOps = new Set(['analytics.visitor_payments'])
    const { app } = buildApp()
    const res = await app.fetch(
      new Request(dashboard('visitor-profile?hash=v_cookie123'), { headers: asSession }),
    )
    const body = (await res.json()) as Profile
    expect(gatewayParams['analytics.visitor_lifetime_revenue']!['keys']).toEqual([
      'v_cookie123',
      'older-day-id',
      HASHED,
    ])
    expect(body.revenue).toEqual({ amount_minor: 3900, currency: 'EUR', transaction_count: 2 })
    expect(body.truncation).toEqual({
      timeline: false,
      linked_visitors: false,
      payments: true,
      subscriptions: false,
    })
    expect(body.meta.truncated).toBe(true)
  })

  it('reads subscriptions by the identity keys, not from a page of payments', async () => {
    const { app } = buildApp()
    await app.fetch(
      new Request(dashboard('visitor-profile?hash=v_cookie123'), { headers: asSession }),
    )
    expect(gatewayParams['analytics.visitor_subscriptions']).toEqual({
      site_id: SITE,
      keys: ['v_cookie123', 'older-day-id', HASHED],
    })
  })

  it('flags each cap on its own', async () => {
    truncatedOps = new Set([
      'analytics.visitor_identity',
      'analytics.visitor_timeline',
      'analytics.visitor_subscriptions',
    ])
    const { app } = buildApp()
    const res = await app.fetch(
      new Request(dashboard('visitor-profile?hash=v_cookie123'), { headers: asSession }),
    )
    const body = (await res.json()) as Profile
    expect(body.truncation).toEqual({
      timeline: true,
      linked_visitors: true,
      payments: false,
      subscriptions: true,
    })
  })

  it('does not report a cut timeline at exactly the cap when nothing was cut', async () => {
    overrides['analytics.visitor_timeline'] = Array.from({ length: 1000 }, (_, i) => ({
      session_id: 's',
      event_id: `e-${i}`,
      type: 'page_view',
      name: '',
      occurred_at: '2026-07-23 14:00:00.000',
      page_path: '/',
      page_title: '',
      referrer_domain: '',
      properties: '',
    }))
    membershipRole.value = 'viewer'
    const { app } = buildApp()
    const res = await app.fetch(
      new Request(dashboard('visitor-profile?hash=v_cookie123'), { headers: asSession }),
    )
    const body = (await res.json()) as Profile
    expect(body.meta.truncated).toBe(false)
  })
})

describe('the read surface’s range ceiling covers the visitor reads', () => {
  const asToken = { authorization: `Bearer ${OAUTH_TOKEN}`, 'x-oa-site': SITE }

  it('limits the default profile to the read ceiling and refuses a longer range', async () => {
    const { app } = buildApp({ maxRangeDays: 30 })
    const res = await app.fetch(
      new Request('http://api.test/v1/read/analytics/visitor-profile?hash=v_cookie123', {
        headers: asToken,
      }),
    )
    expect(res.status).toBe(200)
    const range = gatewayParams['analytics.visitor_profile'] as { from: string; to: string }
    expect(Date.parse(range.to) - Date.parse(range.from)).toBe(30 * 86_400_000)
    const wide = await app.fetch(
      new Request('http://api.test/v1/read/analytics/visitor-profile?hash=v_cookie123&days=31', {
        headers: asToken,
      }),
    )
    expect(wide.status).toBe(400)
    expect(await wide.json()).toMatchObject({ error: { code: 'RANGE_TOO_LARGE' } })
    const narrow = await app.fetch(
      new Request('http://api.test/v1/read/analytics/visitor-profile?hash=v_cookie123&days=30', {
        headers: asToken,
      }),
    )
    expect(narrow.status).toBe(200)
  })

  it('refuses a search past the ceiling, including the default days', async () => {
    const { app } = buildApp({ maxRangeDays: 7 })
    const url = 'http://api.test/v1/read/analytics/visitors/search'
    expect((await search(app, url, asToken, { days: 8 })).status).toBe(400)
    // The default is 30 days: past a 7-day ceiling too.
    expect((await search(app, url, asToken, {})).status).toBe(400)
    expect((await search(app, url, asToken, { days: 7 })).status).toBe(200)
  })
})

describe('the dashboard search is throttled per person', () => {
  it('answers 429 with Retry-After once the person’s budget is spent', async () => {
    const keys: string[] = []
    const { app } = buildApp({
      visitorSearchRateLimiter: {
        check: (key) => {
          keys.push(key)
          return keys.length > 2
            ? { allowed: false, retryAfterSeconds: 42 }
            : { allowed: true, retryAfterSeconds: 0 }
        },
      },
    })
    const statuses: number[] = []
    let last: Response | undefined
    for (let i = 0; i < 3; i += 1) {
      last = await search(app, dashboard('visitors/search'), asSession, {})
      statuses.push(last.status)
    }
    expect(statuses).toEqual([200, 200, 429])
    expect(last!.headers.get('retry-after')).toBe('42')
    expect(new Set(keys)).toEqual(new Set([`user:${USER}`]))
  })
})

describe('search parsing and response hygiene', () => {
  it('never echoes an unknown field’s name', async () => {
    const { app, records } = buildApp()
    const res = await search(app, dashboard('visitors/search'), asSession, {
      'ana@customer.example': 1,
    })
    expect(res.status).toBe(400)
    const everything = JSON.stringify({ body: await res.text(), logs: records.lines })
    expect(everything).not.toContain('ana@customer.example')
  })

  it('validates a visitor prefix after trimming, so padding is not a browse', async () => {
    const { app } = buildApp()
    const res = await search(app, dashboard('visitors/search'), asSession, {
      visitor: '   v_c   ',
    })
    expect(res.status).toBe(400)
    expect(gatewayCalls.filter((op) => op.startsWith('analytics.visitor_'))).toEqual([])
  })

  it('takes a user id as long as the tracker sends, and no longer', async () => {
    const { app } = buildApp()
    const ok = await search(app, dashboard('visitors/search'), asSession, {
      user_id: 'u'.repeat(128),
    })
    expect(ok.status).toBe(200)
    const tooLong = await search(app, dashboard('visitors/search'), asSession, {
      user_id: 'u'.repeat(129),
    })
    expect(tooLong.status).toBe(400)
    expect(hashed).toEqual([{ siteId: SITE, value: 'u'.repeat(128) }])
  })

  it('marks person-level responses private and unstorable on both doors', async () => {
    const { app } = buildApp()
    const responses = [
      await search(app, dashboard('visitors/search'), asSession, {}),
      await app.fetch(
        new Request(dashboard('visitor-profile?hash=v_cookie123'), { headers: asSession }),
      ),
      await search(
        app,
        'http://api.test/v1/read/analytics/visitors/search',
        { authorization: `Bearer ${OAUTH_TOKEN}`, 'x-oa-site': SITE },
        {},
      ),
      await app.fetch(
        new Request('http://api.test/v1/read/analytics/visitor-profile?hash=v_cookie123', {
          headers: { authorization: `Bearer ${OAUTH_TOKEN}`, 'x-oa-site': SITE },
        }),
      ),
    ]
    // The hours-deep visitor reads are person-level too.
    for (const path of [
      'recent-visitors?hours=2&timezone=UTC',
      'visitor?hash=v_cookie123&timezone=UTC',
    ]) {
      responses.push(await app.fetch(new Request(dashboard(path), { headers: asSession })))
      responses.push(
        await app.fetch(
          new Request(`http://api.test/v1/read/analytics/${path}`, {
            headers: { authorization: `Bearer ${OAUTH_TOKEN}`, 'x-oa-site': SITE },
          }),
        ),
      )
    }
    for (const res of responses) {
      expect(res.status, res.url).toBe(200)
      expect(res.headers.get('cache-control')).toBe('private, no-store')
    }
  })

  it('keeps the policy when the visitor reads travel through MCP', async () => {
    const { app } = buildApp()
    const call = (name: string, args: Record<string, unknown>) =>
      app.fetch(
        new Request('http://api.test/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${OAUTH_TOKEN}` },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: { site_id: SITE, ...args } },
          }),
        }),
      )
    for (const res of [
      await call('visitor', { hash: 'v_cookie123' }),
      await call('visitor_search', { body: {} }),
    ]) {
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toBe('private, no-store')
    }
    // An aggregate read keeps no such header: the policy is the route's, not MCP's.
    const listing = await app.fetch(
      new Request('http://api.test/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${OAUTH_TOKEN}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      }),
    )
    expect(listing.headers.get('cache-control')).toBeNull()
  })
})

it('allows an all-time dashboard lookup but guards unbounded browsing and filtered scans', async () => {
  const { app } = buildApp()
  const input = { visitor: 'v_cookie123', all_time: true }
  expect((await search(app, dashboard('visitors/search'), asSession, input)).status).toBe(200)
  expect(gatewayParams['analytics.visitor_search']!['from']).toBe(new Date(0).toISOString())
  for (const body of [{ all_time: true }, { ...input, days: 30 }, { ...input, filters: '[]' }])
    expect((await search(app, dashboard('visitors/search'), asSession, body)).status).toBe(400)
})

it('continues a timeline at the exact event and rejects malformed cursors', async () => {
  const { app } = buildApp()
  const load = (cursor = '') =>
    app.fetch(
      new Request(dashboard('visitor-profile?hash=v_cookie123' + cursor), { headers: asSession }),
    )
  const id = 'ba82d9ac-02f7-4f88-86a0-2181a5274b7f'
  overrides['analytics.visitor_timeline'] = [
    { event_id: id, session_id: 's', type: 'page_view', occurred_at: '2026-07-23 14:00:00.000' },
  ]
  truncatedOps.add('analytics.visitor_timeline')
  const first = (await (await load()).json()) as { next_timeline_cursor: string }
  expect(first.next_timeline_cursor).toEqual(expect.any(String))
  truncatedOps.clear()
  expect(await (await load('&timeline_cursor=' + first.next_timeline_cursor)).json()).toMatchObject(
    { next_timeline_cursor: null },
  )
  expect(gatewayParams['analytics.visitor_timeline']).toMatchObject({
    before_at: '2026-07-23T14:00:00.000Z',
    before_id: id,
  })
  expect((await load('&timeline_cursor=nope')).status).toBe(400)
})
