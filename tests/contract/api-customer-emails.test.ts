import {
  DEFAULT_TRACKER_SETTINGS,
  EMPTY_INGEST_EXCLUSIONS,
  loadServiceEnv,
} from '@openanalytics/domain'
import type { Auth } from '@openanalytics/auth'
import type { Database } from '@openanalytics/postgres'
import type * as PostgresModule from '@openanalytics/postgres'
import type { AnalyticsGateway } from '../../apps/api/src/gateway-client.ts'
import { createServiceMetadata } from '@openanalytics/observability'
import { createCapturedLogger, testEnv } from '@openanalytics/testkit'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Customer emails, through every door (`packages/domain/src/customer-email.ts`).
 *
 * Who is served an address is the point of this file. All three must hold:
 *
 * - the site has `customer_emails` on;
 * - the caller is an owner or an admin (`customer_emails:read`);
 * - the request is a dashboard session: never an OAuth grant, an API key, an
 *   MCP tool or the assistant, whatever role stands behind it.
 *
 * And when any of them does not, the address is not merely left off the
 * response: the store is never asked for it.
 */

const SITE = '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77'
const USER = 'ff33a1c0-1111-4222-8333-999900001111'
const COOKIE = 'oa_session=live-session-value'
const OAUTH_TOKEN = 'AAAAAAAABBBBBBBBCCCCCCCCDDDDDDDD'
const ANA = 'a'.repeat(64)
const BEN = 'b'.repeat(64)
const CUSTOMER = 'c'.repeat(64)
const ANA_EMAIL = 'ana@example.com'
const BEN_EMAIL = 'ben@example.com'
const BILLING_EMAIL = 'billing@example.com'

const world = {
  role: 'owner' as 'owner' | 'admin' | 'viewer',
  customerEmails: true,
  /** `identity_emails`, by kind then hash. */
  stored: {
    user: new Map<string, string>([
      [ANA, ANA_EMAIL],
      [BEN, BEN_EMAIL],
    ]),
    customer: new Map<string, string>([[CUSTOMER, BILLING_EMAIL]]),
  },
  searchMatches: [{ kind: 'user', identityHash: ANA }] as { kind: string; identityHash: string }[],
  settingsReadFails: false,
}

const calls = {
  finds: [] as { kind: string; hashes: string[] }[],
  searches: [] as { term: string; limit: number }[],
  deletes: [] as string[],
  writes: [] as Record<string, unknown>[],
  audits: [] as Record<string, unknown>[],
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
    getMembership: async () => ({ role: world.role, isBillingOwner: world.role === 'owner' }),
    getSiteBasics: async () => ({
      siteId: SITE,
      slug: 's',
      name: 'S',
      status: 'active',
      configVersion: 3,
      publishedImportRunId: null,
      importCutoverDate: null,
      reportingCurrency: 'USD',
    }),
    listEventPropertyAllowlists: async () => new Map(),
    getFinalizerState: async () => null,
    readCostSpent: async () => 0,
    chargeReadCost: async () => undefined,
    readRevenueCredential: async () => null,
    getRevenueAttributionState: async () => null,
    readSiteIngestSettings: async () => {
      if (world.settingsReadFails) throw new Error('connection refused')
      return {
        configVersion: 3,
        settings: { ...DEFAULT_TRACKER_SETTINGS, customerEmails: world.customerEmails },
        exclusions: EMPTY_INGEST_EXCLUSIONS,
      }
    },
    upsertSiteIngestSettings: async (_db: unknown, input: Record<string, unknown>) => {
      calls.writes.push(input)
      if (typeof input['customerEmails'] === 'boolean')
        world.customerEmails = input['customerEmails']
      return { configVersion: 4 }
    },
    findIdentityEmails: async (
      _db: unknown,
      input: { siteId: string; kind: 'user' | 'customer'; hashes: readonly string[] },
    ) => {
      calls.finds.push({ kind: input.kind, hashes: [...input.hashes] })
      const found = new Map<string, string>()
      for (const hash of input.hashes) {
        const email = world.stored[input.kind].get(hash)
        if (email !== undefined) found.set(hash, email)
      }
      return found
    },
    searchIdentityEmails: async (
      _db: unknown,
      input: { term: string; limit: number; kind?: string },
    ) => {
      calls.searches.push({ term: input.term, limit: input.limit })
      return world.searchMatches.filter(
        (match) => input.kind === undefined || match.kind === input.kind,
      )
    },
    countSiteIdentityEmails: async () => world.stored.user.size + world.stored.customer.size,
    deleteSiteIdentityEmails: async (_db: unknown, siteId: string) => {
      calls.deletes.push(siteId)
      return { stored: 3, waiting: 1 }
    },
    writeAudit: async (_db: unknown, entry: Record<string, unknown>) => {
      calls.audits.push(entry)
    },
  }
})

const { createApp } = await import('../../apps/api/src/app.ts')
const { AnalyticsService } = await import('../../apps/api/src/analytics/service.ts')

const sessionAuth = {
  api: {
    getSession: async ({ headers }: { headers: Headers }) =>
      headers.get('cookie')?.includes(COOKIE) === true
        ? {
            user: {
              id: USER,
              email: 'owner@example.test',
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
let overrides: Record<string, Record<string, unknown>[]> = {}

const visitorRow = (visitor: string, userId: string, userHashes = userId === '' ? '0' : '1') => ({
  visitor,
  user_id: userId,
  user_hashes: userHashes,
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
})

const transactionRow = (objectId: string) => ({
  object_id: objectId,
  provider: 'polar',
  object_kind: 'charge',
  occurred_at: '2026-07-23 10:00:00.000',
  status: 'succeeded',
  livemode: '1',
  currency: 'usd',
  gross_minor: '10000',
  fee_minor: '500',
  net_minor: '9500',
  reporting_currency: 'usd',
  reporting_gross_minor: '10000',
  reporting_net_minor: '9500',
  conversion_source: 'none',
  conversion_rate: 1,
  conversion_rate_date: '2026-07-23',
  parent_object_id: '',
  order_id: objectId,
  product_name: 'Pro plan',
  matched_via: 'client_reference',
  confidence: 'linked',
  identity_scope: 'identified',
  purchase_kind: 'new',
  visitor: 'v_cookie123',
})

function rowsFor(operation: string): Record<string, unknown>[] {
  switch (operation) {
    case 'analytics.freshness':
      return [{ watermark: '2026-07-23 14:35:00.000', buckets: '5' }]
    case 'analytics.visitor_search':
    case 'analytics.visitor_search_filtered':
      return [visitorRow('v_cookie123', ANA), visitorRow('abc123daily', '')]
    case 'analytics.visitor_accounts':
      return overrides['analytics.visitor_search'] ?? rowsFor('analytics.visitor_search')
    case 'analytics.recent_visitors':
      return [visitorRow('v_cookie123', ANA), visitorRow('abc123daily', '')]
    case 'analytics.visitor_identity':
      return [
        {
          visitor: 'v_cookie123',
          user_id: ANA,
          last_identified: '2026-07-23 14:00:00.000',
          user_hashes: '1',
        },
      ]
    case 'analytics.visitor_profile':
      return [
        {
          rows: '4',
          first_seen: '2026-07-01 10:00:00.000',
          last_seen: '2026-07-23 14:02:00.000',
          pageviews: '3',
          sessions: '2',
          events: '1',
          conversions: '1',
          identifies: '1',
          country: 'NL',
          device_type: 'desktop',
          browser: 'firefox',
          os: 'linux',
          ft_at: '2026-07-01 10:00:00.000',
          ft_referrer_domain: 'google.com',
          ft_utm_source: '',
          ft_utm_medium: '',
          ft_utm_campaign: '',
          ft_page_path: '/',
        },
      ]
    case 'analytics.revenue_transactions':
      return [transactionRow('ord_1'), transactionRow('ord_2'), transactionRow('ord_3')]
    case 'analytics.revenue_transaction_identities':
      return [
        // The provider knows the site's id for this buyer: the identify() address.
        { provider: 'polar', object_id: 'ord_1', external_user_hash: ANA, customer_hash: CUSTOMER },
        // And this one only by its own customer id: the provider's address.
        { provider: 'polar', object_id: 'ord_2', external_user_hash: '', customer_hash: CUSTOMER },
        // Nobody the site holds an address for.
        {
          provider: 'polar',
          object_id: 'ord_3',
          external_user_hash: '',
          customer_hash: 'd'.repeat(64),
        },
      ]
    default:
      return []
  }
}

function buildApp() {
  gatewayCalls = []
  gatewayParams = {}
  const gateway: AnalyticsGateway = {
    query: <TRow = Record<string, unknown>>(operation: string, params?: unknown) => {
      gatewayCalls.push(operation)
      gatewayParams[operation] = (params ?? {}) as Record<string, unknown>
      const rows = overrides[operation] ?? rowsFor(operation)
      return Promise.resolve({
        operation,
        rows: rows as unknown as readonly TRow[],
        meta: { row_count: rows.length, truncated: false, elapsed_ms: 1, cached: false },
      })
    },
  }
  const captured = createCapturedLogger()
  const app = createApp({
    service: createServiceMetadata({ name: 'api', version: '0.0.0-test', environment: 'test' }),
    logger: captured.logger,
    env: loadServiceEnv('api', testEnv()),
    auth: sessionAuth,
    db: {} as Database,
    analytics: new AnalyticsService(gateway, { now: () => new Date('2026-07-23T15:00:00.000Z') }),
    readKey: {
      rateLimiter: { check: () => ({ allowed: true, retryAfterSeconds: 0 }) },
      cost: { maxRangeDays: 400, dailyBudgetMs: 600_000 },
    },
  })
  return { app, logs: captured }
}

const asSession = { cookie: COOKIE, origin: 'http://localhost:3000' }
const asToken = { authorization: `Bearer ${OAUTH_TOKEN}`, 'x-oa-site': SITE }
const dashboard = (path: string) => `http://api.test/v1/sites/${SITE}/${path}`
const read = (path: string) => `http://api.test/v1/read/${path}`
const RANGE = 'from=2026-07-23T00:00:00.000Z&to=2026-07-24T00:00:00.000Z&timezone=UTC'

type App = ReturnType<typeof buildApp>['app']

const post = (app: App, url: string, headers: Record<string, string>, body: unknown) =>
  app.fetch(
    new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  )
const get = (app: App, url: string, headers: Record<string, string>) =>
  app.fetch(new Request(url, { headers }))

const ADDRESS = /[a-z0-9.]+@example\.com/

beforeEach(() => {
  world.role = 'owner'
  world.customerEmails = true
  world.searchMatches = [{ kind: 'user', identityHash: ANA }]
  world.settingsReadFails = false
  overrides = {}
  for (const list of Object.values(calls)) list.length = 0
})

describe('who is served an address', () => {
  const searchItems = async (res: Response) =>
    ((await res.json()) as { items: Record<string, unknown>[] }).items

  it('an owner of a site with the setting on sees it, on the identified row only', async () => {
    const { app } = buildApp()
    const res = await post(app, dashboard('analytics/visitors/search'), asSession, {})
    expect(res.status).toBe(200)
    const items = await searchItems(res)
    expect(items[0]).toMatchObject({ visitor: 'v_cookie123', identified: true, email: ANA_EMAIL })
    expect(items[1]).not.toHaveProperty('email')
    // The hash it was joined on stays a join key.
    expect(JSON.stringify(items)).not.toContain(ANA)
  })

  it('an admin sees it too', async () => {
    world.role = 'admin'
    const { app } = buildApp()
    const items = await searchItems(
      await post(app, dashboard('analytics/visitors/search'), asSession, {}),
    )
    expect(items[0]).toMatchObject({ email: ANA_EMAIL })
  })

  it('a viewer does not, and the store is never asked', async () => {
    world.role = 'viewer'
    const { app } = buildApp()
    const res = await post(app, dashboard('analytics/visitors/search'), asSession, {})
    expect(res.status).toBe(200)
    expect(await res.text()).not.toMatch(ADDRESS)
    expect(calls.finds).toEqual([])
  })

  it('nobody does while the setting is off, and the store is never asked', async () => {
    world.customerEmails = false
    const { app } = buildApp()
    for (const path of [
      'analytics/recent-visitors?timezone=UTC',
      'analytics/visitor-profile?hash=v_cookie123',
      `revenue/transactions?${RANGE}`,
    ]) {
      const res = await get(app, dashboard(path), asSession)
      expect(res.status, path).toBe(200)
      expect(await res.text(), path).not.toMatch(ADDRESS)
    }
    const res = await post(app, dashboard('analytics/visitors/search'), asSession, {})
    expect(await res.text()).not.toMatch(ADDRESS)
    expect(calls.finds).toEqual([])
    expect(gatewayCalls).not.toContain('analytics.revenue_transaction_identities')
  })

  it('an owner’s OAuth grant does not, on any read it can reach', async () => {
    const { app } = buildApp()
    const responses = [
      await post(app, read('analytics/visitors/search'), asToken, {}),
      await get(app, read('analytics/visitor-profile?hash=v_cookie123'), asToken),
      await get(app, read('analytics/recent-visitors?timezone=UTC'), asToken),
    ]
    for (const res of responses) {
      expect(res.status, res.url).toBe(200)
      expect(await res.text()).not.toMatch(ADDRESS)
    }
    // The transaction list, the one read that names a buyer, is not on
    // `/v1/read` at all.
    expect((await get(app, read(`revenue/transactions?${RANGE}`), asToken)).status).toBe(404)
    expect(calls.finds).toEqual([])
    expect(gatewayCalls).not.toContain('analytics.revenue_transaction_identities')
  })

  it('an owner’s OAuth grant does not on the dashboard’s own routes either', async () => {
    // The business subtree answers a grant as well as a session
    // (`principalAuth`). Wherever a grant gets in, it gets no address.
    const { app } = buildApp()
    const bearer = { authorization: `Bearer ${OAUTH_TOKEN}` }
    const responses = [
      await post(app, dashboard('analytics/visitors/search'), bearer, {}),
      await post(app, dashboard('analytics/visitors/search'), bearer, { email: 'ana@example.com' }),
      await get(app, dashboard('analytics/visitor-profile?hash=v_cookie123'), bearer),
      await get(app, dashboard('analytics/recent-visitors?timezone=UTC'), bearer),
      await get(app, dashboard(`revenue/transactions?${RANGE}`), bearer),
      await get(app, dashboard('customer-emails'), bearer),
    ]
    for (const res of responses) expect(await res.text()).not.toMatch(ADDRESS)
    expect(calls.finds).toEqual([])
    expect(calls.searches).toEqual([])
    expect(gatewayCalls).not.toContain('analytics.revenue_transaction_identities')
  })

  it('an MCP tool does not', async () => {
    const { app } = buildApp()
    for (const [name, args] of [
      ['visitor_search', { site_id: SITE, body: {} }],
      ['recent_visitors', { site_id: SITE }],
      ['visitor', { site_id: SITE, hash: 'v_cookie123' }],
    ] as const) {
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
      expect(res.status, name).toBe(200)
      expect(await res.text(), name).not.toMatch(ADDRESS)
    }
    expect(calls.finds).toEqual([])
  })

  it('serves the read without addresses when the setting cannot be read', async () => {
    world.settingsReadFails = true
    const { app, logs } = buildApp()
    const res = await post(app, dashboard('analytics/visitors/search'), asSession, {})
    expect(res.status).toBe(200)
    expect(await res.text()).not.toMatch(ADDRESS)
    expect(calls.finds).toEqual([])
    expect(logs.find('customer_emails_unavailable')).toHaveLength(1)
  })
})

describe('where it is shown', () => {
  it('shows the same address on imported and live rows for one user', async () => {
    const imported = { ...visitorRow('v_inferred', ANA), imported: 1 }
    overrides['analytics.visitor_search'] = [imported, visitorRow('v_live123', ANA)]
    overrides['analytics.recent_visitors'] = [imported, visitorRow('v_live123', ANA)]
    overrides['analytics.visitor_identity'] = [imported]
    const { app } = buildApp()
    for (const res of [
      await get(app, dashboard('analytics/recent-visitors?timezone=UTC'), asSession),
      await post(app, dashboard('analytics/visitors/search'), asSession, {}),
    ]) {
      expect(res.status).toBe(200)
      const body = (await res.json()) as { items: Record<string, unknown>[] }
      expect.soft(body.items[0]).toHaveProperty('email', ANA_EMAIL)
      expect(body.items[1]).toHaveProperty('email', ANA_EMAIL)
    }
    const res = await get(app, dashboard('analytics/visitor-profile?hash=v_inferred'), asSession)
    expect(res.status).toBe(200)
    expect
      .soft(((await res.json()) as { identity: unknown }).identity)
      .toHaveProperty('email', ANA_EMAIL)
  })
  it('on the recent-visitor rows the paying-visitors list is built from', async () => {
    const { app } = buildApp()
    const res = await get(app, dashboard('analytics/recent-visitors?timezone=UTC'), asSession)
    const body = (await res.json()) as { items: Record<string, unknown>[] }
    expect(body.items[0]).toMatchObject({ visitor: 'v_cookie123', email: ANA_EMAIL })
    expect(body.items[1]).not.toHaveProperty('email')
    expect(JSON.stringify(body)).not.toContain(ANA)
  })

  it('shows the live account address when its cookie also brings in anonymous history', async () => {
    overrides['analytics.visitor_profile'] = rowsFor('analytics.visitor_profile').map((row) => ({
      ...row,
      imported: 1,
    }))
    const { app } = buildApp()
    const res = await get(app, dashboard('analytics/visitor-profile?hash=v_cookie123'), asSession)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { identity: Record<string, unknown> }
    expect(body.identity).toHaveProperty('email', ANA_EMAIL)
  })

  it('on the profile, for the user the profile follows', async () => {
    const { app } = buildApp()
    const res = await get(app, dashboard('analytics/visitor-profile?hash=v_cookie123'), asSession)
    const body = (await res.json()) as { identity: Record<string, unknown> }
    expect(body.identity).toMatchObject({ identified: true, ambiguous: false, email: ANA_EMAIL })
  })

  it('not on the profile of an id two users signed in on', async () => {
    overrides['analytics.visitor_identity'] = [
      {
        visitor: 'v_cookie123',
        user_id: ANA,
        last_identified: '2026-07-23 14:00:00.000',
        user_hashes: '2',
      },
      {
        visitor: 'v_cookie123',
        user_id: BEN,
        last_identified: '2026-07-22 14:00:00.000',
        user_hashes: '2',
      },
    ]
    const { app } = buildApp()
    const res = await get(app, dashboard('analytics/visitor-profile?hash=v_cookie123'), asSession)
    const body = (await res.json()) as { identity: Record<string, unknown> }
    expect(body.identity['ambiguous']).toBe(true)
    expect(body.identity).not.toHaveProperty('email')
  })

  it('withholds an address if the account read no longer confirms the browser', async () => {
    overrides['analytics.visitor_accounts'] = []
    const { app } = buildApp()
    const res = await post(app, dashboard('analytics/visitors/search'), asSession, {})
    const body = (await res.json()) as { items: Record<string, unknown>[] }
    expect(body.items[0]).not.toHaveProperty('email')
    expect(body.items[0]).toMatchObject({ is_account: false })
    expect(gatewayParams['analytics.visitor_lifetime_revenue']!['keys']).not.toContain(ANA)
  })

  it('not on a search row of an id two users signed in on', async () => {
    overrides['analytics.visitor_search'] = [visitorRow('v_shared', BEN, '2')]
    const { app } = buildApp()
    const res = await post(app, dashboard('analytics/visitors/search'), asSession, {})
    const body = (await res.json()) as { items: Record<string, unknown>[] }
    expect(body.items[0]).not.toHaveProperty('email')
  })

  it('not on a recent-visitor row of an id two users signed in on', async () => {
    // A shared browser: Ana signed in, then Ben. The row folds the latest
    // hash on, and labelling the whole row's history with Ben's address would
    // put his name on what Ana did.
    overrides['analytics.recent_visitors'] = [
      visitorRow('v_shared', BEN, '2'),
      visitorRow('v_cookie123', ANA),
    ]
    const { app } = buildApp()
    const res = await get(app, dashboard('analytics/recent-visitors?timezone=UTC'), asSession)
    const body = (await res.json()) as { items: Record<string, unknown>[] }
    expect(body.items[0]).toMatchObject({ visitor: 'v_shared' })
    expect(body.items[0]).not.toHaveProperty('email')
    expect(body.items[1]).toMatchObject({ visitor: 'v_cookie123', email: ANA_EMAIL })
    expect(JSON.stringify(body)).not.toContain(BEN_EMAIL)
    // And the store is not asked for an address nobody will be shown.
    expect(calls.finds).toEqual([{ kind: 'user', hashes: [ANA] }])
  })

  it('not on a recent-visitor row whose count of users the gateway did not send', async () => {
    // An older gateway beside a newer api, mid-upgrade: "could not tell" is
    // "do not show".
    const { user_hashes: _dropped, ...row } = visitorRow('v_cookie123', ANA)
    overrides['analytics.recent_visitors'] = [row]
    const { app } = buildApp()
    const res = await get(app, dashboard('analytics/recent-visitors?timezone=UTC'), asSession)
    const body = (await res.json()) as { items: Record<string, unknown>[] }
    expect(body.items[0]).not.toHaveProperty('email')
  })

  it('on a transaction: the identify() address, else the provider’s, else none', async () => {
    const { app } = buildApp()
    const res = await get(app, dashboard(`revenue/transactions?${RANGE}`), asSession)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { items: Record<string, unknown>[] }
    expect(body.items.map((item) => [item['object_id'], item['email']])).toEqual([
      ['ord_1', ANA_EMAIL],
      ['ord_2', BILLING_EMAIL],
      ['ord_3', undefined],
    ])
    // Bounded by the page's own range, so the store reads the months the
    // page is in and not every month the site has.
    expect(gatewayParams['analytics.revenue_transaction_identities']).toEqual({
      site_id: SITE,
      object_ids: ['ord_1', 'ord_2', 'ord_3'],
      from: '2026-07-23T00:00:00.000Z',
      to: '2026-07-24T00:00:00.000Z',
    })
    // Neither hash is ever a field.
    expect(JSON.stringify(body)).not.toContain(ANA)
    expect(JSON.stringify(body)).not.toContain(CUSTOMER)
  })

  it('never on a transaction for an admin, who cannot read revenue at all', async () => {
    world.role = 'admin'
    const { app } = buildApp()
    const res = await get(app, dashboard(`revenue/transactions?${RANGE}`), asSession)
    expect(res.status).toBe(403)
  })

  it('marks every response that carries one private and unstorable', async () => {
    const { app } = buildApp()
    const res = await post(app, dashboard('analytics/visitors/search'), asSession, {})
    expect(res.headers.get('cache-control')).toContain('no-store')
  })
})

describe('search by email', () => {
  it('finds the people whose address matches and returns their visitors', async () => {
    world.searchMatches = [
      { kind: 'user', identityHash: ANA },
      { kind: 'customer', identityHash: CUSTOMER },
      { kind: 'user', identityHash: BEN },
    ]
    overrides['analytics.visitor_search'] = [visitorRow('v_ana', ANA), visitorRow('v_ben', BEN)]
    const { app, logs } = buildApp()
    const res = await post(app, dashboard('analytics/visitors/search'), asSession, {
      email: '  @Example.COM ',
    })
    expect(res.status).toBe(200)
    // Normalized, and searched in Postgres: the address never reaches the gateway.
    expect(calls.searches).toEqual([{ term: '@example.com', limit: 50 }])
    expect(gatewayParams['analytics.visitor_search']!['user_ids']).toEqual([ANA, BEN])
    expect(gatewayParams['analytics.visitor_search']!['live_identity_only']).toBe(true)
    expect(gatewayParams['analytics.visitor_search']).not.toHaveProperty('email_search')
    const body = (await res.json()) as { items: Record<string, unknown>[] }
    expect(body.items.map((item) => [item['visitor'], item['email']])).toEqual([
      ['v_ana', ANA_EMAIL],
      ['v_ben', BEN_EMAIL],
    ])
    // Each row can be opened as the person it was found for.
    expect(body.items[0]!['identity_context']).toMatch(/^[0-9a-f]{64}$/)
    expect(body.items[0]!['identity_context']).not.toBe(body.items[1]!['identity_context'])
    // The term is in no log line and no gateway request.
    expect(JSON.stringify({ logs: logs.lines, gatewayParams }).toLowerCase()).not.toContain(
      '@example.com',
    )
  })

  it('answers an empty page, without a gateway read, when nobody matches', async () => {
    world.searchMatches = []
    const { app } = buildApp()
    const res = await post(app, dashboard('analytics/visitors/search'), asSession, {
      email: 'nobody@example.com',
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ items: [], next_cursor: null })
    expect(gatewayCalls).not.toContain('analytics.visitor_search')
  })

  it.each([
    ['a viewer', () => (world.role = 'viewer')],
    ['a site with the setting off', () => (world.customerEmails = false)],
  ])('refuses %s, without searching and without quoting the term', async (_, arrange) => {
    arrange()
    const { app } = buildApp()
    const res = await post(app, dashboard('analytics/visitors/search'), asSession, {
      email: 'ana@example.com',
    })
    expect(res.status).toBe(403)
    expect(await res.text()).not.toContain('ana@example.com')
    expect(calls.searches).toEqual([])
    expect(gatewayCalls).not.toContain('analytics.visitor_search')
  })

  it('does not exist on /v1/read, for a grant or an MCP tool', async () => {
    const { app } = buildApp()
    const res = await post(app, read('analytics/visitors/search'), asToken, {
      email: 'ana@example.com',
    })
    expect(res.status).toBe(400)
    expect(await res.text()).not.toContain('ana@example.com')
    expect(calls.searches).toEqual([])
  })

  it('refuses a term too short to search with, and an email beside another id', async () => {
    const { app } = buildApp()
    const short = await post(app, dashboard('analytics/visitors/search'), asSession, {
      email: 'a@',
    })
    expect(short.status).toBe(400)
    const both = await post(app, dashboard('analytics/visitors/search'), asSession, {
      email: 'ana@example.com',
      user_id: 'u_1',
    })
    expect(both.status).toBe(400)
    expect(await both.text()).not.toContain('ana@example.com')
    expect(calls.searches).toEqual([])
  })
})

describe('the setting and the delete action', () => {
  const SETTINGS = dashboard('ingest-settings')
  const EMAILS = dashboard('customer-emails')
  const patch = (app: App, body: unknown) =>
    app.fetch(
      new Request(SETTINGS, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', ...asSession },
        body: JSON.stringify(body),
      }),
    )
  const del = (app: App) => app.fetch(new Request(EMAILS, { method: 'DELETE', headers: asSession }))

  it('reads as off for a site that never chose', async () => {
    world.customerEmails = false
    const { app } = buildApp()
    const res = await get(app, SETTINGS, asSession)
    expect(((await res.json()) as Record<string, unknown>)['customer_emails']).toBe(false)
  })

  it.each(['owner', 'admin'] as const)('lets an %s turn it on and off', async (role) => {
    world.role = role
    world.customerEmails = false
    const { app } = buildApp()
    const on = await patch(app, { customer_emails: true })
    expect(on.status).toBe(200)
    expect(((await on.json()) as Record<string, unknown>)['customer_emails']).toBe(true)
    expect(calls.writes).toEqual([{ siteId: SITE, customerEmails: true }])
    const off = await patch(app, { customer_emails: false })
    expect(((await off.json()) as Record<string, unknown>)['customer_emails']).toBe(false)
  })

  it('records who turned it on or off, in the audit trail', async () => {
    world.customerEmails = false
    const { app } = buildApp()
    await patch(app, { customer_emails: true })
    await patch(app, { timezone: 'UTC' })
    expect(calls.audits).toHaveLength(1)
    expect(calls.audits[0]).toMatchObject({
      action: 'site.customer_emails_enabled',
      actorUserId: USER,
      siteId: SITE,
    })
  })

  it('refuses a viewer the setting, the count and the delete', async () => {
    world.role = 'viewer'
    const { app } = buildApp()
    expect((await patch(app, { customer_emails: true })).status).toBe(403)
    expect((await get(app, EMAILS, asSession)).status).toBe(403)
    expect((await del(app)).status).toBe(403)
    expect(calls.writes).toEqual([])
    expect(calls.deletes).toEqual([])
  })

  it('refuses a value that is not a boolean', async () => {
    const { app } = buildApp()
    expect((await patch(app, { customer_emails: 'yes' })).status).toBe(400)
  })

  it('reports whether it is on and how many addresses are stored, and no address', async () => {
    const { app } = buildApp()
    const res = await get(app, EMAILS, asSession)
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(JSON.parse(text)).toEqual({ enabled: true, stored: 3 })
    expect(text).not.toMatch(ADDRESS)
  })

  it('still reports what is stored after the setting goes off', async () => {
    world.customerEmails = false
    const { app } = buildApp()
    expect(await (await get(app, EMAILS, asSession)).json()).toEqual({ enabled: false, stored: 3 })
  })

  it('deletes the site’s addresses, says how many, and writes an audit row with a count only', async () => {
    const { app } = buildApp()
    const res = await del(app)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ deleted: 3 })
    expect(calls.deletes).toEqual([SITE])
    expect(calls.audits).toHaveLength(1)
    expect(calls.audits[0]).toMatchObject({
      action: 'site.customer_emails_deleted',
      actorUserId: USER,
      siteId: SITE,
      metadata: { deleted: 3, waiting_deleted: 1 },
    })
    expect(JSON.stringify(calls.audits)).not.toMatch(ADDRESS)
  })

  it('is out of reach of an OAuth grant', async () => {
    const { app } = buildApp()
    const res = await app.fetch(
      new Request(EMAILS, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${OAUTH_TOKEN}` },
      }),
    )
    expect([401, 403, 404]).toContain(res.status)
    expect(calls.deletes).toEqual([])
  })
})
