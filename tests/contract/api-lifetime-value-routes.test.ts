import { loadServiceEnv } from '@openanalytics/domain'
import type { Auth } from '@openanalytics/auth'
import type { Database } from '@openanalytics/postgres'
import type * as PostgresModule from '@openanalytics/postgres'
import type { AnalyticsGateway } from '../../apps/api/src/gateway-client.ts'
import { createServiceMetadata } from '@openanalytics/observability'
import { createCapturedLogger, testEnv } from '@openanalytics/testkit'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Customer lifetime value through the real app and its middleware.
 *
 * - **Owner-only on both surfaces**, like every revenue read: an admin and a
 *   viewer are refused on `/v1/sites/{id}/revenue/lifetime-value*` and on
 *   `/v1/read/revenue/lifetime-value*`, before the gateway is asked.
 * - **The ratios are the api's**: averages, churn share and the smoothed,
 *   ranked acquisition rows come from the gateway's sums.
 * - **Channels are the Sources card's**: the touch tuples are folded with
 *   `classifyChannel`.
 * - **`as_of` is now rounded up to the quarter hour**, bound to every read.
 * - **Cohorts snap to the site's months**, and refuse more than 24.
 * - **No customer identifier** reaches a response.
 * - **The MCP tools are the read routes**, and the assistant gets them.
 */

const SITE = '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77'
const USER = 'ff33a1c0-1111-4222-8333-999900001111'
const COOKIE = 'oa_session=live-session-value'
const OAUTH_TOKEN = 'AAAAAAAABBBBBBBBCCCCCCCCDDDDDDDD'
const RANGE = 'from=2026-01-01T00:00:00.000Z&to=2026-07-01T00:00:00.000Z&timezone=UTC'

const membershipRole = { value: 'owner' as 'owner' | 'admin' | 'viewer' }
const world = {
  calls: [] as { operation: string; params: Record<string, unknown> }[],
  rows: {} as Record<string, unknown[]>,
}

vi.mock('@openanalytics/postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof PostgresModule>()
  return {
    ...actual,
    resolveReadApiKey: async () => null,
    resolveOAuthAccessToken: async (_db: unknown, token: string) =>
      token === OAUTH_TOKEN
        ? { id: 'grant-1', userId: USER, scopes: 'site:read analytics:read revenue:read' }
        : null,
    getMembership: async (_db: unknown, input: { siteId: string; userId: string }) =>
      input.siteId === SITE && input.userId === USER
        ? { role: membershipRole.value, isBillingOwner: true }
        : null,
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
    getFinalizerState: async () => null,
    readRevenueCredential: async () => null,
    getRevenueAttributionState: async () => null,
    readCostSpent: async () => 0,
    chargeReadCost: async () => undefined,
  }
})

const { createApp } = await import('../../apps/api/src/app.ts')
const { AnalyticsService } = await import('../../apps/api/src/analytics/service.ts')
const { ASSISTANT_TOOLS } = await import('../../apps/api/src/http/assistant.ts')

const SUMMARY = {
  customers: '4',
  revenue_minor: '30000',
  median_ltv_minor: 8500,
  orders: '8',
  repeat_customers: '3',
  lifetime_days_total: 252,
  subscribers: '2',
  active_subscribers: '1',
  churned_subscribers: '1',
  mrr_minor: '5000',
  unconverted_payments: '1',
  customers_before_history: '1',
  payments_without_customer: '1',
  revenue_without_customer_minor: '7000',
}

function sums(over: Record<string, unknown>): Record<string, unknown> {
  return {
    customers: '0',
    revenue_minor: '0',
    orders: '0',
    lifetime_days_total: 0,
    subscribers: '0',
    active_subscribers: '0',
    churned_subscribers: '0',
    mrr_minor: '0',
    unconverted_payments: '0',
    ...over,
  }
}

/** In the gateway's order: site, unattributed, then by revenue. */
const REFERRER_ROWS = [
  sums({ site_row: 1, value: null, customers: '40', revenue_minor: '400000', orders: '80' }),
  sums({ site_row: 0, value: null, customers: '4', revenue_minor: '20000', orders: '4' }),
  // One whale: a raw average of 150,000 over a single customer.
  sums({
    site_row: 0,
    value: 'whale.example',
    customers: '1',
    revenue_minor: '150000',
    orders: '10',
  }),
  sums({
    site_row: 0,
    value: 'google.com',
    customers: '35',
    revenue_minor: '230000',
    orders: '66',
    subscribers: '20',
    active_subscribers: '15',
    churned_subscribers: '5',
    mrr_minor: '45000',
    lifetime_days_total: 3500,
  }),
]

const TUPLE_ROWS = [
  sums({
    site_row: 1,
    attributed: 0,
    referrer_domain: '',
    utm_source: '',
    utm_medium: '',
    customers: '10',
    revenue_minor: '100000',
  }),
  sums({
    site_row: 0,
    attributed: 0,
    referrer_domain: '',
    utm_source: '',
    utm_medium: '',
    customers: '1',
    revenue_minor: '1000',
  }),
  sums({
    site_row: 0,
    attributed: 1,
    referrer_domain: 'google.com',
    utm_source: 'google',
    utm_medium: 'cpc',
    customers: '4',
    revenue_minor: '60000',
  }),
  sums({
    site_row: 0,
    attributed: 1,
    referrer_domain: 'google.com',
    utm_source: '',
    utm_medium: '',
    customers: '3',
    revenue_minor: '30000',
  }),
  sums({
    site_row: 0,
    attributed: 1,
    referrer_domain: 'duckduckgo.com',
    utm_source: '',
    utm_medium: '',
    customers: '2',
    revenue_minor: '9000',
  }),
]

const COHORT_ROWS = [
  { cohort: '2026-05', month_offset: '0', revenue_minor: '10000', paying_customers: '4' },
  { cohort: '2026-05', month_offset: '2', revenue_minor: '2000', paying_customers: '1' },
  { cohort: '2026-06', month_offset: '0', revenue_minor: '3000', paying_customers: '1' },
]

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

function buildApp() {
  const gateway: AnalyticsGateway = {
    query: <TRow = Record<string, unknown>>(operation: string, params?: unknown) => {
      world.calls.push({ operation, params: (params ?? {}) as Record<string, unknown> })
      const rows: unknown[] =
        operation === 'analytics.freshness'
          ? [{ watermark: '2026-07-23 14:35:00.000', buckets: '5' }]
          : (world.rows[operation] ?? [])
      return Promise.resolve({
        operation,
        rows: rows as TRow[],
        meta: { row_count: rows.length, truncated: false, elapsed_ms: 1, cached: false },
      })
    },
  }
  const { logger } = createCapturedLogger()
  return createApp({
    service: createServiceMetadata({ name: 'api', version: '0.0.0-test', environment: 'test' }),
    logger,
    env: loadServiceEnv('api', testEnv()),
    auth: sessionAuth,
    db: {} as Database,
    analytics: new AnalyticsService(gateway, {
      // Seven minutes past: `as_of` rounds up to 15:15.
      now: () => new Date('2026-07-23T15:07:00.000Z'),
    }),
    readKey: {
      rateLimiter: { check: () => ({ allowed: true, retryAfterSeconds: 0 }) },
      cost: { maxRangeDays: 400, dailyBudgetMs: 600_000 },
    },
  })
}

async function get(path: string, headers: Record<string, string>): Promise<Response> {
  return buildApp().fetch(new Request(`http://api.test${path}`, { headers }))
}

const session = { cookie: COOKIE }
const sessionRead = { cookie: COOKIE, 'x-oa-site': SITE }
const tokenRead = { authorization: `Bearer ${OAUTH_TOKEN}`, 'x-oa-site': SITE }

const sitePath = (sub: string, query = RANGE) =>
  `/v1/sites/${SITE}/revenue/lifetime-value${sub}?${query}`
const readPath = (sub: string, query = RANGE) => `/v1/read/revenue/lifetime-value${sub}?${query}`

const operations = () => world.calls.map((call) => call.operation)
const callOf = (operation: string) => world.calls.find((call) => call.operation === operation)
const errorOf = async (res: Response) =>
  (
    (await res.json()) as {
      error: { code: string; message: string; details?: Record<string, unknown> }
    }
  ).error

beforeEach(() => {
  membershipRole.value = 'owner'
  world.calls = []
  world.rows = {
    'analytics.lifetime_value_summary': [SUMMARY],
    'analytics.lifetime_value_acquisition_referrer_domain': REFERRER_ROWS,
    'analytics.lifetime_value_acquisition_touch_tuples': TUPLE_ROWS,
    'analytics.lifetime_value_cohorts': COHORT_ROWS,
  }
})

describe('lifetime value summary', () => {
  it('turns the sums into averages, to a quarter-hour as_of', async () => {
    const res = await get(sitePath(''), session)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body['currency']).toBe('EUR')
    expect(body['as_of']).toBe('2026-07-23T15:15:00.000Z')
    expect(body['totals']).toEqual({
      customers: 4,
      revenue_minor: 30000,
      average_ltv_minor: 7500,
      median_ltv_minor: 8500,
      orders: 8,
      average_orders: 2,
      repeat_customers: 3,
      average_lifetime_days: 63,
      subscribers: 2,
      active_subscribers: 1,
      churned_subscribers: 1,
      churn_share: 0.5,
      mrr_minor: 5000,
      unconverted_payments: 1,
    })
    expect(body['excluded']).toEqual({
      customers_before_history: 1,
      payments_without_customer: 1,
      revenue_without_customer_minor: 7000,
    })
    expect(callOf('analytics.lifetime_value_summary')?.params).toEqual({
      site_id: SITE,
      from: '2026-01-01T00:00:00.000Z',
      to: '2026-07-01T00:00:00.000Z',
      as_of: '2026-07-23T15:15:00.000Z',
    })
  })

  it('reads no customers as nulls, not zeros', async () => {
    world.rows['analytics.lifetime_value_summary'] = [
      {
        ...SUMMARY,
        customers: '0',
        revenue_minor: '0',
        median_ltv_minor: null,
        orders: '0',
        lifetime_days_total: 0,
        subscribers: '0',
        active_subscribers: '0',
        churned_subscribers: '0',
        mrr_minor: '0',
      },
    ]
    const res = await get(sitePath(''), session)
    const totals = ((await res.json()) as { totals: Record<string, unknown> }).totals
    expect(totals['average_ltv_minor']).toBeNull()
    expect(totals['median_ltv_minor']).toBeNull()
    expect(totals['churn_share']).toBeNull()
    expect(totals['average_lifetime_days']).toBeNull()
  })

  it('serves "all time" (ten years) and refuses more by name, before the gateway', async () => {
    const tenYears = 'from=2016-07-03T00:00:00.000Z&to=2026-07-01T00:00:00.000Z&timezone=UTC'
    expect((await get(sitePath('', tenYears), session)).status).toBe(200)
    world.calls = []
    const res = await get(
      sitePath('', 'from=2010-01-01T00:00:00.000Z&to=2026-07-01T00:00:00.000Z&timezone=UTC'),
      session,
    )
    expect(res.status).toBe(400)
    const error = await errorOf(res)
    expect(error.code).toBe('RANGE_TOO_LARGE')
    expect(error.details?.['max_span_days']).toBe(3660)
    expect(operations().some((op) => op.startsWith('analytics.lifetime_value'))).toBe(false)
  })
})

describe('lifetime value by acquisition', () => {
  it('ranks by smoothed average so one whale does not lead, unattributed apart', async () => {
    const res = await get(sitePath('/acquisition', `${RANGE}&dimension=referrer_domain`), session)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      dimension: string
      touch: string
      site: Record<string, unknown>
      unattributed: Record<string, unknown> | null
      rows: Record<string, unknown>[]
      prior: { k: number }
      thresholds: Record<string, unknown>
      meta: { truncated: boolean }
    }
    expect(body.dimension).toBe('referrer_domain')
    expect(body.touch).toBe('first')
    expect(body.prior).toEqual({ k: 10 })
    expect(body.thresholds).toEqual({ confidence: { low_customers: 5, high_customers: 30 } })
    expect(body.site['customers']).toBe(40)
    expect(body.site['average_ltv_minor']).toBe(10000)
    expect(body.unattributed?.['customers']).toBe(4)
    // google.com: (230,000 + 10 × 10,000) / 45 ≈ 7,333; the whale:
    // (150,000 + 100,000) / 11 ≈ 22,727. The whale still leads, by far less
    // than its raw 150,000 says, and its confidence says why.
    expect(body.rows.map((row) => row['value'])).toEqual(['whale.example', 'google.com'])
    expect(body.rows[0]).toMatchObject({
      customers: 1,
      average_ltv_minor: 150000,
      smoothed_average_ltv_minor: 250000 / 11,
      confidence: 'low',
    })
    expect(body.rows[1]).toMatchObject({
      customers: 35,
      revenue_minor: 230000,
      average_ltv_minor: 230000 / 35,
      average_orders: 66 / 35,
      average_lifetime_days: 100,
      subscribers: 20,
      churn_share: 0.25,
      mrr_minor: 45000,
      confidence: 'high',
    })
    expect(body.meta.truncated).toBe(false)
    expect(callOf('analytics.lifetime_value_acquisition_referrer_domain')?.params).toMatchObject({
      limit: 100,
      as_of: '2026-07-23T15:15:00.000Z',
    })
  })

  it('folds first-touch tuples into the Sources card channels, by default', async () => {
    const res = await get(sitePath('/acquisition'), session)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      dimension: string
      rows: { value: string; customers: number; revenue_minor: number }[]
      unattributed: { customers: number } | null
    }
    expect(body.dimension).toBe('channel')
    expect(
      Object.fromEntries(body.rows.map((row) => [row.value, [row.customers, row.revenue_minor]])),
    ).toEqual({ paid: [4, 60000], organic_search: [5, 39000] })
    expect(body.unattributed?.customers).toBe(1)
    // The tuples read takes no limit: the fold needs them all.
    expect(
      callOf('analytics.lifetime_value_acquisition_touch_tuples')?.params['limit'],
    ).toBeUndefined()
  })

  it('cuts at limit and says so, and refuses an unknown dimension', async () => {
    const res = await get(
      sitePath('/acquisition', `${RANGE}&dimension=referrer_domain&limit=1`),
      session,
    )
    const body = (await res.json()) as { rows: unknown[]; meta: { truncated: boolean } }
    expect(body.rows).toHaveLength(1)
    expect(body.meta.truncated).toBe(true)

    for (const query of ['dimension=utm_content', 'limit=0', 'limit=501']) {
      const refused = await get(sitePath('/acquisition', `${RANGE}&${query}`), session)
      expect(refused.status, query).toBe(400)
      expect((await errorOf(refused)).code, query).toBe('VALIDATION_FAILED')
    }
  })
})

describe('lifetime value cohorts', () => {
  it('fills the table month by month, cumulative per customer', async () => {
    const res = await get(
      sitePath(
        '/cohorts',
        'from=2026-05-10T00:00:00.000Z&to=2026-06-20T00:00:00.000Z&timezone=UTC',
      ),
      session,
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      max_months: number
      timezone: string
      cohorts: { month: string; customers: number; months: Record<string, unknown>[] }[]
    }
    expect(body.max_months).toBe(24)
    // Snapped outward to whole months.
    expect(callOf('analytics.lifetime_value_cohorts')?.params).toMatchObject({
      from: '2026-05-01T00:00:00.000Z',
      to: '2026-07-01T00:00:00.000Z',
      timezone: 'UTC',
    })
    expect(
      body.cohorts.map((cohort) => [cohort.month, cohort.customers, cohort.months.length]),
    ).toEqual([
      // May to July (the month of as_of): months 0, 1, 2.
      ['2026-05', 4, 3],
      ['2026-06', 1, 2],
    ])
    expect(body.cohorts[0]?.months[2]).toEqual({
      offset: 2,
      revenue_minor: 2000,
      cumulative_revenue_minor: 12000,
      cumulative_revenue_per_customer_minor: 3000,
      paying_customers: 1,
    })
  })

  it('cuts months on the site calendar', async () => {
    await get(
      sitePath(
        '/cohorts',
        'from=2026-05-10T00:00:00.000Z&to=2026-06-20T00:00:00.000Z&timezone=America/New_York',
      ),
      session,
    )
    expect(callOf('analytics.lifetime_value_cohorts')?.params).toMatchObject({
      from: '2026-05-01T04:00:00.000Z',
      to: '2026-07-01T04:00:00.000Z',
      timezone: 'America/New_York',
    })
  })

  it('refuses more than 24 months by name', async () => {
    const res = await get(
      sitePath(
        '/cohorts',
        'from=2024-01-01T00:00:00.000Z&to=2026-02-01T00:00:00.000Z&timezone=UTC',
      ),
      session,
    )
    expect(res.status).toBe(400)
    expect((await errorOf(res)).code).toBe('RANGE_TOO_LARGE')
    expect(operations()).not.toContain('analytics.lifetime_value_cohorts')
  })
})

describe('owner-only, on both surfaces', () => {
  for (const sub of ['', '/acquisition', '/cohorts']) {
    for (const role of ['admin', 'viewer'] as const) {
      it(`refuses a ${role} on the session route ${sub || '/'}`, async () => {
        membershipRole.value = role
        const res = await get(sitePath(sub), session)
        expect(res.status).toBe(403)
        expect((await errorOf(res)).code).toBe('FORBIDDEN')
        expect(operations().some((op) => op.startsWith('analytics.lifetime_value'))).toBe(false)
      })

      it(`refuses a ${role} on /v1/read ${sub || '/'}`, async () => {
        membershipRole.value = role
        const res = await get(readPath(sub), tokenRead)
        expect(res.status).toBe(403)
        expect((await errorOf(res)).message).toBe('Revenue is available to a site owner only')
      })
    }

    it(`answers /v1/read/revenue/lifetime-value${sub} as the session route does`, async () => {
      const viaSite = await get(sitePath(sub), session)
      const viaRead = await get(readPath(sub), sessionRead)
      const viaToken = await get(readPath(sub), tokenRead)
      expect(viaSite.status).toBe(200)
      expect(viaRead.status).toBe(200)
      expect(viaToken.status).toBe(200)
      const text = await viaSite.text()
      expect(await viaRead.text()).toBe(text)
      expect(await viaToken.text()).toBe(text)
      // Counts and sums only: nothing that names a customer.
      expect(text).not.toMatch(/customer_hash|cus_|"customer_id"/)
    })
  }
})

describe('the MCP tools are the read routes', () => {
  async function mcp(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = await buildApp().fetch(
      new Request('http://api.test/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${OAUTH_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }),
      }),
    )
    expect(res.status).toBe(200)
    return ((await res.json()) as { result: Record<string, unknown> }).result
  }

  const TOOLS = ['lifetime_value', 'lifetime_value_by_acquisition', 'lifetime_value_cohorts']

  it('lists the three tools and hands them to the assistant', async () => {
    const result = await mcp({ method: 'tools/list' })
    const names = (result['tools'] as { name: string }[]).map((tool) => tool.name)
    const assistant = ASSISTANT_TOOLS.map((tool) => tool.name)
    for (const tool of TOOLS) {
      expect(names).toContain(tool)
      expect(assistant).toContain(tool)
    }
  })

  it('serves lifetime_value_by_acquisition through the read route', async () => {
    const result = await mcp({
      method: 'tools/call',
      params: {
        name: 'lifetime_value_by_acquisition',
        arguments: {
          site_id: SITE,
          from: '2026-01-01T00:00:00.000Z',
          to: '2026-07-01T00:00:00.000Z',
          dimension: 'referrer_domain',
          limit: '5',
        },
      },
    })
    expect(result['isError']).toBe(false)
    const text = (result['content'] as { text: string }[])[0]?.text ?? ''
    expect(text).toContain('"value":"whale.example"')
    expect(callOf('analytics.lifetime_value_acquisition_referrer_domain')?.params['limit']).toBe(5)
  })

  it('refuses a non-owner through the tool too', async () => {
    membershipRole.value = 'admin'
    const result = await mcp({
      method: 'tools/call',
      params: {
        name: 'lifetime_value',
        arguments: {
          site_id: SITE,
          from: '2026-01-01T00:00:00.000Z',
          to: '2026-07-01T00:00:00.000Z',
        },
      },
    })
    expect(result['isError']).toBe(true)
  })
})
