import { loadServiceEnv, searchConsoleCredentialAad } from '@openanalytics/domain'
import type { Auth } from '@openanalytics/auth'
import { createCredentialVault, type GoogleSearchConsoleClient } from '@openanalytics/integrations'
import type { Database } from '@openanalytics/postgres'
import type * as PostgresModule from '@openanalytics/postgres'
import { createServiceMetadata } from '@openanalytics/observability'
import { createCapturedLogger, testEnv } from '@openanalytics/testkit'
import { randomBytes } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AnalyticsGateway } from '../../apps/api/src/gateway-client.ts'

/**
 * Every read that returns revenue **conditionally**, on every door an OAuth
 * grant can come through, against the one rule they share:
 *
 *   money is served only when the grant carries `revenue:read` AND the person
 *   is an owner of the site. The scope is a ceiling, the role is the authority.
 *
 * A read that is revenue and nothing else is refused outright without the
 * scope; those are the last table. The reads here are the dangerous kind: they
 * answer `200` under `analytics:read` either way, and what differs is whether
 * money is in the answer. One of them (Search Console landing pages on the
 * business subtree) decided that from the role alone, which handed an
 * analytics-only application the owner's revenue.
 *
 * "Money was served" is observed where it cannot be argued with: the gateway
 * was asked a money operation, or the alert history was read with revenue. A
 * read added later that returns revenue conditionally belongs in `CONDITIONAL`.
 */

const SITE = '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77'
const USER = 'ff33a1c0-1111-4222-8333-999900001111'
const RANGE = 'from=2026-12-01T00:00:00.000Z&to=2026-12-08T00:00:00.000Z&timezone=UTC'
const VISITOR = 'v_cookie123'

const TOKENS = {
  analytics: { token: 'AAAAAAAABBBBBBBBCCCCCCCCDDDDDDDD', scopes: 'site:read analytics:read' },
  revenue: {
    token: 'IIIIIIIIJJJJJJJJKKKKKKKKLLLLLLLL',
    scopes: 'site:read analytics:read revenue:read',
  },
} as const

const world = {
  role: 'owner' as 'owner' | 'admin' | 'viewer',
  gateway: [] as { operation: string; params: Record<string, unknown> }[],
  historyReads: [] as boolean[],
}

const vault = createCredentialVault(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
)

vi.mock('@openanalytics/postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof PostgresModule>()
  return {
    ...actual,
    resolveReadApiKey: async () => null,
    resolveOAuthAccessToken: async (_db: unknown, token: string) => {
      const found = Object.values(TOKENS).find((entry) => entry.token === token)
      return found === undefined
        ? null
        : { id: 'grant-1', userId: USER, clientId: 'client-1', scopes: found.scopes }
    },
    getMembership: async (_db: unknown, input: { siteId: string; userId: string }) =>
      input.siteId === SITE && input.userId === USER
        ? { role: world.role, isBillingOwner: world.role === 'owner' }
        : null,
    getAuthedUserById: async (_db: unknown, id: string) => ({
      id,
      email: 'a@b.test',
      emailVerified: true,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    }),
    getSiteBasics: async () => ({
      siteId: SITE,
      slug: 's',
      name: 'S',
      status: 'active',
      configVersion: 3,
      publishedImportRunId: null,
      importCutoverDate: null,
      reportingCurrency: 'EUR',
    }),
    getSiteReportingTimezone: async () => 'UTC',
    getFinalizerState: async () => null,
    listEventPropertyAllowlists: async () => new Map(),
    listEventDisplayNames: async () => [],
    readCostSpent: async () => 0,
    chargeReadCost: async () => undefined,
    readSearchConsoleConnection: async () => ({
      siteId: SITE,
      property: 'sc-domain:example.com',
      permissionLevel: 'siteOwner',
      encryptedRefreshToken: vault.encrypt('rt', searchConsoleCredentialAad({ siteId: SITE }))
        .stored,
      keyVersion: 'k1',
      status: 'active',
      authorizedByUserId: USER,
      connectedAt: new Date('2026-12-10T10:00:00.000Z'),
      nextSyncAt: new Date('2026-12-15T16:00:00.000Z'),
      lastAttemptedAt: null,
      lastSyncedAt: null,
      syncedThrough: '2026-12-12',
      backfillCursor: '2025-08-15',
      backfillComplete: true,
      lastError: null,
    }),
    listAlertHistory: async (_db: unknown, input: { includeRevenue: boolean }) => {
      world.historyReads.push(input.includeRevenue)
      return []
    },
  }
})

const { createApp } = await import('../../apps/api/src/app.ts')
const { AnalyticsService } = await import('../../apps/api/src/analytics/service.ts')

/** One row that every mapper under test can read something out of. */
const ROW = {
  visitor: VISITOR,
  visitor_key: VISITOR,
  user_id: '',
  user_hashes: '0',
  rows: '1',
  first_seen: '2026-12-07 10:00:00.000',
  last_seen: '2026-12-07 11:00:00.000',
  value: '/pricing',
  key: 'https://www.example.com/pricing',
  clicks: 10,
  impressions: 100,
  position_weight: 300,
  visitors: 5,
  revenue_minor: 4500,
  orders: 3,
  amount_minor: '4500',
  currency: 'EUR',
  transaction_count: '3',
  step_1: '10',
  step_2: '4',
  buyers_1: '2',
  buyers_2: '1',
  revenue_1: '900',
  revenue_2: '400',
}

const gateway: AnalyticsGateway = {
  query: <TRow = Record<string, unknown>>(operation: string, params?: unknown) => {
    world.gateway.push({ operation, params: (params ?? {}) as Record<string, unknown> })
    const rows =
      operation === 'analytics.freshness'
        ? [{ watermark: '2026-12-08 14:35:00.000', buckets: '5' }]
        : [ROW]
    return Promise.resolve({
      operation,
      rows: rows as unknown as readonly TRow[],
      meta: { row_count: rows.length, truncated: false, elapsed_ms: 1, cached: false },
    })
  },
}

const google: GoogleSearchConsoleClient = {
  exchangeCode: async () => {
    throw new Error('not reached')
  },
  refreshAccessToken: async () => {
    throw new Error('not reached')
  },
  listProperties: async () => {
    throw new Error('not reached')
  },
  query: async () => {
    throw new Error('not reached')
  },
  revoke: async () => false,
}

const auth = {
  api: { getSession: async () => null },
  handler: async () => new Response(null),
} as unknown as Auth

const app = createApp({
  service: createServiceMetadata({ name: 'api', version: '0.0.0-test', environment: 'test' }),
  logger: createCapturedLogger().logger,
  env: loadServiceEnv('api', {
    ...testEnv(),
    GOOGLE_SEARCH_CONSOLE_CLIENT_ID: 'client-1.apps.googleusercontent.com',
    GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET: 'not-a-real-secret',
    AUTH_BASE_URL: 'https://api.example.test',
    APP_BASE_URL: 'https://app.example.test',
  }),
  auth,
  db: {} as Database,
  analytics: new AnalyticsService(gateway, { now: () => new Date('2026-12-08T15:00:00.000Z') }),
  vault,
  searchConsole: google,
  readKey: {
    rateLimiter: { check: () => ({ allowed: true, retryAfterSeconds: 0 }) },
    cost: { maxRangeDays: 400, dailyBudgetMs: 600_000 },
  },
})

/** The gateway operations that are money, whatever asked for them. */
const MONEY_OPERATIONS = new Set([
  'analytics.visitor_revenue',
  'analytics.visitor_revenue_entries',
  'analytics.visitor_lifetime_revenue',
  'analytics.visitor_payments',
  'analytics.visitor_subscriptions',
  'analytics.revenue_attribution_last_entry_page',
])

function moneyServed(): boolean {
  return (
    world.historyReads.includes(true) ||
    world.gateway.some(
      (call) => MONEY_OPERATIONS.has(call.operation) || call.params['with_revenue'] === true,
    )
  )
}

type Send = (token: string) => Promise<Response>

const route =
  (method: 'GET' | 'POST', path: string, body?: unknown): Send =>
  async (token) =>
    await app.fetch(
      new Request(`http://api.test${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          'x-oa-site': SITE,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )

/** A tool call; a refusal arrives as tool content, so it is turned into a status. */
const tool =
  (name: string, args: Record<string, unknown>): Send =>
  async (token) => {
    const res = await app.fetch(
      new Request('http://api.test/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: { site_id: SITE, ...args } },
        }),
      }),
    )
    const envelope = (await res.json()) as {
      result?: { isError: boolean; content: { text: string }[] }
    }
    return new Response(envelope.result?.content[0]?.text ?? JSON.stringify(envelope), {
      status: envelope.result?.isError === false ? 200 : 403,
    })
  }

const range = {
  from: '2026-12-01T00:00:00.000Z',
  to: '2026-12-08T00:00:00.000Z',
  timezone: 'UTC',
}
const FUNNEL = 'steps=%2Fcart&steps=%2Fthanks&window_ms=3600000'
const BUSINESS = `/v1/sites/${SITE}`

/** Reads that answer under `analytics:read` and carry money only sometimes. */
const CONDITIONAL: readonly (readonly [string, Send])[] = [
  // The business subtree, through the grant allowlist.
  [
    'business: Search Console landing pages',
    route('GET', `${BUSINESS}/marketing/search-console/landing-pages?${RANGE}`),
  ],
  ['business: alert history', route('GET', `${BUSINESS}/alerts/history`)],
  // The read door.
  ['read: funnel', route('GET', `/v1/read/analytics/funnel?${RANGE}&${FUNNEL}`)],
  ['read: recent visitors', route('GET', '/v1/read/analytics/recent-visitors?timezone=UTC')],
  ['read: visitor trail', route('GET', `/v1/read/analytics/visitor?timezone=UTC&hash=${VISITOR}`)],
  ['read: visitor search', route('POST', '/v1/read/analytics/visitors/search', {})],
  ['read: visitor profile', route('GET', `/v1/read/analytics/visitor-profile?hash=${VISITOR}`)],
  [
    'read: Search Console landing pages',
    route('GET', `/v1/read/search-console/landing-pages?${RANGE}`),
  ],
  // The MCP tools, which dispatch into the routes above.
  [
    'mcp: funnel_results',
    tool('funnel_results', { ...range, steps: ['/cart', '/thanks'], window_ms: '3600000' }),
  ],
  ['mcp: recent_visitors', tool('recent_visitors', { timezone: 'UTC' })],
  ['mcp: visitor', tool('visitor', { hash: VISITOR })],
  ['mcp: visitor_search', tool('visitor_search', { body: {} })],
  ['mcp: search_console_landing_pages', tool('search_console_landing_pages', range)],
  ['mcp: alert_history', tool('alert_history', {})],
]

/** Reads that are money or carry it for a session, and have no door for an
 * analytics-only application at all. */
const REFUSED: readonly (readonly [string, Send])[] = [
  ['business: recent visitors', route('GET', `${BUSINESS}/analytics/recent-visitors`)],
  ['business: visitor trail', route('GET', `${BUSINESS}/analytics/visitor?hash=${VISITOR}`)],
  ['business: visitor search', route('POST', `${BUSINESS}/analytics/visitors/search`, {})],
  [
    'business: visitor profile',
    route('GET', `${BUSINESS}/analytics/visitor-profile?hash=${VISITOR}`),
  ],
  ['business: funnel', route('GET', `${BUSINESS}/analytics/funnel?${RANGE}&${FUNNEL}`)],
  ['business: revenue summary', route('GET', `${BUSINESS}/revenue/summary?${RANGE}`)],
  ['business: revenue transactions', route('GET', `${BUSINESS}/revenue/transactions?${RANGE}`)],
  ['business: ad campaigns', route('GET', `${BUSINESS}/marketing/campaigns?${RANGE}`)],
  ['business: sites list (card revenue)', route('GET', '/v1/sites')],
  ['read: revenue summary', route('GET', `/v1/read/revenue/summary?${RANGE}`)],
  ['read: revenue timeseries', route('GET', `/v1/read/revenue/timeseries?${RANGE}`)],
  ['read: revenue attribution', route('GET', `/v1/read/revenue/attribution?${RANGE}`)],
  ['read: revenue segments', route('GET', `/v1/read/revenue/segments?${RANGE}`)],
  ['read: lifetime value', route('GET', `/v1/read/revenue/lifetime-value?${RANGE}`)],
  ['read: subscription summary', route('GET', `/v1/read/revenue/subscriptions/summary?${RANGE}`)],
  ['mcp: revenue_summary', tool('revenue_summary', range)],
  ['mcp: revenue_by_source', tool('revenue_by_source', range)],
  ['mcp: lifetime_value', tool('lifetime_value', range)],
  ['mcp: ads_campaigns', tool('ads_campaigns', range)],
]

beforeEach(() => {
  world.role = 'owner'
  world.gateway = []
  world.historyReads = []
})

describe('a read that carries revenue only sometimes', () => {
  describe.each(CONDITIONAL)('%s', (_name, send) => {
    it('serves an owner’s analytics-only grant the read without the money', async () => {
      const res = await send(TOKENS.analytics.token)
      expect(res.status, await res.clone().text()).toBe(200)
      expect(moneyServed()).toBe(false)
    })

    it('serves the money to an owner whose grant carries revenue:read', async () => {
      const res = await send(TOKENS.revenue.token)
      expect(res.status, await res.clone().text()).toBe(200)
      // Proves the row can serve money at all: without this, "no money" above
      // could be a read that never had any.
      expect(moneyServed()).toBe(true)
    })

    it('withholds the money from an admin whatever the grant carries', async () => {
      world.role = 'admin'
      const res = await send(TOKENS.revenue.token)
      expect(res.status, await res.clone().text()).toBe(200)
      expect(moneyServed()).toBe(false)
    })
  })
})

describe('a read that is revenue', () => {
  it.each(REFUSED)('%s is refused to an owner’s analytics-only grant', async (_name, send) => {
    const res = await send(TOKENS.analytics.token)
    expect(res.status).toBe(403)
    expect(moneyServed()).toBe(false)
  })
})
