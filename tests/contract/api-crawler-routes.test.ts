import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import {
  SERVER_INGEST_LIMITS,
  crawlerHitBatchSchema,
  serverEventBatchSchema,
} from '@openanalytics/contracts'
import {
  CRAWLER_PURPOSES,
  CRAWLER_VERDICTS,
  INGEST_SCOPE,
  PROXY_INGEST_SCOPE,
  SERVER_INGEST_SCOPES,
  loadServiceEnv,
} from '@openanalytics/domain'
import type { Auth } from '@openanalytics/auth'
import type { Database } from '@openanalytics/postgres'
import type * as PostgresModule from '@openanalytics/postgres'
import { createServiceMetadata } from '@openanalytics/observability'
import { createCapturedLogger, testEnv } from '@openanalytics/testkit'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AnalyticsGateway } from '../../apps/api/src/gateway-client.ts'

/**
 * The Crawlers report over HTTP, on both doors (`/v1/sites/{id}/analytics` and
 * `/v1/read`), the `server_ingest` key at the mint endpoint, and the OpenAPI
 * document that describes all of it.
 *
 * The gateway is a double that answers each crawler operation with fixed rows,
 * so what is under test is everything between the URL and the gateway call:
 * the authorization chain, the parameter parsing, which operations are asked
 * and with what, and the shape that comes back. The SQL those operations run
 * is proven against a real ClickHouse in `tests/migration/crawler-hits.test.ts`.
 */

const membership = { value: null as { role: string; isBillingOwner: boolean } | null }
const siteBasics = {
  value: null as {
    siteId: string
    slug: string
    name: string
    status: string
    configVersion: number
    publishedImportRunId: string | null
    importCutoverDate: string | null
    historyTimezone?: string
    crawlerHistory?: boolean
    reportingCurrency: string
  } | null,
}
const resolvedKey = {
  value: null as { id: string; siteId: string; type: string; scopes: string[] } | null,
}
const createdKeys: Record<string, unknown>[] = []

vi.mock('@openanalytics/postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof PostgresModule>()
  return {
    ...actual,
    getMembership: async () => membership.value,
    getSiteBasics: async () => siteBasics.value,
    getFinalizerState: async () => null,
    resolveReadApiKey: async () => resolvedKey.value,
    touchApiKeyUsage: async () => ({ touched: true }),
    readCostSpent: async () => 0,
    chargeReadCost: async () => undefined,
    createApiKey: async (_db: unknown, input: Record<string, unknown>) => {
      createdKeys.push(input)
      const type = String(input['type'])
      const scheme =
        type === 'server_ingest' ? 'oa_ik_' : type === 'private_read' ? 'oa_sk_' : 'oa_pk_'
      return {
        id: 'key-new',
        type,
        keyPrefix: `${scheme}abc123`,
        rawToken: `${scheme}abc123secret`,
      }
    },
  }
})

const { createApp } = await import('../../apps/api/src/app.ts')
const { AnalyticsService } = await import('../../apps/api/src/analytics/service.ts')

const SITE = '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77'
const READ_KEY = 'oa_sk_ZmFrZS10ZXN0LWtleQ'
const RANGE = 'from=2026-12-10T00:00:00.000Z&to=2026-12-11T00:00:00.000Z&timezone=UTC'

let gatewayCalls: string[] = []
let gatewayParams: Record<string, Record<string, unknown>> = {}
let gatewayOptions: Record<string, Record<string, unknown>> = {}

const SUMMARY_ROWS = [
  {
    crawler: 'gptbot',
    company: 'openai',
    purpose: 'train',
    verdict: 'verified',
    status_class: 2,
    hits: '30',
  },
  {
    crawler: 'gptbot',
    company: 'openai',
    purpose: 'train',
    verdict: 'verified',
    status_class: 4,
    hits: '2',
  },
  {
    crawler: 'gptbot',
    company: 'openai',
    purpose: 'train',
    verdict: 'unverified',
    status_class: 4,
    hits: '9',
  },
  {
    crawler: 'chatgpt-user',
    company: 'openai',
    purpose: 'answer',
    verdict: 'verified',
    status_class: 2,
    hits: '7',
  },
  {
    crawler: 'meta-externalagent',
    company: 'meta',
    purpose: 'train',
    verdict: 'unknown',
    status_class: 2,
    hits: '4',
  },
]

function sessionAuth(hasSession: boolean): Auth {
  return {
    api: {
      getSession: async () =>
        hasSession
          ? {
              user: {
                id: 'user-1',
                email: 'a@b.test',
                emailVerified: true,
                createdAt: new Date('2026-01-01T00:00:00.000Z'),
              },
              session: { createdAt: new Date('2026-12-10T00:00:00.000Z') },
            }
          : null,
    },
    handler: async () => new Response(null),
  } as unknown as Auth
}

function buildApp(hasSession = true) {
  gatewayCalls = []
  gatewayParams = {}
  gatewayOptions = {}
  const gateway: AnalyticsGateway = {
    query: <TRow = Record<string, unknown>>(
      operation: string,
      params?: unknown,
      options?: unknown,
    ) => {
      gatewayCalls.push(operation)
      gatewayParams[operation] = (params ?? {}) as Record<string, unknown>
      gatewayOptions[operation] = (options ?? {}) as Record<string, unknown>
      let rows: unknown[] = []
      if (operation === 'analytics.crawler_summary') rows = SUMMARY_ROWS
      else if (operation.startsWith('analytics.crawler_timeseries_')) {
        rows = [{ bucket: '2026-12-10 10:00:00.000', crawler: 'gptbot', hits: '32' }]
      } else if (operation === 'analytics.crawler_pages') {
        rows = [{ path: '/pricing', hits: '20', crawlers: '2', error_hits: '1' }]
      } else if (operation === 'analytics.crawler_page_companies') {
        rows = [{ path: '/pricing', company: 'openai', hits: '20' }]
      } else if (operation === 'analytics.ai_referral_landings') {
        rows = [
          {
            page_path: '/pricing',
            referrer_domain: 'chatgpt.com',
            utm_source: '',
            utm_medium: '',
            views: '5',
            visitors: '4',
          },
          {
            page_path: '/pricing',
            referrer_domain: 'google.com',
            utm_source: '',
            utm_medium: '',
            views: '50',
            visitors: '40',
          },
        ]
      } else if (operation === 'analytics.freshness') {
        rows = [{ watermark: '2026-12-10 14:35:00.000', buckets: '5' }]
      }
      return Promise.resolve({
        operation,
        rows: rows as unknown as readonly TRow[],
        meta: { row_count: rows.length, truncated: false, elapsed_ms: 1, cached: false },
      })
    },
  }
  const { logger } = createCapturedLogger()
  return createApp({
    service: createServiceMetadata({ name: 'api', version: '0.0.0-test', environment: 'test' }),
    logger,
    env: loadServiceEnv('api', { ...testEnv(), COLLECTOR_BASE_URL: 'https://c.test' }),
    auth: sessionAuth(hasSession),
    db: {} as Database,
    analytics: new AnalyticsService(gateway),
  })
}

const activeSite = () => ({
  siteId: SITE,
  slug: 's',
  name: 'S',
  status: 'active',
  configVersion: 7,
  publishedImportRunId: null,
  importCutoverDate: null,
  reportingCurrency: 'USD',
})

const sitePath = (suffix: string) => `http://api.test/v1/sites/${SITE}/analytics/${suffix}`

beforeEach(() => {
  membership.value = { role: 'viewer', isBillingOwner: false }
  siteBasics.value = activeSite()
  resolvedKey.value = null
  createdKeys.length = 0
})

describe('GET /v1/sites/{site_id}/analytics/crawlers', () => {
  it('runs the membership and billing chain before the gateway', async () => {
    const noSession = buildApp(false)
    expect((await noSession.fetch(new Request(sitePath(`crawlers?${RANGE}`)))).status).toBe(401)
    expect(gatewayCalls).toHaveLength(0)

    const app = buildApp()
    membership.value = null
    expect((await app.fetch(new Request(sitePath(`crawlers?${RANGE}`)))).status).toBe(404)
    membership.value = { role: 'viewer', isBillingOwner: false }
    siteBasics.value = { ...activeSite(), status: 'suspended' }
    expect((await app.fetch(new Request(sitePath(`crawlers?${RANGE}`)))).status).toBe(403)
    expect(gatewayCalls).toHaveLength(0)
  })

  it('serves totals, crawlers and series to a viewer, spoofed hits apart', async () => {
    const app = buildApp()
    const res = await app.fetch(new Request(sitePath(`crawlers?${RANGE}`)))
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      meta: { verdicts: string[]; resolution: string; directory_version: number }
      totals: {
        hits: number
        by_purpose: Record<string, number>
        by_verdict: Record<string, number>
        spoofed_hits: number
      }
      crawlers: Record<string, unknown>[]
      series: Record<string, unknown>[]
      control_tokens: { token: string }[]
    }

    expect(body.meta.verdicts).toEqual(['verified'])
    expect(body.meta.resolution).toBe('hour')
    // Only 30 + 2 + 7 verified. Both excluded verdicts remain visible.
    expect(body.totals).toEqual({
      hits: 39,
      by_purpose: { answer: 7, index: 0, train: 32, other: 0 },
      by_verdict: { verified: 39, unverified: 9, unknown: 4 },
      spoofed_hits: 9,
    })
    expect(body.crawlers[0]).toEqual({
      crawler: 'gptbot',
      token: 'GPTBot',
      company: 'openai',
      company_name: 'OpenAI',
      company_domain: 'chatgpt.com',
      product: 'OpenAI model training',
      purpose: 'train',
      hits: 32,
      verified_hits: 32,
      unknown_hits: 0,
      spoofed_hits: 9,
      error_hits: 2,
      verifiable: true,
      docs_url: 'https://developers.openai.com/api/docs/bots',
      note: null,
    })
    // Meta publishes no ranges, and the row says so rather than looking unverified.
    expect(body.crawlers.find((row) => row['crawler'] === 'meta-externalagent')).toMatchObject({
      verifiable: false,
      unknown_hits: 4,
    })
    expect(body.series).toEqual([
      { bucket_start: '2026-12-10T10:00:00.000Z', crawler: 'gptbot', hits: 32 },
    ])
    expect(body.control_tokens.map((token) => token.token)).toContain('Google-Extended')
  })

  it('uses days only for ranges reaching a published crawler generation', async () => {
    for (const [crawlerHistory, importCutoverDate, grain] of [
      [false, '2026-12-11', 'hour'],
      [true, '2026-12-11', 'day'],
      [true, '2026-12-10', 'hour'],
    ] as const) {
      siteBasics.value = {
        ...activeSite(),
        publishedImportRunId: SITE,
        historyTimezone: 'UTC',
        crawlerHistory,
        importCutoverDate,
      }
      const res = await buildApp().fetch(new Request(sitePath(`crawlers?${RANGE}`)))
      expect(((await res.json()) as { meta: { resolution: string } }).meta.resolution).toBe(grain)
      expect(gatewayCalls).toContain('analytics.crawler_timeseries_' + grain)
    }
  })

  it('asks the summary for every verdict and the series for the shown ones', async () => {
    const app = buildApp()
    await app.fetch(new Request(sitePath(`crawlers?${RANGE}`)))
    expect(gatewayCalls.sort()).toEqual([
      'analytics.crawler_summary',
      'analytics.crawler_timeseries_hour',
    ])
    expect(gatewayParams['analytics.crawler_summary']).toEqual({
      site_id: SITE,
      from: '2026-12-10T00:00:00.000Z',
      to: '2026-12-11T00:00:00.000Z',
      verdicts: ['verified', 'unverified', 'unknown'],
    })
    expect(gatewayParams['analytics.crawler_timeseries_hour']).toMatchObject({
      verdicts: ['verified'],
      timezone: 'UTC',
    })
    // The site's config version invalidates the gateway cache, as on every read.
    expect(gatewayOptions['analytics.crawler_summary']).toEqual({ cacheEpoch: 7 })
    // And no visitor operation was touched to answer a crawler question.
    expect(gatewayCalls.some((operation) => operation.includes('overview'))).toBe(false)
  })

  it('narrows to the verdicts asked for, and reads `all` as every one', async () => {
    const app = buildApp()
    const spoofed = (await (
      await app.fetch(new Request(sitePath(`crawlers?${RANGE}&verdicts=unverified`)))
    ).json()) as { totals: { hits: number; by_purpose: Record<string, number> } }
    expect(spoofed.totals.hits).toBe(9)
    expect(spoofed.totals.by_purpose['train']).toBe(9)

    const unknown = await app.fetch(new Request(sitePath(`crawlers?${RANGE}&verdicts=unknown`)))
    expect(await unknown.json()).toMatchObject({
      totals: { hits: 4 },
      meta: { verdicts: ['unknown'] },
    })
    expect(gatewayParams['analytics.crawler_timeseries_hour']?.['verdicts']).toEqual(['unknown'])

    const all = (await (
      await app.fetch(new Request(sitePath(`crawlers?${RANGE}&verdicts=all`)))
    ).json()) as { totals: { hits: number }; meta: { verdicts: string[] } }
    expect(all.totals.hits).toBe(52)
    expect(all.meta.verdicts).toEqual(['verified', 'unverified', 'unknown'])
  })

  it.each([
    ['an unknown verdict', '&verdicts=verified,maybe'],
    ['an empty verdict list', '&verdicts=,'],
  ])('400s on %s before the gateway', async (_label, suffix) => {
    const app = buildApp()
    const res = await app.fetch(new Request(sitePath(`crawlers?${RANGE}${suffix}`)))
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('VALIDATION_FAILED')
    expect(gatewayCalls).toHaveLength(0)
  })

  it('switches to the daily series past a week and refuses more than 367 days', async () => {
    const app = buildApp()
    await app.fetch(
      new Request(
        sitePath('crawlers?from=2026-11-01T00:00:00.000Z&to=2026-12-01T00:00:00.000Z&timezone=UTC'),
      ),
    )
    expect(gatewayCalls).toContain('analytics.crawler_timeseries_day')

    const tooLong = await app.fetch(
      new Request(
        sitePath('crawlers?from=2025-01-01T00:00:00.000Z&to=2026-12-01T00:00:00.000Z&timezone=UTC'),
      ),
    )
    expect(tooLong.status).toBe(400)
    expect(((await tooLong.json()) as { error: { code: string } }).error.code).toBe(
      'RANGE_TOO_LARGE',
    )
  })

  it('refuses a timezone the quarter-hour rollup cannot be aligned to', async () => {
    // Kiritimati ran -10:40 until 1979: the last offset in the tz database
    // that is not a whole number of quarter hours.
    const app = buildApp()
    const res = await app.fetch(
      new Request(
        sitePath(
          'crawlers?from=1975-01-01T00:00:00.000Z&to=1975-01-02T00:00:00.000Z&timezone=Pacific%2FKiritimati',
        ),
      ),
    )
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'RESOLUTION_NOT_AVAILABLE',
    )
  })
})

describe('GET …/analytics/crawlers/pages and /referrals', () => {
  it('serves the crawled pages, narrowed by purpose and crawler', async () => {
    const app = buildApp()
    const res = await app.fetch(
      new Request(sitePath(`crawlers/pages?${RANGE}&purpose=train&crawler=gptbot&limit=10`)),
    )
    expect(res.status).toBe(200)
    expect(((await res.json()) as { items: unknown[] }).items).toEqual([
      { path: '/pricing', hits: 20, crawlers: 2, error_hits: 1 },
    ])
    expect(gatewayParams['analytics.crawler_pages']).toMatchObject({
      purpose: 'train',
      crawler: 'gptbot',
      limit: 10,
      verdicts: ['verified'],
    })
  })

  it.each([
    ['a purpose that is not one', 'purpose=reading'],
    ['a crawler the directory does not list', 'crawler=notabot'],
  ])('400s on %s', async (_label, param) => {
    const app = buildApp()
    const res = await app.fetch(new Request(sitePath(`crawlers/pages?${RANGE}&${param}`)))
    expect(res.status).toBe(400)
    expect(gatewayCalls).toHaveLength(0)
  })

  it('joins crawled pages with the visitors the same company’s assistant sent', async () => {
    const app = buildApp()
    const res = await app.fetch(new Request(sitePath(`crawlers/referrals?${RANGE}`)))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { items: unknown[]; companies: unknown[] }
    // The Google landing is in the gateway's answer and in neither figure:
    // membership is the channel classifier's, applied here.
    expect(body.items).toEqual([
      {
        path: '/pricing',
        company: 'openai',
        company_name: 'OpenAI',
        company_domain: 'chatgpt.com',
        crawler_hits: 20,
        referred_visitors: 4,
        referred_views: 5,
      },
    ])
    expect(body.companies).toEqual([
      {
        company: 'openai',
        company_name: 'OpenAI',
        company_domain: 'chatgpt.com',
        crawler_hits: 20,
        referred_visitors: 4,
      },
    ])
    const needles = gatewayParams['analytics.ai_referral_landings']?.['needles'] as string[]
    expect(needles).toContain('chatgpt.com')
    expect(needles).toContain('claudeai')
  })

  it('refuses crawled-vs-sent over 92 days with RANGE_TOO_LARGE, before the gateway', async () => {
    const app = buildApp()
    const res = await app.fetch(
      new Request(
        sitePath(
          'crawlers/referrals?from=2026-06-01T00:00:00.000Z&to=2026-12-01T00:00:00.000Z&timezone=UTC',
        ),
      ),
    )
    expect(res.status).toBe(400)
    const body = (await res.json()) as {
      error: { code: string; details: { max_span_days: number } }
    }
    expect(body.error.code).toBe('RANGE_TOO_LARGE')
    expect(body.error.details.max_span_days).toBe(92)
    expect(gatewayCalls).toHaveLength(0)
  })
})

describe('a session filter on a crawler read', () => {
  // A crawler hit belongs to no session, so there is nothing for a filter to
  // select. Answering as if one had been applied would put the whole site's
  // crawler traffic under a filtered heading, so every read refuses it by name
  // before the gateway is asked anything.
  const FILTERS = encodeURIComponent(
    JSON.stringify([{ dimension: 'country', operator: 'is', values: ['US'] }]),
  )

  it('is refused by name on all three dashboard reads, never ignored', async () => {
    const app = buildApp()
    for (const path of ['crawlers', 'crawlers/pages', 'crawlers/referrals']) {
      const res = await app.fetch(new Request(sitePath(`${path}?${RANGE}&filters=${FILTERS}`)))
      expect(res.status, path).toBe(400)
      const body = (await res.json()) as { error: { code: string; message: string } }
      expect(body.error.code).toBe('VALIDATION_FAILED')
      expect(body.error.message).toBe('The Crawlers report does not take a filter')
    }
    expect(gatewayCalls).toHaveLength(0)
  })

  it('is refused by name on all three /v1/read reads', async () => {
    resolvedKey.value = {
      id: 'key-1',
      siteId: SITE,
      type: 'private_read',
      scopes: ['site:read', 'analytics:read'],
    }
    for (const path of ['crawlers', 'crawlers/pages', 'crawlers/referrals']) {
      const res = await buildApp(false).fetch(
        new Request(`http://api.test/v1/read/analytics/${path}?${RANGE}&filters=${FILTERS}`, {
          headers: { authorization: `Bearer ${READ_KEY}` },
        }),
      )
      expect(res.status, path).toBe(400)
      const body = (await res.json()) as { error: { code: string; message: string } }
      expect(body.error.message).toBe('The Crawlers report does not take a filter')
    }
    expect(gatewayCalls).toHaveLength(0)
  })
})

describe('GET /v1/read/analytics/crawlers…', () => {
  const get = (path: string) =>
    buildApp(false).fetch(
      new Request(`http://api.test${path}`, { headers: { authorization: `Bearer ${READ_KEY}` } }),
    )

  it('serves all three reads to a key with analytics:read', async () => {
    resolvedKey.value = {
      id: 'key-1',
      siteId: SITE,
      type: 'private_read',
      scopes: ['site:read', 'analytics:read'],
    }
    for (const path of ['crawlers', 'crawlers/pages', 'crawlers/referrals']) {
      const res = await get(`/v1/read/analytics/${path}?${RANGE}`)
      expect(res.status, path).toBe(200)
      expect(((await res.json()) as { meta: { verdicts: string[] } }).meta.verdicts).toEqual([
        'verified',
      ])
    }
    // The site is the key's: the gateway was asked about it and no other.
    expect(gatewayParams['analytics.crawler_page_companies']?.['site_id']).toBe(SITE)
  })

  it('403s a key without analytics:read, before the gateway', async () => {
    resolvedKey.value = { id: 'key-1', siteId: SITE, type: 'private_read', scopes: ['site:read'] }
    const res = await get(`/v1/read/analytics/crawlers?${RANGE}`)
    expect(res.status).toBe(403)
    expect(gatewayCalls).toHaveLength(0)
  })

  it('401s a server ingest key: it writes, it does not read', async () => {
    // `resolveReadApiKey` answers null for any key that is not `private_read`.
    resolvedKey.value = null
    const res = await buildApp(false).fetch(
      new Request(`http://api.test/v1/read/analytics/crawlers?${RANGE}`, {
        headers: { authorization: 'Bearer oa_ik_c2VydmVyLWluZ2VzdA' },
      }),
    )
    expect(res.status).toBe(401)
    expect(gatewayCalls).toHaveLength(0)
  })
})

describe('POST /v1/sites/{site_id}/keys — a server ingest key', () => {
  const mint = (body: unknown) =>
    buildApp().fetch(
      new Request(`http://api.test/v1/sites/${SITE}/keys`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify(body),
      }),
    )

  beforeEach(() => {
    membership.value = { role: 'owner', isBillingOwner: true }
  })

  it('mints one for an owner and returns the secret once', async () => {
    const res = await mint({ type: 'server_ingest', name: 'edge worker' })
    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({
      id: 'key-new',
      type: 'server_ingest',
      key_prefix: 'oa_ik_abc123',
      raw_token: 'oa_ik_abc123secret',
    })
    expect(createdKeys).toEqual([
      { siteId: SITE, type: 'server_ingest', createdByUserId: 'user-1', name: 'edge worker' },
    ])
  })

  it('mints a proxy-only key when asked for its one narrower grant', async () => {
    const res = await mint({
      type: 'server_ingest',
      name: 'First-party proxy',
      scopes: [PROXY_INGEST_SCOPE],
    })
    expect(res.status).toBe(201)
    expect(createdKeys).toEqual([
      {
        siteId: SITE,
        type: 'server_ingest',
        createdByUserId: 'user-1',
        name: 'First-party proxy',
        ingestScope: PROXY_INGEST_SCOPE,
      },
    ])
  })

  it('takes the full grant spelled out as the default it is', async () => {
    const res = await mint({ type: 'server_ingest', scopes: [INGEST_SCOPE] })
    expect(res.status).toBe(201)
    expect(createdKeys[0]?.['ingestScope']).toBe(INGEST_SCOPE)
  })

  it.each([
    ['both ingest scopes', { scopes: [INGEST_SCOPE, PROXY_INGEST_SCOPE] }],
    ['no scope', { scopes: [] }],
    ['a read scope', { scopes: ['analytics:read'] }],
    ['a scope that is not a string array', { scopes: 'ingest:proxy' }],
    ['held_by', { held_by: 'user' }],
  ])('refuses %s on it: one ingest grant, and the site holds it', async (_label, extra) => {
    const res = await mint({ type: 'server_ingest', ...extra })
    expect(res.status).toBe(400)
    expect(createdKeys).toHaveLength(0)
  })

  it('refuses the proxy scope on a read key', async () => {
    const res = await mint({ type: 'private_read', scopes: [PROXY_INGEST_SCOPE] })
    expect(res.status).toBe(400)
    expect(createdKeys).toHaveLength(0)
  })

  it('still refuses a type nobody defined', async () => {
    const res = await mint({ type: 'admin_all' })
    expect(res.status).toBe(400)
    expect(createdKeys).toHaveLength(0)
  })

  it('needs the credentials capability, like every key', async () => {
    membership.value = { role: 'viewer', isBillingOwner: false }
    const res = await mint({ type: 'server_ingest' })
    expect(res.status).toBe(403)
    expect(createdKeys).toHaveLength(0)
  })
})

describe('the OpenAPI document', () => {
  const SPEC_PATH = fileURLToPath(
    new URL('../../packages/contracts/openapi/openapi.yaml', import.meta.url),
  )
  let spec = ''
  beforeEach(async () => {
    spec ||= await readFile(SPEC_PATH, 'utf8')
  })

  /** The lines of one top-level block (`    Name:` under schemas, or a path). */
  const block = (start: string, indent: string): string => {
    const from = spec.indexOf(`\n${start}`)
    expect(from, start).toBeGreaterThan(-1)
    const rest = spec.slice(from + 1)
    const next = rest.slice(start.length).search(new RegExp(`\\n${indent}\\S`))
    return next === -1 ? rest : rest.slice(0, start.length + next)
  }
  const enumOf = (name: string): string[] => {
    const text = block(`    ${name}:`, '    ')
    const inline = /enum: \[([^\]]+)\]/.exec(text)
    if (inline) return (inline[1] ?? '').split(',').map((value) => value.trim().replace(/'/g, ''))
    return [...text.matchAll(/^\s+- '?([a-z_:]+)'?$/gm)].map((match) => match[1] as string)
  }

  it('documents every crawler read on both doors', () => {
    for (const path of [
      '/v1/sites/{site_id}/analytics/crawlers',
      '/v1/sites/{site_id}/analytics/crawlers/pages',
      '/v1/sites/{site_id}/analytics/crawlers/referrals',
      '/v1/read/analytics/crawlers',
      '/v1/read/analytics/crawlers/pages',
      '/v1/read/analytics/crawlers/referrals',
    ]) {
      expect(spec, path).toContain(`\n  ${path}:\n`)
    }
  })

  it('documents the two server ingest routes behind the ingest key', () => {
    for (const path of ['/v1/server/events', '/v1/server/crawler-hits']) {
      const text = block(`  ${path}:`, '  ')
      expect(text, path).toContain('- serverIngestKey: []')
      // Never the public tracking key, and never unauthenticated.
      expect(text, path).not.toContain('security: []')
      expect(text, path).toContain("'401':")
      // A proxy-only key is live and still refused here.
      expect(text, path).toContain('ServerIngestProxyOnlyKey')
      expect(text, path).toContain("'409':")
    }
  })

  it('names the same purposes, verdicts, key type and scope the code does', () => {
    expect(enumOf('CrawlerPurpose')).toEqual([...CRAWLER_PURPOSES])
    expect(enumOf('CrawlerVerdict')).toEqual([...CRAWLER_VERDICTS])
    expect(enumOf('ApiKeyType')).toEqual(['tracking_write', 'private_read', 'server_ingest'])
    expect(enumOf('IngestScope')).toEqual([...SERVER_INGEST_SCOPES])
  })

  it('states the batch limits the validators enforce', () => {
    expect(block('    ServerEventBatch:', '    ')).toContain(
      `maxItems: ${SERVER_INGEST_LIMITS.maxEventsPerBatch}`,
    )
    expect(block('    CrawlerHitBatch:', '    ')).toContain(
      `maxItems: ${SERVER_INGEST_LIMITS.maxCrawlerHitsPerBatch}`,
    )
    expect(block('    ServerIngestId:', '    ')).toContain(
      `maxLength: ${SERVER_INGEST_LIMITS.idMaxLength}`,
    )
    // And the validators really do stop there.
    const event = (index: number) => ({ event_id: `e-${index}`, type: 'custom_event', name: 'x' })
    const hit = (index: number) => ({ hit_id: `h-${index}`, path: '/', user_agent: 'GPTBot' })
    const many = <T>(count: number, make: (index: number) => T) =>
      Array.from({ length: count }, (_, index) => make(index))
    expect(serverEventBatchSchema.safeParse({ events: many(100, event) }).success).toBe(true)
    expect(serverEventBatchSchema.safeParse({ events: many(101, event) }).success).toBe(false)
    expect(crawlerHitBatchSchema.safeParse({ hits: many(500, hit) }).success).toBe(true)
    expect(crawlerHitBatchSchema.safeParse({ hits: many(501, hit) }).success).toBe(false)
  })

  it('never describes a field that could carry a stored address', () => {
    // A hit and an event accept a forwarded `ip`; no *response* schema of the
    // crawler report has one, because none is stored.
    for (const name of ['CrawlerRow', 'CrawlerPageRow', 'CrawlerReferralRow', 'CrawlersResponse']) {
      const text = block(`    ${name}:`, '    ')
      expect(text, name).not.toMatch(/\bip\b|user_agent|address:/)
    }
  })
})
