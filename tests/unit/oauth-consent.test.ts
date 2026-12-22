import { createAuth, memoryAdapter } from '@openanalytics/auth'
import { createHash, randomBytes } from 'node:crypto'
import { beforeEach, describe, expect, it } from 'vitest'

/**
 * No grant without a consent screen, driven through the real handler.
 *
 * `better-auth`'s MCP plugin brings its own `GET /mcp/authorize`, which mints a
 * code with no consent step unless the *client* asks for one, and an `after`
 * hook that finishes a login-interrupted authorization through the same code.
 * Client registration is anonymous (ADR-0047), so either one let any website
 * take a token for every scope from a signed-in user who followed a link.
 */

const BASE = 'https://api.test'
const REDIRECT = 'https://client.test/cb'
const CONSENT = `${BASE}/oauth/consent`
const CREDENTIALS = { email: 'person@example.test', password: 'a-long-enough-password' }
const SCOPE = 'analytics:read share:write offline_access'

type Row = Record<string, unknown>

function cookiesOf(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ')
}

describe('OAuth consent', () => {
  let db: Record<string, Row[]>
  let auth: ReturnType<typeof createAuth>
  let verifier: string
  let query: string

  const get = (path: string, cookie = '') =>
    auth.handler(new Request(`${BASE}${path}`, { headers: { cookie } }))
  const postJson = (path: string, body: Row, cookie = '') =>
    auth.handler(
      new Request(`${BASE}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: BASE, cookie },
        body: JSON.stringify(body),
      }),
    )
  const postForm = (path: string, body: Record<string, string>) =>
    auth.handler(
      new Request(`${BASE}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(body),
      }),
    )

  beforeEach(async () => {
    db = {
      user: [],
      session: [],
      account: [],
      verification: [],
      oauthApplication: [],
      oauthAccessToken: [],
      oauthConsent: [],
      deviceCode: [],
    }
    auth = createAuth({
      database: memoryAdapter(db),
      secret: randomBytes(32).toString('base64url'),
      baseURL: BASE,
      productName: 'Acme Metrics',
      trustedOrigins: ['https://app.test'],
      requireEmailVerification: false,
      sendVerificationEmail: async () => {},
      loginPage: 'https://app.test/login',
      consentPage: CONSENT,
    })
    await postJson('/api/auth/sign-up/email', { ...CREDENTIALS, name: 'Person' })
    // The row `POST /v1/oauth/register` writes for an anonymous caller.
    db['oauthApplication']?.push({
      id: 'app_1',
      clientId: 'dcr_client',
      name: 'Some client',
      type: 'public',
      disabled: false,
      redirectUrls: REDIRECT,
      metadata: null,
      clientSecret: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    verifier = randomBytes(32).toString('base64url')
    query = new URLSearchParams({
      client_id: 'dcr_client',
      redirect_uri: REDIRECT,
      response_type: 'code',
      scope: SCOPE,
      state: 'state-1',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    }).toString()
  })

  async function signIn(cookie = ''): Promise<Response> {
    return postJson('/api/auth/sign-in/email', CREDENTIALS, cookie)
  }

  it('has no authorize endpoint that skips consent', async () => {
    const cookie = cookiesOf(await signIn())

    const res = await get(`/api/auth/mcp/authorize?${query}`, cookie)

    expect(res.headers.get('location') ?? '').not.toContain('code=')
    expect(res.status).toBe(404)
  })

  it('sends a signed-in user to the consent page', async () => {
    const cookie = cookiesOf(await signIn())

    const res = await get(`/api/auth/oauth2/authorize?${query}`, cookie)

    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toMatch(new RegExp(`^${CONSENT}\\?consent_code=`, 'u'))
  })

  it('sends a user who had to log in first to the consent page, not back to the client', async () => {
    const interrupted = await get(`/api/auth/oauth2/authorize?${query}`)
    expect(interrupted.headers.get('location')).toContain('https://app.test/login')

    const res = await signIn(cookiesOf(interrupted))

    const location = res.headers.get('location') ?? ''
    expect(location.startsWith(REDIRECT)).toBe(false)
    expect(location.startsWith(`${CONSENT}?consent_code=`)).toBe(true)
  })

  it('advertises the authorize endpoint that asks, in both discovery documents', async () => {
    for (const document of ['oauth-authorization-server', 'openid-configuration']) {
      const metadata = (await (await get(`/api/auth/.well-known/${document}`)).json()) as Row
      expect(metadata['authorization_endpoint'], document).toBe(`${BASE}/api/auth/oauth2/authorize`)
    }
  })

  it('still grants, exchanges and refreshes once the user approves', async () => {
    const cookie = cookiesOf(await signIn())
    const authorize = await get(`/api/auth/oauth2/authorize?${query}`, cookie)
    const consentCode = new URL(authorize.headers.get('location') ?? '').searchParams.get(
      'consent_code',
    )
    const consent = await postJson(
      '/api/auth/oauth2/consent',
      { accept: true, consent_code: consentCode },
      cookie,
    )
    const { redirectURI } = (await consent.json()) as { redirectURI: string }
    const callback = new URL(redirectURI)
    expect(callback.searchParams.get('state')).toBe('state-1')

    // `/mcp/token` is the token endpoint the RFC 8414 document advertises.
    const exchanged = await postForm('/api/auth/mcp/token', {
      grant_type: 'authorization_code',
      code: callback.searchParams.get('code') ?? '',
      client_id: 'dcr_client',
      redirect_uri: REDIRECT,
      code_verifier: verifier,
    })
    expect(exchanged.status).toBe(200)
    const token = (await exchanged.json()) as { scope: string; refresh_token: string }
    expect(token.scope).toBe(SCOPE)

    const refreshed = await postForm('/api/auth/mcp/token', {
      grant_type: 'refresh_token',
      refresh_token: token.refresh_token,
      client_id: 'dcr_client',
    })
    expect(refreshed.status).toBe(200)
  })
})
