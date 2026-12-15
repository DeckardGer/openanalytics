import {
  buildGoogleAuthorizationUrl,
  classifyGoogleApiError,
  classifyGoogleTokenError,
  grantsSearchConsoleRead,
  joinLandingPages,
  normalizeSearchConsoleProperty,
  parseGoogleTokenResponse,
  parseSearchAnalyticsPage,
  parseSearchConsoleOAuthState,
  parseSearchConsoleSites,
  planSearchConsoleSync,
  previousSearchConsoleDayRange,
  propertyMatchScore,
  searchAnalyticsRequestBody,
  searchConsoleDayRange,
  searchConsoleHistoryFloor,
  searchConsolePagePath,
  searchConsoleToday,
  serializeSearchConsoleOAuthState,
  siteDomainHost,
  suggestSearchConsoleProperty,
} from '@openanalytics/domain'
import { describe, expect, it } from 'vitest'
import {
  countryResponse,
  deviceResponse,
  emptyResponse,
  invalidClientResponse,
  invalidGrantResponse,
  pageResponse,
  permissionDeniedResponse,
  queryPageResponse,
  quotaExceededResponse,
  sitesListResponse,
  tokenExchangeResponse,
  tokenRefreshResponse,
  totalsResponse,
} from '../support/google-search-console-fixtures.ts'

/**
 * Google Search Console, the pure half (Postgres 0053, ClickHouse 0032).
 * Each `it` names the fact from Google's documentation it pins.
 */

describe('OAuth', () => {
  it('asks for offline access to the read-only scope, with consent forced so a reconnect gets a refresh token', () => {
    const url = new URL(
      buildGoogleAuthorizationUrl({
        clientId: 'client-1.apps.googleusercontent.com',
        redirectUri: 'https://api.example.com/v1/marketing/search-console/oauth/callback',
        state: 'opaque-state',
      }),
    )
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'client-1.apps.googleusercontent.com',
      redirect_uri: 'https://api.example.com/v1/marketing/search-console/oauth/callback',
      response_type: 'code',
      scope: 'https://www.googleapis.com/auth/webmasters.readonly',
      access_type: 'offline',
      prompt: 'consent',
      state: 'opaque-state',
    })
  })

  it('round-trips a state and refuses anything it did not write', () => {
    const state = {
      siteId: '11111111-1111-4111-8111-111111111111',
      userId: 'user-1',
      expiresAt: 1_800_000_000_000,
      nonce: 'n'.repeat(32),
    }
    expect(parseSearchConsoleOAuthState(serializeSearchConsoleOAuthState(state))).toEqual(state)
    expect(parseSearchConsoleOAuthState('not json')).toBeNull()
    expect(
      parseSearchConsoleOAuthState(JSON.stringify({ s: 'x', u: 'u', e: 1, n: 'n' })),
    ).toBeNull()
    expect(
      parseSearchConsoleOAuthState(JSON.stringify({ s: state.siteId, u: 'u', e: 1, n: 'short' })),
    ).toBeNull()
  })

  it('reads a token response and the scopes Google actually granted', () => {
    expect(parseGoogleTokenResponse(tokenExchangeResponse)).toEqual({
      accessToken: tokenExchangeResponse.access_token,
      expiresIn: 3599,
      refreshToken: tokenExchangeResponse.refresh_token,
      scopes: ['https://www.googleapis.com/auth/webmasters.readonly'],
    })
    expect(parseGoogleTokenResponse(tokenRefreshResponse)?.refreshToken).toBeNull()
    expect(parseGoogleTokenResponse({ token_type: 'Bearer' })).toBeNull()
    expect(parseGoogleTokenResponse({ access_token: 'x y z with spaces' })).toBeNull()
    expect(grantsSearchConsoleRead(['https://www.googleapis.com/auth/webmasters'])).toBe(true)
    expect(grantsSearchConsoleRead(['openid', 'email'])).toBe(false)
  })

  it('reads invalid_grant (revoked, expired, Testing-app 7 days) as unauthorized and a bad client as misconfigured', () => {
    expect(classifyGoogleTokenError(400, invalidGrantResponse)).toBe('unauthorized')
    expect(classifyGoogleTokenError(401, invalidClientResponse)).toBe('misconfigured')
    expect(classifyGoogleTokenError(400, { error: 'unauthorized_client' })).toBe('misconfigured')
    expect(classifyGoogleTokenError(503, '<html>')).toBe('unavailable')
    expect(classifyGoogleTokenError(429, {})).toBe('rate_limited')
    expect(classifyGoogleTokenError(400, {})).toBe('invalid_response')
  })

  it('reads API errors from status and reason, never from the message', () => {
    expect(classifyGoogleApiError(429, quotaExceededResponse)).toBe('rate_limited')
    // Google has sent quota errors as 403 with a usageLimits reason too.
    expect(
      classifyGoogleApiError(403, {
        error: { code: 403, errors: [{ reason: 'quotaExceeded' }] },
      }),
    ).toBe('rate_limited')
    expect(classifyGoogleApiError(403, permissionDeniedResponse)).toBe('forbidden')
    expect(classifyGoogleApiError(401, { error: { status: 'UNAUTHENTICATED' } })).toBe(
      'unauthorized',
    )
    expect(classifyGoogleApiError(500, 'oops')).toBe('unavailable')
    expect(classifyGoogleApiError(400, { error: { status: 'INVALID_ARGUMENT' } })).toBe(
      'invalid_response',
    )
  })
})

describe('properties', () => {
  it('lists verified website properties only, each once, sorted', () => {
    const parsed = parseSearchConsoleSites(sitesListResponse)
    expect(parsed).toEqual({
      ok: true,
      properties: [
        {
          siteUrl: 'http://example.com/',
          kind: 'url_prefix',
          permissionLevel: 'siteRestrictedUser',
        },
        {
          siteUrl: 'https://www.example.com/',
          kind: 'url_prefix',
          permissionLevel: 'siteFullUser',
        },
        { siteUrl: 'sc-domain:example.com', kind: 'domain', permissionLevel: 'siteOwner' },
      ],
    })
    expect(parseSearchConsoleSites({})).toEqual({ ok: true, properties: [] })
    expect(parseSearchConsoleSites({ siteEntry: 'x' })).toEqual({ ok: false })
  })

  it('accepts Domain and URL-prefix properties and nothing else', () => {
    expect(normalizeSearchConsoleProperty('sc-domain:example.com')?.kind).toBe('domain')
    expect(normalizeSearchConsoleProperty('https://www.example.com/blog/')?.kind).toBe('url_prefix')
    expect(normalizeSearchConsoleProperty('https://www.example.com')).toBeNull()
    expect(normalizeSearchConsoleProperty('https://www.example.com/?x=1')).toBeNull()
    expect(normalizeSearchConsoleProperty('sc-domain:not a host')).toBeNull()
    expect(normalizeSearchConsoleProperty('ftp://example.com/')).toBeNull()
    expect(normalizeSearchConsoleProperty('sc-creator-profile:tiktok.com/user/x')).toBeNull()
  })

  it('prefers the Domain property, then an https prefix on a site host', () => {
    const hosts = ['www.example.com'].map((d) => siteDomainHost(d) as string)
    expect(propertyMatchScore('sc-domain:example.com', hosts)).toBe(2)
    expect(propertyMatchScore('https://www.example.com/', hosts)).toBe(1)
    expect(propertyMatchScore('https://other.test/', hosts)).toBe(0)
    const parsed = parseSearchConsoleSites(sitesListResponse)
    if (!parsed.ok) throw new Error('fixture')
    expect(suggestSearchConsoleProperty(parsed.properties, hosts)).toBe('sc-domain:example.com')
    const prefixes = parsed.properties.filter((p) => p.kind === 'url_prefix')
    expect(suggestSearchConsoleProperty(prefixes, ['www.example.com', 'example.com'])).toBe(
      'https://www.example.com/',
    )
    expect(suggestSearchConsoleProperty(parsed.properties, ['unrelated.test'])).toBeNull()
    expect(siteDomainHost('*.Example.com')).toBe('example.com')
    expect(siteDomainHost('https://shop.example.com:8443/x')).toBe('shop.example.com')
  })
})

describe('search analytics rows', () => {
  it('reads every dataset shape into one row type', () => {
    const totals = parseSearchAnalyticsPage(totalsResponse, { dataset: 'totals', day: null })
    expect(totals).toMatchObject({ ok: true, skipped: 0 })
    if (!totals.ok) throw new Error('parse')
    expect(totals.rows[0]).toEqual({
      date: '2026-12-10',
      query: '',
      page: '',
      country: '',
      device: '',
      clicks: 120,
      impressions: 4000,
      position: 8.25,
    })

    const pages = parseSearchAnalyticsPage(pageResponse, { dataset: 'page', day: '2026-12-10' })
    if (!pages.ok) throw new Error('parse')
    expect(pages.rows.map((r) => [r.date, r.page])).toEqual([
      ['2026-12-10', 'https://www.example.com/'],
      ['2026-12-10', 'https://www.example.com/blog/privacy'],
      ['2026-12-10', 'http://example.com/blog/privacy?ref=x'],
    ])

    const both = parseSearchAnalyticsPage(queryPageResponse, {
      dataset: 'query_page',
      day: '2026-12-10',
    })
    if (!both.ok) throw new Error('parse')
    expect(both.rows[0]).toMatchObject({
      query: 'open analytics',
      page: 'https://www.example.com/',
    })

    const countries = parseSearchAnalyticsPage(countryResponse, {
      dataset: 'country',
      day: '2026-12-10',
    })
    if (!countries.ok) throw new Error('parse')
    expect(countries.rows.map((r) => r.country)).toEqual(['USA', 'NLD'])

    const devices = parseSearchAnalyticsPage(deviceResponse, {
      dataset: 'device',
      day: '2026-12-10',
    })
    if (!devices.ok) throw new Error('parse')
    expect(devices.rows.map((r) => r.device)).toEqual(['desktop', 'mobile'])
  })

  it('reads an absent rows member as no data, and a malformed one as a failure', () => {
    expect(
      parseSearchAnalyticsPage(emptyResponse, { dataset: 'query', day: '2026-12-10' }),
    ).toEqual({
      ok: true,
      rows: [],
      skipped: 0,
    })
    expect(parseSearchAnalyticsPage({ rows: {} }, { dataset: 'query', day: '2026-12-10' }).ok).toBe(
      false,
    )
    expect(parseSearchAnalyticsPage('html', { dataset: 'query', day: '2026-12-10' }).ok).toBe(false)
  })

  it('skips and counts rows it cannot place', () => {
    const parsed = parseSearchAnalyticsPage(
      {
        rows: [
          { keys: ['a', 'b'], clicks: 1, impressions: 1, position: 1 },
          { keys: ['q'], clicks: -1, impressions: 1, position: 1 },
          { keys: [5], clicks: 1, impressions: 1, position: 1 },
          { keys: ['q'], clicks: 1.4, impressions: 9.6 },
        ],
      },
      { dataset: 'query', day: '2026-12-10' },
    )
    expect(parsed).toMatchObject({ ok: true, skipped: 3 })
    if (!parsed.ok) throw new Error('parse')
    expect(parsed.rows).toEqual([
      expect.objectContaining({ query: 'q', clicks: 1, impressions: 10, position: 0 }),
    ])
  })

  it('asks for final web data, aggregated as Search Console does, 25,000 rows a page', () => {
    expect(
      searchAnalyticsRequestBody({
        dataset: 'query_page',
        startDate: '2026-12-10',
        endDate: '2026-12-10',
        startRow: 25_000,
      }),
    ).toEqual({
      startDate: '2026-12-10',
      endDate: '2026-12-10',
      dimensions: ['query', 'page'],
      type: 'web',
      dataState: 'final',
      aggregationType: 'auto',
      rowLimit: 25_000,
      startRow: 25_000,
    })
  })
})

describe('sync planning', () => {
  it('counts days in Pacific time', () => {
    // 07:00 UTC on 15 Dec is 23:00 on 14 Dec in Los Angeles.
    expect(searchConsoleToday(new Date('2026-12-15T07:00:00Z'))).toBe('2026-12-14')
    expect(searchConsoleToday(new Date('2026-12-15T09:00:00Z'))).toBe('2026-12-15')
  })

  it('reaches back sixteen calendar months', () => {
    expect(searchConsoleHistoryFloor('2026-12-15')).toBe('2025-08-15')
    expect(searchConsoleHistoryFloor('2026-06-30')).toBe('2025-02-28')
  })

  it('starts a first sync at the newest final day and works back', () => {
    expect(
      planSearchConsoleSync({
        today: '2026-12-15',
        latest: '2026-12-12',
        syncedThrough: null,
        backfillCursor: null,
        budget: 3,
      }),
    ).toEqual({
      recent: [],
      backfill: ['2026-12-12', '2026-12-11', '2026-12-10'],
      backfillRemaining: true,
    })
    expect(
      planSearchConsoleSync({
        today: '2026-12-15',
        latest: null,
        syncedThrough: null,
        backfillCursor: null,
        budget: 14,
      }),
    ).toEqual({ recent: [], backfill: [], backfillRemaining: false })
  })

  it('reads new days first, then spends what is left on history', () => {
    expect(
      planSearchConsoleSync({
        today: '2026-12-15',
        latest: '2026-12-12',
        syncedThrough: '2026-12-10',
        backfillCursor: '2026-11-01',
        budget: 4,
      }),
    ).toEqual({
      recent: ['2026-12-11', '2026-12-12'],
      backfill: ['2026-10-31', '2026-10-30'],
      backfillRemaining: true,
    })
  })

  it('stops at the floor and says the history is done', () => {
    expect(
      planSearchConsoleSync({
        today: '2026-12-15',
        latest: '2026-12-12',
        syncedThrough: '2026-12-12',
        backfillCursor: '2025-08-16',
        budget: 14,
      }),
    ).toEqual({ recent: [], backfill: ['2025-08-15'], backfillRemaining: false })
    expect(
      planSearchConsoleSync({
        today: '2026-12-15',
        latest: '2026-12-12',
        syncedThrough: '2026-12-12',
        backfillCursor: '2025-08-15',
        budget: 14,
      }),
    ).toEqual({ recent: [], backfill: [], backfillRemaining: false })
  })

  it('cuts a dashboard range into the days it covers, and the same length before it', () => {
    const range = searchConsoleDayRange({
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-08T00:00:00.000Z',
      timezone: 'UTC',
    })
    expect(range).toEqual({ fromDay: '2026-12-01', toDay: '2026-12-07' })
    expect(previousSearchConsoleDayRange(range)).toEqual({
      fromDay: '2026-11-24',
      toDay: '2026-11-30',
    })
  })
})

describe('landing pages', () => {
  it('groups URLs by path, re-weights position by impressions and joins visitors and revenue', () => {
    expect(searchConsolePagePath('https://www.example.com/blog/x?utm=1#top')).toBe('/blog/x')
    expect(searchConsolePagePath('mailto:x')).toBeNull()

    const rows = joinLandingPages({
      pages: [
        { page: 'https://www.example.com/', clicks: 60, impressions: 1500, position: 3 },
        { page: 'https://www.example.com/blog/privacy', clicks: 20, impressions: 800, position: 6 },
        { page: 'http://example.com/blog/privacy?ref=x', clicks: 5, impressions: 200, position: 9 },
      ],
      visitorsByPath: new Map([['/', 400]]),
      revenueByPath: new Map([['/blog/privacy', { revenueMinor: 5000, orders: 2 }]]),
      limit: 10,
    })
    expect(rows).toEqual([
      {
        path: '/',
        topUrl: 'https://www.example.com/',
        urls: 1,
        clicks: 60,
        impressions: 1500,
        ctr: 0.04,
        position: 3,
        visitors: 400,
        revenueMinor: 0,
        orders: 0,
      },
      {
        path: '/blog/privacy',
        topUrl: 'https://www.example.com/blog/privacy',
        urls: 2,
        clicks: 25,
        impressions: 1000,
        ctr: 0.025,
        position: 6.6,
        visitors: 0,
        revenueMinor: 5000,
        orders: 2,
      },
    ])
  })

  it('leaves visitors and revenue null when they were not read', () => {
    const [row] = joinLandingPages({
      pages: [{ page: 'https://www.example.com/', clicks: 1, impressions: 0, position: null }],
      visitorsByPath: null,
      revenueByPath: null,
      limit: 1,
    })
    expect(row).toMatchObject({
      visitors: null,
      revenueMinor: null,
      orders: null,
      ctr: null,
      position: null,
    })
  })
})
