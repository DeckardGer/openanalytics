import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createClient } from '@clickhouse/client'
import { migrateClickHouse } from '@openanalytics/clickhouse'
import {
  FILTER_DIMENSIONS,
  MAX_SOURCE_TUPLES,
  normalizeFilters,
  operatorsFor,
  resolveChannelFilters,
  sessionMatchesFilters,
  type AnalyticsFilter,
  type FilterDimension,
  type FilterSubject,
  type FilterSubjectEvent,
  type SessionColumnDimension,
} from '@openanalytics/domain'
import { createCapturedLogger } from '@openanalytics/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHttpClickHouseReader } from '../../apps/query-gateway/src/clickhouse-http.ts'
import { findOperation } from '../../apps/query-gateway/src/operations.ts'
import type { QueryParameterValue } from '../../apps/query-gateway/src/clickhouse.ts'

/**
 * The rich filter grammar, proven with data.
 *
 * One small site is seeded with sessions chosen to disagree with each other on
 * every dimension, and every clause the grammar can spell is then asked of the
 * real statements on a real ClickHouse. The expected answer is never written
 * by hand: it is `sessionMatchesFilters` — the domain's executable definition
 * of what a clause means — applied to the same sessions. So this suite fails
 * when the SQL and the rule disagree, in either direction, for any dimension
 * and operator.
 *
 * What it proves that the in-process suites cannot:
 *
 *   1. **Every dimension × operator selects the sessions the rule says.**
 *   2. **A filter selects sessions and the report counts everything they did**
 *      — for the event-scoped dimensions too: `page is /pricing` returns the
 *      other pages those sessions viewed, and `page is not /pricing` returns
 *      only sessions that never viewed it.
 *   3. **The selection is per canonical session, not per tab**: a page viewed
 *      in one tab qualifies the events of the other.
 *   4. **A value is data.** `%`, `_`, a quote and a backslash in a `contains`
 *      value match themselves and nothing else.
 *   5. **Retracted sessions, other sites and hintless events stay out.**
 *
 * Skipped without TEST_CLICKHOUSE_URL; CI always provides one.
 */

const URL_ = process.env['TEST_CLICKHOUSE_URL']
const USERNAME = process.env['TEST_CLICKHOUSE_USER'] ?? 'default'
const PASSWORD = process.env['TEST_CLICKHOUSE_PASSWORD'] ?? ''

const describeIfClickHouse = URL_ ? describe : describe.skip

const MIGRATIONS_DIR = fileURLToPath(
  new URL('../../packages/clickhouse/migrations/', import.meta.url),
)

const FROM = '2026-08-10T00:00:00.000Z'
const TO = '2026-08-11T00:00:00.000Z'

interface SeedEvent extends FilterSubjectEvent {
  /** `YYYY-MM-DD HH:MM:SS.mmm`, UTC. */
  readonly at: string
  /** Which of the session's hints the event was sent under. */
  readonly hint: string
  readonly visitor?: string
}

interface SeedSession {
  readonly id: string
  readonly start: string
  readonly hints: readonly string[]
  readonly engaged: 0 | 1
  readonly attributes: Readonly<Partial<Record<SessionColumnDimension, string>>>
  readonly events: readonly SeedEvent[]
  /**
   * Set on the sessions of a cookie visitor, who can be recognised across
   * days: the anonymous id carries the stable `v_` prefix, and the type is
   * what the first-seen record makes of it over the range. Every other
   * session here is a cookieless one, which is `unknown`.
   */
  readonly visitorType?: 'new' | 'returning'
}

const pv = (at: string, hint: string, pagePath: string, hostname = 'example.com'): SeedEvent => ({
  type: 'page_view',
  datacenterSource: hint === 'h-direct' ? 'dbip' : '',
  at,
  hint,
  pagePath,
  hostname,
})

const ev = (
  at: string,
  hint: string,
  name: string,
  properties: Record<string, unknown> = {},
  type: 'custom_event' | 'conversion' = 'custom_event',
): SeedEvent => ({ type, at, hint, name, properties })

/**
 * The sessions. Each one exists to make at least one clause true that is false
 * for most of the others.
 */
const SESSIONS: readonly SeedSession[] = [
  {
    id: 'organic',
    start: '2026-08-10 09:00:00.000',
    hints: ['h-organic'],
    engaged: 1,
    // A cookie visitor whose first session this is.
    visitorType: 'new',
    attributes: {
      referrer_domain: 'google.com',
      country: 'US',
      city: 'New York',
      device_type: 'desktop',
      browser: 'Chrome',
      os: 'macOS',
      entry_page: '/',
      exit_page: '/pricing',
    },
    events: [
      pv('2026-08-10 09:00:00.000', 'h-organic', '/'),
      pv('2026-08-10 09:01:00.000', 'h-organic', '/pricing'),
      ev('2026-08-10 09:02:00.000', 'h-organic', 'signup', { plan: 'pro', seats: 3 }),
    ],
  },
  {
    id: 'direct',
    start: '2026-08-10 10:00:00.000',
    hints: ['h-direct'],
    engaged: 0,
    attributes: {
      country: 'DE',
      city: 'Berlin',
      device_type: 'mobile',
      browser: 'Safari',
      os: 'iOS',
      entry_page: '/blog/launch',
      exit_page: '/blog/launch',
    },
    events: [pv('2026-08-10 10:00:00.000', 'h-direct', '/blog/launch', 'blog.example.com')],
  },
  {
    id: 'newsletter',
    start: '2026-08-10 11:00:00.000',
    hints: ['h-news'],
    engaged: 1,
    attributes: {
      utm_source: 'Newsletter',
      utm_medium: 'email',
      utm_campaign: 'spring-2026',
      utm_term: 'analytics',
      utm_content: 'hero-button',
      country: 'GB',
      city: 'London',
      device_type: 'desktop',
      browser: 'Firefox',
      os: 'Windows',
      entry_page: '/',
      exit_page: '/pricing',
    },
    events: [
      pv('2026-08-10 11:00:00.000', 'h-news', '/'),
      pv('2026-08-10 11:01:00.000', 'h-news', '/docs/install'),
      pv('2026-08-10 11:02:00.000', 'h-news', '/pricing'),
      ev('2026-08-10 11:03:00.000', 'h-news', 'signup', { plan: 'free' }),
      ev('2026-08-10 11:04:00.000', 'h-news', 'purchase', { amount: 49 }, 'conversion'),
    ],
  },
  {
    id: 'social',
    start: '2026-08-10 12:00:00.000',
    hints: ['h-social'],
    engaged: 0,
    // A cookie visitor who was here the week before (seeded in `beforeAll`).
    visitorType: 'returning',
    attributes: {
      referrer_domain: 'x.com',
      country: 'US',
      city: 'San Francisco',
      device_type: 'mobile',
      browser: 'Chrome',
      os: 'Android',
      entry_page: '/pricing',
      exit_page: '/pricing',
    },
    events: [pv('2026-08-10 12:00:00.000', 'h-social', '/pricing')],
  },
  {
    id: 'paid',
    start: '2026-08-10 13:00:00.000',
    hints: ['h-paid'],
    engaged: 1,
    attributes: {
      referrer_domain: 'google.com',
      utm_source: 'google',
      utm_medium: 'cpc',
      utm_campaign: 'Brand_Search',
      country: 'FR',
      city: 'Paris',
      device_type: 'tablet',
      browser: 'Safari',
      os: 'iOS',
      entry_page: '/',
      exit_page: '/signup',
    },
    events: [
      pv('2026-08-10 13:00:00.000', 'h-paid', '/'),
      pv('2026-08-10 13:01:00.000', 'h-paid', '/signup', 'app.example.com'),
      ev('2026-08-10 13:02:00.000', 'h-paid', 'signup', { plan: 'pro' }),
      // The shape another feature's events arrive in: any custom event name
      // is a filter value, with no list of them anywhere.
      ev('2026-08-10 13:03:00.000', 'h-paid', 'outbound_click', { href: 'https://x.test/a_b' }),
    ],
  },
  {
    // Two tabs, one session: /pricing was viewed in the second tab only.
    id: 'two-tabs',
    start: '2026-08-10 14:00:00.000',
    hints: ['h-tab-a', 'h-tab-b'],
    engaged: 1,
    attributes: {
      referrer_domain: 'news.ycombinator.com',
      country: 'DE',
      city: 'Munich',
      device_type: 'desktop',
      browser: 'Edge',
      os: 'Windows',
      entry_page: '/a',
      exit_page: '/pricing',
    },
    events: [
      pv('2026-08-10 14:00:00.000', 'h-tab-a', '/a'),
      pv('2026-08-10 14:01:00.000', 'h-tab-b', '/pricing'),
      pv('2026-08-10 14:02:00.000', 'h-tab-a', '/100%_off'),
    ],
  },
  {
    // Began the day before the range and has one event inside it. It is not a
    // session OF the range, but its in-range events belong to it.
    id: 'carried-in',
    start: '2026-08-09 23:50:00.000',
    hints: ['h-carried'],
    engaged: 1,
    attributes: {
      referrer_domain: 'duckduckgo.com',
      country: 'CA',
      city: 'Toronto',
      device_type: 'desktop',
      browser: 'Firefox',
      os: 'Linux',
      entry_page: '/before',
      exit_page: '/late',
    },
    events: [
      pv('2026-08-09 23:50:00.000', 'h-carried', '/before'),
      pv('2026-08-10 00:05:00.000', 'h-carried', '/late'),
    ],
  },
  {
    // Begins inside the range and views the page that qualifies it AFTER the
    // range ends. It is a session of the range, and it viewed /after-midnight.
    id: 'carried-out',
    start: '2026-08-10 23:55:00.000',
    hints: ['h-out'],
    engaged: 1,
    attributes: {
      referrer_domain: 'bing.com',
      country: 'JP',
      city: 'Tokyo',
      device_type: 'desktop',
      browser: 'Chrome',
      os: 'Windows',
      entry_page: '/x',
      exit_page: '/after-midnight',
    },
    events: [
      pv('2026-08-10 23:55:00.000', 'h-out', '/x'),
      pv('2026-08-11 00:10:00.000', 'h-out', '/after-midnight'),
    ],
  },
  // One tab left open and come back to, twice: three canonical sessions, split
  // by the 30-minute rule, under ONE client hint. The tracker's heartbeats
  // keep the hint alive while the page stays visible, so the hint outlasts the
  // sessions it was sent under. A hint is therefore not a session: each event
  // belongs to the session that was running when it happened.
  {
    id: 'idle-first',
    start: '2026-08-10 16:00:00.000',
    hints: ['h-idle'],
    engaged: 1,
    attributes: {
      country: 'NL',
      city: 'Amsterdam',
      device_type: 'desktop',
      browser: 'Chrome',
      os: 'macOS',
      entry_page: '/first-visit',
      exit_page: '/shared-page',
    },
    events: [
      pv('2026-08-10 16:00:00.000', 'h-idle', '/first-visit'),
      pv('2026-08-10 16:02:00.000', 'h-idle', '/shared-page'),
    ],
  },
  {
    id: 'idle-second',
    start: '2026-08-10 17:00:00.000',
    hints: ['h-idle'],
    engaged: 1,
    attributes: {
      country: 'NL',
      city: 'Amsterdam',
      device_type: 'desktop',
      browser: 'Chrome',
      os: 'macOS',
      entry_page: '/second-visit',
      exit_page: '/second-visit',
    },
    events: [
      pv('2026-08-10 17:00:00.000', 'h-idle', '/second-visit'),
      ev('2026-08-10 17:01:00.000', 'h-idle', 'resumed', { after: 'idle' }),
    ],
  },
  {
    // The third visit also opens a second tab, so it carries a hint of its
    // own beside the shared one.
    id: 'idle-third',
    start: '2026-08-10 18:10:00.000',
    hints: ['h-idle', 'h-idle-tab'],
    engaged: 1,
    attributes: {
      country: 'NL',
      city: 'Amsterdam',
      device_type: 'desktop',
      browser: 'Chrome',
      os: 'macOS',
      entry_page: '/shared-page',
      exit_page: '/third-visit',
    },
    events: [
      pv('2026-08-10 18:10:00.000', 'h-idle', '/shared-page'),
      pv('2026-08-10 18:11:00.000', 'h-idle-tab', '/third-visit'),
    ],
  },
]

const inRange = (at: string): boolean => {
  const iso = `${at.replace(' ', 'T')}Z`
  return iso >= FROM && iso < TO
}

const subjectOf = (session: SeedSession): FilterSubject => ({
  attributes: session.attributes,
  events: session.events,
  visitorType: session.visitorType,
})

/** `v_…` for a cookie visitor, a plain id for a cookieless one. */
const anonymousIdOf = (session: SeedSession): string =>
  session.visitorType === undefined ? `v-${session.id}` : `v_${session.id}`

/** The sessions a filter set selects, by the domain's rule. */
function selected(filters: readonly AnalyticsFilter[]): readonly SeedSession[] {
  return SESSIONS.filter((session) => sessionMatchesFilters(subjectOf(session), filters))
}

/** What every filtered read should then report, derived from the seed. */
function expectation(filters: readonly AnalyticsFilter[]) {
  const sessions = selected(filters)
  const events = sessions.flatMap((session) => session.events.filter((event) => inRange(event.at)))
  const pages = new Map<string, number>()
  for (const event of events) {
    if (event.type !== 'page_view') continue
    pages.set(event.pagePath ?? '', (pages.get(event.pagePath ?? '') ?? 0) + 1)
  }
  return {
    // A session read counts the sessions that BEGAN in the range.
    sessionsStarted: sessions.filter((session) => inRange(session.start)).map((s) => s.id),
    events: events.length,
    pageviews: events.filter((event) => event.type === 'page_view').length,
    pages,
  }
}

/** One probe per dimension: a value some session has, and a fragment of one. */
const PROBES: Record<FilterDimension, { is: string[]; contains: string[] }> = {
  referrer_domain: { is: ['google.com'], contains: ['GOOGLE', 'ycombinator'] },
  channel: { is: ['organic_search', 'paid'], contains: [] },
  utm_source: { is: ['Newsletter'], contains: ['newsl'] },
  utm_medium: { is: ['cpc', 'email'], contains: ['MAIL'] },
  utm_campaign: { is: ['spring-2026'], contains: ['brand_'] },
  utm_term: { is: ['analytics'], contains: ['lytic'] },
  utm_content: { is: ['hero-button'], contains: ['HERO'] },
  country: { is: ['DE', 'FR'], contains: ['u'] },
  city: { is: ['New York'], contains: ['san ', 'new'] },
  device_type: { is: ['mobile'], contains: ['top'] },
  browser: { is: ['Safari'], contains: ['fire'] },
  os: { is: ['iOS', 'Android'], contains: ['win'] },
  entry_page: { is: ['/'], contains: ['/BLOG'] },
  exit_page: { is: ['/pricing'], contains: ['sign'] },
  page: { is: ['/pricing'], contains: ['/DOCS', '/blog'] },
  hostname: { is: ['app.example.com'], contains: ['BLOG.'] },
  event: { is: ['signup'], contains: ['OUTBOUND'] },
  visitor_type: { is: ['new', 'returning'], contains: [] },
  datacenter: { is: ['marked'], contains: [] },
}

describeIfClickHouse('rich filters on the gateway', () => {
  const url = URL_ as string
  const database = `richflt_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let client: ReturnType<typeof createClient>
  const site = randomUUID()
  const otherSite = randomUUID()

  const reader = createHttpClickHouseReader({
    url,
    database,
    username: USERNAME,
    password: PASSWORD,
  })

  const run = async (
    operationId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>[]> => {
    const operation = findOperation(operationId)
    if (!operation) throw new Error(`no such operation ${operationId}`)
    const parameters = operation.bindParams(input) as Record<string, QueryParameterValue>
    const result = await reader.query({
      sql: operation.sql,
      parameters,
      signal: new AbortController().signal,
      queryId: randomUUID(),
      settings: { max_execution_time: 20, max_result_rows: 200_000, result_overflow_mode: 'throw' },
    })
    return [...result.rows]
  }

  /** A filter set as the api would hand it over: normalized, channels resolved. */
  const resolve = async (filters: readonly AnalyticsFilter[]) => {
    const rows = await run('analytics.session_source_tuples', {
      site_id: site,
      from: '2026-08-09T00:00:00.000Z',
      to: TO,
    })
    expect(rows.length).toBeLessThanOrEqual(MAX_SOURCE_TUPLES)
    return resolveChannelFilters(
      normalizeFilters(filters),
      rows.map((row) => ({
        referrerDomain: String(row['referrer_domain']),
        utmSource: String(row['utm_source']),
        utmMedium: String(row['utm_medium']),
      })),
    )
  }

  const read = async (filters: readonly AnalyticsFilter[]) => {
    const bound = await resolve(filters)
    const params = { site_id: site, from: FROM, to: TO, filters: bound }
    const [sessions, overview, pages] = await Promise.all([
      run('analytics.filtered_sessions_hour', { ...params, timezone: 'UTC' }),
      run('analytics.filtered_overview_hour', params),
      run('analytics.filtered_pages_hour', { ...params, limit: 100 }),
    ])
    return {
      sessions: sessions.reduce((sum, row) => sum + Number(row['sessions']), 0),
      events: Number(overview[0]?.['events'] ?? 0),
      pageviews: Number(overview[0]?.['pageviews'] ?? 0),
      pages: new Map(pages.map((row) => [String(row['page_path']), Number(row['views'])])),
    }
  }

  const check = async (filters: readonly AnalyticsFilter[]) => {
    const want = expectation(filters)
    const got = await read(filters)
    const label = JSON.stringify(filters)
    expect(got.sessions, `sessions for ${label}`).toBe(want.sessionsStarted.length)
    expect(got.events, `events for ${label}`).toBe(want.events)
    expect(got.pageviews, `pageviews for ${label}`).toBe(want.pageviews)
    expect(got.pages, `pages for ${label}`).toEqual(want.pages)
    return want
  }

  const factRow = (siteId: string, session: SeedSession, over: Record<string, unknown> = {}) => ({
    site_id: siteId,
    session_id: `sess-${session.id}`,
    version: 1,
    visitor_id: anonymousIdOf(session),
    user_id: '',
    anonymous_id: anonymousIdOf(session),
    session_hint: session.hints[0] ?? '',
    midnight_bridged: 0,
    session_start: session.start,
    session_end: session.events.at(-1)?.at ?? session.start,
    pageviews: session.events.filter((event) => event.type === 'page_view').length,
    engaged: session.engaged,
    active_duration_ms: 1000,
    session_duration_ms: 60_000,
    entry_page_path: session.attributes.entry_page ?? '',
    exit_page_path: session.attributes.exit_page ?? '',
    referrer_domain: session.attributes.referrer_domain ?? '',
    utm_source: session.attributes.utm_source ?? '',
    utm_medium: session.attributes.utm_medium ?? '',
    utm_campaign: session.attributes.utm_campaign ?? '',
    utm_term: session.attributes.utm_term ?? '',
    utm_content: session.attributes.utm_content ?? '',
    device_type: session.attributes.device_type ?? '',
    browser: session.attributes.browser ?? '',
    os: session.attributes.os ?? '',
    country: session.attributes.country ?? '',
    city: session.attributes.city ?? '',
    session_hints: session.hints,
    finalized: 0,
    retracted: 0,
    computed_at: '2026-08-11 01:00:00.000',
    ...over,
  })

  const rawRow = (siteId: string, session: SeedSession, event: SeedEvent) => ({
    schema_version: 1,
    site_id: siteId,
    event_id: randomUUID(),
    batch_id: 'b',
    type: event.type,
    name: event.type === 'page_view' ? '' : (event.name ?? ''),
    origin: 'live',
    occurred_at: event.at,
    received_at: event.at,
    accepted_at: event.at,
    clock_skewed: 0,
    ingest_generation: 1,
    billing_user_id: randomUUID(),
    billing_assignment_version: 1,
    usage_window_start: '2026-08-01 00:00:00.000',
    billing_grace: 0,
    billable: 1,
    anonymous_id: event.visitor ?? anonymousIdOf(session),
    session_id: event.hint,
    user_id: '',
    page_url:
      event.type === 'page_view'
        ? `https://${event.hostname ?? 'example.com'}${event.pagePath}`
        : '',
    page_path: event.pagePath ?? '',
    datacenter_source: event.datacenterSource ?? '',
    referrer_domain: session.attributes.referrer_domain ?? '',
    utm_source: session.attributes.utm_source ?? '',
    utm_medium: session.attributes.utm_medium ?? '',
    utm_campaign: session.attributes.utm_campaign ?? '',
    country: session.attributes.country ?? '',
    city: session.attributes.city ?? '',
    device_type: session.attributes.device_type ?? '',
    browser: session.attributes.browser ?? '',
    os: session.attributes.os ?? '',
    properties: JSON.stringify(event.properties ?? {}),
  })

  it('excludes marked sessions reversibly and selects a hosting source', async () => {
    for (const value of ['dbip', 'marked']) {
      const only = await check([{ dimension: 'datacenter', operator: 'is', values: [value] }])
      expect(only.pageviews).toBe(1)
      await check([{ dimension: 'datacenter', operator: 'is_not', values: [value] }])
    }
  })

  beforeAll(async () => {
    const { logger } = createCapturedLogger()
    await migrateClickHouse({
      url,
      username: USERNAME,
      password: PASSWORD,
      database,
      directory: MIGRATIONS_DIR,
      logger,
    })
    client = createClient({
      url,
      username: USERNAME,
      password: PASSWORD,
      database,
      clickhouse_settings: { async_insert: 0, wait_for_async_insert: 1 },
    })

    const ghost: SeedSession = {
      id: 'ghost',
      start: '2026-08-10 15:00:00.000',
      hints: ['h-ghost'],
      engaged: 1,
      attributes: { referrer_domain: 'google.com', country: 'US', entry_page: '/', exit_page: '/' },
      events: [pv('2026-08-10 15:00:00.000', 'h-ghost', '/pricing')],
    }
    // The same hint string on another site: a site-scoped HMAC cannot collide
    // in production, so this is the harshest version of the isolation check.
    const stranger: SeedSession = { ...SESSIONS[0]!, id: 'stranger' }

    await client.insert({
      table: 'session_facts_versions',
      values: [
        ...SESSIONS.map((session) => factRow(site, session)),
        // Live, then retracted by a later version. argMax-then-filter drops it,
        // a pre-filter would resurrect version 1.
        factRow(site, ghost),
        factRow(site, ghost, { version: 2, retracted: 1 }),
        factRow(otherSite, stranger),
        // The earlier visit that makes `social` a returning visitor: the
        // same cookie id, a week before the range.
        factRow(
          site,
          { ...SESSIONS.find((session) => session.id === 'social')!, hints: ['h-social-before'] },
          { session_id: 'sess-social-before', session_start: '2026-08-03 12:00:00.000' },
        ),
      ],
      format: 'JSONEachRow',
    })
    await client.insert({
      table: 'events_raw',
      values: [
        ...SESSIONS.flatMap((session) => session.events.map((e) => rawRow(site, session, e))),
        ...ghost.events.map((e) => rawRow(site, ghost, e)),
        ...stranger.events.map((e) => rawRow(otherSite, stranger, e)),
        // No hint: a server-side write. It is in no session, so in no filter.
        rawRow(site, { ...ghost, id: 'hintless' }, pv('2026-08-10 16:00:00.000', '', '/pricing')),
      ],
      format: 'JSONEachRow',
    })
  }, 120_000)

  afterAll(async () => {
    if (client) {
      await client.command({ query: `DROP DATABASE IF EXISTS ${database}` })
      await client.close()
    }
  })

  it('answers every dimension with every operator it takes, as the rule defines it', async () => {
    let checked = 0
    for (const dimension of FILTER_DIMENSIONS) {
      for (const operator of operatorsFor(dimension)) {
        const values =
          operator === 'is' || operator === 'is_not'
            ? PROBES[dimension].is
            : PROBES[dimension].contains
        const want = await check([{ dimension, operator, values }])
        // A probe that selected everything or nothing would pass against a
        // statement that ignored the clause. Each one must actually divide
        // the seed.
        const all = selected([]).length
        const some = selected([{ dimension, operator, values }]).length
        expect(some, `${dimension} ${operator} divides the seed`).toBeGreaterThan(0)
        expect(some, `${dimension} ${operator} divides the seed`).toBeLessThan(all)
        expect(want.events).toBeGreaterThan(0)
        checked += 1
      }
    }
    // 16 dimensions × 4 operators, plus channel, visitor_type and datacenter × 2.
    expect(checked).toBe(70)
  })

  it('reports everything the selected sessions did, not just the matching page', async () => {
    const want = await check([{ dimension: 'page', operator: 'is', values: ['/pricing'] }])
    expect(want.sessionsStarted.sort()).toEqual(['newsletter', 'organic', 'social', 'two-tabs'])
    // The pages those sessions ALSO viewed are rows of the report.
    expect(want.pages.get('/docs/install')).toBe(1)
    expect(want.pages.get('/a')).toBe(1)
  })

  it('reads page is not as never viewed', async () => {
    const want = await check([{ dimension: 'page', operator: 'is_not', values: ['/pricing'] }])
    expect(want.sessionsStarted.sort()).toEqual([
      'carried-out',
      'direct',
      'idle-first',
      'idle-second',
      'idle-third',
      'paid',
    ])
    expect(want.pages.has('/pricing')).toBe(false)
  })

  describe('canonical sessions that share one client hint', () => {
    // The selection used to ask "does any hint of this session have a matching
    // event", and the count "is this event's hint one of a selected session's".
    // With one hint under three sessions, both answered for all three.
    it('selects only the session a page was viewed in', async () => {
      const want = await check([{ dimension: 'page', operator: 'is', values: ['/second-visit'] }])
      expect(want.sessionsStarted).toEqual(['idle-second'])
      expect(want.pages).toEqual(new Map([['/second-visit', 1]]))
      expect(want.events).toBe(2)
    })

    it('selects the first and the third when the page was viewed in those, not the one between', async () => {
      const want = await check([{ dimension: 'page', operator: 'is', values: ['/shared-page'] }])
      expect(want.sessionsStarted.sort()).toEqual(['idle-first', 'idle-third'])
      expect(want.pages.has('/second-visit')).toBe(false)
      // The third visit's other tab is still the third visit.
      expect(want.pages.get('/third-visit')).toBe(1)
    })

    it('excludes only that session from a negative page filter', async () => {
      const want = await check([
        { dimension: 'page', operator: 'is_not', values: ['/second-visit'] },
        { dimension: 'city', operator: 'is', values: ['Amsterdam'] },
      ])
      expect(want.sessionsStarted.sort()).toEqual(['idle-first', 'idle-third'])
      expect(want.pages).toEqual(
        new Map([
          ['/first-visit', 1],
          ['/shared-page', 2],
          ['/third-visit', 1],
        ]),
      )
    })

    it('matches an event filter to the session the event happened in, either way round', async () => {
      const positive = await check([{ dimension: 'event', operator: 'is', values: ['resumed'] }])
      expect(positive.sessionsStarted).toEqual(['idle-second'])
      const negative = await check([
        { dimension: 'event', operator: 'is_not', values: ['resumed'] },
        { dimension: 'country', operator: 'is', values: ['NL'] },
      ])
      expect(negative.sessionsStarted.sort()).toEqual(['idle-first', 'idle-third'])
    })

    it('counts only the selected session’s events when a session attribute tells them apart', async () => {
      // No event clause at all: the selection is right by its own columns, and
      // what must not happen is the other sessions' events riding in on the hint.
      const want = await check([
        { dimension: 'entry_page', operator: 'is', values: ['/first-visit'] },
      ])
      expect(want.sessionsStarted).toEqual(['idle-first'])
      expect(want.pages).toEqual(
        new Map([
          ['/first-visit', 1],
          ['/shared-page', 1],
        ]),
      )
      const filters = await resolve([
        { dimension: 'entry_page', operator: 'is', values: ['/second-visit'] },
      ])
      const events = await run('analytics.filtered_custom_events_hour', {
        site_id: site,
        from: FROM,
        to: TO,
        filters,
        limit: 50,
      })
      expect(events.map((row) => [row['event_name'], Number(row['events'])])).toEqual([
        ['resumed', 1],
      ])
    })

    // The reads below join events to the selection themselves, each with its
    // own statement. One hint under three sessions is the case all of them
    // have to get right, and none of them was asked it.
    const only = (page: string): AnalyticsFilter[] => [
      { dimension: 'entry_page', operator: 'is', values: [page] },
    ]

    it('walks a funnel through the selected session’s events only', async () => {
      const funnel = async (filters: readonly AnalyticsFilter[]) => {
        const rows = await run('analytics.filtered_funnel_visitor', {
          site_id: site,
          from: FROM,
          to: TO,
          steps: ['/shared-page', '/third-visit'],
          window_ms: 3_600_000,
          filters: await resolve(filters),
        })
        return [Number(rows[0]?.['step_1']), Number(rows[0]?.['step_2'])]
      }
      // The first visit viewed /shared-page and nothing after it. The third
      // visit's /shared-page, under the same hint, is not the first visit's.
      expect(await funnel(only('/first-visit'))).toEqual([1, 0])
      // The third visit went on, in its other tab.
      expect(await funnel(only('/shared-page'))).toEqual([1, 1])
      // The second visit never saw either page, whatever its hint did.
      expect(await funnel(only('/second-visit'))).toEqual([0, 0])
      // And chosen by what happened in it rather than by an attribute: the
      // sessions that viewed /shared-page are the first and the third.
      expect(
        await funnel([{ dimension: 'page', operator: 'is', values: ['/shared-page'] }]),
      ).toEqual([2, 1])
      expect(
        await funnel([
          { dimension: 'page', operator: 'is', values: ['/shared-page'] },
          { dimension: 'page', operator: 'is_not', values: ['/third-visit'] },
        ]),
      ).toEqual([1, 0])
    })

    it('lists a visitor with the selected session’s counts only', async () => {
      const search = async (filters: readonly AnalyticsFilter[]) => {
        const rows = await run('analytics.visitor_search_filtered', {
          site_id: site,
          from: FROM,
          to: TO,
          filters: await resolve(filters),
        })
        return rows
          .map((row) => [row['visitor'], Number(row['pageviews']), Number(row['events'])])
          .sort()
      }
      // Each visit of the seed has its own visitor id, so a visitor listed
      // here is a session that was selected, and its counts are that
      // session's: not the three visits' that shared its hint.
      expect(await search(only('/second-visit'))).toEqual([['v-idle-second', 1, 1]])
      expect(await search(only('/first-visit'))).toEqual([['v-idle-first', 2, 0]])
      expect(
        await search([{ dimension: 'page', operator: 'is', values: ['/shared-page'] }]),
      ).toEqual([
        ['v-idle-first', 2, 0],
        ['v-idle-third', 2, 0],
      ])
      expect(await search([{ dimension: 'event', operator: 'is', values: ['resumed'] }])).toEqual([
        ['v-idle-second', 1, 1],
      ])
      // "Never fired it", among the three: the visits either side of it.
      expect(
        await search([
          { dimension: 'event', operator: 'is_not', values: ['resumed'] },
          { dimension: 'city', operator: 'is', values: ['Amsterdam'] },
        ]),
      ).toEqual([
        ['v-idle-first', 2, 0],
        ['v-idle-third', 2, 0],
      ])
    })

    it('counts an event before a purchase for the session it was fired in', async () => {
      // No payment is seeded here, so every visitor is a non-buyer and the
      // read is its baseline alone: the non-buyers of the SELECTED visits who
      // fired each event. That is the half that asks whose event it is, with
      // an `ASOF LEFT` of its own.
      const baseline = async (filters: readonly AnalyticsFilter[]) => {
        const rows = await run('analytics.filtered_revenue_events_before_purchase', {
          site_id: site,
          from: FROM,
          to: TO,
          window_ms: 86_400_000,
          limit: 50,
          filters: await resolve(filters),
        })
        return rows.map((row) => [
          row['event_name'],
          Number(row['buyers']),
          Number(row['non_buyer_visitors']),
        ])
      }
      // `resumed` was fired on the second visit.
      expect(await baseline(only('/second-visit'))).toEqual([['resumed', 0, 1]])
      // The first and the third visit carried the hint it was sent under, and
      // neither fired it.
      expect(await baseline(only('/first-visit'))).toEqual([])
      expect(await baseline(only('/shared-page'))).toEqual([])
      expect(
        await baseline([{ dimension: 'page', operator: 'is', values: ['/shared-page'] }]),
      ).toEqual([])
      expect(
        await baseline([
          { dimension: 'page', operator: 'is_not', values: ['/shared-page'] },
          { dimension: 'country', operator: 'is', values: ['NL'] },
        ]),
      ).toEqual([['resumed', 0, 1]])
    })
  })

  describe('several event clauses at once', () => {
    // Every event clause of a filter set is answered by one pass over the
    // events: each matching event carries which clauses it matched, and a
    // session passes when it owns a match for every positive clause and for
    // no negative one. These are the combinations that pass has to tell
    // apart; the expected sessions are the domain rule's, as everywhere here.
    const page = (operator: AnalyticsFilter['operator'], ...values: string[]): AnalyticsFilter => ({
      dimension: 'page',
      operator,
      values,
    })
    const event = (
      operator: AnalyticsFilter['operator'],
      ...values: string[]
    ): AnalyticsFilter => ({ dimension: 'event', operator, values })
    const hostname = (
      operator: AnalyticsFilter['operator'],
      ...values: string[]
    ): AnalyticsFilter => ({ dimension: 'hostname', operator, values })

    it('requires the positive clause and refuses the negative one', async () => {
      // Viewed /pricing and never signed up: organic and newsletter did both.
      const want = await check([page('is', '/pricing'), event('is_not', 'signup')])
      expect(want.sessionsStarted.sort()).toEqual(['social', 'two-tabs'])
      // The other way round: signed up and never viewed /pricing.
      const reverse = await check([event('is', 'signup'), page('is_not', '/pricing')])
      expect(reverse.sessionsStarted).toEqual(['paid'])
    })

    it('answers negative clauses alone, with no positive one to start from', async () => {
      const want = await check([page('is_not', '/pricing'), event('is_not', 'signup')])
      expect(want.sessionsStarted.sort()).toEqual([
        'carried-out',
        'direct',
        'idle-first',
        'idle-second',
        'idle-third',
      ])
      // Three of them, one of which no session matches at all.
      const three = await check([
        page('is_not', '/pricing'),
        event('is_not', 'signup'),
        hostname('not_contains', 'never-a-host'),
        { dimension: 'country', operator: 'is', values: ['NL'] },
      ])
      expect(three.sessionsStarted.sort()).toEqual(['idle-first', 'idle-second', 'idle-third'])
    })

    it('fails a session that misses one positive clause of several', async () => {
      // A session passing one clause must not pass for the set: /pricing and
      // /docs/install were both viewed by the newsletter session only.
      const want = await check([page('is', '/pricing'), page('is', '/docs/install')])
      expect(want.sessionsStarted).toEqual(['newsletter'])
      // And a clause nothing matches selects nothing, whatever the others do.
      const none = await check([page('is', '/pricing'), event('is', 'never-fired')])
      expect(none.sessionsStarted).toEqual([])
      expect(none.events).toBe(0)
    })

    it('uses all four slots, two each way', async () => {
      const want = await check([
        page('is', '/'),
        event('is', 'signup'),
        page('is_not', '/docs/install'),
        hostname('is_not', 'app.example.com'),
      ])
      // Began at / and signed up: organic, newsletter and paid. The newsletter
      // read the install docs and paid signed up on the app's own host.
      expect(want.sessionsStarted).toEqual(['organic'])
      // Four negative clauses are four bits no session may carry.
      const never = await check([
        page('is_not', '/pricing'),
        event('is_not', 'signup'),
        page('not_contains', '/blog'),
        event('is_not', 'resumed'),
      ])
      expect(never.sessionsStarted.sort()).toEqual(['carried-out', 'idle-first', 'idle-third'])
    })

    it('reads each clause against the session an event was in, under a shared hint', async () => {
      // /shared-page was viewed on the first and the third visit, /third-visit
      // on the third only and in its other tab.
      const first = await check([page('is', '/shared-page'), page('is_not', '/third-visit')])
      expect(first.sessionsStarted).toEqual(['idle-first'])
      const third = await check([page('is', '/shared-page'), page('is', '/third-visit')])
      expect(third.sessionsStarted).toEqual(['idle-third'])
      // The second visit fired `resumed` and viewed neither.
      const second = await check([
        event('is', 'resumed'),
        page('is_not', '/shared-page'),
        page('is_not', '/first-visit'),
      ])
      expect(second.sessionsStarted).toEqual(['idle-second'])
    })
  })

  it('selects per session, not per tab', async () => {
    // /pricing was viewed under h-tab-b. The /a and /100%_off views were sent
    // under h-tab-a and must still be counted: it is one visit.
    const want = await check([
      { dimension: 'page', operator: 'is', values: ['/pricing'] },
      { dimension: 'city', operator: 'is', values: ['Munich'] },
    ])
    expect(want.pages).toEqual(
      new Map([
        ['/a', 1],
        ['/pricing', 1],
        ['/100%_off', 1],
      ]),
    )
  })

  it('requires both of two positive page clauses, and either of two values', async () => {
    const both = await check([
      { dimension: 'page', operator: 'is', values: ['/pricing'] },
      { dimension: 'page', operator: 'is', values: ['/docs/install'] },
    ])
    expect(both.sessionsStarted).toEqual(['newsletter'])
    const either = await check([
      { dimension: 'page', operator: 'is', values: ['/signup', '/docs/install'] },
    ])
    expect(either.sessionsStarted.sort()).toEqual(['newsletter', 'paid'])
  })

  it('matches an event by name with one property condition, compared as text', async () => {
    const pro = await check([
      {
        dimension: 'event',
        operator: 'is',
        values: ['signup'],
        where: { key: 'plan', value: 'pro' },
      },
    ])
    expect(pro.sessionsStarted.sort()).toEqual(['organic', 'paid'])
    // A number is compared as its JSON text, the way a funnel step compares it.
    const seats = await check([
      {
        dimension: 'event',
        operator: 'is',
        values: ['signup'],
        where: { key: 'seats', value: '3' },
      },
    ])
    expect(seats.sessionsStarted).toEqual(['organic'])
    // Signed up, but never on the free plan.
    const notFree = await check([
      { dimension: 'event', operator: 'is', values: ['signup'] },
      {
        dimension: 'event',
        operator: 'is_not',
        values: ['signup'],
        where: { key: 'plan', value: 'free' },
      },
    ])
    expect(notFree.sessionsStarted.sort()).toEqual(['organic', 'paid'])
  })

  it('never matches a page view as an event, or an event as a page', async () => {
    expect(
      (await check([{ dimension: 'event', operator: 'is', values: ['/pricing'] }])).events,
    ).toBe(0)
    expect((await check([{ dimension: 'page', operator: 'is', values: ['signup'] }])).events).toBe(
      0,
    )
  })

  it('qualifies a session on a page it viewed just outside the range', async () => {
    const after = await check([{ dimension: 'page', operator: 'is', values: ['/after-midnight'] }])
    expect(after.sessionsStarted).toEqual(['carried-out'])
    // Only its in-range page view is counted.
    expect(after.pages).toEqual(new Map([['/x', 1]]))

    // The carried-in session is not a session OF the range, but its in-range
    // event is the range's, and the page that qualifies it is before `from`.
    const before = await check([{ dimension: 'page', operator: 'is', values: ['/before'] }])
    expect(before.sessionsStarted).toEqual([])
    expect(before.pages).toEqual(new Map([['/late', 1]]))
  })

  it('treats %, _, a quote and a backslash in a value as themselves', async () => {
    const literal = await check([{ dimension: 'page', operator: 'contains', values: ['100%_off'] }])
    expect(literal.sessionsStarted).toEqual(['two-tabs'])
    // As LIKE patterns these would match almost every path.
    for (const value of ['%', '_ricing', "' OR '1'='1", '\\', '"]}); DROP']) {
      const want = await check([{ dimension: 'page', operator: 'contains', values: [value] }])
      expect(want.sessionsStarted.length, value).toBeLessThanOrEqual(1)
    }
    await check([{ dimension: 'city', operator: 'is', values: ["N'Djamena", 'New York'] }])
    // An underscore is a literal in a session attribute too.
    const campaign = await check([
      { dimension: 'utm_campaign', operator: 'contains', values: ['d_s'] },
    ])
    expect(campaign.sessionsStarted).toEqual(['paid'])
  })

  it('combines ten clauses with AND, across both kinds of dimension', async () => {
    const want = await check([
      { dimension: 'referrer_domain', operator: 'contains', values: ['google'] },
      { dimension: 'channel', operator: 'is_not', values: ['organic_search'] },
      { dimension: 'utm_medium', operator: 'is', values: ['cpc'] },
      { dimension: 'country', operator: 'is_not', values: ['US', 'DE'] },
      { dimension: 'device_type', operator: 'not_contains', values: ['desk'] },
      { dimension: 'entry_page', operator: 'is', values: ['/'] },
      { dimension: 'page', operator: 'is', values: ['/signup'] },
      { dimension: 'page', operator: 'not_contains', values: ['/docs'] },
      { dimension: 'hostname', operator: 'contains', values: ['app.'] },
      { dimension: 'event', operator: 'is', values: ['outbound_click'] },
    ])
    expect(want.sessionsStarted).toEqual(['paid'])
  })

  it('answers a channel no session belongs to with nothing, and its negation with everything', async () => {
    const none = await check([{ dimension: 'channel', operator: 'is', values: ['affiliate'] }])
    expect(none.events).toBe(0)
    const all = await check([{ dimension: 'channel', operator: 'is_not', values: ['affiliate'] }])
    expect(all.sessionsStarted).toHaveLength(SESSIONS.filter((s) => inRange(s.start)).length)
  })

  it('carries a channel that resolved to the cap of source tuples in one request', async () => {
    // The bound values travel to ClickHouse in the query string, and a channel
    // over a busy range is the one clause that can be a thousand of them. The
    // api refuses past `MAX_SOURCE_TUPLES`, so the cap is the largest request
    // there is, and it has to be one ClickHouse accepts.
    const real = 'google.com\u001f\u001f'
    const filler = Array.from(
      { length: MAX_SOURCE_TUPLES - 1 },
      (_, index) =>
        `a-rather-long-referring-host-${index}.example.com\u001fsome_source_${index}\u001fsome_medium`,
    )
    const rows = await run('analytics.filtered_overview_hour', {
      site_id: site,
      from: FROM,
      to: TO,
      filters: [{ dimension: 'source_tuple', operator: 'is', values: [...filler, real] }],
    })
    // Only the organic session has that exact entry tuple.
    expect(Number(rows[0]?.['events'])).toBe(3)
  })

  it('answers the other filtered reads from the same selection', async () => {
    const filters = await resolve([{ dimension: 'page', operator: 'is', values: ['/pricing'] }])
    const params = { site_id: site, from: FROM, to: TO, filters }

    const events = await run('analytics.filtered_custom_events_hour', { ...params, limit: 50 })
    expect(
      events.map((row) => [row['event_name'], row['event_type'], Number(row['events'])]).sort(),
    ).toEqual([
      ['purchase', 'conversion', 1],
      ['signup', 'custom_event', 2],
    ])

    const properties = await run('analytics.filtered_custom_event_properties_hour', {
      ...params,
      event_name: 'signup',
      all_keys: true,
      keys: [],
      limit: 10,
    })
    expect(
      properties
        .map((row) => `${String(row['property_key'])}=${String(row['property_value'])}`)
        .sort(),
    ).toEqual(['plan=free', 'plan=pro', 'seats=3'])

    const pageSessions = await run('analytics.filtered_page_sessions_hour', {
      ...params,
      limit: 50,
    })
    const entries = new Map(
      pageSessions.map((row) => [String(row['page_path']), Number(row['entrances'])]),
    )
    // organic and newsletter entered at /, social at /pricing, two-tabs at /a.
    expect(entries.get('/')).toBe(2)
    expect(entries.get('/pricing')).toBe(1)
    expect(entries.get('/a')).toBe(1)
    expect(entries.has('/blog/launch')).toBe(false)

    const series = await run('analytics.filtered_timeseries_hour', { ...params, timezone: 'UTC' })
    expect(series.reduce((sum, row) => sum + Number(row['pageviews']), 0)).toBe(
      expectation([{ dimension: 'page', operator: 'is', values: ['/pricing'] }]).pageviews,
    )
  })

  it('computes a funnel over the selected sessions only', async () => {
    const steps = ['/', '/pricing']
    const funnel = async (filters: readonly AnalyticsFilter[]) => {
      const rows = await run('analytics.filtered_funnel_session', {
        site_id: site,
        from: FROM,
        to: TO,
        steps,
        window_ms: 3_600_000,
        filters: await resolve(filters),
      })
      return [Number(rows[0]?.['step_1']), Number(rows[0]?.['step_2'])]
    }
    const unfiltered = await run('analytics.funnel_session', {
      site_id: site,
      from: FROM,
      to: TO,
      steps,
      window_ms: 3_600_000,
    })
    // organic, newsletter and paid begin at /. organic and newsletter go on.
    expect([Number(unfiltered[0]?.['step_1']), Number(unfiltered[0]?.['step_2'])]).toEqual([3, 2])
    expect(await funnel([{ dimension: 'country', operator: 'is_not', values: ['US'] }])).toEqual([
      2, 1,
    ])
    expect(await funnel([{ dimension: 'event', operator: 'is', values: ['purchase'] }])).toEqual([
      1, 1,
    ])
  })

  it('refuses a filter set the statement has no slot for, before any query', () => {
    const operation = findOperation('analytics.filtered_overview_hour')!
    const bind = (filters: unknown) => () =>
      operation.bindParams({ site_id: site, from: FROM, to: TO, filters })
    expect(bind([])).toThrow()
    expect(bind([{ dimension: 'channel', operator: 'is', values: ['paid'] }])).toThrow()
    expect(bind([{ dimension: 'page', operator: 'contains', values: [''] }])).toThrow()
    expect(
      bind(
        Array.from({ length: 5 }, (_, index) => ({
          dimension: 'page',
          operator: 'is',
          values: [`/p${index}`],
        })),
      ),
    ).toThrow()
    expect(bind([{ dimension: 'source_tuple', operator: 'contains', values: ['a'] }])).toThrow()
    expect(
      bind([
        { dimension: 'page', operator: 'is', values: ['/a'], where: { key: 'k', value: 'v' } },
      ]),
    ).toThrow()
  })
})
