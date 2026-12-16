import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createClient } from '@clickhouse/client'
import {
  backfillFirstSeen,
  createClickhouseMaintenance,
  migrateClickHouse,
  readBackfillLedger,
} from '@openanalytics/clickhouse'
import {
  classifyVisitorType,
  normalizeFilters,
  sessionMatchesFilters,
  stableVisitorIdentities,
  type AnalyticsFilter,
  type VisitorType,
} from '@openanalytics/domain'
import { createCapturedLogger } from '@openanalytics/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHttpClickHouseReader } from '../../apps/query-gateway/src/clickhouse-http.ts'
import type { QueryParameterValue } from '../../apps/query-gateway/src/clickhouse.ts'
import { findOperation } from '../../apps/query-gateway/src/operations.ts'

/**
 * New and returning visitors against a real ClickHouse (migration 0034).
 *
 * What a double cannot show:
 *
 *   1. **The view keeps a first seen per stable identity** — one row for a
 *      cookie visitor, one for an identified user, two for a session that is
 *      both, none for a cookieless daily id.
 *   2. **It stays right when history arrives out of order**: an older session
 *      written later, a recompute that moves a start earlier, and a tombstone
 *      that must write nothing.
 *   3. **The backfill writes what the view would have**, only what is missing,
 *      and nothing on a second run.
 *   4. **A site's deletion takes its rows and leaves its neighbour's.**
 *   5. **The gateway's statements agree with the domain's rule**
 *      (`classifyVisitorType`) for the range split and for the `visitor_type`
 *      filter — including a cookie visitor who identifies and a known user on
 *      a new browser.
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

const FROM = '2026-07-08T00:00:00.000Z'
const TO = '2026-07-15T00:00:00.000Z'
const FROM_MS = Date.parse(FROM)
const TO_MS = Date.parse(TO)

const cookie = (name: string) => `v_${name}`
const daily = (name: string) => `daily-${name}`

interface Seed {
  readonly id: string
  /** `YYYY-MM-DD HH:MM:SS.mmm`, UTC. */
  readonly start: string
  readonly anonymousId: string
  readonly userId?: string
  readonly country?: string
  readonly version?: number
  readonly retracted?: 0 | 1
}

const ms = (at: string): number => Date.parse(`${at.replace(' ', 'T')}Z`)

/**
 * The site's history. Each visitor exists to make one line of the definition
 * true.
 */
const SEED: readonly Seed[] = [
  // A cookie visitor seen the week before: returning.
  { id: 'c1-before', start: '2026-07-01 10:00:00.000', anonymousId: cookie('c1'), country: 'US' },
  { id: 'c1-in', start: '2026-07-09 10:00:00.000', anonymousId: cookie('c1'), country: 'US' },
  // A cookie visitor whose first session is in the range, and who came twice: new.
  { id: 'c2-first', start: '2026-07-10 10:00:00.000', anonymousId: cookie('c2'), country: 'DE' },
  { id: 'c2-again', start: '2026-07-12 10:00:00.000', anonymousId: cookie('c2'), country: 'DE' },
  // One cookieless person on two days is two daily ids, and neither can say.
  { id: 'd1-mon', start: '2026-07-09 12:00:00.000', anonymousId: daily('d1a'), country: 'US' },
  { id: 'd1-tue', start: '2026-07-10 12:00:00.000', anonymousId: daily('d1b'), country: 'US' },
  // An identified user on a cookieless site: the account is the stable id.
  {
    id: 'u1-before',
    start: '2026-07-02 09:00:00.000',
    anonymousId: daily('u1a'),
    userId: 'user-1',
    country: 'FR',
  },
  {
    id: 'u1-in',
    start: '2026-07-11 09:00:00.000',
    anonymousId: daily('u1b'),
    userId: 'user-1',
    country: 'FR',
  },
  // An identified user first seen in the range: new.
  {
    id: 'u2-in',
    start: '2026-07-11 15:00:00.000',
    anonymousId: daily('u2'),
    userId: 'user-2',
    country: 'FR',
  },
  // The identity map, one way: a cookie visitor who browsed last week signs up
  // in the range. Their account is new; they are not.
  { id: 'm1-anon', start: '2026-07-03 08:00:00.000', anonymousId: cookie('m1'), country: 'GB' },
  {
    id: 'm1-signed-in',
    start: '2026-07-12 08:00:00.000',
    anonymousId: cookie('m1'),
    userId: 'user-m1',
    country: 'GB',
  },
  // The other way: a known user on a browser that has never been here.
  {
    id: 'm2-laptop',
    start: '2026-07-04 08:00:00.000',
    anonymousId: cookie('m2-laptop'),
    userId: 'user-m2',
    country: 'GB',
  },
  {
    id: 'm2-phone',
    start: '2026-07-13 08:00:00.000',
    anonymousId: cookie('m2-phone'),
    userId: 'user-m2',
    country: 'GB',
  },
  // Written, then retracted by a later version: counted by nothing.
  { id: 'ghost', start: '2026-07-09 18:00:00.000', anonymousId: cookie('ghost'), country: 'US' },
  {
    id: 'ghost',
    start: '2026-07-09 18:00:00.000',
    anonymousId: cookie('ghost'),
    country: 'US',
    version: 2,
    retracted: 1,
  },
]

/** Another site that knew `v_c2` long before: it must not make them returning here. */
const STRANGER: Seed = {
  id: 'stranger',
  start: '2026-06-01 10:00:00.000',
  anonymousId: cookie('c2'),
  country: 'US',
}

/** The current, live sessions of a seed: latest version per id, tombstones dropped. */
function current(seed: readonly Seed[]): readonly Seed[] {
  const latest = new Map<string, Seed>()
  for (const row of seed) {
    const held = latest.get(row.id)
    if (held === undefined || (row.version ?? 1) > (held.version ?? 1)) latest.set(row.id, row)
  }
  return [...latest.values()].filter((row) => row.retracted !== 1)
}

/** What the view holds for a seed: the earliest start of each stable identity. */
function firstSeenOf(seed: readonly Seed[]): Map<string, number> {
  const firstSeen = new Map<string, number>()
  for (const row of seed) {
    if (row.retracted === 1) continue
    for (const identity of stableVisitorIdentities({
      anonymousId: row.anonymousId,
      userId: row.userId ?? '',
    })) {
      firstSeen.set(identity, Math.min(firstSeen.get(identity) ?? Infinity, ms(row.start)))
    }
  }
  return firstSeen
}

function typeOf(row: Seed, firstSeen: Map<string, number>): VisitorType {
  return classifyVisitorType({
    identities: stableVisitorIdentities({ anonymousId: row.anonymousId, userId: row.userId ?? '' }),
    firstSeenMs: (identity) => firstSeen.get(identity),
    rangeFromMs: FROM_MS,
  })
}

const RANK: Record<VisitorType, number> = { unknown: 0, new: 1, returning: 2 }

/** The range split by the domain's rule: a visitor is the strongest of their sessions. */
function expectedSplit(seed: readonly Seed[], keep: (row: Seed) => boolean = () => true) {
  const firstSeen = firstSeenOf(seed)
  const visitors = new Map<string, { type: VisitorType; sessions: number }>()
  for (const row of current(seed)) {
    const at = ms(row.start)
    if (at < FROM_MS || at >= TO_MS || !keep(row)) continue
    const key = row.userId ?? row.anonymousId
    const type = typeOf(row, firstSeen)
    const held = visitors.get(key)
    visitors.set(key, {
      type: held === undefined || RANK[type] > RANK[held.type] ? type : held.type,
      sessions: (held?.sessions ?? 0) + 1,
    })
  }
  const count = (type: VisitorType) => {
    const of = [...visitors.values()].filter((visitor) => visitor.type === type)
    return { visitors: of.length, sessions: of.reduce((sum, visitor) => sum + visitor.sessions, 0) }
  }
  return { new: count('new'), returning: count('returning'), unknown: count('unknown') }
}

describeIfClickHouse('new and returning visitors (ClickHouse 0034)', () => {
  const url = URL_ as string
  const database = `firstseen_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let client: ReturnType<typeof createClient>
  let maintenance: ReturnType<typeof createClickhouseMaintenance>
  const site = randomUUID()
  const otherSite = randomUUID()
  /** Everything written to `site` so far, so a later case builds on an earlier one. */
  const written: Seed[] = []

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
      settings: { max_execution_time: 20 },
    })
    return [...result.rows]
  }

  const rows = async <T>(query: string): Promise<T[]> => {
    const resultSet = await client.query({ query, format: 'JSONEachRow' })
    return resultSet.json<T>()
  }

  const factRow = (siteId: string, seed: Seed) => ({
    site_id: siteId,
    session_id: `sess-${seed.id}`,
    version: seed.version ?? 1,
    visitor_id: seed.userId ?? seed.anonymousId,
    user_id: seed.userId ?? '',
    anonymous_id: seed.anonymousId,
    session_hint: `h-${seed.id}`,
    session_hints: [`h-${seed.id}`],
    midnight_bridged: 0,
    session_start: seed.start,
    session_end: seed.start,
    pageviews: 2,
    engaged: 1,
    active_duration_ms: 1000,
    session_duration_ms: 60_000,
    entry_page_path: '/',
    exit_page_path: '/',
    referrer_domain: '',
    country: seed.country ?? '',
    finalized: 0,
    retracted: seed.retracted ?? 0,
    computed_at: '2026-07-16 00:00:00.000',
  })

  /** One page view per session, a quarter hour in, under the session's hint. */
  const rawRow = (siteId: string, seed: Seed, at: string) => ({
    schema_version: 1,
    site_id: siteId,
    event_id: randomUUID(),
    batch_id: 'b',
    type: 'page_view',
    name: '',
    origin: 'live',
    occurred_at: at,
    received_at: at,
    accepted_at: at,
    clock_skewed: 0,
    ingest_generation: 1,
    billing_user_id: randomUUID(),
    billing_assignment_version: 1,
    usage_window_start: '2026-07-01 00:00:00.000',
    billing_grace: 0,
    billable: 1,
    anonymous_id: seed.anonymousId,
    session_id: `h-${seed.id}`,
    user_id: seed.userId ?? '',
    page_url: 'https://example.com/',
    page_path: '/',
    properties: '{}',
  })

  const write = async (seed: readonly Seed[], siteId = site) => {
    await client.insert({
      table: 'session_facts_versions',
      values: seed.map((row) => factRow(siteId, row)),
      format: 'JSONEachRow',
    })
    if (siteId === site) written.push(...seed)
  }

  /** The table as a reader sees it before any merge: the minimum per identity. */
  const stored = async (siteId = site): Promise<Map<string, number>> => {
    const found = await rows<{ identity: string; first_seen: string }>(
      `SELECT identity, toString(min(first_seen)) AS first_seen
         FROM visitor_first_seen WHERE site_id = '${siteId}' GROUP BY identity`,
    )
    return new Map(found.map((row) => [row.identity, ms(row.first_seen)]))
  }

  const split = async (filters?: readonly AnalyticsFilter[]) => {
    const [row] = await run(
      filters === undefined ? 'analytics.visitor_types' : 'analytics.filtered_visitor_types',
      {
        site_id: site,
        from: FROM,
        to: TO,
        ...(filters === undefined ? {} : { filters: normalizeFilters(filters) }),
      },
    )
    const of = (type: VisitorType) => ({
      visitors: Number(row?.[`${type}_visitors`]),
      sessions: Number(row?.[`${type}_sessions`]),
    })
    return { new: of('new'), returning: of('returning'), unknown: of('unknown') }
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
      clickhouse_settings: { async_insert: 0, wait_for_async_insert: 1 },
    })
    maintenance = createClickhouseMaintenance({
      url,
      database,
      username: USERNAME,
      password: PASSWORD,
    })

    await write(SEED)
    await write([STRANGER], otherSite)
    await client.insert({
      table: 'events_raw',
      values: [
        ...current(SEED).map((seed) => rawRow(site, seed, seed.start)),
        rawRow(otherSite, STRANGER, STRANGER.start),
      ],
      format: 'JSONEachRow',
    })
  }, 120_000)

  afterAll(async () => {
    await maintenance?.close()
    if (client) {
      await client.command({ query: `DROP DATABASE IF EXISTS ${database}` })
      await client.close()
    }
  })

  describe('the first-seen view', () => {
    it('keeps the earliest start of every stable identity, and no daily id', async () => {
      const held = await stored()
      expect(held).toEqual(firstSeenOf(SEED))
      // Spelled out once, so the reference above is not the only witness.
      expect(held.get(cookie('c1'))).toBe(ms('2026-07-01 10:00:00.000'))
      expect(held.get('user-1')).toBe(ms('2026-07-02 09:00:00.000'))
      // A session that is both wrote both.
      expect(held.get(cookie('m1'))).toBe(ms('2026-07-03 08:00:00.000'))
      expect(held.get('user-m1')).toBe(ms('2026-07-12 08:00:00.000'))
      expect([...held.keys()].filter((identity) => identity.startsWith('daily-'))).toEqual([])
    })

    it('is scoped to the site: the same cookie id elsewhere is another visitor', async () => {
      expect(await stored(otherSite)).toEqual(new Map([[cookie('c2'), ms(STRANGER.start)]]))
      expect((await stored()).get(cookie('c2'))).toBe(ms('2026-07-10 10:00:00.000'))
    })

    it('writes nothing for a tombstone, and a later start never raises a first seen', async () => {
      const before = await stored()
      await write([
        // A recompute that would say the visitor came later than already known.
        {
          id: 'c1-before',
          start: '2026-07-01 11:00:00.000',
          anonymousId: cookie('c1'),
          version: 2,
        },
        // A tombstone carrying an EARLIER start than anything stored: it is a
        // retraction, not a sighting.
        {
          id: 'tomb',
          start: '2026-01-01 00:00:00.000',
          anonymousId: cookie('c1'),
          version: 3,
          retracted: 1,
        },
      ])
      expect(await stored()).toEqual(before)
    })

    it('follows a recompute that moves a session earlier', async () => {
      // A late earlier event re-keys the session: the old id is retracted and
      // a new one starts ten minutes sooner.
      await write([
        {
          id: 'u2-in',
          start: '2026-07-11 15:00:00.000',
          anonymousId: daily('u2'),
          userId: 'user-2',
          version: 2,
          retracted: 1,
        },
        {
          id: 'u2-rekeyed',
          start: '2026-07-11 14:50:00.000',
          anonymousId: daily('u2'),
          userId: 'user-2',
          country: 'FR',
        },
      ])
      expect((await stored()).get('user-2')).toBe(ms('2026-07-11 14:50:00.000'))
    })
  })

  describe('the range split', () => {
    it('agrees with the rule: new, returning and unknown, by visitor and by session', async () => {
      const want = expectedSplit(written)
      expect(await split()).toEqual(want)
      // And the rule says what the seed was built to say.
      expect(want).toEqual({
        new: { visitors: 2, sessions: 3 },
        returning: { visitors: 4, sessions: 4 },
        unknown: { visitors: 2, sessions: 2 },
      })
    })

    it('counts a cookie visitor who signs up in the range as returning', async () => {
      const got = await run('analytics.filtered_visitor_types', {
        site_id: site,
        from: FROM,
        to: TO,
        filters: [{ dimension: 'country', operator: 'is', values: ['GB'] }],
      })
      // Both GB visitors are the identity map: one signed up on a known
      // cookie, one signed in on a new browser.
      expect(Number(got[0]?.['returning_visitors'])).toBe(2)
      expect(Number(got[0]?.['new_visitors'])).toBe(0)
    })

    it('turns a new visitor into a returning one when older history arrives late', async () => {
      expect((await split()).new.visitors).toBe(2)
      await write([
        {
          id: 'c2-late',
          start: '2026-06-20 10:00:00.000',
          anonymousId: cookie('c2'),
          country: 'DE',
        },
      ])
      const want = expectedSplit(written)
      expect(want.new).toEqual({ visitors: 1, sessions: 1 })
      expect(want.returning).toEqual({ visitors: 5, sessions: 6 })
      expect(await split()).toEqual(want)
    })

    it('refuses a range past its cap and a range that is not aligned', () => {
      const operation = findOperation('analytics.visitor_types')
      expect(() =>
        operation?.bindParams({
          site_id: site,
          from: '2026-01-01T00:00:00.000Z',
          to: '2026-07-15T00:00:00.000Z',
        }),
      ).toThrow()
      expect(() =>
        operation?.bindParams({ site_id: site, from: '2026-07-08T00:00:01.000Z', to: TO }),
      ).toThrow()
    })
  })

  describe('the visitor_type filter', () => {
    const sessionsUnder = async (filters: readonly AnalyticsFilter[]) => {
      const found = await run('analytics.filtered_sessions_hour', {
        site_id: site,
        from: FROM,
        to: TO,
        timezone: 'UTC',
        filters: normalizeFilters(filters),
      })
      return found.reduce((sum, row) => sum + Number(row['sessions']), 0)
    }

    const expectedSessions = (filters: readonly AnalyticsFilter[]) => {
      const firstSeen = firstSeenOf(written)
      return current(written).filter((row) => {
        const at = ms(row.start)
        return (
          at >= FROM_MS &&
          at < TO_MS &&
          sessionMatchesFilters(
            {
              attributes: { country: row.country ?? '' },
              events: [],
              visitorType: typeOf(row, firstSeen),
            },
            filters,
          )
        )
      }).length
    }

    it('selects the sessions the rule says, for every type and both operators', async () => {
      const cases: AnalyticsFilter[][] = [
        [{ dimension: 'visitor_type', operator: 'is', values: ['new'] }],
        [{ dimension: 'visitor_type', operator: 'is', values: ['returning'] }],
        [{ dimension: 'visitor_type', operator: 'is', values: ['unknown'] }],
        [{ dimension: 'visitor_type', operator: 'is', values: ['new', 'returning'] }],
        [{ dimension: 'visitor_type', operator: 'is_not', values: ['returning'] }],
        [{ dimension: 'visitor_type', operator: 'is_not', values: ['unknown', 'new'] }],
        [
          { dimension: 'visitor_type', operator: 'is', values: ['returning'] },
          { dimension: 'country', operator: 'is', values: ['GB', 'US'] },
        ],
        [
          { dimension: 'visitor_type', operator: 'is', values: ['new'] },
          { dimension: 'visitor_type', operator: 'is_not', values: ['new'] },
        ],
      ]
      const counts: number[] = []
      for (const filters of cases) {
        const want = expectedSessions(filters)
        expect(await sessionsUnder(filters), JSON.stringify(filters)).toBe(want)
        counts.push(want)
      }
      // The cases divide the seed rather than all agreeing by accident.
      expect(counts).toEqual([1, 6, 2, 7, 3, 6, 3, 0])
    })

    it('leaves a filter set without it exactly as it was', async () => {
      const filters: AnalyticsFilter[] = [{ dimension: 'country', operator: 'is', values: ['DE'] }]
      expect(await sessionsUnder(filters)).toBe(expectedSessions(filters))
    })

    it('reports the split of the sessions another filter selects', async () => {
      const filters: AnalyticsFilter[] = [
        { dimension: 'country', operator: 'is_not', values: ['GB'] },
      ]
      expect(await split(filters)).toEqual(expectedSplit(written, (row) => row.country !== 'GB'))
    })

    it('classifies by the range even when the session window opens a day earlier', async () => {
      // An events read selects sessions from a session cap before the range,
      // and a session that began there has, by definition, a visitor who was
      // seen before the range.
      await write([
        {
          id: 'c9-eve',
          start: '2026-07-07 23:50:00.000',
          anonymousId: cookie('c9'),
          country: 'US',
        },
      ])
      await client.insert({
        table: 'events_raw',
        values: [
          rawRow(
            site,
            { id: 'c9-eve', start: '', anonymousId: cookie('c9') },
            '2026-07-08 00:05:00.000',
          ),
        ],
        format: 'JSONEachRow',
      })
      const overview = async (type: VisitorType) => {
        const found = await run('analytics.filtered_overview_hour', {
          site_id: site,
          from: FROM,
          to: '2026-07-09T00:00:00.000Z',
          filters: [{ dimension: 'visitor_type', operator: 'is', values: [type] }],
        })
        return Number(found[0]?.['pageviews'])
      }
      expect(await overview('returning')).toBe(1)
      expect(await overview('new')).toBe(0)
    })
  })

  describe('the backfill', () => {
    const options = () => ({
      url,
      username: USERNAME,
      password: PASSWORD,
      database,
      logger: createCapturedLogger().logger,
    })

    it('rebuilds the table from the stored facts alone', async () => {
      // The state of an install that had sessions before 0034 existed: facts,
      // and no first seen. Merged first, because that is also the state of an
      // install with history — `ReplacingMergeTree(version)` has long since
      // dropped the superseded versions, so the fill sees the current version
      // of each session and nothing a tombstone replaced.
      await client.command({ query: 'OPTIMIZE TABLE session_facts_versions FINAL' })
      await client.command({ query: 'TRUNCATE TABLE visitor_first_seen' })
      expect((await stored()).size).toBe(0)

      const want = firstSeenOf(current(written))
      // The ghost's only version is a tombstone now, so nothing vouches for it.
      expect(want.has(cookie('ghost'))).toBe(false)
      expect(want.size).toBe(10)

      const dry = await backfillFirstSeen({ ...options(), dryRun: true })
      expect(dry.rows).toBe(want.size + 1)
      expect((await stored()).size).toBe(0)

      const filled = await backfillFirstSeen(options())
      expect(filled).toMatchObject({
        dryRun: false,
        sites: 2,
        sitesFilled: 2,
        rows: want.size + 1,
        ledgerRecorded: true,
      })
      expect(await stored()).toEqual(want)
      expect(await stored(otherSite)).toEqual(new Map([[cookie('c2'), ms(STRANGER.start)]]))
      expect((await readBackfillLedger(client)).map((entry) => entry.name)).toContain(
        'visitor_first_seen',
      )
      // And the reads are what they were with the view's own rows.
      expect(await split()).toEqual(expectedSplit(current(written)))
    })

    it('writes nothing on a second run', async () => {
      expect(await backfillFirstSeen(options())).toMatchObject({
        rows: 0,
        sitesFilled: 0,
        ledgerRecorded: false,
      })
    })

    it('fills only what is missing or held too late', async () => {
      const before = await stored()
      await client.command({
        query: `ALTER TABLE visitor_first_seen DELETE
                 WHERE site_id = '${site}' AND identity = '${cookie('c1')}'`,
        clickhouse_settings: { mutations_sync: '2' },
      })
      // Held, but later than the facts prove.
      await client.command({
        query: `ALTER TABLE visitor_first_seen UPDATE first_seen = toDateTime64('2026-07-14 00:00:00.000', 3, 'UTC')
                 WHERE site_id = '${site}' AND identity = 'user-1'`,
        clickhouse_settings: { mutations_sync: '2' },
      })
      const filled = await backfillFirstSeen({ ...options(), sites: [site] })
      expect(filled).toMatchObject({ sites: 1, sitesFilled: 1, rows: 2 })
      expect(await stored()).toEqual(before)
    })
  })

  describe('deletion', () => {
    it('is a site deletion target, purged by site and no wider', async () => {
      expect(await maintenance.countSiteRows('visitor_first_seen', site)).toBeGreaterThan(0)
      const otherBefore = await maintenance.countSiteRows('visitor_first_seen', otherSite)
      expect(otherBefore).toBeGreaterThan(0)

      const submitted = await maintenance.submitSiteDelete('visitor_first_seen', site)
      const deadline = Date.now() + 60_000
      while ((await maintenance.countSiteRows('visitor_first_seen', site)) > 0) {
        if (Date.now() > deadline)
          throw new Error(`mutation ${String(submitted.mutationId)} did not finish`)
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      expect(await maintenance.countSiteRows('visitor_first_seen', otherSite)).toBe(otherBefore)
    }, 90_000)
  })
})
