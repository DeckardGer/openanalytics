import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createClient } from '@clickhouse/client'
import { migrateClickHouse } from '@openanalytics/clickhouse'
import { createCapturedLogger } from '@openanalytics/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHttpClickHouseReader } from '../../apps/query-gateway/src/clickhouse-http.ts'
import type { QueryParameterValue } from '../../apps/query-gateway/src/clickhouse.ts'
import {
  searchVisitors,
  visitorProfile,
  type VisitorReadDeps,
} from '../../apps/api/src/analytics/visitor-profiles.ts'
import { findOperation, historyPlan } from '../../apps/query-gateway/src/operations.ts'

/**
 * Visitor search and profiles, against a real migrated ClickHouse.
 *
 * What only a real server proves: the identify() link set (one person under
 * two cookieless ids is one profile), the keyset paging over an aggregate, the
 * `kind` browse filters including the revenue membership test, the identity
 * predicate's rotation branch, and the all-time revenue reads' current-version
 * rule. And, as everywhere, that another site's rows never come back.
 */

const URL_ = process.env['TEST_CLICKHOUSE_URL']
const USERNAME = process.env['TEST_CLICKHOUSE_USER'] ?? 'default'
const PASSWORD = process.env['TEST_CLICKHOUSE_PASSWORD'] ?? ''
const describeIfClickHouse = URL_ ? describe : describe.skip

const MIGRATIONS_DIR = fileURLToPath(
  new URL('../../packages/clickhouse/migrations/', import.meta.url),
)

const FROM = '2026-07-01T00:00:00.000Z'
const TO = '2026-07-08T00:00:00.000Z'

const at = (iso: string): string => iso.replace('T', ' ').replace('Z', '')

function charge(over: Record<string, unknown>): Record<string, unknown> {
  return {
    provider: 'stripe',
    object_kind: 'charge',
    version: 1,
    status: 'succeeded',
    livemode: 1,
    currency: 'eur',
    gross_minor: 1000,
    reporting_currency: 'EUR',
    reporting_gross_minor: 1000,
    conversion_source: 'identity',
    conversion_rate: 1,
    ingested_via: 'webhook',
    ingested_at: '2026-07-10 00:00:00.000',
    ...over,
  }
}

function attribution(over: Record<string, unknown>): Record<string, unknown> {
  return {
    provider: 'stripe',
    version: 1,
    model_version: 1,
    window_days: 30,
    matched_via: 'conversion_event',
    confidence: 'exact',
    identity_scope: 'identified',
    journey: '[]',
    computed_at: '2026-07-10 00:00:00.000',
    ...over,
  }
}

describeIfClickHouse('visitor search and profile gateway operations', () => {
  const url = URL_ as string
  const database = `vp_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let client: ReturnType<typeof createClient>

  const reader = createHttpClickHouseReader({
    url,
    database,
    username: USERNAME,
    password: PASSWORD,
  })

  const run = async (
    operationId: string,
    input: Record<string, unknown>,
    history?: string,
  ): Promise<Record<string, unknown>[]> => {
    const operation = findOperation(operationId)
    if (!operation) throw new Error(`no such operation ${operationId}`)
    const parameters = operation.bindParams(input) as Record<string, QueryParameterValue>
    const result = await reader.query({
      sql: history ? historyPlan(operationId)! : operation.sql,
      parameters: history
        ? { ...parameters, history_run: history, history_cutover: '2026-07-03 00:00:00.000' }
        : parameters,
      signal: new AbortController().signal,
      queryId: randomUUID(),
      settings: {
        max_threads: 2,
        max_memory_usage: 600000000,
        max_bytes_before_external_group_by: 250000000,
        max_bytes_before_external_sort: 250000000,
        max_execution_time: 20,
        max_result_rows: 200_000,
        result_overflow_mode: 'throw',
      },
    })
    return [...result.rows]
  }

  let seq = 0
  const raw = (over: Record<string, unknown>): Record<string, unknown> => {
    seq += 1
    return {
      schema_version: 1,
      batch_id: 'b',
      event_id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
      type: 'page_view',
      name: '',
      billable: 1,
      anonymous_id: '',
      user_id: '',
      session_id: '',
      page_path: '',
      page_title: '',
      referrer_domain: '',
      utm_source: '',
      utm_medium: '',
      utm_campaign: '',
      country: '',
      city: '',
      device_type: '',
      browser: '',
      os: '',
      properties: '{}',
      ...over,
      occurred_at: at(String(over['occurred_at'])),
    }
  }

  const insert = async (table: string, rows: readonly Record<string, unknown>[]) => {
    await client.insert({ table, values: rows, format: 'JSONEachRow' })
  }

  const site = randomUUID()
  const other = randomUUID()
  // A third site for the shared-device case, so its ids stay out of the
  // browse lists the tests above pin.
  const shared = randomUUID()
  const contextOf = (hash: string) =>
    createHash('sha256').update(`oa-identity-context:${hash}`).digest('hex')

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

    await insert('events_raw', [
      // Ana, day 1, cookieless id `d1-ana`: lands from Google, reads pricing.
      raw({
        site_id: site,
        occurred_at: '2026-07-02T09:00:00.000Z',
        anonymous_id: 'd1-ana',
        session_id: 's-ana-1',
        page_path: '/',
        referrer_domain: 'google.com',
        utm_campaign: 'launch',
        country: 'NL',
        device_type: 'desktop',
        browser: 'firefox',
        os: 'linux',
      }),
      raw({
        site_id: site,
        occurred_at: '2026-07-02T09:01:00.000Z',
        anonymous_id: 'd1-ana',
        session_id: 's-ana-1',
        page_path: '/pricing',
      }),
      raw({
        site_id: site,
        occurred_at: '2026-07-02T09:02:00.000Z',
        type: 'identify',
        anonymous_id: 'd1-ana',
        user_id: 'uh-ana',
        session_id: 's-ana-1',
      }),
      // Her IP moved mid-visit: the same session hint, another id, same date.
      raw({
        site_id: site,
        occurred_at: '2026-07-02T09:03:00.000Z',
        anonymous_id: 'd1-ana-moved',
        session_id: 's-ana-1',
        page_path: '/signup',
      }),
      // Ana, day 3, rotated id `d3-ana`, identifies again: one profile.
      raw({
        site_id: site,
        occurred_at: '2026-07-04T10:00:00.000Z',
        anonymous_id: 'd3-ana',
        session_id: 's-ana-2',
        page_path: '/docs',
        country: 'BE',
        device_type: 'mobile',
        browser: 'safari',
        os: 'ios',
      }),
      raw({
        site_id: site,
        occurred_at: '2026-07-04T10:01:00.000Z',
        type: 'identify',
        anonymous_id: 'd3-ana',
        user_id: 'uh-ana',
        session_id: 's-ana-2',
      }),
      raw({
        site_id: site,
        occurred_at: '2026-07-04T10:02:00.000Z',
        type: 'conversion',
        name: 'purchase',
        anonymous_id: 'd3-ana',
        session_id: 's-ana-2',
        properties: '{"plan":"pro"}',
      }),
      // The tracker's payment-linking signal (revenue linking): stored as a
      // conversion for the matcher, and counted as an event, never as one of
      // the visitor's conversions.
      raw({
        site_id: site,
        occurred_at: '2026-07-04T10:02:30.000Z',
        type: 'conversion',
        name: 'oa:purchase',
        anonymous_id: 'd3-ana',
        session_id: 's-ana-2',
        properties: '{"order_id":"7f3c2a10-5b6d-4e8f-9a01-23456789abcd"}',
      }),
      raw({
        site_id: site,
        occurred_at: '2026-07-04T10:03:00.000Z',
        type: 'custom_event',
        name: 'oa:scroll_50',
        anonymous_id: 'd3-ana',
        session_id: 's-ana-2',
      }),
      // Bo: a stable cookie id, never identifies, never pays.
      raw({
        site_id: site,
        occurred_at: '2026-07-03T08:00:00.000Z',
        anonymous_id: 'v_bo',
        session_id: 's-bo-1',
        page_path: '/',
      }),
      raw({
        site_id: site,
        occurred_at: '2026-07-05T08:00:00.000Z',
        anonymous_id: 'v_bo',
        session_id: 's-bo-2',
        page_path: '/blog',
      }),
      // Cy: identifies as somebody else.
      raw({
        site_id: site,
        occurred_at: '2026-07-06T12:00:00.000Z',
        anonymous_id: 'v_cy',
        session_id: 's-cy-1',
        page_path: '/',
      }),
      raw({
        site_id: site,
        occurred_at: '2026-07-06T12:01:00.000Z',
        type: 'identify',
        anonymous_id: 'v_cy',
        user_id: 'uh-cy',
        session_id: 's-cy-1',
      }),
      // Another site's visitor under Ana's hash and id: never returned.
      raw({
        site_id: other,
        occurred_at: '2026-07-04T11:00:00.000Z',
        anonymous_id: 'd3-ana',
        session_id: 's-x',
        page_path: '/elsewhere',
      }),
      raw({
        site_id: other,
        occurred_at: '2026-07-04T11:01:00.000Z',
        type: 'identify',
        anonymous_id: 'x-ana',
        user_id: 'uh-ana',
        session_id: 's-x',
      }),
      // One shared device (or one NAT, cookieless): Dee and Eve both sign in
      // under `v_shared`, and each has a device of their own as well. Eve's
      // own device was also once shared with Fay.
      raw({
        site_id: shared,
        occurred_at: '2026-07-02T08:00:00.000Z',
        type: 'identify',
        anonymous_id: 'v_shared',
        user_id: 'uh-dee',
        session_id: 's-sh-1',
      }),
      raw({
        site_id: shared,
        occurred_at: '2026-07-03T08:00:00.000Z',
        type: 'identify',
        anonymous_id: 'v_shared',
        user_id: 'uh-eve',
        session_id: 's-sh-2',
      }),
      raw({
        site_id: shared,
        occurred_at: '2026-07-04T08:00:00.000Z',
        type: 'identify',
        anonymous_id: 'v_dee',
        user_id: 'uh-dee',
        session_id: 's-dee',
      }),
      raw({
        site_id: shared,
        occurred_at: '2026-07-05T08:00:00.000Z',
        type: 'identify',
        anonymous_id: 'v_eve',
        user_id: 'uh-eve',
        session_id: 's-eve',
      }),
      raw({
        site_id: shared,
        occurred_at: '2026-07-05T09:00:00.000Z',
        type: 'identify',
        anonymous_id: 'v_eve',
        user_id: 'uh-fay',
        session_id: 's-eve',
      }),
    ])

    await insert('revenue_events', [
      // Ana's purchase, attributed to her identify hash, in June — before the
      // profile's range: lifetime value is not range-bound.
      charge({
        site_id: site,
        object_id: 'ch_ana_1',
        occurred_at: '2026-06-20 10:00:00.000',
        gross_minor: 2900,
        reporting_gross_minor: 2900,
        subscription_id: 'sub_ana',
        product_name: 'Pro',
      }),
      // A renewal, attributed to the day-3 anonymous id.
      charge({
        site_id: site,
        object_id: 'ch_ana_2',
        occurred_at: '2026-07-04 10:02:00.000',
        gross_minor: 2900,
        reporting_gross_minor: 2900,
        subscription_id: 'sub_ana',
        product_name: 'Pro',
      }),
      // An unconverted charge: listed, never summed.
      charge({
        site_id: site,
        object_id: 'ch_ana_3',
        occurred_at: '2026-07-05 10:00:00.000',
        currency: 'jpy',
        gross_minor: 500,
        reporting_gross_minor: 0,
        conversion_source: 'unavailable',
      }),
      // A failed charge: never eligible.
      charge({
        site_id: site,
        object_id: 'ch_ana_failed',
        occurred_at: '2026-07-05 11:00:00.000',
        status: 'failed',
      }),
      // Re-attributed away from Ana in its newest version.
      charge({ site_id: site, object_id: 'ch_moved', occurred_at: '2026-07-03 10:00:00.000' }),
      // Another site's money under Ana's hash.
      charge({ site_id: other, object_id: 'ch_other', occurred_at: '2026-07-04 10:00:00.000' }),
      // On the shared-device site: Eve paid (and was the last to sign in on
      // `v_shared`), and so did Dee.
      charge({ site_id: shared, object_id: 'ch_eve', occurred_at: '2026-07-03 09:00:00.000' }),
      charge({ site_id: shared, object_id: 'ch_dee', occurred_at: '2026-07-04 09:00:00.000' }),
    ])
    await insert('revenue_attributions', [
      attribution({
        site_id: site,
        object_id: 'ch_ana_1',
        occurred_at: '2026-06-20 10:00:00.000',
        visitor_id: 'uh-ana',
        user_id: 'uh-ana',
        lt_session_id: 'lt-1',
      }),
      attribution({
        site_id: site,
        object_id: 'ch_ana_2',
        occurred_at: '2026-07-04 10:02:00.000',
        visitor_id: 'd3-ana',
        identity_scope: 'anonymous_day',
        lt_session_id: 'lt-2',
      }),
      attribution({
        site_id: site,
        object_id: 'ch_ana_3',
        occurred_at: '2026-07-05 10:00:00.000',
        visitor_id: 'uh-ana',
      }),
      attribution({
        site_id: site,
        object_id: 'ch_ana_failed',
        occurred_at: '2026-07-05 11:00:00.000',
        visitor_id: 'uh-ana',
      }),
      attribution({
        site_id: site,
        object_id: 'ch_moved',
        occurred_at: '2026-07-03 10:00:00.000',
        visitor_id: 'uh-ana',
        version: 1,
      }),
      attribution({
        site_id: site,
        object_id: 'ch_moved',
        occurred_at: '2026-07-03 10:00:00.000',
        visitor_id: 'somebody-else',
        version: 2,
      }),
      attribution({
        site_id: other,
        object_id: 'ch_other',
        occurred_at: '2026-07-04 10:00:00.000',
        visitor_id: 'uh-ana',
      }),
      attribution({
        site_id: shared,
        object_id: 'ch_eve',
        occurred_at: '2026-07-03 09:00:00.000',
        visitor_id: 'uh-eve',
      }),
      attribution({
        site_id: shared,
        object_id: 'ch_dee',
        occurred_at: '2026-07-04 09:00:00.000',
        visitor_id: 'uh-dee',
      }),
    ])

    const lifecycle = (over: Record<string, unknown>) => ({
      site_id: site,
      provider: 'stripe',
      subscription_id: 'sub_ana',
      generation: 2,
      livemode: 1,
      billing_interval: 'month',
      currency: 'eur',
      mrr_delta_minor: 0,
      reporting_currency: 'EUR',
      reporting_mrr_delta_minor: 0,
      conversion_source: 'identity',
      active_delta: 0,
      trial_delta: 0,
      customer_hash: 'c',
      ingested_at: '2026-07-10 00:00:00.000',
      ...over,
    })
    await insert('subscription_lifecycle', [
      lifecycle({
        seq: 0,
        kind: 'started',
        occurred_at: '2026-06-20 10:00:00.000',
        status: 'active',
        reporting_mrr_delta_minor: 2900,
        active_delta: 1,
      }),
      lifecycle({
        seq: 1,
        kind: 'cancel_scheduled',
        occurred_at: '2026-07-05 09:00:00.000',
        status: 'active',
      }),
      // A superseded generation that said something else: ignored.
      lifecycle({
        seq: 2,
        generation: 1,
        kind: 'ended',
        occurred_at: '2026-07-06 09:00:00.000',
        status: 'canceled',
      }),
    ])
  }, 120_000)

  afterAll(async () => {
    if (client) {
      await client.command({ query: `DROP DATABASE IF EXISTS ${database}` })
      await client.close()
    }
  })

  const search = (over: Record<string, unknown> = {}) =>
    run('analytics.visitor_search', { site_id: site, from: FROM, to: TO, ...over })

  const reads = (calls: string[], history?: string): VisitorReadDeps => ({
    now: () => new Date(TO),
    freshness: async () => ({ state: 'ok', watermark: null }),
    gatewayFilters: async () => [],
    gateway: {
      async query<T>(operation: string, params: Record<string, unknown>) {
        calls.push(operation)
        const rows = await run(operation, params, history)
        return {
          operation,
          rows: rows as T[],
          meta: { row_count: rows.length, truncated: false, elapsed_ms: 0, cached: false },
        }
      },
    },
  })
  const browse = {
    from: FROM,
    to: TO,
    filters: [],
    kind: 'recent',
    limit: 50,
    includeRevenue: true,
  } as const

  it('batches account totals for the page, keeping anonymous and shared browsers separate', async () => {
    const calls: string[] = []
    const deps = reads(calls)
    const list = await searchVisitors(deps, { ...browse, siteId: site })
    expect(list.items.map((row) => row.visitor)).toEqual(['v_cy', 'v_bo', 'd3-ana', 'd1-ana-moved'])
    expect(calls).toEqual([
      'analytics.visitor_search',
      'analytics.visitor_accounts',
      'analytics.visitor_lifetime_revenue',
    ])
    expect(list.items[1]).toMatchObject({ is_account: false, sessions: 2, pageviews: 2 })
    expect(JSON.stringify(list)).not.toContain('uh-ana')
    const profile = await visitorProfile(deps, {
      ...browse,
      siteId: site,
      visitor: 'd3-ana',
      includeMoneyRows: false,
    })
    expect(list.items[2]).toMatchObject({
      ...profile.activity,
      is_account: true,
      first_seen: profile.identity.first_seen,
      last_seen: profile.identity.last_seen,
      country: profile.identity.country,
      revenue: profile.revenue,
    })
    // A prefix still opens the exact matching id, but includes the other browser's charge.
    const prefix = await searchVisitors(deps, {
      ...browse,
      siteId: site,
      visitor: 'd1-ana',
      limit: 1,
    })
    expect(prefix.items[0]?.visitor).toBe('d1-ana-moved')
    const next = await searchVisitors(deps, {
      ...browse,
      siteId: site,
      visitor: 'd1-ana',
      limit: 1,
      cursor: prefix.next_cursor!,
    })
    expect(next.items[0]).toMatchObject({
      visitor: 'd1-ana',
      ...profile.activity,
      revenue: profile.revenue,
    })
    expect(
      (
        await searchVisitors(deps, {
          ...browse,
          siteId: site,
          visitor: 'd1-ana',
          limit: 1,
          cursor: next.next_cursor!,
        })
      ).items,
    ).toEqual([])
    const kiosk = await searchVisitors(deps, { ...browse, siteId: shared })
    expect(kiosk.items.find((row) => row.visitor === 'v_shared')).toMatchObject({
      is_account: false,
      sessions: 0,
    })
    expect(kiosk.items.find((row) => row.visitor === 'v_dee')).toMatchObject({
      is_account: true,
      sessions: 0,
    })
  })

  it('keeps event-only activity visible without adding visits to the list or profile', async () => {
    const siteId = randomUUID(),
      visitor = 'v_event_only'
    await insert('events_raw', [
      raw({
        site_id: siteId,
        anonymous_id: visitor,
        type: 'custom_event',
        name: 'saved',
        session_id: 'orphan',
        occurred_at: FROM,
      }),
    ])
    const input = { ...browse, siteId, visitor, includeRevenue: false }
    const deps = reads([])
    const profile = await visitorProfile(deps, { ...input, includeMoneyRows: false })
    expect.soft(profile.activity).toMatchObject({ sessions: 0, events: 1 })
    expect.soft(profile.sessions).toEqual([])
    expect.soft(profile.event_groups).toMatchObject([{ entries: [{ name: 'saved' }] }])
    expect((await searchVisitors(deps, input)).items[0]).toMatchObject({ sessions: 0, events: 1 })
  })

  it('keeps the requested browser and the newest 49 links when a profile is capped', async () => {
    const many = randomUUID()
    await insert(
      'events_raw',
      Array.from({ length: 55 }, (_, index) =>
        raw({
          site_id: many,
          type: 'identify',
          anonymous_id: 'v_many_' + index,
          user_id: 'many',
          session_id: 's' + index,
          occurred_at: new Date(Date.parse(FROM) + 1000 * index).toISOString(),
        }),
      ),
    )
    const deps = reads([])
    const visitor = 'v_many_0'
    const input = { ...browse, siteId: many, visitor, includeRevenue: false }
    const list = await searchVisitors(deps, input)
    const profile = await visitorProfile(deps, { ...input, includeMoneyRows: false })
    expect(profile.identity.linked_visitors).toHaveLength(49)
    expect(profile.activity.sessions).toBe(0)
    expect(list.items[0]).toMatchObject({
      ...profile.activity,
      first_seen: FROM,
      last_seen: profile.identity.last_seen,
    })
  })

  it('follows one account across the published history cutover without counting overlap', async () => {
    const generation = randomUUID()
    const mixed = randomUUID()
    const signIn = (id: string, when: string) =>
      raw({
        site_id: mixed,
        anonymous_id: id,
        user_id: 'same',
        type: 'identify',
        session_id: id,
        occurred_at: when,
      })
    await insert('history_events', [
      {
        ...signIn('v_old', '2026-07-01T02:00:00.000Z'),
        origin: 'import',
        import_run_id: generation,
      },
      {
        ...signIn('v_late', '2026-07-05T02:00:00.000Z'),
        origin: 'import',
        import_run_id: generation,
      },
    ])
    await insert('events_raw', [
      signIn('v_early', '2026-07-02T02:00:00.000Z'),
      signIn('v_new', '2026-07-03T00:00:00.000Z'),
    ])
    const list = await searchVisitors(reads([], generation), {
      ...browse,
      siteId: mixed,
      includeRevenue: false,
    })
    expect(list.items).toHaveLength(1)
    const profile = await visitorProfile(reads([], generation), {
      ...browse,
      from: new Date(0).toISOString(),
      allTime: true,
      siteId: mixed,
      visitor: 'v_new',
      includeRevenue: false,
      includeMoneyRows: false,
    })
    expect(profile.identity.is_account).toBe(true)
    expect(list.items[0]).toMatchObject({
      ...profile.activity,
      visitor: 'v_new',
      is_account: true,
      sessions: 0,
      first_seen: '2026-07-01T02:00:00.000Z',
    })
  })

  it('browses visitors newest last-seen first, with the identify() fold and counts', async () => {
    const rows = await search()
    expect(rows.map((row) => row['visitor'])).toEqual(['v_cy', 'v_bo', 'd3-ana', 'd1-ana-moved'])
    const bo = rows.find((row) => row['visitor'] === 'v_bo')!
    expect(Number(bo['pageviews'])).toBe(2)
    expect(Number(bo['sessions'])).toBe(2)
    expect(bo['user_id']).toBe('')
    const ana = rows.find((row) => row['visitor'] === 'd3-ana')!
    expect(ana['user_id']).toBe('uh-ana')
    expect(Number(ana['events'])).toBe(3)
    // `purchase`; the `oa:purchase` linking signal is not a conversion.
    expect(Number(ana['conversions'])).toBe(1)
    expect(ana['country']).toBe('BE')
  })

  it('pages on the (last_seen, visitor) keyset without skipping or repeating', async () => {
    const first = await search({ limit: 2 })
    expect(first.map((row) => row['visitor'])).toEqual(['v_cy', 'v_bo'])
    const last = first[1]!
    const second = await search({
      limit: 2,
      cursor_last_seen: new Date(`${String(last['last_seen']).replace(' ', 'T')}Z`).toISOString(),
      cursor_visitor: String(last['visitor']),
    })
    expect(second.map((row) => row['visitor'])).toEqual(['d3-ana', 'd1-ana-moved'])
  })

  it('finds one account for an identify() hash, on this site only', async () => {
    const rows = await search({ user_ids: ['uh-ana'] })
    expect(rows.map((row) => row['visitor']).sort()).toEqual(['d3-ana'])
    expect(await search({ user_ids: ['uh-nobody'] })).toEqual([])
  })

  it('finds a visitor by id or id prefix', async () => {
    expect((await search({ visitor_prefix: 'd1-ana-moved' })).map((row) => row['visitor'])).toEqual(
      ['d1-ana-moved'],
    )
    expect((await search({ visitor_prefix: 'd1-ana' })).map((row) => row['visitor'])).toEqual([
      'd1-ana-moved',
      'd1-ana',
    ])
  })

  it('narrows the browse to identified visitors, and to visitors with eligible revenue', async () => {
    const identified = await search({ kind: 'identified' })
    expect(identified.map((row) => row['visitor'])).toEqual(['v_cy', 'd3-ana'])
    const paying = await search({ kind: 'revenue' })
    // d3-ana by its own attributed charge, d1-ana through its identify() hash.
    expect(paying.map((row) => row['visitor'])).toEqual(['d3-ana'])
  })

  it('narrows the browse to the sessions a filter set selects', async () => {
    const fact = (over: Record<string, unknown>) => ({
      site_id: site,
      version: 1,
      visitor_id: '',
      user_id: '',
      anonymous_id: '',
      session_hint: '',
      midnight_bridged: 0,
      session_end: '2026-07-02 09:05:00.000',
      pageviews: 1,
      engaged: 1,
      active_duration_ms: 0,
      session_duration_ms: 0,
      entry_page_path: '/',
      exit_page_path: '/',
      referrer_domain: '',
      utm_source: '',
      utm_medium: '',
      utm_campaign: '',
      device_type: '',
      browser: '',
      os: '',
      city: '',
      finalized: 1,
      retracted: 0,
      computed_at: '2026-07-10 00:00:00.000',
      ...over,
    })
    await insert('session_facts_versions', [
      fact({
        session_id: 'f-ana-1',
        session_hints: ['s-ana-1'],
        session_start: '2026-07-02 09:00:00.000',
        country: 'NL',
      }),
      fact({
        session_id: 'f-bo-1',
        session_hints: ['s-bo-1'],
        session_start: '2026-07-03 08:00:00.000',
        country: 'US',
      }),
    ])
    await insert('session_facts_versions', [
      fact({
        site_id: shared,
        session_id: 'f-kiosk',
        session_hints: ['s-sh-1'],
        session_start: '2026-07-02 08:00:00.000',
        session_end: '2026-07-02 08:01:00.000',
        country: 'NL',
      }),
    ])
    const selected = [{ dimension: 'country', operator: 'is', values: ['NL'] }] as const
    const deps = { ...reads([]), gatewayFilters: async () => selected }
    const filtered = await searchVisitors(deps, { ...browse, siteId: site, filters: selected })
    expect(filtered.items[1]).toMatchObject({
      visitor: 'd1-ana',
      is_account: true,
      sessions: 2,
      pageviews: 4,
    })
    // Only Dee's session matches, but Eve signed in on the same browser.
    const kiosk = await searchVisitors(deps, { ...browse, siteId: shared, filters: selected })
    expect(kiosk.items).toHaveLength(1)
    expect(kiosk.items[0]).toMatchObject({ visitor: 'v_shared', is_account: false, sessions: 0 })
    expect(kiosk.items[0]).not.toHaveProperty('revenue')
    const rows = await run('analytics.visitor_search_filtered', {
      site_id: site,
      from: FROM,
      to: TO,
      filters: [{ dimension: 'country', operator: 'is', values: ['NL'] }],
    })
    // Both ids of the session the filter selected, and nobody else's.
    expect(rows.map((row) => row['visitor'])).toEqual(['d1-ana-moved', 'd1-ana'])
    expect(Number(rows[1]!['pageviews'])).toBe(2)
  })

  it('refuses a range past the cap and a prefix too short to mean anything', () => {
    const op = findOperation('analytics.visitor_search')!
    expect(() =>
      op.bindParams({ site_id: site, from: '2026-01-01T00:00:00.000Z', to: TO }),
    ).toThrow()
    expect(() =>
      op.bindParams({ site_id: site, from: FROM, to: TO, visitor_prefix: 'v_' }),
    ).toThrow()
  })

  it('counts only settled charges at visitor and site level, including pending to paid', async () => {
    const site_id = randomUUID()
    const range = { site_id, from: FROM, to: TO }
    const statuses = [
      'paid',
      'succeeded',
      'partially_refunded',
      'refunded',
      'pending',
      'void',
      'failed',
      'canceled',
      'cancelled',
      'draft',
    ]
    const facts = statuses.map((status) => ({
      site_id,
      object_id: status,
      occurred_at: at(FROM),
      status,
    }))
    await insert(
      'events_raw',
      statuses.map((anonymous_id) => raw({ site_id, anonymous_id, occurred_at: FROM })),
    )
    await insert(
      'revenue_events',
      facts.map((f) => charge(f)),
    )
    await insert(
      'revenue_attributions',
      facts.map(({ site_id, object_id, occurred_at }) =>
        attribution({
          site_id,
          object_id,
          occurred_at,
          visitor_id: object_id,
          lt_referrer_domain: 'google.com',
        }),
      ),
    )
    const check = async (count: number) => {
      const expected = statuses.slice(0, count).sort()
      const keyed = { site_id, keys: statuses }
      const ids = async (op: string, params: Record<string, unknown>, key: string) =>
        (await run('analytics.' + op, params)).map((r) => r[key]).sort()
      expect.soft(await ids('visitor_payments', keyed, 'object_id')).toEqual(expected)
      expect.soft(await ids('visitor_lifetime_revenue', keyed, 'visitor_key')).toEqual(expected)
      expect
        .soft(await ids('visitor_search', { ...range, kind: 'revenue' }, 'visitor'))
        .toEqual(expected)
      expect
        .soft(
          await ids(
            'revenue_transactions',
            { ...range, cursor_occurred_at: TO, cursor_object_id: '', limit: 100 },
            'object_id',
          ),
        )
        .toEqual(expected)
      const totals = await run('analytics.revenue_attribution_last_referrer_domain', range)
      expect.soft(totals.reduce((sum, r) => sum + Number(r['revenue_minor']), 0)).toBe(count * 1000)
    }
    await check(4)
    await insert('revenue_events', [charge({ ...facts[4], version: 2, status: 'paid' })])
    await check(5)
  })

  it('keeps a full year across 22 browsers under the dashboard read limits', async () => {
    const site_id = randomUUID()
    const range = { site_id, from: '2025-07-08T00:00:00.000Z', to: TO }
    const ids = Array.from({ length: 22 }, (_, i) => 'browser-' + i)
    await insert(
      'events_raw',
      ids.flatMap((anonymous_id, i) => {
        const base = {
          site_id,
          anonymous_id,
          session_id: anonymous_id,
          occurred_at: i === 0 ? FROM : '2025-08-01T00:00:00.000Z',
        }
        return [
          raw({ ...base, type: 'identify', user_id: 'account' }),
          raw({ ...base, page_path: '/old' }),
        ]
      }),
    )
    const links = await run('analytics.visitor_identity', { ...range, visitor: ids[0] })
    const visitors = links.map((row) => row['visitor'])
    expect(new Set(visitors)).toEqual(new Set(ids))
    const [summary] = await run('analytics.visitor_profile', { ...range, visitors })
    expect(Number(summary?.['pageviews'])).toBe(22)
    expect(await run('analytics.visitor_timeline', { ...range, visitors })).toHaveLength(44)
    await expect(run('analytics.visitor_search', range)).rejects.toThrow()
  })

  it('resolves the identity set through identify(), the asked-for id first', async () => {
    const rows = await run('analytics.visitor_identity', {
      site_id: site,
      from: FROM,
      to: TO,
      visitor: 'd3-ana',
    })
    expect(rows.map((row) => row['visitor'])).toEqual(['d3-ana', 'd1-ana'])
    expect(new Set(rows.map((row) => row['user_id']))).toEqual(new Set(['uh-ana']))
    expect(
      await run('analytics.visitor_identity', {
        site_id: site,
        from: FROM,
        to: TO,
        visitor: 'v_bo',
      }),
    ).toEqual([])
  })

  it('summarises the set: first touch, latest labels, counts, rotation branch included', async () => {
    const [row] = await run('analytics.visitor_profile', {
      site_id: site,
      from: FROM,
      to: TO,
      visitors: ['d3-ana', 'd1-ana'],
    })
    expect(Number(row!['pageviews'])).toBe(4) // '/', '/pricing', '/signup' (moved id), '/docs'
    expect(Number(row!['sessions'])).toBe(2)
    // `purchase`; the `oa:purchase` linking signal is not a conversion.
    expect(Number(row!['conversions'])).toBe(1)
    expect(Number(row!['identifies'])).toBe(2)
    expect(row!['ft_referrer_domain']).toBe('google.com')
    expect(row!['ft_utm_campaign']).toBe('launch')
    expect(row!['ft_page_path']).toBe('/')
    expect(row!['country']).toBe('BE')
    expect(row!['browser']).toBe('safari')
    expect(String(row!['first_seen'])).toContain('2026-07-02 09:00:00')
    expect(String(row!['last_seen'])).toContain('2026-07-04 10:03:00')
  })

  it('lists the timeline newest first, with events and identify() rows, on this site only', async () => {
    const rows = await run('analytics.visitor_timeline', {
      site_id: site,
      from: FROM,
      to: TO,
      visitors: ['d3-ana', 'd1-ana'],
    })
    expect(rows.map((row) => [row['type'], row['name'] || row['page_path']])).toEqual([
      ['custom_event', 'oa:scroll_50'],
      ['conversion', 'oa:purchase'],
      ['conversion', 'purchase'],
      ['identify', ''],
      ['page_view', '/docs'],
      ['page_view', '/signup'],
      ['identify', ''],
      ['page_view', '/pricing'],
      ['page_view', '/'],
    ])
    expect(rows[2]!['properties']).toBe('{"plan":"pro"}')
    expect(rows.some((row) => row['page_path'] === '/elsewhere')).toBe(false)
  })

  it('reads payments for every key, all time, current version, eligible only', async () => {
    const rows = await run('analytics.visitor_payments', {
      site_id: site,
      keys: ['d3-ana', 'd1-ana', 'uh-ana'],
    })
    expect(rows.map((row) => row['object_id'])).toEqual(['ch_ana_3', 'ch_ana_2', 'ch_ana_1'])
    expect(rows[2]!['subscription_id']).toBe('sub_ana')
    expect(rows[2]!['session_id']).toBe('lt-1')

    const totals = await run('analytics.visitor_lifetime_revenue', {
      site_id: site,
      keys: ['d3-ana', 'd1-ana', 'uh-ana'],
    })
    const byKey = Object.fromEntries(
      totals.map((row) => [row['visitor_key'], Number(row['amount_minor'])]),
    )
    // The unconverted charge is listed above and summed nowhere.
    expect(byKey).toEqual({ 'd3-ana': 2900, 'uh-ana': 2900 })
  })

  it('reads the current state of the subscriptions behind the charges', async () => {
    const rows = await run('analytics.visitor_subscriptions', {
      site_id: site,
      keys: ['uh-ana'],
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]!['status']).toBe('active')
    expect(rows[0]!['billing_interval']).toBe('month')
    expect(Number(rows[0]!['mrr_minor'])).toBe(2900)
  })

  it('counts the distinct identify() hashes of each id in the identity set', async () => {
    const rows = await run('analytics.visitor_identity', {
      site_id: shared,
      from: FROM,
      to: TO,
      visitor: 'v_shared',
    })
    const hashes = (visitor: string) =>
      new Set(rows.filter((row) => row['visitor'] === visitor).map((row) => row['user_id']))
    expect(hashes('v_shared')).toEqual(new Set(['uh-dee', 'uh-eve']))
    for (const row of rows) {
      const expected = row['visitor'] === 'v_dee' ? 1 : 2
      expect(Number(row['user_hashes']), String(row['visitor'])).toBe(expected)
    }
    // The asked-for id first, whatever the cap drops.
    expect(rows[0]!['visitor']).toBe('v_shared')
  })

  it('restricts the identity set to the user an identity context names', async () => {
    const rows = await run('analytics.visitor_identity', {
      site_id: shared,
      from: FROM,
      to: TO,
      visitor: 'v_shared',
      context: contextOf('uh-dee'),
    })
    expect(rows.map((row) => [row['visitor'], row['user_id']])).toEqual([
      ['v_shared', 'uh-dee'],
      ['v_dee', 'uh-dee'],
    ])
    // A context the id never identified as: nothing to expand through.
    expect(
      await run('analytics.visitor_identity', {
        site_id: shared,
        from: FROM,
        to: TO,
        visitor: 'v_dee',
        context: contextOf('uh-eve'),
      }),
    ).toEqual([])
    expect(() =>
      findOperation('analytics.visitor_identity')!.bindParams({
        site_id: shared,
        from: FROM,
        to: TO,
        visitor: 'v_dee',
        context: 'not-a-digest',
      }),
    ).toThrow()
  })

  it('reports how many identify() hashes each search row signed in as', async () => {
    const rows = await run('analytics.visitor_search', { site_id: shared, from: FROM, to: TO })
    const byVisitor = Object.fromEntries(
      rows.map((row) => [row['visitor'], Number(row['user_hashes'])]),
    )
    expect(byVisitor).toEqual({ v_shared: 2, v_dee: 1, v_eve: 2 })
  })

  it('never lists a shared id as paying through whichever user signed in on it last', async () => {
    const rows = await run('analytics.visitor_search', {
      site_id: shared,
      from: FROM,
      to: TO,
      kind: 'revenue',
    })
    // `v_shared`'s latest sign-in is Eve, who paid; it is still not Eve.
    expect(rows.map((row) => row['visitor'])).toEqual(['v_dee'])
  })

  it('reads subscriptions from every eligible charge of the keys, not a page of payments', async () => {
    const rows = await run('analytics.visitor_subscriptions', {
      site_id: site,
      keys: ['d3-ana', 'd1-ana', 'uh-ana'],
    })
    expect(rows.map((row) => row['subscription_id'])).toEqual(['sub_ana'])
    expect(await run('analytics.visitor_subscriptions', { site_id: site, keys: ['v_bo'] })).toEqual(
      [],
    )
  })

  // Compare the bounded plan with the original unrestricted reference.
  describe('the identity set across shared devices and rotated ids', () => {
    const OWN = [
      'SELECT own.user_id FROM events_raw AS own',
      'WHERE own.site_id = {site_id:UUID}',
      "  AND own.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
      "  AND own.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
      "  AND own.type = 'identify'",
      '  AND own.anonymous_id = {visitor:String}',
      "  AND own.user_id != ''",
      "  AND ({context:String} = ''",
      "    OR lower(hex(SHA256(concat('oa-identity-context:', own.user_id)))) = {context:String})",
    ].join('\n')
    const FIVE_PASS = [
      'SELECT l.visitor AS visitor, l.user_id AS user_id,',
      '  l.last_identified AS last_identified, h.user_hashes AS user_hashes',
      'FROM (',
      '  SELECT ix.anonymous_id AS visitor, ix.user_id AS user_id,',
      '    max(ix.occurred_at) AS last_identified',
      '  FROM events_raw AS ix',
      '  WHERE ix.site_id = {site_id:UUID}',
      "    AND ix.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
      "    AND ix.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
      "    AND ix.type = 'identify'",
      "    AND ix.user_id != ''",
      "    AND ix.anonymous_id != ''",
      `    AND ix.user_id IN (${OWN})`,
      '  GROUP BY visitor, user_id',
      ') AS l',
      'INNER JOIN (',
      '  SELECT hx.anonymous_id AS anonymous_id, uniqExact(hx.user_id) AS user_hashes',
      '  FROM events_raw AS hx',
      '  WHERE hx.site_id = {site_id:UUID}',
      "    AND hx.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
      "    AND hx.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
      "    AND hx.type = 'identify'",
      "    AND hx.user_id != ''",
      '    AND hx.anonymous_id IN (',
      '      SELECT lx.anonymous_id FROM events_raw AS lx',
      '      WHERE lx.site_id = {site_id:UUID}',
      "        AND lx.occurred_at >= toDateTime64({from:String}, 3, 'UTC')",
      "        AND lx.occurred_at <  toDateTime64({to:String}, 3, 'UTC')",
      "        AND lx.type = 'identify'",
      `        AND lx.user_id IN (${OWN})`,
      '    )',
      '  GROUP BY anonymous_id',
      ') AS h ON h.anonymous_id = l.visitor',
      'ORDER BY (visitor = {visitor:String}) DESC, last_identified DESC, visitor ASC, user_id ASC',
      'LIMIT 101',
    ].join('\n')

    const crowd = randomUUID()
    const ids = Array.from({ length: 66 }, (_, index) => `c-id-${String(index).padStart(2, '0')}`)
    const users = Array.from({ length: 12 }, (_, index) => `c-user-${index}`)

    beforeAll(async () => {
      // A deterministic crowd: ids that sign in as several users (shared
      // devices), users on several ids, the same pairing repeated at other
      // instants, rows outside the range, rows with no id, and ids that only
      // ever viewed a page. Distinct instants, so the order is total.
      let state = 20260708
      const next = (): number => {
        state = (state * 1103515245 + 12345) % 2147483648
        // The high bits: the low ones of this generator barely move.
        return Math.floor(state / 65536)
      }
      const rows: Record<string, unknown>[] = []
      for (let index = 0; index < 520; index += 1) {
        const id = ids[next() % 60]!
        const user = users[next() % users.length]!
        const minute = String(index % 60).padStart(2, '0')
        const day = String(1 + (next() % 7)).padStart(2, '0')
        const hour = String(Math.floor(index / 60) + 8).padStart(2, '0')
        rows.push(
          raw({
            site_id: crowd,
            type: 'identify',
            anonymous_id: id,
            user_id: user,
            occurred_at: `2026-07-${day}T${hour}:${minute}:${String(index % 50).padStart(2, '0')}.${String(index).padStart(3, '0')}Z`,
          }),
        )
      }
      rows.push(
        // Outside the range: must change nothing.
        raw({
          site_id: crowd,
          type: 'identify',
          anonymous_id: ids[0],
          user_id: 'c-user-late',
          occurred_at: '2026-07-09T00:00:00.000Z',
        }),
        // An identify with no id on it.
        raw({
          site_id: crowd,
          type: 'identify',
          anonymous_id: '',
          user_id: users[0],
          occurred_at: '2026-07-03T00:00:00.500Z',
        }),
        // Ids that never signed in.
        ...ids.slice(60).map((id, index) =>
          raw({
            site_id: crowd,
            anonymous_id: id,
            occurred_at: `2026-07-02T03:00:0${index}.000Z`,
          }),
        ),
      )
      await insert('events_raw', rows)
    }, 60_000)

    const fivePass = async (input: Record<string, unknown>) => {
      const parameters = findOperation('analytics.visitor_identity')!.bindParams(input) as Record<
        string,
        QueryParameterValue
      >
      const result = await reader.query({
        sql: FIVE_PASS,
        parameters,
        signal: new AbortController().signal,
        queryId: randomUUID(),
        settings: { max_execution_time: 20 },
      })
      // Every pairing in this reference fixture is a live identify.
      return result.rows.map((row) => ({ ...row, imported: 0 }))
    }

    it('bounds the identity window to candidates before counting shared hashes', () => {
      const sql = findOperation('analytics.visitor_identity')!.sql
      expect(sql).toContain('ix.anonymous_id IN (SELECT candidate FROM candidates)')
    })

    it('answers every id, with and without every identity context, as the five-pass statement did', async () => {
      const cases: Record<string, unknown>[] = []
      for (const [siteId, visitors, hashes] of [
        [crowd, ids, users],
        [shared, ['v_shared', 'v_dee', 'v_nobody'], ['uh-dee', 'uh-eve']],
        [site, ['d3-ana', 'd1-ana', 'v_bo'], ['uh-ana']],
        [other, ['d3-ana', 'd1-ana'], ['uh-ana']],
      ] as const) {
        for (const visitor of visitors) {
          cases.push({ site_id: siteId, from: FROM, to: TO, visitor })
          for (const hash of hashes) {
            cases.push({ site_id: siteId, from: FROM, to: TO, visitor, context: contextOf(hash) })
          }
        }
      }
      let answered = 0
      for (const input of cases) {
        const want = await fivePass(input)
        expect(await run('analytics.visitor_identity', input), JSON.stringify(input)).toEqual(want)
        if (want.length > 0) answered += 1
      }
      // The comparison is not two empty answers agreeing with each other.
      expect(answered).toBeGreaterThan(60)
    }, 120_000)

    it('keeps the asked-for id inside the cap of a set larger than it', async () => {
      let capped = 0
      for (const visitor of ids) {
        const input = { site_id: crowd, from: FROM, to: TO, visitor }
        const want = await fivePass(input)
        if (want.length <= 100) continue
        capped += 1
        const rows = await run('analytics.visitor_identity', input)
        expect(rows, visitor).toEqual(want)
        expect(rows).toHaveLength(101)
        expect(rows[0]!['visitor']).toBe(visitor)
      }
      expect(capped).toBeGreaterThan(0)
    }, 60_000)
  })
})
