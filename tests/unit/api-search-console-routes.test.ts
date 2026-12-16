import {
  SEARCH_CONSOLE_OAUTH_STATE_AAD,
  loadServiceEnv,
  parseSearchConsoleOAuthState,
  searchConsoleCredentialAad,
} from '@openanalytics/domain'
import type { Auth } from '@openanalytics/auth'
import {
  createCredentialVault,
  type GoogleCodeExchangeResult,
  type GooglePropertiesResult,
  type GoogleRefreshResult,
  type GoogleSearchConsoleClient,
} from '@openanalytics/integrations'
import type {
  Database,
  SaveSearchConsoleAuthorizationInput,
  SearchConsoleConnectionRecord,
} from '@openanalytics/postgres'
import type * as PostgresModule from '@openanalytics/postgres'
import { createServiceMetadata } from '@openanalytics/observability'
import { createCapturedLogger, testEnv } from '@openanalytics/testkit'
import { randomBytes } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { currentCallerSignal, type AnalyticsGateway } from '../../apps/api/src/gateway-client.ts'
import {
  GSC_ACCESS_TOKEN,
  GSC_AUTH_CODE,
  GSC_CLIENT_SECRET,
  GSC_REFRESH_TOKEN,
  GSC_SECRETS,
} from '../support/google-search-console-fixtures.ts'

/**
 * The Google Search Console surface (Postgres 0053, ClickHouse 0032).
 *
 * - **Off unless configured**: without the OAuth client or the keyring every
 *   path is a 404 and Google is never called.
 * - **The connection is owner-only and session-only**; the two reads are for
 *   every member, and the landing pages' revenue is the owner's.
 * - **The OAuth callback** refuses a state that is not this user's, expired, or
 *   for a site they no longer own; it exchanges the code once, stores the
 *   refresh token encrypted, and always answers with a redirect.
 * - **No token, code or client secret** in a response, a redirect, an audit
 *   row or a log line.
 */

const SITE = '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77'
const OWNER = 'u-owner'
/** A second owner of the same site: the owner check alone would let them in. */
const CO_OWNER = 'u-co-owner'
const ADMIN = 'u-admin'
const VIEWER = 'u-viewer'
const OAUTH_TOKEN = 'oauth-token-1'
const API_KEY = 'oa_sk_ZmFrZS10ZXN0LWtleQ'
const PROPERTY = 'sc-domain:example.com'
const NOW = new Date('2026-12-15T12:00:00.000Z')

const vault = createCredentialVault(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
)

const memberships = new Map<string, { role: string; isBillingOwner: boolean }>([
  [OWNER, { role: 'owner', isBillingOwner: true }],
  [CO_OWNER, { role: 'owner', isBillingOwner: false }],
  [ADMIN, { role: 'admin', isBillingOwner: false }],
  [VIEWER, { role: 'viewer', isBillingOwner: false }],
])

const world = {
  connection: null as SearchConsoleConnectionRecord | null,
  saves: [] as SaveSearchConsoleAuthorizationInput[],
  selects: [] as { property: string; permissionLevel: string }[],
  records: [] as { error: string | null }[],
  audits: [] as { action: string; metadata?: Record<string, unknown> }[],
  gatewayCalls: [] as { operation: string; params: Record<string, unknown> }[],
  callerSignals: [] as (AbortSignal | undefined)[],
  apiKey: false,
}

vi.mock('@openanalytics/postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof PostgresModule>()
  return {
    ...actual,
    getMembership: async (_db: unknown, params: { siteId: string; userId: string }) =>
      params.siteId === SITE ? (memberships.get(params.userId) ?? null) : null,
    resolveOAuthAccessToken: async (_db: unknown, token: string) =>
      token === OAUTH_TOKEN
        ? {
            id: 'grant-1',
            userId: OWNER,
            clientId: 'client-1',
            scopes: 'site:read analytics:read revenue:read',
          }
        : null,
    resolveReadApiKey: async () =>
      world.apiKey
        ? { id: 'key-1', siteId: SITE, type: 'private', scopes: ['site:read', 'analytics:read'] }
        : null,
    touchApiKeyUsage: async () => ({ touched: true }),
    readCostSpent: async () => 0,
    chargeReadCost: async () => undefined,
    getFinalizerState: async () => null,
    getAuthedUserById: async (_db: unknown, id: string) => ({
      id,
      email: `${id}@example.test`,
      emailVerified: true,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    }),
    getSiteBasics: async () => ({
      siteId: SITE,
      slug: 'my-site',
      name: 'S',
      status: 'active',
      configVersion: 3,
      publishedImportRunId: null,
      importCutoverDate: null,
      reportingCurrency: 'EUR',
    }),
    listSiteDomains: async () => ['www.example.com'],
    writeAudit: async (
      _db: unknown,
      entry: { action: string; metadata?: Record<string, unknown> },
    ) => {
      world.audits.push(entry)
    },
    readSearchConsoleConnection: async (_db: unknown, siteId: string) =>
      siteId === SITE ? world.connection : null,
    saveSearchConsoleAuthorization: async (
      _db: unknown,
      input: SaveSearchConsoleAuthorizationInput,
    ) => {
      world.saves.push(input)
      world.connection = stored({
        authorizedByUserId: input.actorUserId,
        encryptedRefreshToken: input.encryptedRefreshToken,
        property: input.keepProperty?.property ?? null,
        permissionLevel: input.keepProperty?.permissionLevel ?? null,
        status: input.keepProperty === null ? 'needs_property' : 'active',
      })
      return { ok: true, connection: world.connection }
    },
    selectSearchConsoleProperty: async (
      _db: unknown,
      input: { property: string; permissionLevel: string },
    ) => {
      world.selects.push({ property: input.property, permissionLevel: input.permissionLevel })
      if (world.connection === null) return null
      world.connection = {
        ...world.connection,
        property: input.property,
        permissionLevel: input.permissionLevel as 'siteOwner',
        status: 'active',
      }
      return world.connection
    },
    deleteSearchConsoleConnection: async () => {
      if (world.connection === null) return { deleted: false }
      const token = world.connection.encryptedRefreshToken
      world.connection = null
      return { deleted: true, encryptedRefreshToken: token }
    },
    recordSearchConsoleSync: async (_db: unknown, input: { error: string | null }) => {
      world.records.push({ error: input.error })
      return true
    },
  }
})

const { createApp } = await import('../../apps/api/src/app.ts')
const { AnalyticsService } = await import('../../apps/api/src/analytics/service.ts')

const auth = {
  api: {
    getSession: async ({ headers }: { headers: Headers }) => {
      const id = headers.get('x-test-user')
      if (id === null) return null
      return {
        user: {
          id,
          email: `${id}@example.test`,
          emailVerified: true,
          createdAt: new Date('2026-01-01'),
        },
        session: { createdAt: new Date('2026-01-01') },
      }
    },
  },
  handler: async () => new Response(null),
} as unknown as Auth

const google = {
  exchange: {
    ok: true,
    refreshToken: GSC_REFRESH_TOKEN,
    accessToken: GSC_ACCESS_TOKEN,
  } as GoogleCodeExchangeResult,
  refresh: { ok: true, accessToken: GSC_ACCESS_TOKEN } as GoogleRefreshResult,
  properties: {
    ok: true,
    properties: [
      { siteUrl: 'https://www.example.com/', kind: 'url_prefix', permissionLevel: 'siteFullUser' },
      { siteUrl: PROPERTY, kind: 'domain', permissionLevel: 'siteOwner' },
      { siteUrl: 'sc-domain:other.test', kind: 'domain', permissionLevel: 'siteOwner' },
    ],
  } as GooglePropertiesResult,
  calls: [] as string[],
  revoked: [] as string[],
  exchanged: [] as { code: string; redirectUri: string }[],
}
const client: GoogleSearchConsoleClient = {
  exchangeCode: async (input) => {
    google.calls.push('exchange')
    google.exchanged.push(input)
    return google.exchange
  },
  refreshAccessToken: async (token) => {
    google.calls.push(`refresh:${token === GSC_REFRESH_TOKEN ? 'stored' : 'other'}`)
    return google.refresh
  },
  listProperties: async (token) => {
    google.calls.push(`list:${token === GSC_ACCESS_TOKEN ? 'access' : 'other'}`)
    return google.properties
  },
  query: async () => {
    throw new Error('the api never reads Search Analytics from Google')
  },
  revoke: async (token) => {
    google.revoked.push(token)
    return true
  },
}

const gatewayRows: Record<string, Record<string, unknown>[]> = {}
const gateway: AnalyticsGateway = {
  query: <TRow = Record<string, unknown>>(operation: string, params?: unknown) => {
    world.gatewayCalls.push({ operation, params: (params ?? {}) as Record<string, unknown> })
    world.callerSignals.push(currentCallerSignal())
    const rows = gatewayRows[operation] ?? []
    return Promise.resolve({
      operation,
      rows: rows as TRow[],
      meta: { row_count: rows.length, truncated: false, elapsed_ms: 1, cached: false },
    })
  },
}

const captured = createCapturedLogger()

const configured = {
  ...testEnv(),
  GOOGLE_SEARCH_CONSOLE_CLIENT_ID: 'client-1.apps.googleusercontent.com',
  GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET: GSC_CLIENT_SECRET,
  AUTH_BASE_URL: 'https://api.example.test',
  APP_BASE_URL: 'https://app.example.test',
}

function buildApp(options: { configured?: boolean; vault?: boolean } = {}) {
  return createApp({
    service: createServiceMetadata({ name: 'api', version: '0.0.0-test', environment: 'test' }),
    logger: captured.logger,
    env: loadServiceEnv('api', options.configured === false ? testEnv() : configured),
    auth,
    db: {} as Database,
    analytics: new AnalyticsService(gateway, { now: () => NOW }),
    ...(options.vault === false ? {} : { vault }),
    searchConsole: client,
  })
}

const app = buildApp()
const BASE = `/v1/sites/${SITE}/marketing/search-console`
const RANGE = 'from=2026-12-01T00:00:00.000Z&to=2026-12-08T00:00:00.000Z&timezone=UTC'
const CALLBACK = '/v1/marketing/search-console/oauth/callback'

const send = (
  method: string,
  path: string,
  user?: string,
  body?: unknown,
  target = app,
  headers: Record<string, string> = {},
) =>
  target.fetch(
    new Request(`http://api.test${path}`, {
      method,
      headers: {
        ...(user === undefined ? {} : { 'x-test-user': user }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  )

const errorOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string; message: string } }).error

function stored(
  overrides: Partial<SearchConsoleConnectionRecord> = {},
): SearchConsoleConnectionRecord {
  return {
    siteId: SITE,
    property: PROPERTY,
    permissionLevel: 'siteOwner',
    encryptedRefreshToken: vault.encrypt(
      GSC_REFRESH_TOKEN,
      searchConsoleCredentialAad({ siteId: SITE }),
    ).stored,
    keyVersion: 'k1',
    status: 'active',
    authorizedByUserId: OWNER,
    connectedAt: new Date('2026-12-10T10:00:00.000Z'),
    nextSyncAt: new Date('2026-12-15T16:00:00.000Z'),
    lastAttemptedAt: new Date('2026-12-15T10:00:00.000Z'),
    lastSyncedAt: new Date('2026-12-15T10:00:00.000Z'),
    syncedThrough: '2026-12-12',
    backfillCursor: '2025-08-15',
    backfillComplete: true,
    lastError: null,
    ...overrides,
  }
}

/** Every body, header and log line is checked against this. */
function noSecret(text: string) {
  for (const secret of GSC_SECRETS) expect(text).not.toContain(secret)
  expect(text).not.toContain('SeCrEt')
}

async function startFlow(user = OWNER): Promise<string> {
  const res = await send('POST', `${BASE}/authorize`, user)
  expect(res.status).toBe(200)
  const { authorization_url } = (await res.json()) as { authorization_url: string }
  return new URL(authorization_url).searchParams.get('state') as string
}

beforeEach(() => {
  world.connection = null
  world.saves = []
  world.selects = []
  world.records = []
  world.audits = []
  world.gatewayCalls = []
  world.callerSignals = []
  world.apiKey = false
  google.exchange = { ok: true, refreshToken: GSC_REFRESH_TOKEN, accessToken: GSC_ACCESS_TOKEN }
  google.refresh = { ok: true, accessToken: GSC_ACCESS_TOKEN }
  google.calls = []
  google.revoked = []
  google.exchanged = []
  for (const key of Object.keys(gatewayRows)) delete gatewayRows[key]
})

describe('off unless configured', () => {
  it('answers 404 everywhere without the OAuth client, and without a keyring', async () => {
    for (const target of [buildApp({ configured: false }), buildApp({ vault: false })]) {
      for (const [method, path] of [
        ['GET', `${BASE}/connection`],
        ['POST', `${BASE}/authorize`],
        ['GET', `${BASE}/properties`],
        ['GET', `${BASE}/report?${RANGE}`],
        ['GET', `${BASE}/landing-pages?${RANGE}`],
        ['GET', `${CALLBACK}?code=x&state=y`],
      ] as const) {
        const res = await send(method, path, OWNER, undefined, target)
        expect(res.status, `${method} ${path}`).toBe(404)
      }
    }
    expect(google.calls).toEqual([])
  })
})

describe('the connection', () => {
  it('is owner-only, and no OAuth grant reaches it', async () => {
    for (const user of [ADMIN, VIEWER]) {
      for (const [method, path] of [
        ['GET', `${BASE}/connection`],
        ['POST', `${BASE}/authorize`],
        ['GET', `${BASE}/properties`],
        ['DELETE', `${BASE}/connection`],
      ] as const) {
        expect((await send(method, path, user)).status, `${user} ${method} ${path}`).toBe(403)
      }
    }
    const grant = await send('GET', `${BASE}/connection`, undefined, undefined, app, {
      authorization: `Bearer ${OAUTH_TOKEN}`,
    })
    expect(grant.status).toBe(403)
    expect(google.calls).toEqual([])
  })

  it('reads as not connected, then as the stored connection without its token', async () => {
    expect(await (await send('GET', `${BASE}/connection`, OWNER)).json()).toEqual({
      status: 'not_connected',
    })
    world.connection = stored()
    const res = await send('GET', `${BASE}/connection`, OWNER)
    const body = await res.text()
    expect(JSON.parse(body)).toEqual({
      status: 'active',
      property: PROPERTY,
      permission_level: 'siteOwner',
      connected_at: '2026-12-10T10:00:00.000Z',
      last_attempted_at: '2026-12-15T10:00:00.000Z',
      last_synced_at: '2026-12-15T10:00:00.000Z',
      next_sync_at: '2026-12-15T16:00:00.000Z',
      synced_through: '2026-12-12',
      history_from: '2025-08-15',
      history_complete: true,
      last_error: null,
      authorized_by_you: true,
    })
    noSecret(body)
    expect(body).not.toContain('k1.')
  })
})

describe('whose Google account it is', () => {
  // The stored grant is one person's view of Google: every property their
  // account can read, most of which have nothing to do with this site. Being
  // an owner of the site is not consent from that person, so a second owner
  // can see the connection and remove it, and cannot look through it.
  it('shows another owner the status, and that the Google account is not theirs', async () => {
    world.connection = stored()
    const res = await send('GET', `${BASE}/connection`, CO_OWNER)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body).toMatchObject({ status: 'active', property: PROPERTY, authorized_by_you: false })
    // Who it is stays out of the response: an id or an email here would be a
    // member's identity in a payload that has never carried one.
    expect(JSON.stringify(body)).not.toContain(OWNER)
  })

  it('refuses another owner the property list without asking Google anything', async () => {
    world.connection = stored()
    const res = await send('GET', `${BASE}/properties`, CO_OWNER)
    expect(res.status).toBe(403)
    expect((await errorOf(res)).code).toBe('FORBIDDEN')
    expect(google.calls).toEqual([])
  })

  it('refuses another owner a different property, and stores nothing', async () => {
    world.connection = stored()
    const res = await send('PUT', `${BASE}/connection`, CO_OWNER, {
      property: 'sc-domain:other.test',
    })
    expect(res.status).toBe(403)
    expect(google.calls).toEqual([])
    expect(world.selects).toEqual([])
    expect(world.connection.property).toBe(PROPERTY)
  })

  it('lets another owner disconnect', async () => {
    world.connection = stored()
    expect((await send('DELETE', `${BASE}/connection`, CO_OWNER)).status).toBe(204)
    expect(world.connection).toBeNull()
  })

  it('makes the connection the reconnecting owner’s, who can then pick', async () => {
    world.connection = stored()
    const state = await startFlow(CO_OWNER)
    const back = await send(
      'GET',
      `${CALLBACK}?code=${GSC_AUTH_CODE}&state=${encodeURIComponent(state)}`,
      CO_OWNER,
    )
    expect(back.status).toBe(302)
    expect(world.saves.at(-1)?.actorUserId).toBe(CO_OWNER)
    expect((await send('GET', `${BASE}/properties`, CO_OWNER)).status).toBe(200)
    expect((await send('GET', `${BASE}/properties`, OWNER)).status).toBe(403)
  })
})

describe('the OAuth flow', () => {
  it('starts with Google’s consent URL and an encrypted state bound to this user and site', async () => {
    const res = await send('POST', `${BASE}/authorize`, OWNER)
    const { authorization_url } = (await res.json()) as { authorization_url: string }
    const url = new URL(authorization_url)
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://api.example.test/v1/marketing/search-console/oauth/callback',
    )
    expect(url.searchParams.get('scope')).toBe(
      'https://www.googleapis.com/auth/webmasters.readonly',
    )
    expect(url.searchParams.get('access_type')).toBe('offline')
    expect(authorization_url).not.toContain(GSC_CLIENT_SECRET)
    const state = url.searchParams.get('state') as string
    // Opaque to Google: neither the site nor the user is readable in it.
    expect(state).not.toContain(SITE)
    expect(state).not.toContain(OWNER)
    const opened = vault.decrypt(state, SEARCH_CONSOLE_OAUTH_STATE_AAD)
    expect(opened.ok && parseSearchConsoleOAuthState(opened.plaintext)).toMatchObject({
      siteId: SITE,
      userId: OWNER,
    })
  })

  it('exchanges the code, stores the refresh token encrypted, and sends the owner to pick a property', async () => {
    const state = await startFlow()
    const res = await send(
      'GET',
      `${CALLBACK}?code=${encodeURIComponent(GSC_AUTH_CODE)}&state=${encodeURIComponent(state)}`,
      OWNER,
    )
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe(
      'https://app.example.test/dashboard/my-site/settings?tab=integrations&search_console=choose_property',
    )
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    expect(google.exchanged).toEqual([
      {
        code: GSC_AUTH_CODE,
        redirectUri: 'https://api.example.test/v1/marketing/search-console/oauth/callback',
      },
    ])
    expect(world.saves).toHaveLength(1)
    const save = world.saves[0] as SaveSearchConsoleAuthorizationInput
    expect(save.keepProperty).toBeNull()
    expect(save.encryptedRefreshToken).not.toContain(GSC_REFRESH_TOKEN)
    const opened = vault.decrypt(
      save.encryptedRefreshToken,
      searchConsoleCredentialAad({ siteId: SITE }),
    )
    expect(opened).toEqual({ ok: true, plaintext: GSC_REFRESH_TOKEN })
    noSecret(res.headers.get('location') ?? '')
  })

  it('keeps the property on a reconnect when the new grant can still read it', async () => {
    world.connection = stored({ status: 'needs_reconnect', lastError: 'unauthorized' })
    const state = await startFlow()
    const res = await send('GET', `${CALLBACK}?code=c0de&state=${encodeURIComponent(state)}`, OWNER)
    expect(res.headers.get('location')).toContain('search_console=connected')
    expect(world.saves[0]?.keepProperty).toEqual({
      property: PROPERTY,
      permissionLevel: 'siteOwner',
    })
    expect(google.calls).toEqual(['exchange', 'list:access'])
  })

  it('refuses a state started by somebody else, an expired one, and a forged one', async () => {
    const state = await startFlow(OWNER)
    // Another signed-in owner of the same site holding the URL: the state
    // names who started the flow, and it was not them.
    const other = await send(
      'GET',
      `${CALLBACK}?code=c0de&state=${encodeURIComponent(state)}`,
      CO_OWNER,
    )
    expect(other.headers.get('location')).toContain('search_console=failed')
    // No session at all: still a redirect, never a JSON 401.
    const anonymous = await send('GET', `${CALLBACK}?code=c0de&state=${encodeURIComponent(state)}`)
    expect(anonymous.status).toBe(302)
    expect(anonymous.headers.get('location')).toContain('search_console=failed')
    const forged = await send('GET', `${CALLBACK}?code=c0de&state=not-a-state`, OWNER)
    expect(forged.headers.get('location')).toBe(
      'https://app.example.test/dashboard?search_console=failed',
    )
    const expired = vault.encrypt(
      JSON.stringify({
        s: SITE,
        u: OWNER,
        e: Date.parse('2020-01-01T00:00:00Z'),
        n: 'n'.repeat(24),
      }),
      SEARCH_CONSOLE_OAUTH_STATE_AAD,
    ).stored
    const late = await send(
      'GET',
      `${CALLBACK}?code=c0de&state=${encodeURIComponent(expired)}`,
      OWNER,
    )
    expect(late.headers.get('location')).toContain('search_console=expired')
    expect(google.calls).toEqual([])
    expect(world.saves).toEqual([])
  })

  it('says denied when the person declined, and scope_missing when they unticked the permission', async () => {
    const state = await startFlow()
    const declined = await send(
      'GET',
      `${CALLBACK}?error=access_denied&state=${encodeURIComponent(state)}`,
      OWNER,
    )
    expect(declined.headers.get('location')).toContain('search_console=denied')
    google.exchange = {
      ok: false,
      reason: 'scope_missing',
      detail: 'code exchange granted no Search Console scope',
    }
    const unticked = await send(
      'GET',
      `${CALLBACK}?code=c0de&state=${encodeURIComponent(state)}`,
      OWNER,
    )
    expect(unticked.headers.get('location')).toContain('search_console=scope_missing')
    expect(world.saves).toEqual([])
    expect(world.audits).toContainEqual(
      expect.objectContaining({ action: 'site.search_console.connect_failed' }),
    )
  })
})

describe('properties', () => {
  it('lists them with the site’s match suggested', async () => {
    world.connection = stored({ status: 'needs_property', property: null, permissionLevel: null })
    const res = await send('GET', `${BASE}/properties`, OWNER)
    expect(await res.json()).toEqual({
      properties: [
        {
          site_url: 'https://www.example.com/',
          kind: 'url_prefix',
          permission_level: 'siteFullUser',
          matches_site: true,
        },
        { site_url: PROPERTY, kind: 'domain', permission_level: 'siteOwner', matches_site: true },
        {
          site_url: 'sc-domain:other.test',
          kind: 'domain',
          permission_level: 'siteOwner',
          matches_site: false,
        },
      ],
      suggested: PROPERTY,
      selected: null,
    })
    expect(google.calls).toEqual(['refresh:stored', 'list:access'])
  })

  it('answers 404 without a connection', async () => {
    const res = await send('GET', `${BASE}/properties`, OWNER)
    expect(res.status).toBe(404)
  })

  it('marks the connection needs_reconnect and answers 422 when Google refuses the grant', async () => {
    world.connection = stored()
    google.refresh = {
      ok: false,
      reason: 'unauthorized',
      detail: 'token refresh responded 400 (invalid_grant)',
    }
    const res = await send('GET', `${BASE}/properties`, OWNER)
    expect(res.status).toBe(422)
    expect((await errorOf(res)).code).toBe('SEARCH_CONSOLE_RECONNECT_REQUIRED')
    expect(world.records).toEqual([{ error: 'unauthorized' }])
  })

  it('picks a property the account can read, and refuses one it cannot', async () => {
    world.connection = stored({ status: 'needs_property', property: null, permissionLevel: null })
    const refused = await send('PUT', `${BASE}/connection`, OWNER, {
      property: 'sc-domain:elsewhere.test',
    })
    expect(refused.status).toBe(400)
    const malformed = await send('PUT', `${BASE}/connection`, OWNER, { property: 'example.com' })
    expect(malformed.status).toBe(400)
    const res = await send('PUT', `${BASE}/connection`, OWNER, { property: PROPERTY })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { status: string }).status).toBe('active')
    expect(world.selects).toEqual([{ property: PROPERTY, permissionLevel: 'siteOwner' }])
  })
})

describe('disconnect', () => {
  it('deletes the token and asks Google to revoke it', async () => {
    world.connection = stored()
    const res = await send('DELETE', `${BASE}/connection`, OWNER)
    expect(res.status).toBe(204)
    expect(google.revoked).toEqual([GSC_REFRESH_TOKEN])
    expect((await send('DELETE', `${BASE}/connection`, OWNER)).status).toBe(404)
  })
})

describe('the report', () => {
  it('reads Google’s rows and totals for the connection’s property, for any member', async () => {
    world.connection = stored()
    gatewayRows['analytics.search_console_query'] = [
      { key: 'open analytics', clicks: 50, impressions: 400, position_weight: 560 },
    ]
    gatewayRows['analytics.search_console_totals'] = [
      { date: '2026-12-01', clicks: 70, impressions: 1000, position_weight: 8000 },
      { date: '2026-12-02', clicks: 30, impressions: 1000, position_weight: 12000 },
    ]
    const res = await send('GET', `${BASE}/report?${RANGE}&compare=true`, VIEWER)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body).toMatchObject({
      connection: { status: 'active', property: PROPERTY, synced_through: '2026-12-12' },
      dimension: 'query',
      page: null,
      from_day: '2026-12-01',
      to_day: '2026-12-07',
      totals: { clicks: 100, impressions: 2000, ctr: 0.05, position: 10 },
      rows: [
        {
          key: 'open analytics',
          clicks: 50,
          impressions: 400,
          ctr: 0.125,
          position: 1.4,
          previous: { clicks: 50, impressions: 400, ctr: 0.125, position: 1.4 },
        },
      ],
      comparison: { from_day: '2026-11-24', to_day: '2026-11-30' },
    })
    const ops = world.gatewayCalls.map((c) => c.operation).sort()
    expect(ops).toEqual([
      'analytics.search_console_query',
      'analytics.search_console_query',
      'analytics.search_console_totals',
      'analytics.search_console_totals',
    ])
    for (const call of world.gatewayCalls) {
      expect(call.params).toMatchObject({ site_id: SITE, property: PROPERTY })
    }
    // The comparison names exactly the keys the range returned.
    expect(world.gatewayCalls.find((c) => c.params['keys'] !== undefined)?.params).toMatchObject({
      keys: ['open analytics'],
      from_day: '2026-11-24',
      to_day: '2026-11-30',
    })
  })

  it('answers empty with connection null, reading nothing, when no property is picked', async () => {
    world.connection = stored({ status: 'needs_property', property: null })
    const res = await send('GET', `${BASE}/report?${RANGE}&dimension=page`, OWNER)
    expect(await res.json()).toMatchObject({ connection: null, rows: [], timeseries: [] })
    expect(world.gatewayCalls).toEqual([])
  })

  it('refuses an unknown dimension', async () => {
    world.connection = stored()
    const res = await send('GET', `${BASE}/report?${RANGE}&dimension=hour`, OWNER)
    expect(res.status).toBe(400)
  })

  it('reaches an OAuth grant through the allowlist', async () => {
    world.connection = stored()
    const res = await send('GET', `${BASE}/report?${RANGE}`, undefined, undefined, app, {
      authorization: `Bearer ${OAUTH_TOKEN}`,
    })
    expect(res.status).toBe(200)
  })
})

describe('one page’s queries, compared', () => {
  // With a limit of N the previous period used to be read as its own top N,
  // so a query that rose into this period's top N had no previous value and
  // read as new.
  it('reads the previous period for exactly the queries this period returned', async () => {
    world.connection = stored()
    gatewayRows['analytics.search_console_page_queries'] = [
      { key: 'rising query', clicks: 9, impressions: 90, position_weight: 180 },
    ]
    const page = 'https://www.example.com/pricing'
    const res = await send(
      'GET',
      `${BASE}/report?${RANGE}&compare=true&limit=1&page=${encodeURIComponent(page)}`,
      VIEWER,
    )
    expect(res.status).toBe(200)
    const calls = world.gatewayCalls.filter(
      (c) => c.operation === 'analytics.search_console_page_queries',
    )
    expect(calls).toHaveLength(2)
    const current = calls.find((c) => c.params['from_day'] === '2026-12-01')?.params
    const previous = calls.find((c) => c.params['from_day'] === '2026-11-24')?.params
    expect(current).toMatchObject({ page, limit: 1 })
    expect(current?.['keys']).toBeUndefined()
    expect(previous).toMatchObject({ page, keys: ['rising query'], limit: 1 })
    expect(
      ((await res.json()) as { rows: { previous: unknown }[] }).rows[0]?.previous,
    ).not.toBeNull()
  })

  it('reads no previous rows when this period has none', async () => {
    world.connection = stored()
    const page = 'https://www.example.com/pricing'
    await send(
      'GET',
      `${BASE}/report?${RANGE}&compare=true&page=${encodeURIComponent(page)}`,
      VIEWER,
    )
    expect(
      world.gatewayCalls.filter((c) => c.operation === 'analytics.search_console_page_queries'),
    ).toHaveLength(1)
  })
})

describe('the landing pages', () => {
  beforeEach(() => {
    world.connection = stored()
    gatewayRows['analytics.search_console_page'] = [
      {
        key: 'https://www.example.com/pricing',
        clicks: 30,
        impressions: 300,
        position_weight: 900,
      },
      {
        key: 'http://example.com/pricing?ref=x',
        clicks: 10,
        impressions: 100,
        position_weight: 500,
      },
    ]
    gatewayRows['analytics.revenue_attribution_visitors_entry_page'] = [
      { value: '/pricing', visitors: 120 },
    ]
    gatewayRows['analytics.revenue_attribution_last_entry_page'] = [
      { value: null, revenue_minor: 999, orders: 9 },
      { value: '/pricing', revenue_minor: 4500, orders: 3 },
    ]
  })

  it('puts the owner’s entry visitors and revenue beside each path', async () => {
    const res = await send('GET', `${BASE}/landing-pages?${RANGE}`, OWNER)
    expect(await res.json()).toEqual({
      connection: expect.objectContaining({ property: PROPERTY }),
      from_day: '2026-12-01',
      to_day: '2026-12-07',
      currency: 'EUR',
      visitors_available: true,
      revenue_available: true,
      rows: [
        {
          path: '/pricing',
          top_url: 'https://www.example.com/pricing',
          urls: 2,
          clicks: 40,
          impressions: 400,
          ctr: 0.1,
          position: 3.5,
          visitors: 120,
          revenue_minor: 4500,
          orders: 3,
        },
      ],
    })
    expect(
      world.gatewayCalls.find(
        (c) => c.operation === 'analytics.revenue_attribution_visitors_entry_page',
      )?.params,
    ).toMatchObject({ values: ['/pricing'] })
  })

  // The revenue used to be read as the site's own top 500 entry pages, on its
  // own, and joined afterwards: a page Google ranks that is not among them
  // came out as zero revenue, whatever it had sold.
  it('asks for the revenue of exactly the paths Google returned, not the site’s own top list', async () => {
    await send('GET', `${BASE}/landing-pages?${RANGE}`, OWNER)
    const revenue = world.gatewayCalls.find(
      (c) => c.operation === 'analytics.revenue_attribution_last_entry_page',
    )?.params
    expect(revenue).toMatchObject({ values: ['/pricing'], limit: 1 })
  })

  it('asks for no revenue at all when Google returned no pages', async () => {
    gatewayRows['analytics.search_console_page'] = []
    const res = await send('GET', `${BASE}/landing-pages?${RANGE}`, OWNER)
    expect(((await res.json()) as { rows: unknown[] }).rows).toEqual([])
    expect(world.gatewayCalls.map((c) => c.operation)).toEqual(['analytics.search_console_page'])
  })

  it('withholds revenue from a viewer without asking the gateway for it', async () => {
    const res = await send('GET', `${BASE}/landing-pages?${RANGE}`, VIEWER)
    const body = (await res.json()) as {
      revenue_available: boolean
      rows: { revenue_minor: unknown; visitors: unknown }[]
    }
    expect(body.revenue_available).toBe(false)
    expect(body.rows[0]).toMatchObject({ revenue_minor: null, visitors: 120 })
    expect(world.gatewayCalls.map((c) => c.operation)).not.toContain(
      'analytics.revenue_attribution_last_entry_page',
    )
  })

  it('serves the read door: a private key gets the pages and never the revenue', async () => {
    world.apiKey = true
    const report = await send(
      'GET',
      `/v1/read/search-console/report?${RANGE}`,
      undefined,
      undefined,
      app,
      {
        authorization: `Bearer ${API_KEY}`,
      },
    )
    expect(report.status).toBe(200)
    const res = await send(
      'GET',
      `/v1/read/search-console/landing-pages?${RANGE}`,
      undefined,
      undefined,
      app,
      {
        authorization: `Bearer ${API_KEY}`,
      },
    )
    expect(res.status).toBe(200)
    expect(((await res.json()) as { revenue_available: boolean }).revenue_available).toBe(false)
  })
})

describe('a session filter', () => {
  // Google's rows are per query, page, country and device, not per visit, so
  // there is nothing for a session filter to select. A read that answered as if
  // one had been applied would put Google's whole-site numbers under a filtered
  // heading, so both reads, on both doors, refuse it by name.
  const FILTERS = encodeURIComponent(
    JSON.stringify([{ dimension: 'country', operator: 'is', values: ['US'] }]),
  )

  it('is refused by name on the dashboard reads, never ignored', async () => {
    world.connection = stored()
    for (const path of ['report', 'landing-pages']) {
      const res = await send('GET', `${BASE}/${path}?${RANGE}&filters=${FILTERS}`, OWNER)
      expect(res.status, path).toBe(400)
      const body = (await res.json()) as { error: { code: string; message: string } }
      expect(body.error.code).toBe('VALIDATION_FAILED')
      expect(body.error.message).toBe('Search Console does not take a filter')
    }
    expect(world.gatewayCalls).toEqual([])
  })

  it('is refused by name on the read door', async () => {
    world.connection = stored()
    world.apiKey = true
    for (const path of ['report', 'landing-pages']) {
      const res = await send(
        'GET',
        `/v1/read/search-console/${path}?${RANGE}&filters=${FILTERS}`,
        undefined,
        undefined,
        app,
        { authorization: `Bearer ${API_KEY}` },
      )
      expect(res.status, path).toBe(400)
      const body = (await res.json()) as { error: { code: string; message: string } }
      expect(body.error.message).toBe('Search Console does not take a filter')
    }
    expect(world.gatewayCalls).toEqual([])
  })
})

describe("the caller's hang-up", () => {
  // The browser drops a read it no longer wants (a filter changed). Every
  // gateway call the read made is handed the request's own signal, so the
  // client stops them and their gateway slots are freed for the next burst.
  it('reaches every gateway call a read makes', async () => {
    world.connection = stored()
    const caller = new AbortController()
    const res = await app.fetch(
      new Request(`http://api.test${BASE}/report?${RANGE}&compare=true`, {
        headers: { 'x-test-user': VIEWER },
        signal: caller.signal,
      }),
    )
    expect(res.status).toBe(200)
    expect(world.callerSignals.length).toBeGreaterThan(0)
    expect(world.callerSignals.every((signal) => signal?.aborted === false)).toBe(true)
    caller.abort()
    expect(world.callerSignals.every((signal) => signal?.aborted === true)).toBe(true)
  })
})

describe('secrecy', () => {
  it('never put a token, the code or the client secret in a log line', () => {
    noSecret(JSON.stringify(captured.lines))
    noSecret(JSON.stringify(world.audits))
  })
})
