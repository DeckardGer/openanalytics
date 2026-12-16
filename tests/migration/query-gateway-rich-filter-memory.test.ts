import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createClient } from '@clickhouse/client'
import { migrateClickHouse } from '@openanalytics/clickhouse'
import type { AnalyticsFilter } from '@openanalytics/domain'
import { createCapturedLogger } from '@openanalytics/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHttpClickHouseReader } from '../../apps/query-gateway/src/clickhouse-http.ts'
import { findOperation } from '../../apps/query-gateway/src/operations.ts'
import type { QueryParameterValue } from '../../apps/query-gateway/src/clickhouse.ts'

/**
 * What a filtered read costs, measured under the limits it runs under.
 *
 * A filtered read ties every event to the canonical session that owns it with
 * an ASOF join, and an ASOF join's right side is a hash table that cannot spill
 * to disk. The self-hosted `oa_read` profile gives one read two threads and
 * 600 MB (`infra/selfhost/clickhouse/oa-entrypoint.sh`), so the size of those
 * tables is the difference between a dashboard and MEMORY_LIMIT_EXCEEDED. This
 * suite seeds one site with a quarter of traffic, runs the heavy filtered
 * statements with the profile's own settings, and reads what each one took
 * from `system.query_log`. It fails when a statement is refused for memory or
 * takes more than its budget.
 *
 * The budgets are not the profile's ceiling. Each is about one and a half times
 * what its statement took at this scale when it was set, on ClickHouse 26.3,
 * and sits below what the same statement took when every event clause built a
 * hash table of its own. So what fails here is a statement whose cost started
 * to grow with the number of clauses again, long before a real site finds the
 * ceiling. One more test says that directly: four event clauses may not take
 * much more than one.
 *
 * ## Running it at another scale
 *
 * The default seed (60,000 sessions, about 260,000 events) keeps the suite
 * inside CI's budget. To measure a change, seed more and print the table:
 *
 *     OA_BENCH_SESSIONS=550000 OA_BENCH_REPORT=1 \
 *       TEST_CLICKHOUSE_URL=http://localhost:8123 \
 *       pnpm exec vitest run --project migration \
 *       tests/migration/query-gateway-rich-filter-memory.test.ts
 *
 * At any scale but the default the budgets are not asserted (they were set for
 * the default), only that no statement is refused for memory, except the ones
 * named in `KNOWN_OVER_AT_SCALE`. `OA_BENCH_DATABASE=name` seeds that database
 * once and leaves it, so two checkouts can be measured on the same rows.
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

const DEFAULT_SESSIONS = 60_000
const SESSIONS = Number(process.env['OA_BENCH_SESSIONS'] ?? DEFAULT_SESSIONS)
const REPORT = process.env['OA_BENCH_REPORT'] === '1'
const KEPT_DATABASE = process.env['OA_BENCH_DATABASE']

/** Ninety days, the longest span but two that a filtered read accepts. */
const FROM = '2026-05-01T00:00:00.000Z'
const TO = '2026-07-30T00:00:00.000Z'
const AS_OF = '2026-08-01T00:00:00.000Z'
const SPAN_MS = Date.parse(TO) - Date.parse(FROM)

/**
 * The `oa_read` profile, as `oa-entrypoint.sh` renders it by default. Sent per
 * query because the suite's user is CI's admin, not the profile's.
 */
const OA_READ_PROFILE: Readonly<Record<string, string | number>> = {
  max_threads: 2,
  max_memory_usage: 600_000_000,
  max_bytes_before_external_group_by: 250_000_000,
  max_bytes_before_external_sort: 250_000_000,
  max_execution_time: 30,
  // `OA_BENCH_SETTINGS=name=value,name=value`: more settings, to try one.
  ...Object.fromEntries(
    (process.env['OA_BENCH_SETTINGS'] ?? '')
      .split(',')
      .filter((pair) => pair.includes('='))
      .map((pair) => pair.split('=', 2) as [string, string]),
  ),
}

const MEMORY_LIMIT_EXCEEDED = 241

const page = (operator: AnalyticsFilter['operator'], ...values: string[]): AnalyticsFilter => ({
  dimension: 'page',
  operator,
  values,
})
const event = (operator: AnalyticsFilter['operator'], ...values: string[]): AnalyticsFilter => ({
  dimension: 'event',
  operator,
  values,
})

/**
 * The filter sets. What the seed makes of each is in `seedSql`: `/pricing` is
 * viewed by a fifth of the sessions, `signup` fired by an eighth, `/rare` by
 * one in five thousand, and every page view is on `example.com`.
 */
const FILTERS: Readonly<Record<string, readonly AnalyticsFilter[]>> = {
  // No event clause: the cost of the events-side join alone.
  country: [{ dimension: 'country', operator: 'is', values: ['US'] }],
  page: [page('is', '/pricing')],
  rare: [page('is', '/rare')],
  'no match': [page('is', '/never-viewed')],
  'not page': [page('is_not', '/pricing')],
  '2 ev': [page('is', '/pricing'), event('is', 'signup')],
  '4 ev': [
    page('is', '/pricing'),
    event('is', 'signup'),
    page('not_contains', '/features'),
    event('is_not', 'cta_click'),
  ],
  // Every event matches: the boundary. See KNOWN_OVER_AT_SCALE.
  'every event': [{ dimension: 'hostname', operator: 'is', values: ['example.com'] }],
}

interface Probe {
  readonly operation: string
  readonly input: Record<string, unknown>
  readonly filters: readonly string[]
  /** MiB a statement may take at the default scale, per filter set. */
  readonly budgetMiB: number
}

const range = { from: FROM, to: TO }
const EVERY_FILTER = Object.keys(FILTERS)

const PROBES: readonly Probe[] = [
  {
    operation: 'analytics.filtered_overview_day',
    input: range,
    filters: EVERY_FILTER,
    budgetMiB: 115,
  },
  {
    operation: 'analytics.visitor_search_filtered',
    input: { ...range, limit: 50 },
    filters: EVERY_FILTER,
    budgetMiB: 200,
  },
  {
    operation: 'analytics.filtered_funnel_visitor',
    input: { ...range, steps: ['/', '/pricing'], window_ms: 3_600_000, with_revenue: true },
    filters: ['country', 'page', '2 ev', '4 ev'],
    budgetMiB: 135,
  },
  {
    operation: 'analytics.filtered_revenue_purchase_population',
    input: range,
    filters: ['page', '2 ev', '4 ev'],
    budgetMiB: 260,
  },
  {
    operation: 'analytics.filtered_revenue_events_before_purchase',
    input: { ...range, window_ms: 86_400_000, limit: 50 },
    filters: ['page', '2 ev'],
    budgetMiB: 185,
  },
  {
    operation: 'analytics.filtered_lifetime_value_summary',
    input: { ...range, as_of: AS_OF },
    filters: ['page', '2 ev'],
    budgetMiB: 110,
  },
  {
    operation: 'analytics.filtered_lifetime_value_cohorts',
    input: { ...range, as_of: AS_OF, timezone: 'UTC' },
    filters: ['page', '2 ev'],
    budgetMiB: 105,
  },
]

/**
 * Statements that are still refused at a scale above the default, by name.
 * Nothing is excused at the default scale.
 *
 * At 550,000 sessions and 2.36M events, a clause that matches EVERY event on
 * the visitor search needs about 770 MiB: every session is selected, so the
 * events-side join holds every hint of the window, on top of a grouping by
 * visitor that the unfiltered search pays too. The profile refuses it at 600.
 */
const KNOWN_OVER_AT_SCALE: ReadonlySet<string> = new Set(['visitor_search_filtered [every event]'])

/** How much more four event clauses may take than one, in MiB. */
const PER_CLAUSE_SLACK_MIB = 40

/**
 * One site's quarter, written by the server from `numbers()`.
 *
 * Session `i` begins `i / SESSIONS` of the way through the range and has three
 * to six events two seconds apart: `/`, then `/pricing` (one session in five)
 * or a docs page, then a custom event (one in four, `signup` for half of
 * those) or a blog page, then `/features` or, one time in five thousand,
 * `/rare`. So the selectivities the filter sets rely on are exact fractions.
 *
 * The hints are the shape production's are: 64 hex characters. One session in
 * twenty carries the hint of the session before it (a tab left open across an
 * idle split), and one in ten has a second tab with a hint of its own, so both
 * reasons a hint is not a session are in the data the join has to resolve.
 */
function seedSql(site: string): { facts: string; events: string; money: string; credit: string } {
  const base = Date.parse(FROM)
  const start = `(${base} + intDiv(i * ${SPAN_MS}, ${SESSIONS}))`
  const owner = '(i - toUInt64(i % 20 = 1))'
  const hint = `lower(hex(SHA256(concat('h', toString(${owner})))))`
  const tabHint = "lower(hex(SHA256(concat('t', toString(i)))))"
  const sessionId = "lower(hex(SHA256(concat('s', toString(i)))))"
  const visitor = `concat('v_', toString(intHash64(${owner}) % ${Math.floor((SESSIONS * 3) / 4)}))`
  const events = '(3 + (i % 7) % 4)'
  const country = "['US', 'DE', 'GB', 'FR', 'NL', 'CA', 'JP'][i % 7 + 1]"
  const device = "['desktop', 'mobile', 'tablet'][i % 3 + 1]"
  const at = (ms: string) => `fromUnixTimestamp64Milli(toInt64(${ms}), 'UTC')`

  const facts = [
    'INSERT INTO session_facts_versions (',
    '  site_id, session_id, version, visitor_id, user_id, anonymous_id, session_hint,',
    '  session_hints, midnight_bridged, session_start, session_end, pageviews, engaged,',
    '  active_duration_ms, session_duration_ms, entry_page_path, exit_page_path,',
    '  referrer_domain, country, device_type, finalized, retracted, computed_at)',
    'SELECT',
    `  toUUID('${site}'), ${sessionId}, v + 1, ${visitor}, '', ${visitor}, ${hint},`,
    `  if(i % 10 = 3, [${hint}, ${tabHint}], [${hint}]), 0, ${at(start)},`,
    `  ${at(`${start} + (${events} - 1) * 2000`)}, ${events}, i % 2, 1000, 60000, '/', '/features',`,
    `  if(i % 3 = 0, 'google.com', ''), ${country}, ${device}, 1, v, ${at(String(Date.parse(AS_OF)))}`,
    // One session in a thousand was retracted by a later version.
    `FROM (SELECT number AS i, arrayJoin(range(1 + toUInt64(number % 1000 = 999))) AS v FROM numbers(${SESSIONS}))`,
  ].join('\n')

  const type = "if(j = 2 AND i % 4 = 0, 'custom_event', 'page_view')"
  const path = [
    'multiIf(',
    "  j = 0, '/',",
    "  j = 1, if(i % 5 = 0, '/pricing', concat('/docs/', toString(i % 50))),",
    "  j = 2, concat('/blog/', toString(i % 200)),",
    "  j = 3, if(i % 5000 = 7, '/rare', '/features'),",
    "  concat('/p/', toString(j)))",
  ].join(' ')
  const eventsSql = [
    'INSERT INTO events_raw (',
    '  schema_version, site_id, event_id, batch_id, type, name, origin, occurred_at,',
    '  received_at, accepted_at, ingest_generation, billing_user_id,',
    '  billing_assignment_version, usage_window_start, billable, anonymous_id, session_id,',
    '  user_id, page_url, page_path, referrer_domain, country, device_type, properties)',
    'SELECT',
    `  1, toUUID('${site}'), generateUUIDv4(), 'bench', ${type} AS type,`,
    `  if(type = 'custom_event', if(i % 8 = 0, 'signup', 'cta_click'), ''), 'live',`,
    `  ${at(`${start} + j * 2000`)} AS occurred, occurred, occurred, 1, toUUID('${site}'), 1,`,
    `  toStartOfMonth(occurred), 1, ${visitor},`,
    `  if(i % 10 = 3 AND j % 2 = 1, ${tabHint}, ${hint}), '',`,
    `  if(type = 'page_view', concat('https://example.com', ${path}), ''),`,
    `  if(type = 'page_view', ${path}, ''), if(i % 3 = 0, 'google.com', ''), ${country}, ${device},`,
    `  if(type = 'custom_event', '{"plan":"pro"}', '{}')`,
    `FROM (SELECT number AS i, arrayJoin(range(${events})) AS j FROM numbers(${SESSIONS}))`,
  ].join('\n')

  // One session in a hundred pays, ten seconds in, and is credited with it.
  const paid = `FROM (SELECT number AS i FROM numbers(${SESSIONS}) WHERE number % 100 = 50)`
  const paidAt = at(`${start} + 10000`)
  const money = [
    'INSERT INTO revenue_events (',
    '  site_id, provider, object_id, object_kind, version, occurred_at, status, livemode,',
    '  currency, gross_minor, net_minor, fee_minor, reporting_currency,',
    '  reporting_gross_minor, reporting_net_minor, conversion_source, conversion_rate,',
    '  parent_object_id, customer_hash, ingested_via, ingested_at)',
    'SELECT',
    `  toUUID('${site}'), 'stripe', concat('ch_', toString(i)), 'charge', 1, ${paidAt},`,
    "  'succeeded', 1, 'eur', 4900, 4900, 0, 'eur', 4900, 4900, 'identity', 1, '',",
    `  concat('cus_', toString(i)), 'webhook', ${paidAt}`,
    paid,
  ].join('\n')
  const credit = [
    'INSERT INTO revenue_attributions (',
    '  site_id, provider, object_id, version, occurred_at, model_version, window_days,',
    '  matched_via, confidence, identity_scope, visitor_id, user_id, ft_session_id,',
    '  ft_session_start, ft_referrer_domain, ft_utm_source, ft_utm_medium, ft_entry_page,',
    '  lt_session_id, lt_session_start, lt_referrer_domain, lt_utm_source, lt_utm_medium,',
    '  lt_entry_page, touchpoint_count, journey_truncated, journey, computed_at)',
    'SELECT',
    `  toUUID('${site}'), 'stripe', concat('ch_', toString(i)), 1, ${paidAt}, 1, 30,`,
    `  'client_reference', 'linked', 'anonymous_day', ${visitor}, '', ${sessionId},`,
    `  ${at(start)}, '', '', '', '/', ${sessionId}, ${at(start)}, '', '', '', '/', 1, 0, '[]',`,
    `  ${paidAt}`,
    paid,
  ].join('\n')

  return { facts, events: eventsSql, money, credit }
}

interface Measurement {
  readonly operation: string
  readonly filter: string
  readonly ms: number
  readonly mib: number
  /** ClickHouse's exception code, 0 when the statement answered. */
  readonly code: number
  readonly rows: number
}

describeIfClickHouse('what a filtered read takes under the oa_read profile', () => {
  const url = URL_ as string
  const database = KEPT_DATABASE ?? `fltmem_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let client: ReturnType<typeof createClient>
  // A kept database is measured again by another run, so its site is fixed.
  const site = KEPT_DATABASE === undefined ? randomUUID() : '0f0f0f0f-0000-4000-8000-00000000be57'
  const measurements: Measurement[] = []

  const reader = createHttpClickHouseReader({
    url,
    database,
    username: USERNAME,
    password: PASSWORD,
  })

  const measure = async (probe: Probe, filter: string): Promise<Measurement> => {
    const operation = findOperation(probe.operation)
    if (!operation) throw new Error(`no such operation ${probe.operation}`)
    const parameters = operation.bindParams({
      site_id: site,
      ...probe.input,
      filters: FILTERS[filter],
    }) as Record<string, QueryParameterValue>
    const queryId = randomUUID()
    let rows = 0
    let failure = ''
    try {
      const result = await reader.query({
        sql: operation.sql,
        parameters,
        signal: new AbortController().signal,
        queryId,
        settings: OA_READ_PROFILE,
      })
      rows = result.rows.length
    } catch (error) {
      // What went wrong is read from the query log below, by code; the message
      // is kept for a failure that never reached the log.
      failure = error instanceof Error ? error.message : String(error)
    }
    // The server writes a query's log entry after it has answered, so the
    // entry can be a moment behind the response.
    let entry:
      { memory_usage: string; query_duration_ms: string; exception_code: number } | undefined
    for (let attempt = 0; attempt < 50 && entry === undefined; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 100))
      await client.command({ query: 'SYSTEM FLUSH LOGS' })
      const log = await client.query({
        query:
          'SELECT memory_usage, query_duration_ms, exception_code FROM system.query_log ' +
          "WHERE query_id = {id:String} AND type != 'QueryStart' AND event_date >= yesterday() " +
          'ORDER BY event_time_microseconds DESC LIMIT 1',
        query_params: { id: queryId },
        format: 'JSONEachRow',
      })
      entry = (await log.json<NonNullable<typeof entry>>())[0]
    }
    if (entry === undefined)
      throw new Error(`${probe.operation} [${filter}] left no query log: ${failure}`)
    const measurement: Measurement = {
      operation: probe.operation.replace('analytics.', ''),
      filter,
      ms: Number(entry.query_duration_ms),
      mib: Math.round(Number(entry.memory_usage) / 1024 / 1024),
      code: Number(entry.exception_code),
      rows,
    }
    measurements.push(measurement)
    return measurement
  }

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
      request_timeout: 600_000,
      clickhouse_settings: { async_insert: 0, wait_for_async_insert: 1 },
    })
    const seeded = await client.query({
      query: 'SELECT count() AS sessions FROM session_facts_versions',
      format: 'JSONEachRow',
    })
    const [{ sessions } = { sessions: '0' }] = await seeded.json<{ sessions: string }>()
    if (Number(sessions) > 0) return

    const seed = seedSql(site)
    for (const query of [seed.facts, seed.events, seed.money, seed.credit]) {
      await client.command({ query })
    }
  }, 900_000)

  afterAll(async () => {
    if (REPORT && measurements.length > 0) {
      const counts = await client.query({
        query:
          'SELECT (SELECT count() FROM events_raw) AS events, ' +
          '(SELECT count() FROM session_facts_versions) AS sessions',
        format: 'JSONEachRow',
      })
      const [{ events, sessions } = { events: '?', sessions: '?' }] = await counts.json<{
        events: string
        sessions: string
      }>()
      const lines = measurements.map(
        (m) =>
          `| ${m.operation} | ${m.filter} | ${String(m.ms)} | ` +
          `${m.code === 0 ? String(m.mib) : `E${String(m.code)}`} | ${String(m.rows)} |`,
      )
      // The one place this suite writes to the terminal, and only when asked.
      process.stdout.write(
        [
          '',
          `${events} events, ${sessions} session versions, ${FROM} to ${TO}`,
          '| operation | filter | ms | MiB | rows |',
          '| --- | --- | --- | --- | --- |',
          ...lines,
          '',
        ].join('\n'),
      )
    }
    if (client) {
      if (KEPT_DATABASE === undefined) {
        await client.command({ query: `DROP DATABASE IF EXISTS ${database}` })
      }
      await client.close()
    }
  })

  it('seeded what the filter sets rely on', async () => {
    const overview = async (filter: string) => {
      const m = await measure(PROBES[0]!, filter)
      expect(m.code, `${filter}: exception code`).toBe(0)
      return m
    }
    // Not a memory check: that the seed is the one the budgets were set on,
    // and that a filter which should select nothing or everything does.
    const counts = await client.query({
      query:
        'SELECT count() AS events, uniqExact(session_id) AS hints FROM events_raw ' +
        'WHERE site_id = {site:UUID}',
      query_params: { site },
      format: 'JSONEachRow',
    })
    const [{ events, hints } = { events: '0', hints: '0' }] = await counts.json<{
      events: string
      hints: string
    }>()
    expect(Number(events)).toBeGreaterThan(SESSIONS * 4)
    // Fewer hints than sessions (shared ones) plus the second tabs.
    expect(Number(hints)).toBe(SESSIONS - Math.floor((SESSIONS + 18) / 20) + SESSIONS / 10)
    expect((await overview('no match')).rows).toBe(1)
  }, 120_000)

  for (const probe of PROBES) {
    for (const filter of probe.filters) {
      const name = `${probe.operation.replace('analytics.', '')} [${filter}]`
      it(`answers ${name} inside its memory budget`, async () => {
        const m = await measure(probe, filter)
        if (KNOWN_OVER_AT_SCALE.has(name) && SESSIONS !== DEFAULT_SESSIONS) return
        expect(m.code, `${name}: ClickHouse exception code`).not.toBe(MEMORY_LIMIT_EXCEEDED)
        expect(m.code, `${name}: ClickHouse exception code`).toBe(0)
        if (SESSIONS === DEFAULT_SESSIONS) {
          expect(m.mib, `${name}: MiB`).toBeLessThanOrEqual(probe.budgetMiB)
        }
      }, 120_000)
    }
  }

  it('takes about as much for four event clauses as for one', () => {
    // From the measurements above. At any scale: the clauses share one scan
    // and one join, so what a read holds does not depend on how many there are.
    const taken = (operation: string, filter: string) =>
      measurements.find((m) => m.operation === operation && m.filter === filter && m.code === 0)
        ?.mib
    const compared: string[] = []
    for (const probe of PROBES) {
      if (!probe.filters.includes('page') || !probe.filters.includes('4 ev')) continue
      const operation = probe.operation.replace('analytics.', '')
      const one = taken(operation, 'page')
      const four = taken(operation, '4 ev')
      expect(one, `${operation} [page] answered`).toBeDefined()
      expect(four, `${operation} [4 ev] answered`).toBeDefined()
      expect(
        four!,
        `${operation}: MiB with four clauses, against ${String(one)} with one`,
      ).toBeLessThanOrEqual(one! + PER_CLAUSE_SLACK_MIB * (SESSIONS / DEFAULT_SESSIONS))
      compared.push(operation)
    }
    expect(compared.length).toBe(4)
  })
})
