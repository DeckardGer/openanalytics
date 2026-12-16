import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createClient } from '@clickhouse/client'
import { migrateClickHouse } from '@openanalytics/clickhouse'
import {
  normalizeFilters,
  resolveChannelFilters,
  sessionMatchesFilters,
  type AnalyticsFilter,
  type FilterSubjectEvent,
  type SessionColumnDimension,
} from '@openanalytics/domain'
import { createCapturedLogger } from '@openanalytics/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHttpClickHouseReader } from '../../apps/query-gateway/src/clickhouse-http.ts'
import type { QueryParameterValue } from '../../apps/query-gateway/src/clickhouse.ts'
import { findOperation } from '../../apps/query-gateway/src/operations.ts'
import { applyFactToMeasures } from '../../apps/worker/src/revenue/rollup-plan.ts'

/**
 * Revenue under a session filter, proven with data.
 *
 * The rule: **a payment belongs to the visit it is attributed to at last
 * touch, and a filtered revenue read counts the payments of the visits the
 * filter selects.** A refund or a dispute follows its charge. A payment with
 * no visit to check — unattributed, a retracted visit, a visit older than the
 * filter can reach — is left out and counted.
 *
 * The expected totals are never written by hand. They are the domain's own
 * `sessionMatchesFilters` deciding which visits are selected, and the worker's
 * own `applyFactToMeasures` (the rollup's sign rule) adding up the facts of
 * those visits. So this suite fails when the filtered statements disagree with
 * either rule, for a session attribute, an event-scoped clause or a channel.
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
const AS_OF = '2026-08-12T00:00:00.000Z'
/**
 * How far before the range a visit may have begun and still be checked against
 * a clause answered from a window (a page, a hostname, an event, a channel).
 * A session-attribute clause reads the visit itself and has no such bound.
 */
const REACH_FROM = '2026-07-10 00:00:00.000'

interface SeedEvent extends FilterSubjectEvent {
  readonly at: string
}

interface SeedSession {
  readonly id: string
  readonly visitor: string
  readonly start: string
  readonly retracted?: boolean
  readonly attributes: Readonly<Partial<Record<SessionColumnDimension, string>>>
  readonly events: readonly SeedEvent[]
}

const pv = (at: string, pagePath: string): SeedEvent => ({
  type: 'page_view',
  at,
  pagePath,
  hostname: 'example.com',
})
const ev = (at: string, name: string): SeedEvent => ({ type: 'custom_event', at, name })

const SESSIONS: readonly SeedSession[] = [
  {
    id: 'google',
    visitor: 'V1',
    start: '2026-08-10 09:00:00.000',
    attributes: {
      referrer_domain: 'google.com',
      country: 'US',
      device_type: 'desktop',
      entry_page: '/',
      exit_page: '/pricing',
    },
    events: [
      pv('2026-08-10 09:00:00.000', '/'),
      pv('2026-08-10 09:01:00.000', '/pricing'),
      ev('2026-08-10 09:02:00.000', 'signup'),
    ],
  },
  {
    // The same visitor again, later, from another country: a second visit.
    id: 'google-again',
    visitor: 'V1',
    start: '2026-08-10 17:00:00.000',
    attributes: {
      referrer_domain: 'google.com',
      country: 'DE',
      device_type: 'desktop',
      entry_page: '/account',
      exit_page: '/account',
    },
    events: [pv('2026-08-10 17:00:00.000', '/account')],
  },
  {
    id: 'news',
    visitor: 'V2',
    start: '2026-08-10 10:00:00.000',
    attributes: {
      utm_source: 'newsletter',
      utm_medium: 'email',
      country: 'DE',
      device_type: 'mobile',
      entry_page: '/',
      exit_page: '/docs',
    },
    events: [pv('2026-08-10 10:00:00.000', '/'), pv('2026-08-10 10:01:00.000', '/docs')],
  },
  {
    id: 'x',
    visitor: 'V3',
    start: '2026-08-10 11:00:00.000',
    attributes: {
      referrer_domain: 'x.com',
      country: 'US',
      device_type: 'mobile',
      entry_page: '/pricing',
      exit_page: '/pricing',
    },
    events: [pv('2026-08-10 11:00:00.000', '/pricing')],
  },
  {
    // Began before the range, inside the reach: still the visit that bought.
    id: 'old',
    visitor: 'V4',
    start: '2026-08-05 09:00:00.000',
    attributes: {
      referrer_domain: 'google.com',
      country: 'FR',
      device_type: 'desktop',
      entry_page: '/pricing',
      exit_page: '/pricing',
    },
    events: [pv('2026-08-05 09:00:00.000', '/pricing')],
  },
  {
    // Months before the range. It is found by id, so a session-attribute
    // clause checks it like any other visit; only a clause answered from the
    // events (or tuples) of the reach cannot.
    id: 'ancient',
    visitor: 'V5',
    start: '2026-06-01 09:00:00.000',
    attributes: { referrer_domain: 'google.com', country: 'US', device_type: 'desktop' },
    events: [pv('2026-06-01 09:00:00.000', '/pricing')],
  },
  {
    id: 'retracted',
    visitor: 'V6',
    start: '2026-08-10 08:00:00.000',
    retracted: true,
    attributes: { referrer_domain: 'google.com', country: 'US', device_type: 'desktop' },
    events: [pv('2026-08-10 08:00:00.000', '/pricing')],
  },
  {
    // A visit that bought nothing: a visitor, never a buyer.
    id: 'browsing',
    visitor: 'V7',
    start: '2026-08-10 12:00:00.000',
    attributes: {
      referrer_domain: 'google.com',
      country: 'US',
      device_type: 'desktop',
      entry_page: '/',
      exit_page: '/',
    },
    events: [pv('2026-08-10 12:00:00.000', '/'), ev('2026-08-10 12:01:00.000', 'signup')],
  },
]

interface SeedObject {
  readonly id: string
  readonly kind: 'charge' | 'refund' | 'dispute'
  readonly at: string
  readonly status?: string
  readonly gross: number
  readonly net?: number
  readonly unconverted?: boolean
  readonly parent?: string
  readonly customer?: string
  /** The last-touch visit of a charge; undefined is "no attribution row". */
  readonly session?: string | null
}

const OBJECTS: readonly SeedObject[] = [
  {
    id: 'c1',
    kind: 'charge',
    at: '2026-08-10 09:30:00.000',
    gross: 10_000,
    net: 9_700,
    customer: 'A',
    session: 'google',
  },
  {
    id: 'c2',
    kind: 'charge',
    at: '2026-08-10 10:30:00.000',
    gross: 2_000,
    net: 1_900,
    customer: 'B',
    session: 'news',
  },
  {
    id: 'c3',
    kind: 'charge',
    at: '2026-08-10 11:30:00.000',
    gross: 500,
    customer: 'C',
    session: 'x',
  },
  {
    id: 'c4',
    kind: 'charge',
    at: '2026-08-10 12:00:00.000',
    gross: 4_000,
    customer: 'D',
    session: 'old',
  },
  // Attributed to nobody: the matcher's `none` row.
  {
    id: 'c5',
    kind: 'charge',
    at: '2026-08-10 12:30:00.000',
    gross: 800,
    customer: 'E',
    session: null,
  },
  // No attribution row at all yet.
  { id: 'c6', kind: 'charge', at: '2026-08-10 13:00:00.000', gross: 900, customer: 'F' },
  // Its visit was retracted.
  {
    id: 'c7',
    kind: 'charge',
    at: '2026-08-10 13:30:00.000',
    gross: 700,
    customer: 'G',
    session: 'retracted',
  },
  // Moved no money: counted nowhere, and not "left out" either.
  {
    id: 'c8',
    kind: 'charge',
    at: '2026-08-10 14:00:00.000',
    gross: 9_000,
    status: 'failed',
    session: 'google',
  },
  // No usable rate: counted as unconverted, never summed.
  {
    id: 'c9',
    kind: 'charge',
    at: '2026-08-10 14:30:00.000',
    gross: 4_200,
    unconverted: true,
    customer: 'A',
    session: 'google',
  },
  // V1 again, from the second visit.
  {
    id: 'c10',
    kind: 'charge',
    at: '2026-08-10 17:30:00.000',
    gross: 600,
    customer: 'A',
    session: 'google-again',
  },
  // A subscription's renewal: paid in the range, credited to the visit that
  // started the subscription in June (`matched_via = subscription`).
  {
    id: 'c11',
    kind: 'charge',
    at: '2026-08-10 18:00:00.000',
    gross: 2_900,
    customer: 'H',
    session: 'ancient',
  },
  // Before the range: here only as the parents of refunds inside it.
  {
    id: 'p-ancient',
    kind: 'charge',
    at: '2026-08-01 12:00:00.000',
    gross: 5_000,
    session: 'ancient',
  },
  { id: 'p-old', kind: 'charge', at: '2026-08-08 12:00:00.000', gross: 3_000, session: 'old' },
  { id: 'r1', kind: 'refund', at: '2026-08-10 15:00:00.000', gross: 3_000, parent: 'c1' },
  { id: 'r2', kind: 'refund', at: '2026-08-10 15:10:00.000', gross: 5_000, parent: 'p-ancient' },
  { id: 'r3', kind: 'refund', at: '2026-08-10 15:20:00.000', gross: 1_000, parent: 'p-old' },
  {
    id: 'd1',
    kind: 'dispute',
    at: '2026-08-10 16:00:00.000',
    gross: 2_000,
    status: 'won',
    parent: 'c2',
  },
  {
    id: 'd2',
    kind: 'dispute',
    at: '2026-08-10 16:30:00.000',
    gross: 500,
    status: 'needs_response',
    parent: 'c3',
  },
]

const inRange = (at: string): boolean => {
  const iso = `${at.replace(' ', 'T')}Z`
  return iso >= FROM && iso < TO
}
const byId = new Map(OBJECTS.map((object) => [object.id, object]))
const sessionById = new Map(SESSIONS.map((session) => [session.id, session]))

/** The live visit a money object's charge is attributed to, of any age, or null. */
function visitOf(object: SeedObject): SeedSession | null {
  const payment = object.kind === 'charge' ? object : byId.get(object.parent ?? '')
  const session = sessionById.get(payment?.session ?? '')
  if (session === undefined || session.retracted === true) return null
  return session
}

/** Whether a filter set is answered from a window, and so has a reach. */
const hasReach = (filters: readonly AnalyticsFilter[]): boolean =>
  filters.some((filter) => ['page', 'hostname', 'event', 'channel'].includes(filter.dimension))

const selects = (session: SeedSession, filters: readonly AnalyticsFilter[]): boolean =>
  sessionMatchesFilters({ attributes: session.attributes, events: session.events }, filters)

/** The money objects of the range a filter set keeps. */
function kept(filters: readonly AnalyticsFilter[]): readonly SeedObject[] {
  return OBJECTS.filter((object) => {
    if (!inRange(object.at)) return false
    const visit = visitOf(object)
    if (visit === null) return false
    if (hasReach(filters) && visit.start < REACH_FROM) return false
    return selects(visit, filters)
  })
}

/** The rollup's own arithmetic over a set of facts. */
function totalsOf(objects: readonly SeedObject[]) {
  const measures = {
    chargeGrossMinor: 0,
    refundMinor: 0,
    disputeWithdrawnMinor: 0,
    disputeReinstatedMinor: 0,
    feeMinor: 0,
    netMinor: 0,
    chargeCount: 0,
    refundCount: 0,
    disputeCount: 0,
    unconvertedCount: 0,
  }
  for (const object of objects) {
    applyFactToMeasures(measures, {
      objectKind: object.kind,
      status: object.status ?? 'succeeded',
      occurredAtMs: Date.parse(`${object.at.replace(' ', 'T')}Z`),
      conversionSource: object.unconverted === true ? 'unavailable' : 'identity',
      reportingGrossMinor: object.unconverted === true ? 0 : object.gross,
      reportingNetMinor: object.unconverted === true ? 0 : (object.net ?? object.gross),
    })
  }
  return {
    charge_gross_minor: measures.chargeGrossMinor,
    refund_minor: measures.refundMinor,
    dispute_withdrawn_minor: measures.disputeWithdrawnMinor,
    dispute_reinstated_minor: measures.disputeReinstatedMinor,
    fee_minor: measures.feeMinor,
    net_minor: measures.netMinor,
    charge_count: measures.chargeCount,
    refund_count: measures.refundCount,
    dispute_count: measures.disputeCount,
    unconverted_count: measures.unconvertedCount,
  }
}

const MEASURES = Object.keys(totalsOf([])) as (keyof ReturnType<typeof totalsOf>)[]

const numbers = (row: Record<string, unknown> | undefined) =>
  Object.fromEntries(MEASURES.map((key) => [key, Number(row?.[key] ?? 0)]))

/** One clause of each kind the grammar has. */
const FILTER_SETS: Record<string, readonly AnalyticsFilter[]> = {
  'a session attribute': [{ dimension: 'country', operator: 'is', values: ['US'] }],
  'a source': [{ dimension: 'referrer_domain', operator: 'is', values: ['google.com'] }],
  'a negated attribute': [{ dimension: 'country', operator: 'is_not', values: ['US'] }],
  'a substring': [{ dimension: 'device_type', operator: 'contains', values: ['MOB'] }],
  'a page (event-scoped)': [{ dimension: 'page', operator: 'is', values: ['/pricing'] }],
  'a page never viewed': [{ dimension: 'page', operator: 'is_not', values: ['/pricing'] }],
  'an event (event-scoped)': [{ dimension: 'event', operator: 'is', values: ['signup'] }],
  'a channel': [{ dimension: 'channel', operator: 'is', values: ['organic_search'] }],
  'two clauses': [
    { dimension: 'referrer_domain', operator: 'is', values: ['google.com'] },
    { dimension: 'country', operator: 'is', values: ['US'] },
  ],
}

describeIfClickHouse('revenue reads under a session filter', () => {
  const url = URL_ as string
  const database = `revflt_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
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

  /** A filter set as the api hands it over: normalized, channels resolved. */
  const resolve = async (filters: readonly AnalyticsFilter[]) => {
    const rows = await run('analytics.session_source_tuples', {
      site_id: site,
      // Every visit a payment of the range could be checked against.
      from: '2026-07-10T00:00:00.000Z',
      to: TO,
    })
    return resolveChannelFilters(
      normalizeFilters(filters),
      rows.map((row) => ({
        referrerDomain: String(row['referrer_domain']),
        utmSource: String(row['utm_source']),
        utmMedium: String(row['utm_medium']),
      })),
    )
  }

  const params = async (filters: readonly AnalyticsFilter[]) => ({
    site_id: site,
    from: FROM,
    to: TO,
    filters: await resolve(filters),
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

    const factRow = (siteId: string, session: SeedSession, over: Record<string, unknown> = {}) => ({
      site_id: siteId,
      session_id: `sess-${session.id}`,
      version: 1,
      visitor_id: session.visitor,
      user_id: '',
      anonymous_id: session.visitor,
      session_hint: `h-${session.id}`,
      session_hints: [`h-${session.id}`],
      midnight_bridged: 0,
      session_start: session.start,
      session_end: session.events.at(-1)?.at ?? session.start,
      pageviews: session.events.filter((event) => event.type === 'page_view').length,
      engaged: 1,
      active_duration_ms: 1000,
      session_duration_ms: 60_000,
      entry_page_path: session.attributes.entry_page ?? '',
      exit_page_path: session.attributes.exit_page ?? '',
      referrer_domain: session.attributes.referrer_domain ?? '',
      utm_source: session.attributes.utm_source ?? '',
      utm_medium: session.attributes.utm_medium ?? '',
      utm_campaign: '',
      utm_term: '',
      utm_content: '',
      device_type: session.attributes.device_type ?? '',
      browser: '',
      os: '',
      country: session.attributes.country ?? '',
      city: '',
      finalized: 1,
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
      anonymous_id: session.visitor,
      session_id: `h-${session.id}`,
      user_id: '',
      page_url: event.type === 'page_view' ? `https://example.com${event.pagePath}` : '',
      page_path: event.pagePath ?? '',
      referrer_domain: session.attributes.referrer_domain ?? '',
      utm_source: session.attributes.utm_source ?? '',
      utm_medium: session.attributes.utm_medium ?? '',
      utm_campaign: '',
      country: session.attributes.country ?? '',
      city: '',
      device_type: session.attributes.device_type ?? '',
      browser: '',
      os: '',
      properties: '{}',
    })

    const moneyRow = (siteId: string, object: SeedObject) => ({
      site_id: siteId,
      provider: 'stripe',
      object_id: object.id,
      object_kind: object.kind,
      version: 1,
      occurred_at: object.at,
      status: object.status ?? 'succeeded',
      livemode: 1,
      currency: object.unconverted === true ? 'xyz' : 'eur',
      gross_minor: object.gross,
      net_minor: object.net ?? object.gross,
      fee_minor: object.gross - (object.net ?? object.gross),
      reporting_currency: 'eur',
      reporting_gross_minor: object.unconverted === true ? 0 : object.gross,
      reporting_net_minor: object.unconverted === true ? 0 : (object.net ?? object.gross),
      conversion_source: object.unconverted === true ? 'unavailable' : 'identity',
      conversion_rate: 1,
      parent_object_id: object.parent ?? '',
      customer_hash: object.customer ?? '',
      ingested_via: 'webhook',
      ingested_at: '2026-08-11 00:00:00.000',
    })

    const attributionRow = (siteId: string, object: SeedObject) => {
      const session = sessionById.get(object.session ?? '')
      const matched = session !== undefined
      return {
        site_id: siteId,
        provider: 'stripe',
        object_id: object.id,
        version: 1,
        occurred_at: object.at,
        model_version: 1,
        window_days: 30,
        matched_via: matched ? 'client_reference' : 'none',
        confidence: matched ? 'linked' : 'none',
        identity_scope: matched ? 'anonymous_day' : '',
        visitor_id: session?.visitor ?? '',
        user_id: '',
        ft_session_id: matched ? `sess-${session.id}` : '',
        ft_session_start: session?.start ?? '1970-01-01 00:00:00.000',
        ft_referrer_domain: session?.attributes.referrer_domain ?? '',
        ft_utm_source: session?.attributes.utm_source ?? '',
        ft_utm_medium: session?.attributes.utm_medium ?? '',
        ft_entry_page: session?.attributes.entry_page ?? '',
        lt_session_id: matched ? `sess-${session.id}` : '',
        lt_session_start: session?.start ?? '1970-01-01 00:00:00.000',
        lt_referrer_domain: session?.attributes.referrer_domain ?? '',
        lt_utm_source: session?.attributes.utm_source ?? '',
        lt_utm_medium: session?.attributes.utm_medium ?? '',
        lt_entry_page: session?.attributes.entry_page ?? '',
        touchpoint_count: matched ? 1 : 0,
        journey_truncated: 0,
        journey: '[]',
        computed_at: '2026-08-11 00:00:00.000',
      }
    }

    const stranger: SeedSession = { ...SESSIONS[0]!, id: 'stranger' }
    await client.insert({
      table: 'session_facts_versions',
      format: 'JSONEachRow',
      values: [
        ...SESSIONS.map((session) => factRow(site, session)),
        // Live, then retracted by a later version.
        ...SESSIONS.filter((session) => session.retracted === true).map((session) =>
          factRow(site, session, { version: 2, retracted: 1 }),
        ),
        factRow(otherSite, stranger),
      ],
    })
    await client.insert({
      table: 'events_raw',
      format: 'JSONEachRow',
      values: [
        ...SESSIONS.flatMap((session) => session.events.map((e) => rawRow(site, session, e))),
        ...stranger.events.map((e) => rawRow(otherSite, stranger, e)),
      ],
    })
    await client.insert({
      table: 'revenue_events',
      format: 'JSONEachRow',
      values: [
        ...OBJECTS.map((object) => moneyRow(site, object)),
        moneyRow(otherSite, {
          id: 'c-other',
          kind: 'charge',
          at: '2026-08-10 09:30:00.000',
          gross: 77_777,
        }),
      ],
    })
    await client.insert({
      table: 'revenue_attributions',
      format: 'JSONEachRow',
      values: [
        ...OBJECTS.filter((object) => object.kind === 'charge' && object.session !== undefined).map(
          (object) => attributionRow(site, object),
        ),
        // The other site's charge names a visit id this site also has.
        attributionRow(otherSite, {
          id: 'c-other',
          kind: 'charge',
          at: '2026-08-10 09:30:00.000',
          gross: 77_777,
          session: 'google',
        }),
      ],
    })
  }, 120_000)

  afterAll(async () => {
    if (client) {
      await client.command({ query: `DROP DATABASE IF EXISTS ${database}` })
      await client.close()
    }
  })

  it('totals the facts of the visits each kind of clause selects', async () => {
    for (const [label, filters] of Object.entries(FILTER_SETS)) {
      const want = kept(filters)
      // A clause that kept everything or nothing would pass against a
      // statement that ignored it.
      expect(want.length, `${label} divides the seed`).toBeGreaterThan(0)
      expect(want.length, `${label} divides the seed`).toBeLessThan(kept([]).length)

      const rows = await run('analytics.filtered_revenue_summary_hour', await params(filters))
      expect(numbers(rows[0]), label).toEqual(totalsOf(want))
    }
  })

  it('keeps every payment that has a visit when the filter selects every visit', async () => {
    const everyone: AnalyticsFilter[] = [
      { dimension: 'country', operator: 'is_not', values: ['ZZ'] },
    ]
    const rows = await run('analytics.filtered_revenue_summary_hour', await params(everyone))
    expect(numbers(rows[0])).toEqual(totalsOf(kept([])))
    // The failed charge moved no money, and the unconverted one is counted
    // rather than summed: neither is revenue here, as in the rollup.
    expect(Number(rows[0]?.['charge_gross_minor'])).toBe(10_000 + 2_000 + 500 + 4_000 + 600 + 2_900)
    expect(Number(rows[0]?.['unconverted_count'])).toBe(1)
  })

  it('says how many payments had no visit to check, whatever the filter', async () => {
    // It takes no filter at all: whether a payment HAS a visit is not
    // something a clause can change, so one answer serves every chip row.
    const rows = await run('analytics.revenue_filter_left_out', {
      site_id: site,
      from: FROM,
      to: TO,
    })
    // c5 (unattributed), c6 (no attribution row), c7 (retracted visit). The
    // failed c8 moved no money and is not a payment to leave out.
    expect(Number(rows[0]?.['payments'])).toBe(3)
    // No refund or dispute of the range reverses such a charge.
    expect(Number(rows[0]?.['adjustments'])).toBe(0)
    // Attributed, to a visit older than the reach: the June visit's renewal
    // (c11) and the refund of its earlier charge (r2). Counted APART from the
    // unattributed ones, and left out only of a read that has a reach.
    expect(Number(rows[0]?.['payments_outside_reach'])).toBe(1)
    expect(Number(rows[0]?.['adjustments_outside_reach'])).toBe(1)

    // And nothing falls between the two: the charges a filter keeps, the ones
    // its negation keeps and the ones left out are every charge that moved
    // money in the range.
    const us = await run(
      'analytics.filtered_revenue_summary_hour',
      await params([{ dimension: 'country', operator: 'is', values: ['US'] }]),
    )
    const notUs = await run(
      'analytics.filtered_revenue_summary_hour',
      await params([{ dimension: 'country', operator: 'is_not', values: ['US'] }]),
    )
    const counted = (row: Record<string, unknown> | undefined): number =>
      Number(row?.['charge_count']) + Number(row?.['unconverted_count'])
    const movedCharges = OBJECTS.filter(
      (object) => object.kind === 'charge' && inRange(object.at) && object.status !== 'failed',
    ).length
    expect(counted(us[0]) + counted(notUs[0]) + Number(rows[0]?.['payments'])).toBe(movedCharges)

    // Under a clause that has a reach, the fourth part is the payments beyond
    // it, and the four still account for every charge.
    const pricing = await run(
      'analytics.filtered_revenue_summary_hour',
      await params([{ dimension: 'page', operator: 'is', values: ['/pricing'] }]),
    )
    const notPricing = await run(
      'analytics.filtered_revenue_summary_hour',
      await params([{ dimension: 'page', operator: 'is_not', values: ['/pricing'] }]),
    )
    expect(
      counted(pricing[0]) +
        counted(notPricing[0]) +
        Number(rows[0]?.['payments']) +
        Number(rows[0]?.['payments_outside_reach']),
    ).toBe(movedCharges)
  })

  it('counts the exact range it is given, not the quarter hours around it', async () => {
    // c5 at 12:30:00 is unattributed. A range that ends at 12:20 does not
    // contain it, and widened to quarter hours (12:30 is the next boundary,
    // so 12:20 would become 12:30 and stay clear, but 12:31 → 12:45 would not)
    // the count took in payments the read never looked at.
    const upTo = async (to: string) =>
      Number(
        (
          await run('analytics.revenue_filter_left_out', {
            site_id: site,
            from: '2026-08-10T12:10:00.000Z',
            to,
          })
        )[0]?.['payments'],
      )
    expect(await upTo('2026-08-10T12:29:59.000Z')).toBe(0)
    expect(await upTo('2026-08-10T12:30:01.000Z')).toBe(1)
  })

  it('keeps a renewal with the visit that started its subscription, from any range', async () => {
    // The reviewer's case: an August 10 renewal credited to a June 1 visit.
    // With the visit searched for in `[from - 31 days, to)` it was left out
    // of August 10 under a US filter and included in a range starting July 1,
    // so a month's days stopped adding up to the month.
    const us: AnalyticsFilter[] = [{ dimension: 'country', operator: 'is', values: ['US'] }]
    const gross = async (from: string, to: string): Promise<number> => {
      const rows = await run('analytics.filtered_revenue_summary_hour', {
        site_id: site,
        from,
        to,
        filters: await resolve(us),
      })
      return Number(rows[0]?.['charge_gross_minor'])
    }
    const day = await gross(FROM, TO)
    // c1, c3 and the renewal c11 are the US visits' converted charges of the day.
    expect(day).toBe(10_000 + 500 + 2_900)
    const before = await gross('2026-07-01T00:00:00.000Z', FROM)
    const whole = await gross('2026-07-01T00:00:00.000Z', TO)
    expect(before + day).toBe(whole)

    // The refund of the June visit's earlier charge follows it the same way.
    const rows = await run('analytics.filtered_revenue_summary_hour', await params(us))
    expect(Number(rows[0]?.['refund_minor'])).toBe(3_000 + 5_000)
  })

  it("finds the renewal's visitor on the transactions list", async () => {
    const rows = await run('analytics.revenue_transactions', {
      site_id: site,
      from: FROM,
      to: TO,
      cursor_occurred_at: TO,
      cursor_object_id: '',
      limit: 200,
    })
    const renewal = rows.find((row) => row['object_id'] === 'c11')
    expect(renewal).toBeDefined()
    expect(String(renewal?.['visitor'])).toBe('V5')
  })

  it('buckets the same facts where they happened', async () => {
    const filters = FILTER_SETS['a session attribute']!
    const rows = await run('analytics.filtered_revenue_timeseries_hour', {
      ...(await params(filters)),
      timezone: 'UTC',
    })
    const byBucket = new Map<string, SeedObject[]>()
    for (const object of kept(filters)) {
      const bucket = `${object.at.slice(0, 13)}:00:00.000`
      byBucket.set(bucket, [...(byBucket.get(bucket) ?? []), object])
    }
    expect(rows.map((row) => String(row['bucket']))).toEqual([...byBucket.keys()].sort())
    for (const row of rows) {
      expect(numbers(row), String(row['bucket'])).toEqual(
        totalsOf(byBucket.get(String(row['bucket'])) ?? []),
      )
    }
  })

  it('reports the unconverted remainder of the selected visits only', async () => {
    const google = await run(
      'analytics.filtered_revenue_unconverted',
      await params(FILTER_SETS['a source']!),
    )
    expect(google).toHaveLength(1)
    expect(String(google[0]?.['currency'])).toBe('xyz')
    expect(Number(google[0]?.['charge_gross_minor'])).toBe(4_200)

    const mobile = await run(
      'analytics.filtered_revenue_unconverted',
      await params(FILTER_SETS['a substring']!),
    )
    expect(mobile).toEqual([])
  })

  it('lists the transactions of the selected visits, refunds beside their charge, page by page', async () => {
    const filters = FILTER_SETS['a session attribute']!
    // Every object of the range whose payment's visit is selected, failed
    // charge included: the list shows what happened, the totals what moved.
    const want = OBJECTS.filter((object) => {
      const visit = inRange(object.at) ? visitOf(object) : null
      return visit !== null && selects(visit, filters)
    })
      .sort((a, b) => (a.at < b.at ? 1 : -1))
      .map((object) => object.id)
    // The renewal c11 and r2, the refund of the June visit's earlier charge,
    // are US payments like any other: their visit is found by id.
    expect(want).toEqual(['c11', 'd2', 'r2', 'r1', 'c9', 'c8', 'c3', 'c1'])

    const first = await run('analytics.filtered_revenue_transactions', {
      ...(await params(filters)),
      cursor_occurred_at: TO,
      cursor_object_id: '',
      limit: 4,
    })
    expect(first.map((row) => String(row['object_id']))).toEqual(want.slice(0, 4))
    // The buyer's face is still the last-touch visit's.
    expect(String(first[0]?.['visitor'])).toBe('V5')

    const second = await run('analytics.filtered_revenue_transactions', {
      ...(await params(filters)),
      cursor_occurred_at: `${String(first[3]?.['occurred_at']).replace(' ', 'T')}Z`,
      cursor_object_id: String(first[3]?.['object_id']),
      limit: 4,
    })
    expect(second.map((row) => String(row['object_id']))).toEqual(want.slice(4))
    expect(String(second[0]?.['visitor'])).toBe('V1')
  })

  it('breaks revenue down by source for the selected visits, with no unattributed row', async () => {
    const rows = await run('analytics.filtered_revenue_attribution_last_referrer_domain', {
      ...(await params(FILTER_SETS['a session attribute']!)),
      limit: 100,
    })
    expect(
      rows.map((row) => [
        row['value'],
        Number(row['revenue_minor']),
        Number(row['orders']),
        Number(row['unconverted_orders']),
        Number(row['buyers']),
      ]),
    ).toEqual([
      // c1 and the unconverted c9 from V1's US visit, and the renewal c11
      // credited to V5's June visit from Google.
      ['google.com', 12_900, 3, 1, 2],
      ['x.com', 500, 1, 0, 1],
    ])

    // The denominator is filtered too: US visits from Google that began in
    // the range are V1's and V7's (V6's was retracted, V1's second is DE).
    const visitors = await run('analytics.filtered_revenue_attribution_visitors_referrer_domain', {
      ...(await params(FILTER_SETS['a session attribute']!)),
      values: ['google.com', 'x.com'],
    })
    expect(
      Object.fromEntries(visitors.map((row) => [String(row['value']), Number(row['visitors'])])),
    ).toEqual({ 'google.com': 2, 'x.com': 1 })
  })

  it('counts segment visitors and buyers among the selected visits', async () => {
    const rows = await run(
      'analytics.filtered_revenue_segment_totals',
      await params(FILTER_SETS['a session attribute']!),
    )
    // V1, V3 and V7 visited from the US in the range; V1 and V3 bought.
    expect(Number(rows[0]?.['visitors'])).toBe(3)
    expect(Number(rows[0]?.['buyers'])).toBe(2)
    expect(Number(rows[0]?.['orders'])).toBe(3)
    expect(Number(rows[0]?.['revenue_minor'])).toBe(10_500)
    expect(Number(rows[0]?.['unconverted_orders'])).toBe(1)
  })

  it('reads the events before a purchase for the buyers of the selected visits', async () => {
    const filters = FILTER_SETS['a session attribute']!
    const population = await run(
      'analytics.filtered_revenue_purchase_population',
      await params(filters),
    )
    // V1, V3 and V5 paid from a US visit. V5's visit was in June, so V5 is a
    // payer of the range and NOT one of its visitors.
    expect(Number(population[0]?.['buyers_total'])).toBe(3)
    expect(Number(population[0]?.['payers_total'])).toBe(3)
    // The US visits that began in the range are V1's, V3's and V7's.
    expect(Number(population[0]?.['visitors_total'])).toBe(3)
    // Three visitors less three payers is zero, and the baseline is not: V7
    // visited and never paid. Counted, not subtracted.
    expect(Number(population[0]?.['non_buyers_total'])).toBe(1)

    // The unfiltered read counts the same way. Its visitors are V1, V2, V3
    // and V7 (V6's visit was retracted, V4's and V5's began before the range)
    // and its payers V1..V6 (V6's attribution still names it): four less six,
    // and the baseline is V7.
    const everyone = await run('analytics.revenue_purchase_population', {
      site_id: site,
      from: FROM,
      to: TO,
    })
    expect(Number(everyone[0]?.['payers_total'])).toBe(6)
    expect(Number(everyone[0]?.['non_buyers_total'])).toBe(1)

    const rows = await run('analytics.filtered_revenue_events_before_purchase', {
      ...(await params(filters)),
      window_ms: 86_400_000,
      limit: 50,
    })
    // V1 fired `signup` before buying. V7 fired it and never bought.
    expect(
      rows.map((row) => [
        row['event_name'],
        Number(row['buyers']),
        Number(row['non_buyer_visitors']),
      ]),
    ).toEqual([['signup', 1, 1]])

    // Germany: V1's second visit and V2's visit bought. V1's `signup` was
    // fired earlier that day, from the US visit, and still counts: the filter
    // chooses the buyers, and a buyer's path to the purchase is whole. V7's
    // `signup` is not a German visit's, so it is no part of this baseline.
    const germany = await run('analytics.filtered_revenue_events_before_purchase', {
      ...(await params([{ dimension: 'country', operator: 'is', values: ['DE'] }])),
      window_ms: 86_400_000,
      limit: 50,
    })
    expect(
      germany.map((row) => [
        row['event_name'],
        Number(row['buyers']),
        Number(row['non_buyer_visitors']),
      ]),
    ).toEqual([['signup', 1, 0]])
  })

  it('selects lifetime-value customers by the visit of their first payment', async () => {
    const read = async (filters: readonly AnalyticsFilter[]) => {
      const rows = await run('analytics.filtered_lifetime_value_summary', {
        ...(await params(filters)),
        as_of: AS_OF,
      })
      return {
        customers: Number(rows[0]?.['customers']),
        revenue: Number(rows[0]?.['revenue_minor']),
        leftOut: Number(rows[0]?.['customers_left_out']),
      }
    }
    // A (c1, the unconverted c9, c10, less the r1 refund) and C (c3, less the
    // held dispute d2). A's later German payment is still A's lifetime value:
    // the filter chooses customers, it does not cut their history.
    // H's first payment is the renewal c11, credited to a US visit from June.
    expect(await read(FILTER_SETS['a session attribute']!)).toEqual({
      customers: 3,
      revenue: 10_000 + 600 - 3_000 + 500 - 500 + 2_900,
      // E, F and G: first payments with no visit to check.
      leftOut: 3,
    })
    // B (c2, the dispute was won) only: A's FIRST payment was a US visit.
    expect(await read([{ dimension: 'country', operator: 'is', values: ['DE'] }])).toEqual({
      customers: 1,
      revenue: 2_000,
      leftOut: 3,
    })

    const bySource = await run('analytics.filtered_lifetime_value_acquisition_referrer_domain', {
      ...(await params(FILTER_SETS['a session attribute']!)),
      as_of: AS_OF,
      limit: 100,
    })
    expect(
      bySource.map((row) => [Number(row['site_row']), row['value'], Number(row['customers'])]),
    ).toEqual([
      [1, null, 3],
      [0, 'google.com', 2],
      [0, 'x.com', 1],
    ])

    const cohorts = await run('analytics.filtered_lifetime_value_cohorts', {
      ...(await params(FILTER_SETS['a session attribute']!)),
      as_of: AS_OF,
      timezone: 'UTC',
    })
    expect(
      cohorts.map((row) => [
        row['cohort'],
        Number(row['month_offset']),
        Number(row['revenue_minor']),
      ]),
    ).toEqual([['2026-08', 0, 10_500]])
  })

  it("puts only the selected visits' payments on a filtered funnel's steps", async () => {
    const rows = await run('analytics.filtered_funnel_visitor', {
      ...(await params(FILTER_SETS['a session attribute']!)),
      steps: ['/', '/pricing'],
      window_ms: 3_600_000,
      with_revenue: true,
    })
    // V1 and V7 entered at `/` from the US; V1 went on to /pricing and paid
    // 10,000 from that visit. The 600 of V1's German visit is not this
    // funnel's money.
    expect([Number(rows[0]?.['step_1']), Number(rows[0]?.['step_2'])]).toEqual([2, 1])
    expect([Number(rows[0]?.['buyers_1']), Number(rows[0]?.['buyers_2'])]).toEqual([1, 1])
    expect([Number(rows[0]?.['revenue_1']), Number(rows[0]?.['revenue_2'])]).toEqual([
      10_000, 10_000,
    ])
  })

  it('reads nothing from another site', async () => {
    const rows = await run(
      'analytics.filtered_revenue_summary_hour',
      await params(FILTER_SETS['a source']!),
    )
    expect(Number(rows[0]?.['charge_gross_minor'])).toBeLessThan(77_777)
  })
})
