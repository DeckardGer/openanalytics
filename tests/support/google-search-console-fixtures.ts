/**
 * Google Search Console response fixtures (Postgres 0053, ClickHouse 0032).
 *
 * Each body is the shape Google's reference documents for the call, with the
 * values a real response carries (doubles for clicks and impressions, an
 * average position with a fraction, `rows` absent on an empty answer, the
 * error envelopes the token endpoint and the APIs send). They are written from
 * the reference pages named beside each, not captured from a live account:
 * this repository holds no Google credential, and a captured body would carry
 * somebody's queries.
 */

/** A refresh token and an access token shaped like Google's, unmistakable in a log. */
export const GSC_REFRESH_TOKEN = '1//0g' + 'RefReshSeCrEt'.repeat(6)
export const GSC_ACCESS_TOKEN = 'ya29.a0' + 'AcCeSsSeCrEt'.repeat(8)
export const GSC_CLIENT_SECRET = 'GOCSPX-' + 'ClIeNtSeCrEt'.repeat(2)
export const GSC_AUTH_CODE = '4/0Ab' + 'AuThCoDe'.repeat(6)

/** Every secret above, for a test that greps a log or a response for them. */
export const GSC_SECRETS = [GSC_REFRESH_TOKEN, GSC_ACCESS_TOKEN, GSC_CLIENT_SECRET, GSC_AUTH_CODE]

/** `POST oauth2.googleapis.com/token`, `grant_type=authorization_code`, offline. */
export const tokenExchangeResponse = {
  access_token: GSC_ACCESS_TOKEN,
  expires_in: 3599,
  refresh_token: GSC_REFRESH_TOKEN,
  scope: 'https://www.googleapis.com/auth/webmasters.readonly',
  token_type: 'Bearer',
}

/** The same exchange after the person unticked the scope (granular consent). */
export const tokenExchangeWithoutScope = {
  access_token: GSC_ACCESS_TOKEN,
  expires_in: 3599,
  refresh_token: GSC_REFRESH_TOKEN,
  scope: 'openid',
  token_type: 'Bearer',
}

/** `grant_type=refresh_token`: no refresh token comes back. */
export const tokenRefreshResponse = {
  access_token: GSC_ACCESS_TOKEN,
  expires_in: 3599,
  scope: 'https://www.googleapis.com/auth/webmasters.readonly',
  token_type: 'Bearer',
}

/** What Google answers for a revoked, expired (Testing, 7 days) or displaced token. */
export const invalidGrantResponse = {
  error: 'invalid_grant',
  error_description: 'Token has been expired or revoked.',
}

/** A wrong client id or secret on this install. */
export const invalidClientResponse = {
  error: 'invalid_client',
  error_description: 'Unauthorized',
}

/** `GET /webmasters/v3/sites`. */
export const sitesListResponse = {
  siteEntry: [
    { siteUrl: 'sc-domain:example.com', permissionLevel: 'siteOwner' },
    { siteUrl: 'https://www.example.com/', permissionLevel: 'siteFullUser' },
    { siteUrl: 'http://example.com/', permissionLevel: 'siteRestrictedUser' },
    { siteUrl: 'https://other.test/', permissionLevel: 'siteUnverifiedUser' },
    {
      siteUrl: 'sc-creator-profile:tiktok.com/user/xyz',
      permissionLevel: 'siteOwner',
      platformProperty: { platform: 'tiktok', handle: 'xyz' },
    },
  ],
}

/** `searchAnalytics.query` grouped by `date` (the totals dataset). */
export const totalsResponse = {
  rows: [
    { keys: ['2026-12-10'], clicks: 120, impressions: 4000, ctr: 0.03, position: 8.25 },
    {
      keys: ['2026-12-11'],
      clicks: 80,
      impressions: 3500,
      ctr: 0.022857142857142857,
      position: 9.5,
    },
  ],
  responseAggregationType: 'byProperty',
}

/** Grouped by `query` for one day. */
export const queryResponse = {
  rows: [
    { keys: ['open analytics'], clicks: 50, impressions: 400, ctr: 0.125, position: 1.4 },
    {
      keys: ['privacy analytics'],
      clicks: 12,
      impressions: 900,
      ctr: 0.013333333333333334,
      position: 7.2,
    },
  ],
  responseAggregationType: 'byProperty',
}

/** Grouped by `page` for one day. */
export const pageResponse = {
  rows: [
    { keys: ['https://www.example.com/'], clicks: 60, impressions: 1500, ctr: 0.04, position: 3.1 },
    {
      keys: ['https://www.example.com/blog/privacy'],
      clicks: 20,
      impressions: 800,
      ctr: 0.025,
      position: 6.0,
    },
    {
      keys: ['http://example.com/blog/privacy?ref=x'],
      clicks: 5,
      impressions: 200,
      ctr: 0.025,
      position: 9.0,
    },
  ],
  responseAggregationType: 'byPage',
}

/** Grouped by `query` and `page` for one day. */
export const queryPageResponse = {
  rows: [
    {
      keys: ['open analytics', 'https://www.example.com/'],
      clicks: 48,
      impressions: 390,
      ctr: 0.12307692307692308,
      position: 1.3,
    },
  ],
  responseAggregationType: 'byPage',
}

/** Grouped by `country`: ISO 3166-1 alpha-3, lower case, as Google sends it. */
export const countryResponse = {
  rows: [
    { keys: ['usa'], clicks: 70, impressions: 2100, ctr: 0.03333333333333333, position: 5.5 },
    { keys: ['nld'], clicks: 10, impressions: 300, ctr: 0.03333333333333333, position: 4.0 },
  ],
  responseAggregationType: 'byProperty',
}

/** Grouped by `device`: upper case, as Google sends it. */
export const deviceResponse = {
  rows: [
    { keys: ['DESKTOP'], clicks: 55, impressions: 1600, ctr: 0.034375, position: 4.2 },
    { keys: ['MOBILE'], clicks: 25, impressions: 900, ctr: 0.027777777777777776, position: 6.8 },
  ],
  responseAggregationType: 'byProperty',
}

/** A day with no data: Google omits `rows`. */
export const emptyResponse = { responseAggregationType: 'byProperty' }

/** The load quota: HTTP 429 with the Google API error envelope. */
export const quotaExceededResponse = {
  error: {
    code: 429,
    message: 'Search Analytics load quota exceeded for sc-domain:example.com.',
    errors: [{ message: 'quota exceeded', domain: 'usageLimits', reason: 'quotaExceeded' }],
    status: 'RESOURCE_EXHAUSTED',
  },
}

/** The account lost access to the property. */
export const permissionDeniedResponse = {
  error: {
    code: 403,
    message: "User does not have sufficient permission for site 'sc-domain:example.com'.",
    errors: [{ message: 'forbidden', domain: 'global', reason: 'forbidden' }],
    status: 'PERMISSION_DENIED',
  },
}

/** A full page: 25,000 rows, so the client asks for the next. */
export function fullQueryPage(offset: number) {
  return {
    rows: Array.from({ length: 25_000 }, (_, i) => ({
      keys: [`query ${String(offset + i)}`],
      clicks: 1,
      impressions: 10,
      ctr: 0.1,
      position: 12,
    })),
    responseAggregationType: 'byProperty',
  }
}
