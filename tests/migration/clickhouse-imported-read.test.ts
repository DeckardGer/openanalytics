import { timeline } from '../../scripts/datafast-history.ts'
import { compareHistory } from '../../apps/worker/src/imports/verify-history.ts'
import { reconstruct, seededVisitor, stageHistory } from '../../apps/worker/src/imports/history.ts'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createClient } from '@clickhouse/client'
import {
  readHistoryParity,
  createImportedAggregatesWriter,
  createSessionFactsStore,
  migrateClickHouse,
  toStoredImportedRow,
  type ImportedAggregatesWriter,
} from '@openanalytics/clickhouse'
import {
  anonymousIdentityFor,
  externalUserIdHash,
  type ImportPointer,
  type ImportedReport,
  type ImportedRow,
} from '@openanalytics/domain'
import { createCapturedLogger } from '@openanalytics/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { operationParamsFor } from '../../apps/api/src/analytics/resolve.ts'
import { createHttpClickHouseReader } from '../../apps/query-gateway/src/clickhouse-http.ts'
import { historySql } from '../../apps/query-gateway/src/history.ts'
import { findOperation, historyPlan } from '../../apps/query-gateway/src/operations.ts'
import type { QueryParameterValue } from '../../apps/query-gateway/src/clickhouse.ts'

/**
 * The imported read path against a live ClickHouse (ADR-0032, D2b/D4).
 *
 * The golden suite pins the SQL text; only a real server can say whether that
 * text *runs* and what it answers. Four things are provable only here:
 *
 * 1. **The UNION type-checks and the two branches line up.** The live side reads
 *    a `uniqMerge` state and the imported side a plain `sum` of UInt64; ClickHouse
 *    is the authority on whether those meet in one column, and on whether the two
 *    bucket expressions produce the same label for the same day.
 * 2. **The cutover partitions rather than overlaps.** Live rows before the
 *    boundary and imported rows at or after it both exist in the fixture, and
 *    neither may appear.
 * 3. **The nil run really is empty.** The whole byte-identical claim for
 *    live-only sites rests on the imported branch matching nothing when the api
 *    binds `NIL_IMPORT_RUN_ID`, and this is what shows the two statements return
 *    the same rows.
 * 4. **`toDateTime(date, tz)` places a provider day where the test thinks it
 *    does.** The seam arithmetic is a ClickHouse semantic, not a TypeScript one.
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

/** The site's import stops here: everything before is the provider's. */
const CUTOVER = '2024-02-01'

describeIfClickHouse('the imported read path', () => {
  const url = URL_ as string
  const database = `m11read_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  const site = randomUUID()
  const run = randomUUID()
  const otherRun = randomUUID()
  let client: ReturnType<typeof createClient>
  let writer: ImportedAggregatesWriter

  const reader = createHttpClickHouseReader({
    url,
    database,
    username: USERNAME,
    password: PASSWORD,
  })

  /**
   * Runs an operation exactly as the route does: resolve its parameters from the
   * site's import pointer and the request zone, bind, then read.
   *
   * The parameters come from `operationParamsFor` — the api's own helper — rather
   * than from a per-call literal, and that is load-bearing rather than tidy.
   * Every operation's schema is a `strictObject`, and the set that takes a zone is
   * **not** the set that reads the import: the UTC-bucketed charts read a
   * published run and take no zone at all. A spread-in `timezone: 'UTC'` would be
   * rejected by `timeseries_day_utc` exactly as loudly as a missing cutover, and
   * a test that hand-rolled the pair would be asserting against a request shape
   * production never sends.
   */
  const run_ = async (
    operationId: string,
    input: Record<string, unknown>,
    scope: { pointer: ImportPointer | null; timezone: string },
  ): Promise<Record<string, unknown>[]> => {
    const operation = findOperation(operationId)
    if (!operation) throw new Error(`no such operation ${operationId}`)
    const parameters = {
      ...operationParamsFor(operationId, scope.pointer, scope.timezone),
      ...input,
    }
    const result = await reader.query({
      sql: operation.sql,
      parameters: operation.bindParams(parameters) as Record<string, QueryParameterValue>,
      signal: new AbortController().signal,
      queryId: randomUUID(),
      settings: { max_execution_time: 20, max_result_rows: 100_000, result_overflow_mode: 'throw' },
    })
    return [...result.rows]
  }

  /**
   * A live page view, in the shape `events_raw` actually declares.
   *
   * Deliberately the same helper `query-gateway-rollups.test.ts` uses, defaults
   * and all, rather than a second serializer written from memory. **`event_id`
   * and `site_id` are `UUID` columns**, and a non-UUID value there does not fail
   * as a type error: ClickHouse's UUID reader consumes 36 characters of whatever
   * follows and then complains about the byte it stopped on, so the error reads
   * like corrupted JSON framing (`expected '"' before: 'ge_view","name":…'`) and
   * sends you looking for a serialization bug that is not there.
   *
   * Every dimension is in the live classifier's own vocabulary (`desktop`,
   * `chrome`, `windows`), because the whole point of the merged reads is that the
   * two sides speak the same one.
   */
  const insertRaw = async (
    token: string,
    rows: readonly { occurred_at: string; anonymous_id: string }[],
  ): Promise<void> => {
    await client.insert({
      table: 'events_raw',
      values: rows.map((row) => ({
        schema_version: 1,
        site_id: site,
        event_id: randomUUID(),
        batch_id: 'b-1',
        type: 'page_view',
        name: '',
        billable: 1,
        user_id: '',
        page_path: '/live',
        referrer_domain: '',
        utm_source: '',
        utm_medium: '',
        utm_campaign: '',
        country: 'DE',
        city: 'Berlin',
        device_type: 'desktop',
        browser: 'chrome',
        os: 'windows',
        properties: '{}',
        ...row,
      })),
      format: 'JSONEachRow',
      clickhouse_settings: { insert_deduplication_token: token },
    })
  }

  const stage = async <R extends ImportedReport>(
    report: R,
    importRunId: string,
    rows: readonly ImportedRow<R>[],
  ): Promise<void> => {
    await writer.insertRows({
      report,
      rows: rows.map((row) =>
        toStoredImportedRow(report, { site_id: site, import_run_id: importRunId }, row),
      ),
      insertDeduplicationToken: `${importRunId}:${report}:${randomUUID()}`,
    })
  }

  const num = (value: unknown): number => Number(value ?? 0)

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
    client = createClient({ url, username: USERNAME, password: PASSWORD, database })
    writer = createImportedAggregatesWriter({
      url,
      username: USERNAME,
      password: PASSWORD,
      database,
    })

    // Live traffic around the cutover day. Two of these four exist to be
    // *excluded*, each by a different half of the partition:
    //
    //   * `2024-01-31 10:00` is a whole day before the cutover — the overlap a
    //     customer creates by publishing with a cutover of `first live day + 1`;
    //   * `2024-02-01 02:00` is on the cutover day but **before** it starts for a
    //     viewer west of UTC. It is the discriminator for the zone the boundary is
    //     rendered in: at a UTC boundary it counts, at New York's it does not.
    await insertRaw(`${site}:raw`, [
      { occurred_at: '2024-01-31 10:00:00.000', anonymous_id: 'v-old' },
      { occurred_at: '2024-02-01 02:00:00.000', anonymous_id: 'v-1' },
      { occurred_at: '2024-02-01 10:00:00.000', anonymous_id: 'v-1' },
      { occurred_at: '2024-02-01 11:00:00.000', anonymous_id: 'v-1' },
      { occurred_at: '2024-02-02 10:00:00.000', anonymous_id: 'v-2' },
    ])

    // The published run: two days before the cutover, and one row *on* it that
    // the imported branch must refuse.
    await stage('metrics', run, [
      {
        date: '2024-01-10',
        visitors: 10,
        visits: 12,
        pageviews: 25,
        bounces: 4,
        visitDuration: 600,
      },
      { date: '2024-01-11', visitors: 7, visits: 8, pageviews: 15, bounces: 3, visitDuration: 400 },
      {
        date: '2024-02-01',
        visitors: 99,
        visits: 99,
        pageviews: 99,
        bounces: 9,
        visitDuration: 900,
      },
    ])
    await stage('pages', run, [
      {
        date: '2024-01-10',
        hostname: 'shop.example.com',
        page: '/pricing',
        visitors: 6,
        visits: 7,
        pageviews: 12,
      },
      {
        date: '2024-01-11',
        hostname: 'docs.example.com',
        page: '/pricing',
        visitors: 3,
        visits: 3,
        pageviews: 5,
      },
      {
        date: '2024-01-11',
        hostname: 'shop.example.com',
        page: '/live',
        visitors: 2,
        visits: 2,
        pageviews: 4,
      },
    ])
    await stage('geography', run, [
      {
        date: '2024-01-10',
        country: 'DE',
        region: 'DE-BE',
        visitors: 5,
        visits: 6,
        pageviews: 9,
        bounces: 2,
        visitDuration: 240,
      },
      {
        date: '2024-01-11',
        country: 'GB',
        region: 'GB-ENG',
        visitors: 4,
        visits: 4,
        pageviews: 6,
        bounces: 1,
        visitDuration: 190,
      },
    ])
    await stage('custom_events', run, [
      { date: '2024-01-10', name: 'Signup', linkUrl: '', path: '', visitors: 3, events: 4 },
    ])

    // A second run of the same site — a superseded generation the cleanup has not
    // reached yet. The pointer names `run`, so none of this may be visible.
    await stage('metrics', otherRun, [
      {
        date: '2024-01-10',
        visitors: 1000,
        visits: 1000,
        pageviews: 1000,
        bounces: 0,
        visitDuration: 0,
      },
    ])
  }, 180_000)

  afterAll(async () => {
    await writer?.close()
    await client?.command({ query: `DROP DATABASE IF EXISTS ${database}` })
    await client?.close()
  })

  /** The site as it is: this run published, read by a UTC viewer. */
  const published = { pointer: { runId: run, cutoverDate: CUTOVER }, timezone: 'UTC' }
  /** The same site as a caller with no published import sees it — the nil run and
   * the epoch cutover, which is what makes every imported branch empty and every
   * live branch unrestricted. */
  const none = { pointer: null, timezone: 'UTC' }

  describe('the UTC day chart', () => {
    const range = { from: '2024-01-01T00:00:00.000Z', to: '2024-03-01T00:00:00.000Z' }

    it('returns provider days and live days in one ordered series with no overlap', async () => {
      const rows = await run_(
        'analytics.timeseries_day_utc',
        {
          site_id: site,
          ...range,
        },
        published,
      )
      const series = rows.map((row) => [String(row['bucket']), num(row['pageviews'])])
      expect(series).toEqual([
        // The provider's own daily numbers, before the cutover.
        ['2024-01-10 00:00:00', 25],
        ['2024-01-11 00:00:00', 15],
        // Live from the cutover on. `2024-01-31` is live but before the boundary
        // and the imported `2024-02-01` row is at it — neither appears. Three
        // page views on 2024-02-01: for a UTC viewer the 02:00 one is after the
        // boundary and counts.
        ['2024-02-01 00:00:00', 3],
        ['2024-02-02 00:00:00', 1],
      ])
      // No milliseconds suffix: the union kept the live branch's DateTime type,
      // which is what makes a live-only site's bytes unchanged.
      expect(String(rows[0]?.['bucket'])).not.toContain('.')
    })

    it('reads the published run only, never a superseded generation', async () => {
      const rows = await run_(
        'analytics.timeseries_day_utc',
        {
          site_id: site,
          ...range,
        },
        published,
      )
      // The other run staged 1000 pageviews on a day this range covers.
      expect(rows.map((row) => num(row['pageviews']))).not.toContain(1000)
    })

    it('answers exactly the live-only series when the api binds the nil run', async () => {
      const rows = await run_('analytics.timeseries_day_utc', { site_id: site, ...range }, none)
      expect(rows.map((row) => [String(row['bucket']), num(row['pageviews'])])).toEqual([
        // Including 2024-01-31, because with no import there is no cutover to
        // partition on — the epoch sentinel restricts nothing.
        ['2024-01-31 00:00:00', 1],
        ['2024-02-01 00:00:00', 3],
        ['2024-02-02 00:00:00', 1],
      ])
    })

    it('sums imported visitors and merges live ones in the same column', async () => {
      const rows = await run_(
        'analytics.timeseries_day_utc',
        {
          site_id: site,
          ...range,
        },
        published,
      )
      const byBucket = new Map(rows.map((row) => [String(row['bucket']), num(row['visitors'])]))
      // Provider's own count for its day.
      expect(byBucket.get('2024-01-10 00:00:00')).toBe(10)
      // The live day had two events from one visitor: `uniqMerge`, not a sum.
      expect(byBucket.get('2024-02-01 00:00:00')).toBe(1)
    })
  })

  describe('the timezone-local day chart', () => {
    it('places a provider day at that day’s local midnight', async () => {
      // Istanbul is +03:00 all year. 2024-01-10 local starts at 2024-01-09 21:00Z,
      // and the label is that instant rendered as UTC — the CP1 rule every
      // timezone-local bucket obeys.
      const rows = await run_(
        'analytics.timeseries_day',
        { site_id: site, from: '2024-01-01T00:00:00.000Z', to: '2024-03-01T00:00:00.000Z' },
        { pointer: { runId: run, cutoverDate: CUTOVER }, timezone: 'Europe/Istanbul' },
      )
      const buckets = rows.map((row) => String(row['bucket']))
      expect(buckets).toContain('2024-01-09 21:00:00.000')
      expect(buckets).toContain('2024-01-10 21:00:00.000')
    })
  })

  describe('the ISO week chart', () => {
    it('groups provider days onto their Monday', async () => {
      // 2024-01-10 and 2024-01-11 are both in the week beginning Monday
      // 2024-01-08, so the two provider days become one bucket of 40 pageviews.
      const rows = await run_(
        'analytics.timeseries_week_utc',
        {
          site_id: site,
          from: '2024-01-01T00:00:00.000Z',
          to: '2024-02-01T00:00:00.000Z',
        },
        published,
      )
      const week = rows.find((row) => String(row['bucket']).startsWith('2024-01-08'))
      expect(num(week?.['pageviews'])).toBe(40)
      // Summed, because there is no state to merge — which is exactly why D5
      // refuses to call a week over imported days `provider_defined`.
      expect(num(week?.['visitors'])).toBe(17)
    })
  })

  it.each(['seed', 'alias', 'identify', 'history only'])(
    'keeps one DataFast journey across cutover (%s)',
    async (mode) => {
      const siteId = randomUUID(),
        runId = randomUUID()
      const key = { secret: 'synthetic', keyVersion: 7 }
      const visitorId = ' decoded + visitor '
      const user = mode === 'identify' ? 'account' : ''
      const user_id = user ? externalUserIdHash({ siteId, externalUserId: user, key }).userId : ''
      const token =
        mode === 'alias'
          ? 'b'.repeat(32)
          : createHash('sha256').update(visitorId).digest('hex').slice(0, 32)
      const after = '2024-02-01 01:00:00.000'
      const live = anonymousIdentityFor({
        visitorId: token,
        ip: 'unknown',
        userAgent: null,
        siteId,
        occurredAt: new Date('2024-02-01T01:00Z'),
        key,
      }).anonymousId
      const returning = mode !== 'history only'
      const activity = {
        pageViewCount: 2,
        visitedPages: [
          { timestamp: '2024-01-30T12:00Z', url: '/first' },
          { timestamp: '2024-01-31T12:00Z', url: '/before' },
        ],
        completedGoals: [{ timestamp: '2024-01-31T12:03Z', type: 'custom', name: 'signup' }],
      }
      const { events, ...header } = timeline(
        { visitorId, identity: {}, profile: { userId: user }, activity },
        { utm_source: 'newsletter' },
        0,
        Date.now(),
        'example.org',
      )
      const insert = async (table: string, values: Record<string, unknown>[]) =>
        client.insert({ table, format: 'JSONEachRow', values })
      if (returning) {
        const base = {
          site_id: siteId,
          anonymous_id: live,
          session_id: 'hint',
          occurred_at: after,
          origin: 'live',
          sdk: 'web',
        }
        await insert('events_raw', [
          { ...base, type: 'page_view', event_id: randomUUID(), page_path: '/after' },
          ...(user ? [{ ...base, type: 'identify', event_id: randomUUID(), user_id }] : []),
        ])
        await insert('session_facts_versions', [
          {
            site_id: siteId,
            version: 1,
            session_id: 'live',
            session_hint: 'hint',
            session_hints: ['hint'],
            session_start: after,
            session_end: after,
            anonymous_id: live,
            visitor_id: user_id || live,
            user_id,
            pageviews: 1,
            finalized: 1,
          },
        ])
      }
      const charge = {
        site_id: siteId,
        provider: 'polar',
        object_id: 'charge',
        occurred_at: '2024-01-31 12:05:00.000',
        version: 1,
      }
      await insert('revenue_events', [
        {
          ...charge,
          object_kind: 'charge',
          status: 'succeeded',
          order_id: 'order',
          currency: 'USD',
          gross_minor: 100,
        },
      ])
      await insert('revenue_attributions', [{ ...charge, matched_via: 'none' }])
      const range = { version: 1, zone: 'UTC', from: '2024-01-30', cutover: '2024-02-01' }
      const lines = [
        range,
        {
          ...header,
          payments: [
            { provider: 'polar', providerRefId: 'order', at: Date.parse('2024-01-31T12:05Z') },
          ],
        },
        ...events.map((e) => (e.goal ? { ...e, conversion: true } : e)),
        { events: events.length },
      ]
      const summary = await stageHistory({
        siteId,
        runId,
        writer,
        aliases: mode === 'alias' ? new Map([[header.id, [live]]]) : new Map(),
        cutover: range.cutover,
        timezone: 'UTC',
        progress: {},
        chunkBytes: 8388608,
        lines: (async function* () {
          for (const line of lines) yield JSON.stringify(line)
        })(),
        job: {
          resources: { historyKey: key },
          extendLease: async () => true,
          db: { execute: async () => {} },
        } as unknown as Parameters<typeof stageHistory>[0]['job'],
      })
      const observed = await readHistoryParity(
        { url, database, username: USERNAME, password: PASSWORD },
        {
          siteId,
          runId,
          start: Date.parse('2024-01-30'),
          cutover: Date.parse('2024-02-01'),
          end: Date.parse('2024-02-02'),
        },
      )
      expect(observed.browsers).toMatchObject([
        {
          browser: live,
          accounts: user ? [user_id] : [],
          sessions: returning ? 3 : 2,
          pageviews: returning ? 3 : 2,
          goals: 1,
          conversions: 1,
          first: Date.parse('2024-01-30T12:00Z'),
          source: 'newsletter',
        },
      ])
      const sequence = [
        'page_view:/first',
        'page_view:/before',
        'conversion:signup',
        ...(returning ? ['page_view:/after'] : []),
      ]
      const hash = (s: string) => createHash('sha256').update(s).digest('hex')
      expect(
        observed.browsers[0]?.steps.sort((a, b) => a[0] - b[0]).map((step) => step[1]),
      ).toEqual(sequence.map(hash))
      expect(observed.owners).toHaveLength(2)
      expect(observed.payments).toEqual([
        {
          buyer: user_id || live,
          at: Date.parse('2024-01-31T12:05Z'),
          order: createHash('sha256').update('order').digest('hex'),
        },
      ])
      expect(summary?.payments_to_credit).toBe(1)
      const read = async (name: string, extra: Record<string, unknown> = {}) => {
        const op = findOperation('analytics.' + name)!
        const params = op.bindParams({
          site_id: siteId,
          ...(name === 'visitor_payments'
            ? {}
            : {
                from: '2024-01-30T00:00:00.000Z',
                to: '2024-02-02T00:00:00.000Z',
                ...operationParamsFor(op.id, null, 'UTC'),
              }),
          ...extra,
        })
        return (
          await reader.query({
            sql: historyPlan(op.id)!,
            parameters: {
              ...params,
              history_run: runId,
              history_cutover: '2024-02-01 00:00:00.000',
            },
            signal: new AbortController().signal,
            queryId: randomUUID(),
            settings: { max_execution_time: 20 },
          })
        ).rows
      }
      expect.soft(num((await read('overview_day'))[0]?.['visitors'])).toBe(1)
      const search = await read(
        'visitor_search',
        user ? { user_ids: [user_id], email_search: true } : {},
      )
      expect.soft(search).toHaveLength(1)
      const visitor = returning ? live : String(search[0]?.['visitor'])
      const [profile] = await read('visitor_profile', { visitors: [visitor] })
      expect.soft(profile).toMatchObject({ ft_utm_source: 'newsletter', ft_page_path: '/first' })
      expect.soft(num(profile?.['sessions'])).toBe(returning ? 3 : 2)
      expect.soft(num(profile?.['conversions'])).toBe(1)
      const pages = (await read('visitor_timeline', { visitors: [visitor] })).filter(
        (r) => r['type'] === 'page_view',
      )
      expect
        .soft(pages.map((r) => r['page_path']))
        .toEqual(returning ? ['/after', '/before', '/first'] : ['/before', '/first'])
      const [types] = await read('visitor_types', { from: '2024-02-01T00:00:00.000Z' })
      expect.soft(num(types?.['returning_visitors'])).toBe(Number(returning))
      expect.soft(num(types?.['new_visitors'])).toBe(0)
      const [funnel] = await read('funnel_visitor', {
        steps: ['/before', '/after'],
        window_ms: 86400000,
      })
      expect.soft(num(funnel?.['step_2'])).toBe(Number(returning))
      expect
        .soft(await read('visitor_payments', { keys: [user_id || visitor] }))
        .toMatchObject([{ object_id: 'charge' }])
    },
    30000,
  )

  it('keeps a reset browser and its seed together, excludes OA telemetry and checks the merged trail', async () => {
    const siteId = randomUUID(),
      runId = randomUUID()
    const key = { secret: 'synthetic', keyVersion: 1 }
    const start = Date.parse('2024-01-30'),
      cutover = Date.parse('2024-02-01'),
      end = cutover + 86400000
    const scope = { siteId, runId, key, start, cutover, end }
    const hash = (s: string) => createHash('sha256').update(s).digest('hex')
    const profile = {
      visitorId: 'reset',
      identity: {},
      activity: {
        pageViewCount: 1,
        completedGoals: [],
        visitedPages: [{ timestamp: new Date(start).toISOString(), url: '/before' }],
      },
    }
    const row = timeline(profile, {}, start, end, 'example.org')
    const seed = reconstruct(row, siteId, runId, key).sessions[0]!.anonymous_id
    const old = 'v_' + 'a'.repeat(64)
    const encoded = row.id.replace(/./g, (hex) => String.fromCharCode(97 + parseInt(hex, 16)))
    const event = (
      anonymous_id: string,
      minute: number,
      type: string,
      name = '',
      page_path = '',
    ) => ({
      site_id: siteId,
      event_id: randomUUID(),
      origin: 'live',
      sdk: 'web',
      anonymous_id,
      type,
      name,
      page_path,
      occurred_at: new Date(cutover + minute * 60000).toISOString().slice(0, -1).replace('T', ' '),
      session_id: String(minute),
      properties: name === 'datafast_alias' ? JSON.stringify({ df_sha256: encoded }) : '{}',
    })
    await client.insert({
      table: 'events_raw',
      format: 'JSONEachRow',
      values: [
        event(old, 1, 'engagement'),
        event(old, 2, 'custom_event', 'datafast_alias'),
        event(old, 3, 'page_view', '', '/random'),
        event(seed, 60, 'page_view', '', '/seed'),
        event(old, 61, 'custom_event', 'oa:outbound_link'),
        event(seed, 62, 'conversion', 'oa:purchase'),
        event(seed, 63, 'custom_event', 'oa:scroll_50'),
        event(seed, 64, 'web_vital'),
        event(seed, 65, 'identify'),
        event('noise', 66, 'engagement'),
      ],
    })
    const aliases = await writer.readDatafastAliases!(siteId, (id) =>
      seededVisitor(id, siteId, key),
    )
    const data = reconstruct(row, siteId, runId, key, aliases)
    expect.soft(data.sessions[0]?.anonymous_id).toBe(seed)
    expect.soft(data.joined).toBe(false)
    for (const report of ['events', 'sessions'] as const)
      await writer.insertHistory!({
        report,
        rows: data[report],
        insertDeduplicationToken: runId + report,
      })
    const observed = await readHistoryParity(
      { url, database, username: USERNAME, password: PASSWORD },
      scope,
    )
    expect.soft(observed.aliases).toEqual([{ digest: row.id, browser: old }])
    expect.soft(observed.browsers).toHaveLength(2)
    expect
      .soft(observed.browsers.find((b) => b.browser === old))
      .toMatchObject({ first: cutover + 180000, last: cutover + 180000, sessions: 1, goals: 0 })
    const expected = {
      id: row.id,
      user: '',
      orders: [],
      inferred: false,
      firstActivity: start,
      first: start,
      firstPage: start,
      last: cutover + 3600000,
      pageviews: 3,
      sessions: 3,
      goals: 0,
      conversions: 0,
      source: '',
      trail: hash(['/before', '/random', '/seed'].map((p) => hash('page_view:' + p)).join('')),
    }
    const result = compareHistory(scope, [expected], observed)
    expect.soft(result.visitors[0]?.mismatches).toEqual([])
    expect.soft(result.exitCode).toBe(0)
    const read = async (name: string, extra: Record<string, unknown>) => {
      const op = findOperation('analytics.' + name)!
      const params = op.bindParams({
        site_id: siteId,
        from: new Date(start).toISOString(),
        to: new Date(end).toISOString(),
        ...operationParamsFor(op.id, null, 'UTC'),
        ...extra,
      })
      return (
        await reader.query({
          sql: historyPlan(op.id)!,
          parameters: { ...params, history_run: runId, history_cutover: '2024-02-01 00:00:00.000' },
          signal: new AbortController().signal,
          queryId: randomUUID(),
          settings: { max_execution_time: 20 },
        })
      ).rows
    }
    const search = await read('visitor_search', {})
    const byOldPrefix = await read('visitor_search', { visitor_prefix: old.slice(0, 14) })
    expect(byOldPrefix).toMatchObject([{ visitor: seed }])
    expect(Number(byOldPrefix[0]?.['pageviews'])).toBe(3)
    expect
      .soft(search.filter((r) => r['visitor'] !== 'noise'))
      .toMatchObject([{ visitor: seed, pageviews: expect.anything() }])
    expect.soft(Number(search.find((r) => r['visitor'] === seed)?.['pageviews'])).toBe(3)
    for (const visitor of [old, seed]) {
      const identity = await read('visitor_identity', { visitor })
      expect.soft(identity[0]?.['browser_ids']).toEqual(expect.arrayContaining([seed, old]))
      const pages = (
        await read('visitor_timeline', { visitors: identity[0]?.['browser_ids'] ?? [visitor] })
      ).filter((r) => r['type'] === 'page_view')
      expect.soft(pages.map((r) => r['page_path'])).toEqual(['/seed', '/random', '/before'])
    }
    // A later real sign-in on the old cookie is also visible from the seed.
    const user = externalUserIdHash({ siteId, key, externalUserId: 'account' }).userId
    await client.insert({
      table: 'events_raw',
      format: 'JSONEachRow',
      values: [{ ...event(old, 70, 'identify'), user_id: user }],
    })
    const signed = await read('visitor_identity', { visitor: seed })
    expect(signed.find((r) => r['user_id'] === user)?.['browser_ids']).toEqual(
      expect.arrayContaining([seed, old]),
    )
    const summaries = await read('visitor_accounts', { user_ids: [user], visitors: [seed] })
    expect(summaries[0]?.['visitors']).toEqual(expect.arrayContaining([seed, old]))
    expect(Number(summaries[0]?.['pageviews'])).toBe(3)
    const identified = await readHistoryParity(
      { url, database, username: USERNAME, password: PASSWORD },
      scope,
    )
    expect(compareHistory(scope, [{ ...expected, user: 'account' }], identified).exitCode).toBe(0)
  })

  it.each(['', 'account'])(
    'links browser resets without crossing accounts (historical user %s)',
    async (user) => {
      const siteId = randomUUID(),
        runId = randomUUID()
      const key = { secret: 'synthetic', keyVersion: 1 }
      const start = Date.parse('2024-01-30'),
        cutover = Date.parse('2024-02-01'),
        end = cutover + 86400000
      const scope = { siteId, runId, key, start, cutover, end }
      const hash = (s: string) => createHash('sha256').update(s).digest('hex')
      const profile = {
        visitorId: 'late-seed',
        identity: {},
        activity: {
          pageViewCount: 1,
          completedGoals: [],
          visitedPages: [{ timestamp: new Date(start).toISOString(), url: '/before' }],
        },
      }
      const row = { ...timeline(profile, {}, start, end, 'example.org'), user }
      const seed = reconstruct(row, siteId, runId, key).sessions[0]!.anonymous_id
      const old = 'v_' + 'c'.repeat(64)
      const encoded = row.id.replace(/./g, (hex) => String.fromCharCode(97 + parseInt(hex, 16)))
      const event = (anonymous_id: string, minute: number, name = '', page_path = '') => ({
        site_id: siteId,
        event_id: randomUUID(),
        origin: 'live',
        sdk: 'web',
        anonymous_id,
        type: name ? 'custom_event' : 'page_view',
        name,
        page_path,
        occurred_at: new Date(cutover + minute * 60000)
          .toISOString()
          .slice(0, -1)
          .replace('T', ' '),
        session_id: String(minute),
        properties: name === 'datafast_alias' ? JSON.stringify({ df_sha256: encoded }) : '{}',
      })
      // Staged while only the random-token browser had been seen.
      await client.insert({
        table: 'events_raw',
        format: 'JSONEachRow',
        values: [event(old, 2, 'datafast_alias'), event(old, 3, '', '/random')],
      })
      const aliases = await writer.readDatafastAliases!(siteId, (id) =>
        seededVisitor(id, siteId, key),
      )
      const data = reconstruct(row, siteId, runId, key, aliases)
      expect(data.sessions[0]?.anonymous_id).toBe(user ? seed : old)
      expect(data.sessions[0]?.linked_browsers).toContain(user ? old : seed)
      for (const report of ['events', 'sessions'] as const)
        await writer.insertHistory!({
          report,
          rows: data[report],
          insertDeduplicationToken: runId + report,
        })
      // The browser later lost its OpenAnalytics cookie and came back seeded.
      await client.insert({
        table: 'events_raw',
        format: 'JSONEachRow',
        values: [event(seed, 60, '', '/seed')],
      })
      const read = async (name: string, extra: Record<string, unknown>) => {
        const op = findOperation('analytics.' + name)!
        const params = op.bindParams({
          site_id: siteId,
          from: new Date(start).toISOString(),
          to: new Date(end).toISOString(),
          ...operationParamsFor(op.id, null, 'UTC'),
          ...extra,
        })
        return (
          await reader.query({
            sql: historyPlan(op.id)!,
            parameters: {
              ...params,
              history_run: runId,
              history_cutover: '2024-02-01 00:00:00.000',
            },
            signal: new AbortController().signal,
            queryId: randomUUID(),
            settings: { max_execution_time: 20 },
          })
        ).rows
      }
      const search = await read('visitor_search', {})
      expect(search).toHaveLength(1)
      expect(Number(search[0]?.['pageviews'])).toBe(3)
      for (const visitor of [old, seed]) {
        const identity = await read('visitor_identity', { visitor })
        expect.soft(identity[0]?.['browser_ids']).toEqual(expect.arrayContaining([seed, old]))
      }
      const observed = await readHistoryParity(
        { url, database, username: USERNAME, password: PASSWORD },
        scope,
      )
      const expected = {
        id: row.id,
        user,
        orders: [],
        inferred: false,
        firstActivity: start,
        first: start,
        firstPage: start,
        last: cutover + 3600000,
        pageviews: 3,
        sessions: 3,
        goals: 0,
        conversions: 0,
        source: '',
        trail: hash(['/before', '/random', '/seed'].map((p) => hash('page_view:' + p)).join('')),
      }
      const result = compareHistory(scope, [expected], observed)
      expect.soft(result.visitors[0]?.mismatches).toEqual([])
      expect(result.exitCode).toBe(0)
      if (user) {
        await client.insert({
          table: 'events_raw',
          format: 'JSONEachRow',
          // The later sign-in must veto the join even outside the export.
          values: [{ ...event(old, 1470), type: 'identify', user_id: 'other-account' }],
        })
        expect(await read('visitor_search', {})).toHaveLength(2)
        const conflict = await readHistoryParity(
          { url, database, username: USERNAME, password: PASSWORD },
          scope,
        )
        expect(compareHistory(scope, [expected], conflict).visitors[0]?.mismatches).toContain(
          'splitVisitor',
        )
      }
    },
  )

  it('joins anonymous DataFast history across Perth midnight and keeps only real activity visible', async () => {
    const siteId = randomUUID()
    const runId = randomUUID()
    const live = 'v_' + 'a'.repeat(64)
    const reset = 'v_' + 'b'.repeat(64)
    const before = '2024-01-31 14:00:00.000'
    const after = '2024-01-31 17:00:00.000'
    const cutover = '2024-01-31 16:00:00.000'
    const digest = (value: string) =>
      Array.from(createHash('sha256').update(value).digest(), (byte) =>
        String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15)),
      ).join('')
    const raw = decodeURIComponent('synthetic%2Bcookie%3D')
    const alias = (anonymous_id: string, value = raw, occurred_at = after) => ({
      site_id: siteId,
      event_id: randomUUID(),
      type: 'custom_event',
      name: 'datafast_alias',
      origin: 'live',
      sdk: 'web',
      anonymous_id,
      session_id: 'hint',
      occurred_at,
      properties: JSON.stringify({ df_sha256: digest(value) }),
    })
    await client.insert({
      table: 'events_raw',
      format: 'JSONEachRow',
      values: [
        { ...alias(live), type: 'page_view', page_path: '/after', name: '', properties: '{}' },
        alias(live),
        alias(live),
        alias(reset, raw, '2024-01-31 17:01:00.000'),
        // Another digest on this browser, sent during tracker overlap.
        alias(live, 'older', before),
        alias(reset, 'older', before),
        { ...alias(reset, raw, before), site_id: randomUUID() },
        { ...alias(reset, raw, before), origin: 'server' },
        { ...alias(reset, raw, before), sdk: 'server' },
        alias('c'.repeat(64), raw, before),
        { ...alias(reset, raw, before), properties: JSON.stringify({ df_sha256: '1'.repeat(64) }) },
      ],
    })
    await client.insert({
      table: 'session_facts_versions',
      format: 'JSONEachRow',
      values: [
        {
          site_id: siteId,
          version: 1,
          session_id: 'live',
          session_hint: 'hint',
          session_hints: ['hint'],
          session_start: after,
          session_end: after,
          anonymous_id: live,
          visitor_id: live,
          pageviews: 1,
          finalized: 1,
        },
      ],
    })
    const store = createSessionFactsStore({ url, database, username: USERNAME, password: PASSWORD })
    try {
      const window = await store.readWindowEvents({
        siteId,
        fromMs: Date.parse('2024-01-31T16:00Z'),
        toMs: Date.parse('2024-02-01T00:00Z'),
      })
      expect.soft(window.events.length).toBe(1)
    } finally {
      await store.close()
    }
    const aliases = await writer.readDatafastAliases!(siteId, (id) =>
      seededVisitor(id, siteId, { secret: 'synthetic', keyVersion: 1 }),
    )
    const range = { version: 1, zone: 'Australia/Perth', from: '2024-01-30', cutover: '2024-02-01' }
    const lines = [JSON.stringify(range)]
    for (const visitorId of [raw, 'older', 'unmatched']) {
      const { events, ...header } = timeline(
        {
          visitorId,
          identity: {},
          activity: {
            pageViewCount: 1,
            completedGoals: [],
            visitedPages: [
              { timestamp: '2024-01-30T14:00:00Z', url: 'https://example.org/before' },
            ],
          },
        },
        {},
        Date.parse('2024-01-29T16:00Z'),
        Date.parse('2024-01-31T16:00Z'),
        'example.org',
      )
      lines.push(JSON.stringify(header), JSON.stringify(events[0]))
    }
    lines.push(JSON.stringify({ events: 3 }))
    const summary = await stageHistory({
      siteId,
      runId,
      writer,
      aliases,
      cutover: range.cutover,
      timezone: range.zone,
      progress: {},
      chunkBytes: 8388608,
      lines: (async function* () {
        yield* lines
      })(),
      job: {
        resources: { historyKey: { secret: 'synthetic', keyVersion: 1 } },
        extendLease: async () => true,
        db: { execute: async () => {} },
      } as unknown as Parameters<typeof stageHistory>[0]['job'],
    })
    const read = async (id: string, extra: Record<string, unknown> = {}) => {
      const op = findOperation('analytics.' + id)!
      const params = op.bindParams({
        site_id: siteId,
        from: '2024-01-30T00:00:00.000Z',
        to: '2024-02-01T00:00:00.000Z',
        ...operationParamsFor(op.id, null, 'UTC'),
        ...extra,
      })
      return (
        await reader.query({
          sql: historyPlan(op.id)!,
          parameters: { ...params, history_run: runId, history_cutover: cutover },
          signal: new AbortController().signal,
          queryId: randomUUID(),
          settings: { max_execution_time: 20 },
        })
      ).rows
    }
    const [overview] = await read('overview_day')
    expect.soft(num(overview?.['pageviews'])).toBe(4)
    expect.soft(num(overview?.['visitors'])).toBe(2)
    expect.soft(summary?.joined_visitors).toBe(2)
    expect.soft(aliases.size).toBe(2)
    const [types] = await read('visitor_types', { from: '2024-01-31T16:00:00.000Z' })
    expect.soft(num(types?.['returning_visitors'])).toBe(1)
    expect.soft(num(types?.['new_visitors'])).toBe(0)
    const [profile] = await read('visitor_profile', { visitors: [live] })
    expect.soft(num(profile?.['imported'])).toBe(1)
    expect.soft(num(profile?.['events'])).toBe(0)
    expect.soft(num(profile?.['pageviews'])).toBe(3)
    expect.soft(num(profile?.['sessions'])).toBe(3)
    const journey = await read('visitor_timeline', { visitors: [live] })
    expect.soft(journey.map((row) => row['page_path'])).toEqual(['/after', '/before', '/before'])
    expect.soft((await read('custom_events_day', { limit: 10 })).length).toBe(0)
    expect.soft((await read('custom_event_samples_day', { limit: 10 })).length).toBe(0)
    expect
      .soft(
        (
          await read('custom_event_properties_day', {
            event_name: 'datafast_alias',
            all_keys: true,
            keys: [],
            limit: 10,
          })
        ).length,
      )
      .toBe(0)
    const [filtered] = await read('filtered_overview_hour', {
      filters: [{ dimension: 'event', operator: 'is', values: ['datafast_alias'] }],
    })
    expect.soft(num(filtered?.['pageviews'])).toBe(0)
    const [funnel] = await read('funnel_visitor', {
      steps: ['datafast_alias', '/after'],
      window_ms: 1800000,
    })
    expect.soft(num(funnel?.['step_1'])).toBe(0)
  })

  it('merges visitor states across days and partitions overlap by the frozen site midnight', async () => {
    const generation = randomUUID()
    const rows = [
      '2024-01-30 12:00:00.000',
      '2024-01-31 12:00:00.000',
      '2024-02-01 05:00:00.000',
    ].map((occurred_at) => ({
      site_id: site,
      import_run_id: generation,
      event_id: randomUUID(),
      occurred_at,
      anonymous_id: 'v_history',
      type: 'page_view',
      origin: 'import',
    }))
    for (let i = 0; i < 2; i++)
      await writer.insertHistory!({
        report: 'events',
        rows,
        insertDeduplicationToken: generation + ':events:0',
      })
    const id = 'analytics.overview_day'
    const op = findOperation(id)!
    const bound = op.bindParams({
      site_id: site,
      from: '2024-01-01T00:00:00.000Z',
      to: '2024-03-01T00:00:00.000Z',
      ...operationParamsFor(id, null, 'UTC'),
    })
    const read = async (runId: string) =>
      (
        await reader.query({
          sql: historyPlan(id)!,
          parameters: { ...bound, history_run: runId, history_cutover: '2024-02-01 05:00:00.000' },
          signal: new AbortController().signal,
          queryId: randomUUID(),
          settings: { max_execution_time: 20 },
        })
      ).rows[0]!
    const result = await read(generation)
    expect(num(result['pageviews'])).toBe(5)
    expect(num(result['visitors'])).toBe(3)
    expect(num(result['billable_events'])).toBe(3)
    expect(num((await read(otherRun))['pageviews'])).toBe(3)

    const cards = findOperation('analytics.sites_all_time')!
    const totals = await reader.query({
      sql: historyPlan(cards.id)!,
      parameters: cards.bindParams({
        site_ids: [randomUUID(), site],
        histories: [{ site_id: site, run: generation, cutover: '2024-02-01T05:00:00.001Z' }],
        from: '2024-01-01T00:00:00.000Z',
        to: '2024-03-04T00:00:00.000Z',
      }),
      signal: new AbortController().signal,
      queryId: randomUUID(),
      settings: { max_execution_time: 20 },
    })
    const total = totals.rows.find((r) => num(r['is_total']) === 1)!
    expect(num(total['pageviews'])).toBe(6)
    expect(num(total['visitors'])).toBe(3)
  })

  it.each(['events_raw', 'session_facts_versions'])(
    'keeps reads working after expanding %s',
    async (table) => {
      await client.command({ query: 'ALTER TABLE ' + table + ' ADD COLUMN future_field String' })
      const result = await reader.query({
        sql: historySql('SELECT count() AS n FROM ' + table),
        parameters: { site_id: site, history_run: run, history_cutover: '2024-02-01 05:00:00.000' },
        signal: new AbortController().signal,
        queryId: randomUUID(),
        settings: { max_execution_time: 20 },
      })
      expect(num(result.rows[0]?.['n'])).toBe(table === 'events_raw' ? 3 : 0)
    },
  )

  it('keeps an event-only hint out of the verification visit count', async () => {
    const siteId = randomUUID(),
      runId = randomUUID()
    const start = Date.parse('2024-01-01')
    await client.insert({
      table: 'history_events',
      format: 'JSONEachRow',
      values: [
        {
          site_id: siteId,
          import_run_id: runId,
          event_id: randomUUID(),
          anonymous_id: 'visitor',
          session_id: 'hint',
          type: 'custom_event',
          name: 'goal',
          occurred_at: '2024-01-01 12:00:00.000',
        },
      ],
    })
    const result = await readHistoryParity(
      { url, database, username: USERNAME, password: PASSWORD },
      { siteId, runId, start, cutover: start + 86400000, end: start + 2 * 86400000 },
    )
    expect(result.browsers).toMatchObject([{ sessions: 0, hints: [], goals: 1 }])
  })

  it('omits event-only imported sessions from both visit layers', async () => {
    const site_id = randomUUID(),
      history_run = randomUUID()
    await client.insert({
      table: 'history_sessions',
      format: 'JSONEachRow',
      values: [0, 1].map((pageviews) => ({
        site_id,
        import_run_id: history_run,
        session_id: 'hint-' + pageviews,
        session_start: '2024-01-01 12:00:00.000',
        pageviews,
        version: 1,
      })),
    })
    for (const name of ['sessions_finalized_day', 'sessions_provisional_day']) {
      const op = findOperation('analytics.' + name)!
      const result = await reader.query({
        sql: historyPlan(op.id)!,
        parameters: {
          ...op.bindParams({
            site_id,
            from: '2024-01-01T00:00:00.000Z',
            to: '2024-01-02T00:00:00.000Z',
          }),
          history_run,
          history_cutover: '2024-02-01 00:00:00.000',
        },
        signal: new AbortController().signal,
        queryId: randomUUID(),
        settings: { max_execution_time: 20 },
      })
      expect.soft(num(result.rows[0]?.['sessions']), name).toBe(1)
      expect.soft(num(result.rows[0]?.['bounced_sessions']), name).toBe(1)
    }
  })

  it('partitions overlapping segment visitors but still attributes a live purchase before cutover', async () => {
    const site_id = randomUUID(),
      import_run_id = randomUUID()
    const session = {
      site_id,
      version: 1,
      session_start: '2024-01-31 07:30:00.000',
      country: 'AU',
      device_type: 'desktop',
      finalized: 1,
    }
    await client.insert({
      table: 'history_sessions',
      format: 'JSONEachRow',
      values: Array.from({ length: 20 }, (_, i) => ({
        ...session,
        import_run_id,
        session_id: 'history-' + i,
        visitor_id: 'visitor-' + i,
      })),
    })
    await client.insert({
      table: 'session_facts_versions',
      format: 'JSONEachRow',
      values: [
        { ...session, session_id: 'overlap', visitor_id: 'live-before' },
        {
          ...session,
          session_id: 'after',
          visitor_id: 'live-after',
          session_start: '2024-02-01 00:00:00.000',
        },
      ],
    })
    const charge = {
      site_id,
      provider: 'polar',
      object_id: 'paid',
      version: 1,
      occurred_at: '2024-01-31 08:00:00.000',
    }
    await client.insert({
      table: 'revenue_events',
      format: 'JSONEachRow',
      values: [
        {
          ...charge,
          object_kind: 'charge',
          status: 'succeeded',
          conversion_source: 'native',
          reporting_gross_minor: 500,
        },
      ],
    })
    await client.insert({
      table: 'revenue_attributions',
      format: 'JSONEachRow',
      values: [
        {
          ...charge,
          matched_via: 'client_reference',
          visitor_id: 'live-before',
          lt_session_id: 'overlap',
          lt_session_start: session.session_start,
        },
      ],
    })
    for (const prefix of ['', 'filtered_'])
      for (const name of ['revenue_segments', 'revenue_segment_totals']) {
        const op = findOperation('analytics.' + prefix + name)!
        const result = await reader.query({
          sql: historyPlan(op.id)!,
          parameters: {
            ...op.bindParams({
              site_id,
              from: '2024-01-31T00:00:00.000Z',
              to: '2024-02-02T00:00:00.000Z',
              ...(prefix && {
                filters: [{ dimension: 'country', operator: 'is', values: ['AU'] }],
              }),
              ...(name === 'revenue_segments' && { prior_value_minor: 0, limit: 10 }),
            }),
            history_run: import_run_id,
            history_cutover: '2024-02-01 00:00:00.000',
          },
          signal: new AbortController().signal,
          queryId: randomUUID(),
          settings: { max_execution_time: 20 },
        })
        expect.soft(num(result.rows[0]?.['visitors']), op.id).toBe(21)
        expect.soft(num(result.rows[0]?.['orders']), op.id).toBe(1)
      }
  })

  it('credits only unmatched Polar orders, inherits renewals and drops the generation on rollback', async () => {
    const siteId = randomUUID(),
      runId = randomUUID()
    const key = { secret: 'synthetic', keyVersion: 1 }
    const row = timeline(
      {
        visitorId: 'buyer',
        identity: {},
        profile: { userId: 'account' },
        activity: {
          pageViewCount: 2,
          visitedPages: [
            { timestamp: '2024-01-02T00:00Z', url: '/first' },
            { timestamp: '2024-01-03T00:00Z', url: '/last' },
          ],
          completedGoals: [],
        },
      },
      { utm_source: 'newsletter', utm_campaign: 'winter' },
      0,
      Date.now(),
      'example.org',
    )
    const user = reconstruct(row, siteId, runId, key).sessions[0]!.user_id
    const { events, ...header } = row
    const at = Date.parse('2024-01-03T00:05Z')
    const range = { version: 1, zone: 'UTC', from: '2024-01-01', cutover: '2024-02-01' }
    const payments = ['order', 'live', 'missing'].map((providerRefId) => ({
      provider: 'polar',
      providerRefId,
      at,
    }))
    const paymentSource = {
      referrer: 'google.com',
      source: 'search',
      medium: 'cpc',
      campaign: 'spring',
      content: 'ad',
      term: 'tools',
      ref: '',
    }
    const lines = [
      range,
      { ...header, payments, paymentSource },
      ...events,
      { events: events.length },
    ]
    const facts = ['order', 'live', 'renewal', 'unmatched'].map((object_id, i) => ({
      site_id: siteId,
      provider: 'polar',
      object_id,
      order_id: object_id,
      object_kind: 'charge',
      status: 'succeeded',
      version: 1,
      occurred_at: i === 2 ? '2024-03-01 00:00:00.000' : '2024-01-03 00:05:00.000',
      subscription_id: i % 2 === 0 ? 'sub' : '',
      reporting_currency: 'USD',
      reporting_gross_minor: 500,
      conversion_source: 'native',
      external_user_hash: user,
      customer_hash: i % 2 === 0 ? user : '',
    }))
    await client.insert({ table: 'revenue_events', format: 'JSONEachRow', values: facts })
    const attrs = facts.map(
      ({ site_id, provider, object_id, version, occurred_at, subscription_id }) => ({
        site_id,
        provider,
        object_id,
        version,
        occurred_at,
        subscription_id,
        visitor_id: object_id === 'live' ? 'other' : '',
        lt_referrer_domain: object_id === 'live' ? 'live.example' : '',
        matched_via: object_id === 'live' ? 'client_reference' : 'none',
      }),
    )
    await client.insert({ table: 'revenue_attributions', format: 'JSONEachRow', values: attrs })
    const summary = await stageHistory({
      siteId,
      runId,
      writer,
      aliases: new Map(),
      cutover: range.cutover,
      timezone: 'UTC',
      progress: {},
      chunkBytes: 8388608,
      lines: (async function* () {
        for (const l of lines) yield JSON.stringify(l)
      })(),
      job: {
        resources: { historyKey: key },
        extendLease: async () => true,
        db: { execute: async () => {} },
      } as unknown as Parameters<typeof stageHistory>[0]['job'],
    })
    expect(summary?.payments_to_credit).toBe(2)
    const read = async (name: string, params: Record<string, unknown>, generation = runId) => {
      const op = findOperation('analytics.' + name)!
      return (
        await reader.query({
          sql: historyPlan(op.id)!,
          parameters: {
            ...op.bindParams({ site_id: siteId, ...params }),
            history_run: generation,
            history_cutover: '2024-02-01 00:00:00.000',
          },
          signal: new AbortController().signal,
          queryId: randomUUID(),
          settings: { max_execution_time: 20 },
        })
      ).rows
    }
    const journey = async (object_id: string, generation = runId) =>
      (await read('revenue_transaction_journey', { object_id }, generation))[0]
    const credit = await journey('order')
    expect(JSON.parse(String(credit?.['journey']))).toMatchObject([
      { entry_page: '/first', referrer_domain: '', utm_source: 'newsletter' },
      { entry_page: '/last', referrer_domain: '', utm_source: 'newsletter' },
    ])
    expect(credit).toMatchObject({
      matched_via: 'import',
      ft_entry_page: '/first',
      lt_entry_page: '/last',
      ft_referrer_domain: 'google.com',
      lt_referrer_domain: 'google.com',
      ft_utm_source: 'search',
      lt_utm_campaign: 'spring',
    })
    expect(await journey('renewal')).toMatchObject({
      matched_via: 'subscription',
      ft_entry_page: '/first',
      lt_referrer_domain: 'google.com',
    })
    expect(await journey('live')).toMatchObject({
      matched_via: 'client_reference',
      lt_referrer_domain: 'live.example',
    })
    expect(await journey('order', randomUUID())).toMatchObject({
      matched_via: 'none',
      lt_referrer_domain: '',
    })
    expect(await journey('order')).toEqual(credit)
    expect(
      (await read('visitor_payments', { keys: [user] })).map((r) => r['object_id']).sort(),
    ).toEqual(['order', 'renewal', 'unmatched'])
    expect(
      Number((await read('visitor_lifetime_revenue', { keys: [user] }))[0]?.['amount_minor']),
    ).toBe(1500)
    const dates = { from: '2024-01-01T00:00:00.000Z', to: '2024-03-02T00:00:00.000Z' }
    const [funnel] = await read('funnel_visitor', {
      ...dates,
      steps: ['/first', '/last'],
      window_ms: 172800000,
      with_revenue: true,
    })
    expect(Number(funnel?.['buyers_2'])).toBe(1)
    expect(Number(funnel?.['revenue_2'])).toBe(1000)
    const transactions = await read('revenue_transactions', {
      ...dates,
      limit: 10,
      cursor_occurred_at: dates.to,
      cursor_object_id: '',
    })
    expect(transactions.find((t) => t['object_id'] === 'order')).toMatchObject({
      matched_via: 'import',
    })
    const traffic = await read('sources_day', {
      ...dates,
      ...operationParamsFor('analytics.sources_day', null, 'UTC'),
    })
    expect(traffic).toMatchObject([
      { referrer_domain: '', utm_source: 'newsletter', utm_campaign: 'winter' },
    ])
    expect(Number(traffic[0]?.['views'])).toBe(2)
    const visits = await read('session_source_tuples', dates)
    expect(visits).toMatchObject([{ referrer_domain: '', utm_source: 'newsletter' }])
    expect(Number(visits[0]?.['sessions'])).toBe(2)
    for (const touch of ['first', 'last']) {
      const sources = await read('revenue_attribution_' + touch + '_referrer_domain', dates)
      expect(Number(sources.find((r) => r['value'] === 'google.com')?.['revenue_minor'])).toBe(1000)
    }
    const channels = await read('lifetime_value_acquisition_touch_tuples', {
      ...dates,
      as_of: dates.to,
    })
    expect(channels).toContainEqual(
      expect.objectContaining({
        referrer_domain: 'google.com',
        utm_source: 'search',
        utm_medium: 'cpc',
      }),
    )
    const campaigns = await read('filtered_revenue_attribution_last_utm_campaign', {
      ...dates,
      filters: [{ dimension: 'utm_source', operator: 'is', values: ['search'] }],
    })
    expect(Number(campaigns.find((r) => r['value'] === 'spring')?.['revenue_minor'])).toBe(1000)
    const tuples = await read('payment_source_tuples', dates)
    expect(tuples).toContainEqual(
      expect.objectContaining({
        referrer_domain: 'google.com',
        utm_source: 'search',
        utm_medium: 'cpc',
      }),
    )
    const byChannel = await read('filtered_revenue_transactions', {
      ...dates,
      limit: 10,
      cursor_occurred_at: dates.to,
      cursor_object_id: '',
      filters: [
        { dimension: 'source_tuple', operator: 'is', values: ['google.com\u001fsearch\u001fcpc'] },
        { dimension: 'entry_page', operator: 'is', values: ['/last'] },
      ],
    })
    expect(byChannel.map((r) => r['object_id']).sort()).toEqual(['order', 'renewal'])
    const byVisit = await read('filtered_revenue_transactions', {
      ...dates,
      limit: 10,
      cursor_occurred_at: dates.to,
      cursor_object_id: '',
      filters: [{ dimension: 'utm_source', operator: 'is', values: ['newsletter'] }],
    })
    expect(byVisit).toEqual([])
    // The segment report hides rows below 20 actual visitors. Supply those
    // visits independently of the payer and keep their denominator intact.
    await client.insert({
      table: 'history_sessions',
      format: 'JSONEachRow',
      values: Array.from({ length: 20 }, (_, i) => ({
        site_id: siteId,
        import_run_id: runId,
        version: 1,
        visitor_id: 'visitor-' + i,
        session_id: 'visit-' + i,
        referrer_domain: 'google.com',
        device_type: 'unknown',
        session_start: '2024-01-02 00:00:00.000',
        finalized: 1,
      })),
    })
    const segments = await read('revenue_segments', { ...dates, prior_value_minor: 0, limit: 10 })
    expect(segments[0]?.['source']).toBe('google.com')
    expect(Number(segments[0]?.['visitors'])).toBe(20)
    expect(Number(segments[0]?.['revenue_minor'])).toBeGreaterThan(0)
    for (const [index, status] of ['failed', 'cancelled', 'pending', 'void'].entries()) {
      await client.insert({
        table: 'revenue_events',
        format: 'JSONEachRow',
        values: [{ ...facts[0], version: index + 2, status }],
      })
      expect(await journey('order')).toMatchObject({ matched_via: 'none' })
      expect(await journey('renewal')).toMatchObject({ matched_via: 'none' })
      if (status === 'pending') {
        expect(
          (await read('visitor_payments', { keys: [user] })).map((r) => r['object_id']).sort(),
        ).toEqual(['renewal', 'unmatched'])
        expect(
          Number((await read('visitor_lifetime_revenue', { keys: [user] }))[0]?.['amount_minor']),
        ).toBe(1000)
      }
    }
    await client.insert({
      table: 'revenue_events',
      format: 'JSONEachRow',
      values: [{ ...facts[0], version: 6 }],
    })
    const earlier = {
      object_id: 'earlier',
      occurred_at: '2024-01-01 00:00:00.000',
      subscription_id: 'sub',
    }
    await client.insert({
      table: 'revenue_events',
      format: 'JSONEachRow',
      values: [{ ...facts[1], ...earlier }],
    })
    await client.insert({
      table: 'revenue_attributions',
      format: 'JSONEachRow',
      values: [{ ...attrs[1], ...earlier }],
    })
    expect(await journey('earlier')).toMatchObject({ matched_via: 'client_reference' })
    expect.soft(await journey('renewal')).toMatchObject({ matched_via: 'none' })
    expect(await journey('order')).toMatchObject({ matched_via: 'import' })
    // Remove the earlier anchor to isolate the effect of re-matching the imported order.
    await client.insert({
      table: 'revenue_events',
      format: 'JSONEachRow',
      values: [{ ...facts[1], ...earlier, version: 2, status: 'failed' }],
    })
    expect(await journey('renewal')).toMatchObject({ matched_via: 'subscription' })
    await client.insert({
      table: 'revenue_attributions',
      format: 'JSONEachRow',
      values: [{ ...attrs[0], version: 2, matched_via: 'customer_identity', visitor_id: 'other' }],
    })
    expect(await journey('order')).toMatchObject({ matched_via: 'customer_identity' })
    expect(await journey('renewal')).toMatchObject({ matched_via: 'none' })
    // No attributed charge remains for this user, only the exact hash fallback.
    expect.soft(await read('visitor_search', { ...dates, kind: 'revenue' })).toHaveLength(1)
    for (const table of ['history_attributions', 'revenue_attributions']) {
      await client.command({
        query: 'ALTER TABLE ' + table + ' ADD COLUMN future_' + table + ' String',
      })
      expect(await journey('live')).toMatchObject({ matched_via: 'client_reference' })
    }
  })
  it('marks reconstructed identities and includes them in email search', async () => {
    const generation = randomUUID()
    const params = {
      site_id: site,
      from: '2024-01-01T00:00:00.000Z',
      to: '2024-01-02T00:00:00.000Z',
    }
    await writer.insertHistory!({
      report: 'events',
      rows: [
        {
          site_id: site,
          import_run_id: generation,
          event_id: randomUUID(),
          occurred_at: '2024-01-01 12:00:00.000',
          anonymous_id: 'v_imported',
          user_id: 'user1',
          type: 'identify',
          origin: 'import',
        },
      ],
      insertDeduplicationToken: generation + ':events:0',
    })
    const read = async (name: string, extra: Record<string, unknown> = {}) => {
      const op = findOperation('analytics.' + name)!
      return (
        await reader.query({
          sql: historyPlan(op.id)!,
          parameters: {
            ...op.bindParams({ ...params, ...extra }),
            history_run: generation,
            history_cutover: '2024-02-01 05:00:00.000',
          },
          signal: new AbortController().signal,
          queryId: randomUUID(),
          settings: { max_execution_time: 20 },
        })
      ).rows
    }
    const whole = { to: '2024-07-01T00:00:00.000Z' }
    const linked = await read('visitor_identity', { ...whole, visitor: 'v_imported' })
    expect(linked).toHaveLength(1)
    const all = { ...whole, visitors: ['v_imported'] }
    expect(Number((await read('visitor_profile', all))[0]?.['rows'])).toBe(1)
    expect(await read('visitor_timeline', all)).toMatchObject([{ type: 'identify' }])
    await expect(read('visitor_search', whole)).rejects.toThrow()
    const epoch = { ...whole, from: new Date(0).toISOString() }
    await expect(read('visitor_search', epoch)).rejects.toThrow()
    expect(await read('visitor_search', { ...epoch, visitor_prefix: 'v_import' })).toHaveLength(1)
    const batch = Array.from({ length: 1217 }, () => ({
      site_id: site,
      event_id: randomUUID(),
      anonymous_id: 'v_long',
      occurred_at: '2024-03-01 12:00:00.000',
      type: 'page_view',
    }))
    await client.insert({ table: 'events_raw', format: 'JSONEachRow', values: batch })
    const timeline = { ...whole, visitors: ['v_long'] }
    const page = (await read('visitor_timeline', timeline)).slice(0, 1000)
    const more = await read('visitor_timeline', {
      ...timeline,
      before_at: '2024-03-01T12:00:00.000Z',
      before_id: page.at(-1)?.['event_id'],
    })
    expect(more).toHaveLength(217)
    expect(new Set([...page, ...more].map((r) => r['event_id'])).size).toBe(1217)
    for (const rows of [
      await read('recent_visitors', { limit: 5 }),
      await read('visitor_search'),
      await read('visitor_identity', { visitor: 'v_imported' }),
    ])
      expect.soft(rows[0]).toMatchObject({ imported: 1 })
    expect(await read('visitor_search', { user_ids: ['user1'], email_search: true })).toHaveLength(
      1,
    )

    // A later live sign-in as the same user keeps the row searchable.
    await client.insert({
      table: 'events_raw',
      format: 'JSONEachRow',
      values: [
        {
          site_id: site,
          event_id: randomUUID(),
          type: 'identify',
          name: '',
          origin: 'live',
          sdk: 'web',
          anonymous_id: 'v_imported',
          user_id: 'user1',
          session_id: 'live-hint',
          occurred_at: '2024-02-02 12:00:00.000',
          properties: '{}',
        },
      ],
    })
    expect(
      await read('visitor_search', {
        to: '2024-03-01T00:00:00.000Z',
        user_ids: ['user1'],
        email_search: true,
      }),
    ).toHaveLength(1)
    await client.insert({
      table: 'events_raw',
      format: 'JSONEachRow',
      values: [
        {
          site_id: site,
          event_id: randomUUID(),
          type: 'identify',
          origin: 'live',
          sdk: 'web',
          anonymous_id: 'v_imported',
          user_id: 'user2',
          session_id: 'another',
          occurred_at: '2024-02-03 12:00:00.000',
          properties: '{}',
        },
      ],
    })
    const shared = { to: '2024-03-01T00:00:00.000Z', user_ids: ['user1'] }
    expect(Number((await read('visitor_search', shared))[0]?.['user_hashes'])).toBe(2)
    for (const flag of ['email_search', 'live_identity_only']) {
      expect(await read('visitor_search', { ...shared, [flag]: true })).toHaveLength(0)
      expect(await read('visitor_search', { user_ids: ['user1'], [flag]: true })).toHaveLength(1)
    }
  })

  describe('range totals', () => {
    it('adds both sides and counts only live events as billable', async () => {
      const rows = await run_(
        'analytics.overview_day',
        {
          site_id: site,
          from: '2024-01-01T00:00:00.000Z',
          to: '2024-03-01T00:00:00.000Z',
        },
        published,
      )
      const row = rows[0] as Record<string, unknown>
      expect(num(row['pageviews'])).toBe(25 + 15 + 4)
      // Import data is not billable (D10): only the four live post-cutover
      // events count, never the provider's forty.
      expect(num(row['billable_events'])).toBe(4)
    })
  })

  describe('a western viewer sees one consistent window', () => {
    /**
     * The defect this pins, and it is the one nobody reports as a bug.
     *
     * The chart placed a provider day at *local* midnight while the range totals
     * and the breakdowns placed it at UTC midnight, and the api classified ranges
     * against a third boundary again. For a viewer four hours west of UTC those
     * are different windows, so a KPI card stopped equalling the sum of the chart
     * beneath it and a range the api called fully imported could still contain
     * live rows.
     *
     * Every case below is built so the two placements give **different numbers**
     * rather than merely agreeing by luck: each asserts a value that is only
     * reachable when the provider day and the cutover are both rendered in the
     * request's zone.
     */
    const NY = 'America/New_York'
    const nyPublished = { pointer: { runId: run, cutoverDate: CUTOVER }, timezone: NY }

    /**
     * Exactly the local day 2024-01-10 in New York.
     *
     * The discriminator: the provider's `2024-01-10` row sits at 05:00Z under
     * zoned placement — inside — and at 00:00Z under UTC placement, which is
     * before `from` and therefore *outside*, while the `2024-01-11` row moves the
     * opposite way. A surface reading UTC placement answers 15 pageviews here
     * instead of 25, with no error anywhere.
     */
    const localJan10 = {
      from: '2024-01-10T05:00:00.000Z',
      to: '2024-01-11T05:00:00.000Z',
      timezone: NY,
    }

    it('the day chart, the KPI total and the breakdown answer the same day', async () => {
      const chart = await run_(
        'analytics.timeseries_day',
        {
          site_id: site,
          ...localJan10,
        },
        nyPublished,
      )
      const totals = await run_(
        'analytics.overview_hour',
        {
          site_id: site,
          ...localJan10,
        },
        nyPublished,
      )
      const pages = await run_(
        'analytics.imported_pages',
        {
          site_id: site,
          ...localJan10,
          limit: 50,
        },
        nyPublished,
      )

      // One provider day, and it is the one the viewer asked for.
      expect(chart.map((row) => [String(row['bucket']), num(row['pageviews'])])).toEqual([
        ['2024-01-10 05:00:00.000', 25],
      ])
      expect(num(totals[0]?.['pageviews'])).toBe(25)
      expect(num(totals[0]?.['visitors'])).toBe(10)
      // The pages report of that same day: `/pricing` on one hostname, and not
      // the following day's rows.
      expect(pages.map((row) => [String(row['page_path']), num(row['views'])])).toEqual([
        ['/pricing', 12],
      ])
    })

    it('the live branch opens at the cutover rendered in the same zone', async () => {
      // The cutover day plus the next, in UTC terms, so the window contains both
      // the 02:00Z and the 10:00Z live events of 2024-02-01. New York's cutover
      // starts at 05:00Z: the 02:00Z event is before it and must not be counted,
      // which is exactly what a UTC-rendered boundary would get wrong.
      const acrossTheCutover = {
        from: '2024-02-01T00:00:00.000Z',
        to: '2024-02-03T00:00:00.000Z',
        timezone: NY,
      }
      const chart = await run_(
        'analytics.timeseries_day',
        {
          site_id: site,
          ...acrossTheCutover,
        },
        nyPublished,
      )
      const totals = await run_(
        'analytics.overview_hour',
        {
          site_id: site,
          ...acrossTheCutover,
        },
        nyPublished,
      )

      // Three of the four live page views in the window, never four.
      expect(chart.map((row) => [String(row['bucket']), num(row['pageviews'])])).toEqual([
        ['2024-02-01 05:00:00.000', 2],
        ['2024-02-02 05:00:00.000', 1],
      ])
      expect(num(totals[0]?.['pageviews'])).toBe(3)
      // And no imported row leaks past its own side of the boundary: the staged
      // `2024-02-01` row is refused by `date < cutover`.
      expect(chart.map((row) => num(row['pageviews']))).not.toContain(99)
    })
  })

  describe('the imported-only breakdowns', () => {
    const range = { from: '2024-01-01T00:00:00.000Z', to: '2024-02-01T00:00:00.000Z' }

    it('sums pages across hostnames and returns the live report’s columns', async () => {
      const rows = await run_(
        'analytics.imported_pages',
        {
          site_id: site,
          ...range,
          limit: 10,
        },
        published,
      )
      expect(rows.map((row) => [String(row['page_path']), num(row['views'])])).toEqual([
        // /pricing on two hostnames, summed before the top-N cut so the ranking
        // is over the key the api merges on.
        ['/pricing', 17],
        ['/live', 4],
      ])
    })

    it('returns countries with no city column at all', async () => {
      const rows = await run_(
        'analytics.imported_geography',
        {
          site_id: site,
          ...range,
          limit: 10,
        },
        published,
      )
      expect(rows.map((row) => String(row['country'])).sort()).toEqual(['DE', 'GB'])
      for (const row of rows) expect(Object.keys(row)).not.toContain('city')
    })

    it('returns custom events ranked by occurrence', async () => {
      const rows = await run_(
        'analytics.imported_custom_events',
        {
          site_id: site,
          ...range,
          limit: 10,
        },
        published,
      )
      // Read through `num()`, never compared against a literal `'4'`.
      // Whether a 64-bit integer arrives as a JSON number or a quoted string is
      // decided by `output_format_json_quote_64bit_integers` — a *server profile*
      // setting, not part of any read contract — and the api coerces with the
      // same `num()` for exactly that reason. A test that pinned the quoting
      // would be asserting the deployment's configuration.
      //
      // What is worth pinning is the column set: an imported breakdown must
      // project the live report's own names and nothing else, because the api
      // maps both lists with one mapper.
      expect(rows).toHaveLength(1)
      const row = rows[0] as Record<string, unknown>
      expect(Object.keys(row).sort()).toEqual(['event_name', 'events', 'visitors'])
      expect(String(row['event_name'])).toBe('Signup')
      expect(num(row['events'])).toBe(4)
      expect(num(row['visitors'])).toBe(3)
    })

    it('is empty for the nil run, which is what makes a live-only read one query', async () => {
      const rows = await run_(
        'analytics.imported_pages',
        {
          site_id: site,
          ...range,
          limit: 10,
        },
        none,
      )
      expect(rows).toEqual([])
    })
  })
})
