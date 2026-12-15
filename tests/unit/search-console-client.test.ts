import { createGoogleSearchConsoleClient } from '@openanalytics/integrations'
import { describe, expect, it } from 'vitest'
import {
  GSC_ACCESS_TOKEN,
  GSC_AUTH_CODE,
  GSC_CLIENT_SECRET,
  GSC_REFRESH_TOKEN,
  GSC_SECRETS,
  emptyResponse,
  fullQueryPage,
  invalidClientResponse,
  invalidGrantResponse,
  permissionDeniedResponse,
  queryResponse,
  quotaExceededResponse,
  sitesListResponse,
  tokenExchangeResponse,
  tokenExchangeWithoutScope,
  tokenRefreshResponse,
} from '../support/google-search-console-fixtures.ts'

/**
 * The Google client for Search Console (Postgres 0053, ClickHouse 0032).
 *
 * - Secrets travel in a POST form body or the Authorization header, never in
 *   a URL, and no outcome ever carries one.
 * - Search Analytics pages by 25,000 and stops at the 50,000-row daily cap.
 * - Every failure is a category with a detail built from status and code.
 */

interface Call {
  readonly url: string
  readonly method: string
  readonly headers: Record<string, string>
  readonly body: string
}

function fakeFetch(responses: Array<{ status?: number; body: unknown } | Error>) {
  const calls: Call[] = []
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value
    })
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers,
      body: typeof init?.body === 'string' ? init.body : '',
    })
    const next = responses.shift()
    if (next === undefined) throw new Error('no more responses')
    if (next instanceof Error) throw next
    return new Response(typeof next.body === 'string' ? next.body : JSON.stringify(next.body), {
      status: next.status ?? 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  return { impl, calls }
}

const config = { clientId: 'client-1.apps.googleusercontent.com', clientSecret: GSC_CLIENT_SECRET }

function noSecret(value: unknown) {
  const text = JSON.stringify(value)
  for (const secret of GSC_SECRETS) expect(text).not.toContain(secret)
  expect(text).not.toContain('SeCrEt')
}

function noSecretInUrls(calls: readonly Call[]) {
  for (const call of calls) {
    for (const secret of GSC_SECRETS) expect(call.url).not.toContain(secret)
  }
}

describe('OAuth calls', () => {
  it('exchanges a code in a form body and returns the refresh token', async () => {
    const { impl, calls } = fakeFetch([{ body: tokenExchangeResponse }])
    const client = createGoogleSearchConsoleClient(config, impl)
    const result = await client.exchangeCode({
      code: GSC_AUTH_CODE,
      redirectUri: 'https://api.example.com/cb',
    })
    expect(result).toEqual({
      ok: true,
      refreshToken: GSC_REFRESH_TOKEN,
      accessToken: GSC_ACCESS_TOKEN,
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('https://oauth2.googleapis.com/token')
    expect(calls[0]?.method).toBe('POST')
    expect(calls[0]?.headers['content-type']).toBe('application/x-www-form-urlencoded')
    expect(Object.fromEntries(new URLSearchParams(calls[0]?.body))).toEqual({
      client_id: config.clientId,
      client_secret: GSC_CLIENT_SECRET,
      code: GSC_AUTH_CODE,
      redirect_uri: 'https://api.example.com/cb',
      grant_type: 'authorization_code',
    })
    noSecretInUrls(calls)
  })

  it('refuses a grant without the Search Console scope', async () => {
    const { impl } = fakeFetch([{ body: tokenExchangeWithoutScope }])
    const result = await createGoogleSearchConsoleClient(config, impl).exchangeCode({
      code: GSC_AUTH_CODE,
      redirectUri: 'https://api.example.com/cb',
    })
    expect(result).toEqual({
      ok: false,
      reason: 'scope_missing',
      detail: 'code exchange granted no Search Console scope',
    })
  })

  it('refreshes, and reads invalid_grant as unauthorized without repeating Google’s words', async () => {
    const ok = fakeFetch([{ body: tokenRefreshResponse }])
    expect(
      await createGoogleSearchConsoleClient(config, ok.impl).refreshAccessToken(GSC_REFRESH_TOKEN),
    ).toEqual({ ok: true, accessToken: GSC_ACCESS_TOKEN })
    expect(new URLSearchParams(ok.calls[0]?.body).get('grant_type')).toBe('refresh_token')
    noSecretInUrls(ok.calls)

    const refused = fakeFetch([{ status: 400, body: invalidGrantResponse }])
    const result = await createGoogleSearchConsoleClient(config, refused.impl).refreshAccessToken(
      GSC_REFRESH_TOKEN,
    )
    expect(result).toEqual({
      ok: false,
      reason: 'unauthorized',
      detail: 'token refresh responded 400 (invalid_grant)',
    })
    expect(JSON.stringify(result)).not.toContain('expired or revoked')
    noSecret(result)
  })

  it('names a wrong client as misconfigured', async () => {
    const { impl } = fakeFetch([{ status: 401, body: invalidClientResponse }])
    expect(
      await createGoogleSearchConsoleClient(config, impl).refreshAccessToken(GSC_REFRESH_TOKEN),
    ).toMatchObject({ ok: false, reason: 'misconfigured' })
  })

  it('revokes with the token in the body', async () => {
    const { impl, calls } = fakeFetch([{ body: '' }])
    expect(await createGoogleSearchConsoleClient(config, impl).revoke(GSC_REFRESH_TOKEN)).toBe(true)
    expect(calls[0]?.url).toBe('https://oauth2.googleapis.com/revoke')
    expect(new URLSearchParams(calls[0]?.body).get('token')).toBe(GSC_REFRESH_TOKEN)
    const failed = fakeFetch([new Error(`connect ECONNREFUSED ${GSC_REFRESH_TOKEN}`)])
    expect(
      await createGoogleSearchConsoleClient(config, failed.impl).revoke(GSC_REFRESH_TOKEN),
    ).toBe(false)
  })
})

describe('Search Console API calls', () => {
  it('lists properties with the access token in the header', async () => {
    const { impl, calls } = fakeFetch([{ body: sitesListResponse }])
    const result = await createGoogleSearchConsoleClient(config, impl).listProperties(
      GSC_ACCESS_TOKEN,
    )
    expect(result.ok && result.properties.map((p) => p.siteUrl)).toEqual([
      'http://example.com/',
      'https://www.example.com/',
      'sc-domain:example.com',
    ])
    expect(calls[0]).toMatchObject({
      url: 'https://www.googleapis.com/webmasters/v3/sites',
      method: 'GET',
    })
    expect(calls[0]?.headers['authorization']).toBe(`Bearer ${GSC_ACCESS_TOKEN}`)
    noSecretInUrls(calls)
  })

  it('queries one dataset for one day, addressed by the encoded property', async () => {
    const { impl, calls } = fakeFetch([{ body: queryResponse }])
    const result = await createGoogleSearchConsoleClient(config, impl).query({
      accessToken: GSC_ACCESS_TOKEN,
      property: 'sc-domain:example.com',
      dataset: 'query',
      startDate: '2026-12-10',
      endDate: '2026-12-10',
    })
    expect(result).toMatchObject({ ok: true, pages: 1, capped: false, skipped: 0 })
    expect(result.ok && result.rows.map((r) => [r.date, r.query, r.clicks])).toEqual([
      ['2026-12-10', 'open analytics', 50],
      ['2026-12-10', 'privacy analytics', 12],
    ])
    expect(calls[0]?.url).toBe(
      'https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Aexample.com/searchAnalytics/query',
    )
    expect(JSON.parse(calls[0]?.body ?? '{}')).toMatchObject({
      startDate: '2026-12-10',
      endDate: '2026-12-10',
      dimensions: ['query'],
      startRow: 0,
      rowLimit: 25_000,
    })
  })

  it('pages by 25,000 and stops at the 50,000-row daily cap', async () => {
    const { impl, calls } = fakeFetch([{ body: fullQueryPage(0) }, { body: fullQueryPage(25_000) }])
    const result = await createGoogleSearchConsoleClient(config, impl).query({
      accessToken: GSC_ACCESS_TOKEN,
      property: 'https://www.example.com/',
      dataset: 'query',
      startDate: '2026-12-10',
      endDate: '2026-12-10',
    })
    expect(result).toMatchObject({ ok: true, pages: 2, capped: true })
    expect(result.ok && result.rows).toHaveLength(50_000)
    expect(calls.map((c) => (JSON.parse(c.body) as { startRow: number }).startRow)).toEqual([
      0, 25_000,
    ])
  })

  it('reads an empty day as no rows after one request', async () => {
    const { impl, calls } = fakeFetch([{ body: emptyResponse }])
    const result = await createGoogleSearchConsoleClient(config, impl).query({
      accessToken: GSC_ACCESS_TOKEN,
      property: 'sc-domain:example.com',
      dataset: 'page',
      startDate: '2026-12-10',
      endDate: '2026-12-10',
    })
    expect(result).toEqual({ ok: true, rows: [], skipped: 0, pages: 1, capped: false })
    expect(calls).toHaveLength(1)
  })

  it('reads quota, permission and transport failures as categories that carry no secret and no property', async () => {
    const input = {
      accessToken: GSC_ACCESS_TOKEN,
      property: 'sc-domain:example.com',
      dataset: 'query' as const,
      startDate: '2026-12-10',
      endDate: '2026-12-10',
    }
    const quota = await createGoogleSearchConsoleClient(
      config,
      fakeFetch([{ status: 429, body: quotaExceededResponse }]).impl,
    ).query(input)
    expect(quota).toEqual({
      ok: false,
      reason: 'rate_limited',
      detail: 'search analytics responded 429 (RESOURCE_EXHAUSTED)',
    })
    const denied = await createGoogleSearchConsoleClient(
      config,
      fakeFetch([{ status: 403, body: permissionDeniedResponse }]).impl,
    ).query(input)
    expect(denied).toMatchObject({ ok: false, reason: 'forbidden' })
    const down = await createGoogleSearchConsoleClient(
      config,
      fakeFetch([new Error(`fetch failed for ${GSC_ACCESS_TOKEN}`)]).impl,
    ).query(input)
    expect(down).toEqual({
      ok: false,
      reason: 'unavailable',
      detail: 'search analytics request did not complete',
    })
    const notJson = await createGoogleSearchConsoleClient(
      config,
      fakeFetch([{ body: '<html>' }]).impl,
    ).query(input)
    expect(notJson).toMatchObject({ ok: false, reason: 'invalid_response' })
    for (const outcome of [quota, denied, down, notJson]) {
      noSecret(outcome)
      expect(JSON.stringify(outcome)).not.toContain('example.com')
    }
  })
})
