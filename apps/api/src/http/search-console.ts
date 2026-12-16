import { randomBytes } from 'node:crypto'
import { ApiError } from '@openanalytics/contracts'
import type { Auth } from '@openanalytics/auth'
import {
  SEARCH_CONSOLE_OAUTH_STATE_AAD,
  SEARCH_CONSOLE_OAUTH_STATE_TTL_MINUTES,
  SEARCH_CONSOLE_REPORT_DIMENSIONS,
  buildGoogleAuthorizationUrl,
  normalizeSearchConsoleProperty,
  parseSearchConsoleOAuthState,
  propertyMatchScore,
  searchConsoleCredentialAad,
  serializeSearchConsoleOAuthState,
  siteDomainHost,
  suggestSearchConsoleProperty,
  type SearchConsoleProperty,
  type SearchConsoleReportDimension,
} from '@openanalytics/domain'
import type { CredentialVault, GoogleSearchConsoleClient } from '@openanalytics/integrations'
import {
  deleteSearchConsoleConnection,
  getMembership,
  getSiteBasics,
  listSiteDomains,
  readSearchConsoleConnection,
  recordSearchConsoleSync,
  saveSearchConsoleAuthorization,
  selectSearchConsoleProperty,
  writeAudit,
  type Database,
  type SearchConsoleConnectionRecord,
} from '@openanalytics/postgres'
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import type { AnalyticsService } from '../analytics/service.ts'
import type { SearchConsoleReadConnection } from '../analytics/search-console.ts'
import { parseCompare, parseLimit, parseRange, refuseFilters } from './analytics.ts'
import {
  requireAnalyticsAccess,
  servesRevenue,
  siteMembership,
  type ApiVariables,
} from './middleware.ts'

/**
 * Google Search Console (Postgres 0053, ClickHouse 0032): the connection, the
 * OAuth flow and the two reads.
 *
 * **Off unless configured.** Nothing here is mounted unless the deployment
 * has `GOOGLE_SEARCH_CONSOLE_CLIENT_ID`, `_SECRET` and a credential keyring:
 * every path answers `404`, which the dashboard reads as "not offered here",
 * and nothing is sent to Google.
 *
 * **The connection is owner-only and session-only.** Connecting decides whose
 * Google account's view of the site this install holds a grant for, so an
 * admin and a viewer get 403, and no OAuth grant (MCP) reaches it: there is
 * no `GRANT_WRITE_ALLOWLIST` row.
 *
 * **And the Google account is one owner's, not the site's.** The stored token
 * reads every property the person who authorized it can read, most of which
 * have nothing to do with this site. So the property list and the property
 * pick are for that person only (`authorized_by_user_id`): another owner sees
 * the status and can disconnect, or connect their own Google account, which
 * replaces the grant and makes the connection theirs. When the authorizer
 * stops being an owner of the site the row and its token are deleted with
 * their ownership, by a trigger on `site_members` (migration 0053). The two reads are for every member (they
 * are Google's numbers about search, not money), except the revenue beside a
 * landing page, which is the owner's like every revenue read — and, for an
 * application, only when its grant carries `revenue:read` (`servesRevenue`).
 *
 * **The OAuth flow.** `POST .../authorize` makes an encrypted state that names
 * the site and the user, and returns Google's consent URL. Google sends the
 * browser back to the callback, which runs ahead of the session guard (it
 * answers with a redirect, never a JSON 401), reads the session itself, and
 * refuses a state that is not this user's, is for a site they no longer own,
 * or is older than fifteen minutes. The code is exchanged once; the refresh
 * token is encrypted bound to the site, and the access token that came with it
 * is used for one property list and dropped.
 *
 * **Secrets never come out.** No response, audit row or log line carries the
 * refresh token, an access token, the code or the client secret. Google's own
 * messages are never copied either: they name the account and the property.
 * Errors are categories.
 *
 * **Under `/marketing/`**, like Meta Ads, because content blockers drop
 * requests whose URL contains `/ads/`.
 */

type Env = { Variables: ApiVariables }

export const SEARCH_CONSOLE_CALLBACK_PATH = '/marketing/search-console/oauth/callback'
const BASE = '/sites/:site_id/marketing/search-console'

export interface SearchConsoleConfig {
  readonly vault: CredentialVault
  readonly client: GoogleSearchConsoleClient
  readonly clientId: string
  /** `{AUTH_BASE_URL}/v1/marketing/search-console/oauth/callback`, registered with Google. */
  readonly redirectUri: string
  /** The dashboard's origin, where the callback sends the browser back. */
  readonly appBaseUrl: string
  readonly now?: () => Date
}

export interface SearchConsoleRoutesDeps {
  readonly db: Database
  readonly config: SearchConsoleConfig
  /** Present only with a query gateway; the reads mount with it. */
  readonly analytics?: AnalyticsService
}

/**
 * The wire shape of a connection. Names every field it returns; never the
 * token, and never who authorized it: only whether that is the person asking.
 */
export function searchConsoleConnectionJson(
  row: SearchConsoleConnectionRecord,
  viewerUserId: string,
) {
  return {
    status: row.status,
    property: row.property,
    permission_level: row.permissionLevel,
    connected_at: row.connectedAt.toISOString(),
    last_attempted_at: row.lastAttemptedAt?.toISOString() ?? null,
    last_synced_at: row.lastSyncedAt?.toISOString() ?? null,
    next_sync_at: row.nextSyncAt.toISOString(),
    synced_through: row.syncedThrough,
    history_from: row.backfillCursor,
    history_complete: row.backfillComplete,
    last_error: row.lastError,
    authorized_by_you: row.authorizedByUserId === viewerUserId,
  }
}

/** What a read needs from the connection: active or stopped, with a property. */
export async function readSearchConsoleForRead(
  db: Database,
  siteId: string,
): Promise<SearchConsoleReadConnection | null> {
  const row = await readSearchConsoleConnection(db, siteId)
  if (row === null || row.property === null || row.status === 'needs_property') return null
  return {
    status: row.status,
    property: row.property,
    syncedThrough: row.syncedThrough,
    historyFrom: row.backfillCursor,
    historyComplete: row.backfillComplete,
    lastError: row.lastError,
  }
}

export function parseSearchConsoleDimension(
  query: Record<string, string | undefined>,
): SearchConsoleReportDimension {
  const raw = query['dimension'] ?? 'query'
  if ((SEARCH_CONSOLE_REPORT_DIMENSIONS as readonly string[]).includes(raw)) {
    return raw as SearchConsoleReportDimension
  }
  throw new ApiError('VALIDATION_FAILED', 'dimension must be query, page, country or device', {
    details: { issues: [{ path: 'dimension', message: 'must be query, page, country or device' }] },
  })
}

export function parseSearchConsolePage(query: Record<string, string | undefined>): string | null {
  const raw = query['page']
  if (raw === undefined || raw === '') return null
  if (raw.length > 2048) {
    throw new ApiError('VALIDATION_FAILED', 'page must be at most 2048 characters', {
      details: { issues: [{ path: 'page', message: 'must be at most 2048 characters' }] },
    })
  }
  return raw
}

function rejectBadRange(range: { from: string; to: string }) {
  if (Date.parse(range.to) <= Date.parse(range.from)) {
    throw new ApiError('VALIDATION_FAILED', 'range must be half-open with from < to', {
      details: { issues: [{ path: 'from', message: 'must be before to' }] },
    })
  }
}

const requireOwner: MiddlewareHandler<Env> = async (c, next) => {
  if (c.get('membership').role !== 'owner') {
    throw new ApiError('FORBIDDEN', 'Only a site owner can manage Google Search Console')
  }
  await next()
}

/** The site's hosts, for matching properties to it. */
async function siteHosts(db: Database, siteId: string): Promise<string[]> {
  const domains = await listSiteDomains(db, siteId)
  return [...new Set(domains.map(siteDomainHost).filter((host): host is string => host !== null))]
}

export function createSearchConsoleRoutes(deps: SearchConsoleRoutesDeps): Hono<Env> {
  const { db, config } = deps
  const now = config.now ?? (() => new Date())
  const app = new Hono<Env>()

  /**
   * A fresh access token from the stored grant, or the error to answer with.
   * Google refusing the grant marks the connection `needs_reconnect` here too,
   * so the settings card says so without waiting for the worker.
   */
  const accessTokenFor = async (
    c: Context<Env>,
    row: SearchConsoleConnectionRecord,
  ): Promise<string> => {
    const decrypted = config.vault.decrypt(
      row.encryptedRefreshToken,
      searchConsoleCredentialAad({ siteId: row.siteId }),
    )
    if (!decrypted.ok) {
      c.get('logger')?.error('search_console_token_undecryptable', {
        site_id: row.siteId,
        reason: decrypted.reason,
      })
      throw new ApiError(
        'SERVICE_UNAVAILABLE',
        'This deployment cannot read the stored Google grant',
      )
    }
    const refreshed = await config.client.refreshAccessToken(decrypted.plaintext)
    if (refreshed.ok) return refreshed.accessToken
    c.get('logger')?.warn('search_console_refresh_failed', {
      site_id: row.siteId,
      reason: refreshed.reason,
      detail: refreshed.detail,
    })
    if (refreshed.reason === 'unauthorized' || refreshed.reason === 'scope_missing') {
      if (row.property !== null) {
        await recordSearchConsoleSync(db, {
          siteId: row.siteId,
          connectedAt: row.connectedAt,
          property: row.property,
          at: now(),
          error: refreshed.reason,
          nextSyncAt: row.nextSyncAt,
        })
      }
      throw new ApiError(
        'SEARCH_CONSOLE_RECONNECT_REQUIRED',
        'Google no longer accepts this connection. Connect Google Search Console again.',
      )
    }
    throw new ApiError('PROVIDER_UNAVAILABLE', 'Google did not answer usefully', {
      details: { provider: 'google', reason: refreshed.reason, retryable: true },
    })
  }

  const listProperties = async (
    c: Context<Env>,
    row: SearchConsoleConnectionRecord,
  ): Promise<SearchConsoleProperty[]> => {
    const accessToken = await accessTokenFor(c, row)
    const listed = await config.client.listProperties(accessToken)
    if (listed.ok) return listed.properties
    c.get('logger')?.warn('search_console_properties_failed', {
      site_id: row.siteId,
      reason: listed.reason,
      detail: listed.detail,
    })
    if (listed.reason === 'unauthorized') {
      throw new ApiError(
        'SEARCH_CONSOLE_RECONNECT_REQUIRED',
        'Google no longer accepts this connection. Connect Google Search Console again.',
      )
    }
    throw new ApiError('PROVIDER_UNAVAILABLE', 'Google did not answer usefully', {
      details: { provider: 'google', reason: listed.reason, retryable: true },
    })
  }

  const connected = async (siteId: string) => {
    const row = await readSearchConsoleConnection(db, siteId)
    if (row === null) {
      throw new ApiError('NOT_FOUND', 'This site has no Google Search Console connection')
    }
    return row
  }

  /**
   * The connection, for the one person who may look through its Google
   * account. Refused before anything is decrypted or sent to Google.
   */
  const connectedByCaller = async (c: Context<Env>) => {
    const row = await connected(c.get('membership').siteId)
    if (row.authorizedByUserId !== c.get('user').id) {
      throw new ApiError(
        'FORBIDDEN',
        'Only the owner who connected this Google account can choose its property. Connect your own Google account to replace it.',
      )
    }
    return row
  }

  app.use(`${BASE}/connection`, siteMembership(db), requireOwner)
  app.use(`${BASE}/authorize`, siteMembership(db), requireOwner)
  app.use(`${BASE}/properties`, siteMembership(db), requireOwner)

  app.get(`${BASE}/connection`, async (c) => {
    const { siteId } = c.get('membership')
    const row = await readSearchConsoleConnection(db, siteId)
    return c.json(
      row === null
        ? { status: 'not_connected' }
        : searchConsoleConnectionJson(row, c.get('user').id),
    )
  })

  app.post(`${BASE}/authorize`, async (c) => {
    const { siteId } = c.get('membership')
    const site = await getSiteBasics(db, siteId)
    if (!site || site.status === 'deleting' || site.status === 'deleted') {
      throw new ApiError('SITE_NOT_FOUND', 'No such site')
    }
    const state = config.vault.encrypt(
      serializeSearchConsoleOAuthState({
        siteId,
        userId: c.get('user').id,
        expiresAt: now().getTime() + SEARCH_CONSOLE_OAUTH_STATE_TTL_MINUTES * 60_000,
        nonce: randomBytes(18).toString('base64url'),
      }),
      SEARCH_CONSOLE_OAUTH_STATE_AAD,
    ).stored
    c.get('logger')?.info('search_console_authorize_started', { site_id: siteId })
    return c.json({
      authorization_url: buildGoogleAuthorizationUrl({
        clientId: config.clientId,
        redirectUri: config.redirectUri,
        state,
      }),
    })
  })

  app.get(`${BASE}/properties`, async (c) => {
    const { siteId } = c.get('membership')
    const row = await connectedByCaller(c)
    const [properties, hosts] = await Promise.all([listProperties(c, row), siteHosts(db, siteId)])
    return c.json({
      properties: properties.map((property) => ({
        site_url: property.siteUrl,
        kind: property.kind,
        permission_level: property.permissionLevel,
        matches_site: propertyMatchScore(property.siteUrl, hosts) > 0,
      })),
      suggested: suggestSearchConsoleProperty(properties, hosts),
      selected: row.property,
    })
  })

  app.put(`${BASE}/connection`, async (c) => {
    const { siteId } = c.get('membership')
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      throw new ApiError('VALIDATION_FAILED', 'A JSON request body is required')
    }
    const raw =
      typeof body === 'object' && body !== null && !Array.isArray(body)
        ? (body as Record<string, unknown>)['property']
        : undefined
    const property = normalizeSearchConsoleProperty(raw)
    if (property === null) {
      throw new ApiError(
        'VALIDATION_FAILED',
        'The property is not a Search Console website property',
        {
          details: {
            issues: [
              {
                field: 'property',
                code: 'invalid',
                message: 'A property is sc-domain: and a domain, or an http(s) URL ending in /.',
              },
            ],
          },
        },
      )
    }
    const row = await connectedByCaller(c)
    const properties = await listProperties(c, row)
    const match = properties.find((p) => p.siteUrl === property.siteUrl)
    if (match === undefined) {
      throw new ApiError('VALIDATION_FAILED', 'This Google account cannot read that property', {
        details: {
          issues: [
            {
              field: 'property',
              code: 'not_accessible',
              message: 'Pick one of the properties this Google account can read.',
            },
          ],
        },
      })
    }
    const saved = await selectSearchConsoleProperty(db, {
      siteId,
      property: match.siteUrl,
      permissionLevel: match.permissionLevel,
      actorUserId: c.get('user').id,
      now: now(),
    })
    if (saved === null) {
      throw new ApiError('NOT_FOUND', 'This site has no Google Search Console connection')
    }
    return c.json(searchConsoleConnectionJson(saved, c.get('user').id))
  })

  app.delete(`${BASE}/connection`, async (c) => {
    const { siteId } = c.get('membership')
    const removed = await deleteSearchConsoleConnection(db, {
      siteId,
      actorUserId: c.get('user').id,
    })
    if (!removed.deleted) {
      throw new ApiError('NOT_FOUND', 'This site has no Google Search Console connection')
    }
    // After the commit, so the token is gone here whatever Google says.
    const decrypted = config.vault.decrypt(
      removed.encryptedRefreshToken,
      searchConsoleCredentialAad({ siteId }),
    )
    const revoked = decrypted.ok ? await config.client.revoke(decrypted.plaintext) : false
    c.get('logger')?.info('search_console_disconnected', { site_id: siteId, revoked })
    return c.body(null, 204)
  })

  if (deps.analytics) {
    const service = deps.analytics
    app.use(`${BASE}/report`, siteMembership(db), requireAnalyticsAccess(db))
    app.use(`${BASE}/landing-pages`, siteMembership(db), requireAnalyticsAccess(db))
    // Google's rows are per query, page, country and device, not per visit, so
    // neither read can apply a session filter, and neither ignores one: both
    // refuse it by name, after the membership check.
    for (const path of ['report', 'landing-pages']) {
      app.use(`${BASE}/${path}`, async (c, next) => {
        refuseFilters(c.req.query(), 'Search Console')
        await next()
      })
    }

    app.get(`${BASE}/report`, async (c) => {
      const { siteId } = c.get('membership')
      const query = c.req.query()
      const range = parseRange(query)
      rejectBadRange(range)
      return c.json(
        await service.searchConsoleReport({
          siteId,
          cacheEpoch: c.get('siteCacheEpoch'),
          connection: await readSearchConsoleForRead(db, siteId),
          ...range,
          dimension: parseSearchConsoleDimension(query),
          page: parseSearchConsolePage(query),
          compare: parseCompare(query),
          limit: parseLimit(query),
        }),
      )
    })

    app.get(`${BASE}/landing-pages`, async (c) => {
      const membership = c.get('membership')
      const query = c.req.query()
      const range = parseRange(query)
      rejectBadRange(range)
      return c.json(
        await service.searchConsoleLandingPages({
          siteId: membership.siteId,
          cacheEpoch: c.get('siteCacheEpoch'),
          connection: await readSearchConsoleForRead(db, membership.siteId),
          reportingCurrency: c.get('siteReportingCurrency'),
          ...range,
          limit: parseLimit(query),
          // The owner's, and through an application only when its grant
          // carries `revenue:read` as well: this route opens to a grant under
          // `analytics:read`, which is consent to Google's numbers and not to
          // the money beside them.
          withRevenue: servesRevenue(c),
        }),
      )
    })
  }

  return app
}

export type SearchConsoleCallbackOutcome =
  'connected' | 'choose_property' | 'denied' | 'scope_missing' | 'expired' | 'failed'

/**
 * The OAuth callback. Mounted ahead of the session guard: a browser coming
 * back from Google gets a redirect to the dashboard whatever happened, never
 * a JSON error, and never a page that repeats anything Google sent.
 */
export function createSearchConsoleCallbackRoutes(deps: {
  readonly db: Database
  readonly auth: Auth
  readonly config: SearchConsoleConfig
}): Hono<Env> {
  const { db, auth, config } = deps
  const now = config.now ?? (() => new Date())
  const app = new Hono<Env>()

  app.get(SEARCH_CONSOLE_CALLBACK_PATH, async (c) => {
    const back = (outcome: SearchConsoleCallbackOutcome, slug: string | null) => {
      const target =
        slug === null
          ? new URL('/dashboard', config.appBaseUrl)
          : new URL(`/dashboard/${encodeURIComponent(slug)}/settings`, config.appBaseUrl)
      if (slug !== null) target.searchParams.set('tab', 'integrations')
      target.searchParams.set('search_console', outcome)
      // The URL Google called carries the code: it is not repeated anywhere,
      // and the browser is not to send it as a referrer to the dashboard.
      c.header('referrer-policy', 'no-referrer')
      c.header('cache-control', 'no-store')
      return c.redirect(target.toString(), 302)
    }
    const logger = c.get('logger')

    const stateRaw = c.req.query('state')
    const decrypted =
      typeof stateRaw === 'string' && stateRaw.length <= 4096
        ? config.vault.decrypt(stateRaw, SEARCH_CONSOLE_OAUTH_STATE_AAD)
        : null
    const state = decrypted?.ok === true ? parseSearchConsoleOAuthState(decrypted.plaintext) : null
    if (state === null) {
      logger?.warn('search_console_callback_refused', { reason: 'state_invalid' })
      return back('failed', null)
    }
    const site = await getSiteBasics(db, state.siteId)
    const slug = site?.slug ?? null
    if (state.expiresAt < now().getTime()) {
      logger?.warn('search_console_callback_refused', {
        site_id: state.siteId,
        reason: 'state_expired',
      })
      return back('expired', slug)
    }

    // The session is read here because this route is outside the guard. The
    // state names who started the flow; anyone else holding the URL is refused.
    const session = await auth.api.getSession({ headers: c.req.raw.headers })
    if (!session?.user || session.user.id !== state.userId) {
      logger?.warn('search_console_callback_refused', {
        site_id: state.siteId,
        reason: 'session_mismatch',
      })
      return back('failed', slug)
    }
    const membership = await getMembership(db, { siteId: state.siteId, userId: session.user.id })
    if (
      membership === null ||
      membership.role !== 'owner' ||
      !site ||
      site.status === 'deleting' ||
      site.status === 'deleted'
    ) {
      logger?.warn('search_console_callback_refused', {
        site_id: state.siteId,
        reason: 'not_owner',
      })
      return back('failed', slug)
    }

    const error = c.req.query('error')
    if (error !== undefined) {
      // `access_denied` when the person declined. Google's value is not
      // repeated anywhere beyond this category.
      const denied = error === 'access_denied'
      logger?.info('search_console_callback_declined', {
        site_id: state.siteId,
        reason: denied ? 'access_denied' : 'provider_error',
      })
      return back(denied ? 'denied' : 'failed', slug)
    }
    const code = c.req.query('code')
    if (typeof code !== 'string' || code.length === 0 || code.length > 2048) {
      return back('failed', slug)
    }

    const exchanged = await config.client.exchangeCode({ code, redirectUri: config.redirectUri })
    if (!exchanged.ok) {
      await writeAudit(db, {
        action: 'site.search_console.connect_failed',
        actorUserId: session.user.id,
        siteId: state.siteId,
        targetType: 'search_console_connection',
        metadata: { outcome: exchanged.reason, detail: exchanged.detail },
      })
      logger?.warn('search_console_code_exchange_failed', {
        site_id: state.siteId,
        reason: exchanged.reason,
        detail: exchanged.detail,
      })
      return back(exchanged.reason === 'scope_missing' ? 'scope_missing' : 'failed', slug)
    }

    // Keep the property the site already reads when the new grant can still
    // read it: a reconnect after an expired token then goes straight back to
    // syncing. The access token is used for this one list and dropped.
    const existing = await readSearchConsoleConnection(db, state.siteId)
    let keepProperty: {
      property: string
      permissionLevel: SearchConsoleProperty['permissionLevel']
    } | null = null
    if (existing?.property) {
      const listed = await config.client.listProperties(exchanged.accessToken)
      const match = listed.ok
        ? listed.properties.find((p) => p.siteUrl === existing.property)
        : undefined
      if (match !== undefined) {
        keepProperty = { property: match.siteUrl, permissionLevel: match.permissionLevel }
      }
    }
    const encrypted = config.vault.encrypt(
      exchanged.refreshToken,
      searchConsoleCredentialAad({ siteId: state.siteId }),
    )
    const saved = await saveSearchConsoleAuthorization(db, {
      siteId: state.siteId,
      encryptedRefreshToken: encrypted.stored,
      keyVersion: encrypted.keyVersion,
      keepProperty,
      actorUserId: session.user.id,
      now: now(),
    })
    if (!saved.ok) return back('failed', slug)
    logger?.info('search_console_connected', {
      site_id: state.siteId,
      kept_property: keepProperty !== null,
    })
    return back(keepProperty !== null ? 'connected' : 'choose_property', slug)
  })

  return app
}
