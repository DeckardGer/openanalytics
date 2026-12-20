import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createClient } from '@clickhouse/client'
import {
  FIRST_SEEN_MODEL,
  backfillFirstSeen,
  createClickhouseMaintenance,
  firstSeenBySiteSelect,
  firstSeenFillRecorded,
  firstSeenFillStatement,
  migrateClickHouse,
  readBackfillLedger,
  type FirstSeenFence,
} from '@openanalytics/clickhouse'
import {
  classifyVisitor,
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
 * New and returning visitors against a real ClickHouse (migration 0035).
 *
 * What a double cannot show:
 *
 *   1. **The view keeps, per stable identity, the sessions that carry it** —
 *      rows for a cookie visitor, for an identified user, for both when a
 *      session is both, none for a cookieless daily id — and a first seen read
 *      from them is the earliest of the CURRENT ones.
 *   2. **It can take a sighting back**: a tombstone retracts, a session that
 *      changes owner is retracted from the old one, and a late earlier start
 *      is followed.
 *   3. **One classification, by visitor.** The split's card and the
 *      `visitor_type` filter agree with the domain's rule (`classifyVisitor`)
 *      and with each other, under every other filter: the row a click opens
 *      holds the visitors and sessions the card counted.
 *   4. **Live and rebuilt agree.** Every read gives the same answer from the
 *      view's own rows and from a table emptied and filled again from the
 *      facts.
 *   5. **The fill is a reconcile behind a fence**: only what is missing, a
 *      stale row repaired, nothing on a second run, nothing at all once the
 *      ledger says it completed, and never a site the fence refuses.
 *   6. **A site's deletion takes its rows and leaves its neighbour's.**
 *
 * `first-seen-backfill.test.ts` drives the fence against a real Postgres and a
 * deletion in flight. Skipped without TEST_CLICKHOUSE_URL; CI always provides
 * one.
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
  readonly pageviews?: number
  readonly country?: string
  readonly referrer?: string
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
  // One account, two browsers, both in the range. On the known cookie the
  // session says returning; on the new one, by itself, it knows nobody. The
  // VISITOR is returning, with two sessions -- on the card and behind the
  // filter alike.
  {
    id: 'x1-anon',
    start: '2026-07-05 08:00:00.000',
    anonymousId: cookie('x1-old'),
    country: 'NL',
    referrer: 'news.example',
  },
  {
    id: 'x1-known-browser',
    start: '2026-07-10 08:00:00.000',
    anonymousId: cookie('x1-old'),
    userId: 'user-x1',
    country: 'NL',
    referrer: 'news.example',
  },
  {
    id: 'x1-new-browser',
    start: '2026-07-11 08:00:00.000',
    anonymousId: cookie('x1-new'),
    userId: 'user-x1',
    country: 'BE',
    referrer: 'search.example',
  },
  // A new visitor whose FIRST visit is in one country and second in another:
  // a country filter can keep the second and drop the first.
  {
    id: 'n1-first',
    start: '2026-07-09 07:00:00.000',
    anonymousId: cookie('n1'),
    country: 'NL',
    referrer: 'search.example',
  },
  {
    id: 'n1-second',
    start: '2026-07-13 07:00:00.000',
    anonymousId: cookie('n1'),
    country: 'BE',
    referrer: 'news.example',
  },
  // A cookie whose only session before the range was retracted (merged into
  // somebody else's, say). What is left of them begins in the range: new. A
  // read that took any live ROW before the range, without asking whether a
  // later version took it back, would call them returning.
  { id: 'r1-gone', start: '2026-07-02 16:00:00.000', anonymousId: cookie('r1'), country: 'SE' },
  {
    id: 'r1-gone',
    start: '2026-07-02 16:00:00.000',
    anonymousId: cookie('r1'),
    country: 'SE',
    version: 2,
    retracted: 1,
  },
  { id: 'r1-in', start: '2026-07-09 16:00:00.000', anonymousId: cookie('r1'), country: 'SE' },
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

/** Identities named by a test and written by none of its seeds. */
const EXTRA_IDENTITIES: readonly string[] = []

/** The current, live sessions of a seed: latest version per id, tombstones dropped. */
function current(seed: readonly Seed[]): readonly Seed[] {
  const latest = new Map<string, Seed>()
  for (const row of seed) {
    const held = latest.get(row.id)
    if (held === undefined || (row.version ?? 1) > (held.version ?? 1)) latest.set(row.id, row)
  }
  return [...latest.values()].filter((row) => row.retracted !== 1)
}

/**
 * What the record says for a seed: per stable identity, the earliest start
 * among the CURRENT sessions that carry it. A superseded version and a
 * retracted session vouch for nobody.
 */
function firstSeenOf(seed: readonly Seed[]): Map<string, number> {
  const firstSeen = new Map<string, number>()
  for (const row of current(seed)) {
    for (const identity of stableVisitorIdentities({
      anonymousId: row.anonymousId,
      userId: row.userId ?? '',
    })) {
      firstSeen.set(identity, Math.min(firstSeen.get(identity) ?? Infinity, ms(row.start)))
    }
  }
  return firstSeen
}

/** Who made a session: the resolved identity, as the fact row carries it. */
const visitorOf = (row: Seed): string => row.userId ?? row.anonymousId

const visitInWindow = (row: Seed): boolean =>
  (row.pageviews ?? 2) > 0 && ms(row.start) >= FROM_MS && ms(row.start) < TO_MS

/**
 * The domain's rule over a seed: every visitor with a visit in the window,
 * typed ONCE from all of their visits in it (`classifyVisitor`).
 */
function visitorTypes(seed: readonly Seed[]): Map<string, VisitorType> {
  const firstSeen = firstSeenOf(seed)
  const said = new Map<string, VisitorType[]>()
  for (const row of current(seed).filter(visitInWindow)) {
    const type = classifyVisitorType({
      identities: stableVisitorIdentities({
        anonymousId: row.anonymousId,
        userId: row.userId ?? '',
      }),
      firstSeenMs: (identity) => firstSeen.get(identity),
      rangeFromMs: FROM_MS,
    })
    said.set(visitorOf(row), [...(said.get(visitorOf(row)) ?? []), type])
  }
  return new Map([...said].map(([visitor, types]) => [visitor, classifyVisitor(types)]))
}

/** The split by the rule, over the sessions `keep` selects. */
function expectedSplit(seed: readonly Seed[], keep: (row: Seed) => boolean = () => true) {
  const types = visitorTypes(seed)
  const window = current(seed).filter(visitInWindow)
  const count = (type: VisitorType) => {
    const sessions = window.filter((row) => keep(row) && types.get(visitorOf(row)) === type)
    return { visitors: new Set(sessions.map(visitorOf)).size, sessions: sessions.length }
  }
  // A new visitor's first visit ever is their earliest session of the window
  // -- selected or not. It counts when the selection kept it.
  const earliest = new Map<string, Seed>()
  for (const row of window) {
    const held = earliest.get(visitorOf(row))
    if (held === undefined || ms(row.start) < ms(held.start)) earliest.set(visitorOf(row), row)
  }
  const firstVisits = [...earliest].filter(
    ([visitor, row]) => types.get(visitor) === 'new' && keep(row),
  ).length
  return {
    new: count('new'),
    returning: count('returning'),
    unknown: count('unknown'),
    firstVisits,
  }
}

/** A fence for a suite with no Postgres: every site writable, every lease free. */
const openFence: FirstSeenFence = {
  writable: async (siteIds) => await Promise.resolve(siteIds),
  hold: async () => await Promise.resolve(true),
  release: async () => {
    await Promise.resolve()
  },
}

describeIfClickHouse('new and returning visitors (ClickHouse 0035)', () => {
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
    pageviews: seed.pageviews ?? 2,
    engaged: 1,
    active_duration_ms: 1000,
    session_duration_ms: 60_000,
    entry_page_path: '/',
    exit_page_path: '/',
    referrer_domain: seed.referrer ?? '',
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

  /**
   * Each identity's first seen as the record holds it, before any merge: the
   * earliest start among the latest, live rows of its sessions. The record
   * stores a hash, so the names are put back from everything this suite wrote.
   */
  const stored = async (siteId = site): Promise<Map<string, number>> => {
    const identities = [
      ...new Set(
        [...written, STRANGER, ...EXTRA_IDENTITIES.map((identity) => ({ anonymousId: identity }))]
          .flatMap((row) => [row.anonymousId, 'userId' in row ? row.userId : undefined])
          .filter((identity): identity is string => identity !== undefined),
      ),
    ]
    const hashed = await rows<{ name: string; hash: string }>(
      `SELECT x AS name, hex(sipHash128(x)) AS hash
         FROM (SELECT arrayJoin([${identities.map((identity) => `'${identity}'`).join(', ')}]) AS x)`,
    )
    const names = new Map(hashed.map((row) => [row.hash, row.name]))
    const found = await rows<{ identity: string; first_seen_ms: string }>(
      firstSeenBySiteSelect(siteId),
    )
    return new Map(
      found.map((row) => [names.get(row.identity) ?? row.identity, Number(row.first_seen_ms)]),
    )
  }

  const split = async (filters: readonly AnalyticsFilter[] = []) => {
    const [row] = await run(
      filters.length === 0 ? 'analytics.visitor_types' : 'analytics.filtered_visitor_types',
      {
        site_id: site,
        from: FROM,
        to: TO,
        ...(filters.length === 0 ? {} : { filters: normalizeFilters(filters) }),
      },
    )
    const of = (type: VisitorType) => ({
      visitors: Number(row?.[`${type}_visitors`]),
      sessions: Number(row?.[`${type}_sessions`]),
    })
    return {
      new: of('new'),
      returning: of('returning'),
      unknown: of('unknown'),
      firstVisits: Number(row?.['first_visits']),
    }
  }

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

  /** The sessions a filter set selects, by the domain's rule. */
  const expectedSessions = (filters: readonly AnalyticsFilter[]) => {
    const types = visitorTypes(written)
    return current(written)
      .filter(visitInWindow)
      .filter((row) =>
        sessionMatchesFilters(
          {
            attributes: { country: row.country ?? '', referrer_domain: row.referrer ?? '' },
            events: [],
            visitorType: types.get(visitorOf(row)),
          },
          filters,
        ),
      ).length
  }

  const keeps =
    (filters: readonly AnalyticsFilter[]) =>
    (row: Seed): boolean =>
      sessionMatchesFilters(
        {
          attributes: { country: row.country ?? '', referrer_domain: row.referrer ?? '' },
          events: [],
        },
        filters,
      )

  const fillOptions = (fence: FirstSeenFence = openFence) => ({
    url,
    username: USERNAME,
    password: PASSWORD,
    database,
    logger: createCapturedLogger().logger,
    fence,
    holdWaitMs: 0,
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
    maintenance = createClickhouseMaintenance({
      url,
      database,
      username: USERNAME,
      password: PASSWORD,
    })

    // No background merge of the record until the rebuild below asks for
    // one: every read before it meets each row exactly as it was written, a
    // live row and the tombstone that took it back side by side. Right before
    // any merge has run is the property (ADR-0005), so it is the state held.
    await client.command({ query: 'SYSTEM STOP MERGES visitor_first_seen' })

    // Two inserts, first versions and then what replaced them. In one insert
    // a row and its tombstone are the same block, the engine keeps only the
    // higher version of a key within a block, and no read would ever meet
    // the pair unmerged -- which is the state every read here has to be
    // right in.
    await write(SEED.filter((row) => (row.version ?? 1) === 1))
    await write(SEED.filter((row) => (row.version ?? 1) > 1))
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

  describe('the first-seen record', () => {
    it('holds the earliest current start of every stable identity, and no daily id', async () => {
      const held = await stored()
      expect(held).toEqual(firstSeenOf(SEED))
      // Spelled out once, so the reference above is not the only witness.
      expect(held.get(cookie('c1'))).toBe(ms('2026-07-01 10:00:00.000'))
      expect(held.get('user-1')).toBe(ms('2026-07-02 09:00:00.000'))
      // A session that is both wrote both.
      expect(held.get(cookie('m1'))).toBe(ms('2026-07-03 08:00:00.000'))
      expect(held.get('user-m1')).toBe(ms('2026-07-12 08:00:00.000'))
      expect([...held.keys()].filter((identity) => identity.startsWith('daily-'))).toEqual([])
      // A session written and then retracted vouches for nobody: the same
      // answer a rebuild gives, which finds only the tombstone.
      expect(held.has(cookie('ghost'))).toBe(false)
      // And a retracted session does not date the identity it was retracted from.
      expect(held.get(cookie('r1'))).toBe(ms('2026-07-09 16:00:00.000'))
    })

    it('is scoped to the site: the same cookie id elsewhere is another visitor', async () => {
      expect(await stored(otherSite)).toEqual(new Map([[cookie('c2'), ms(STRANGER.start)]]))
      expect((await stored()).get(cookie('c2'))).toBe(ms('2026-07-10 10:00:00.000'))
    })

    it('takes a tombstone as a retraction, never as a sighting', async () => {
      const before = await stored()
      await write([
        // A recompute that changed nothing a first seen is made of.
        {
          id: 'c1-before',
          start: '2026-07-01 10:00:00.000',
          anonymousId: cookie('c1'),
          version: 2,
        },
        // A tombstone carrying an EARLIER start than anything stored.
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

    it('takes a sighting back when a session changes owner, and moves the first seen LATER', async () => {
      // What the finalizer writes when a late, earlier sign-in takes an
      // anonymous prefix from the account that held it: the session keeps its
      // id and changes its user, and the first account is left with a session
      // that starts later. A minimum could not follow that.
      await write([
        {
          id: 'own',
          start: '2026-07-06 09:00:00.000',
          anonymousId: daily('own'),
          userId: 'user-o1',
        },
      ])
      expect((await stored()).get('user-o1')).toBe(ms('2026-07-06 09:00:00.000'))

      // One insert: the tombstone of the old owner, the new owner one version
      // up, and the session the old owner is left with.
      await write([
        {
          id: 'own',
          start: '2026-07-06 09:00:00.000',
          anonymousId: daily('own'),
          userId: 'user-o1',
          version: 2,
          retracted: 1,
        },
        {
          id: 'own',
          start: '2026-07-06 09:00:00.000',
          anonymousId: daily('own'),
          userId: 'user-o2',
          version: 3,
        },
        {
          id: 'own-left',
          start: '2026-07-06 09:15:00.000',
          anonymousId: daily('own'),
          userId: 'user-o1',
        },
      ])
      const held = await stored()
      expect(held.get('user-o2')).toBe(ms('2026-07-06 09:00:00.000'))
      expect(held.get('user-o1')).toBe(ms('2026-07-06 09:15:00.000'))
      expect(held).toEqual(firstSeenOf(written))
    })
  })

  describe('the range split', () => {
    it('agrees with the rule: new, returning and unknown, by visitor and by session', async () => {
      const want = expectedSplit(written)
      expect(await split()).toEqual(want)
      // And the rule says what the seed was built to say. Five returning
      // visitors made six sessions: one of them came on two browsers.
      expect(want).toEqual({
        new: { visitors: 4, sessions: 6 },
        returning: { visitors: 5, sessions: 6 },
        unknown: { visitors: 2, sessions: 2 },
        firstVisits: 4,
      })
    })

    it('counts a cookie visitor who signs up in the range as returning', async () => {
      const got = await split([{ dimension: 'country', operator: 'is', values: ['GB'] }])
      // Both GB visitors are the identity map: one signed up on a known
      // cookie, one signed in on a new browser.
      expect(got.returning.visitors).toBe(2)
      expect(got.new.visitors).toBe(0)
    })

    it('turns a new visitor into a returning one when older history arrives late', async () => {
      expect((await split()).new.visitors).toBe(4)
      await write([
        {
          id: 'c2-late',
          start: '2026-06-20 10:00:00.000',
          anonymousId: cookie('c2'),
          country: 'DE',
        },
      ])
      const want = expectedSplit(written)
      expect(want.new).toEqual({ visitors: 3, sessions: 4 })
      expect(want.returning).toEqual({ visitors: 6, sessions: 8 })
      expect(await split()).toEqual(want)
    })

    it('counts a first visit only when the selection kept it', async () => {
      // `v_n1` is new: first visit in NL, second in BE. Under "country is BE"
      // they are still a new visitor with one selected session, and that
      // session is not their first visit.
      const be: AnalyticsFilter[] = [{ dimension: 'country', operator: 'is', values: ['BE'] }]
      expect(await split(be)).toEqual({
        new: { visitors: 1, sessions: 1 },
        returning: { visitors: 1, sessions: 1 },
        unknown: { visitors: 0, sessions: 0 },
        firstVisits: 0,
      })
      expect(await split(be)).toEqual(expectedSplit(written, keeps(be)))

      const nl: AnalyticsFilter[] = [{ dimension: 'country', operator: 'is', values: ['NL'] }]
      const got = await split(nl)
      expect(got.new).toEqual({ visitors: 1, sessions: 1 })
      expect(got.firstVisits).toBe(1)
      expect(got).toEqual(expectedSplit(written, keeps(nl)))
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
      expect(counts).toEqual([4, 8, 2, 12, 6, 8, 3, 0])
    })

    it('leaves a filter set without it exactly as it was', async () => {
      const filters: AnalyticsFilter[] = [{ dimension: 'country', operator: 'is', values: ['DE'] }]
      expect(await sessionsUnder(filters)).toBe(expectedSessions(filters))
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

  /** Other filters a card can be read under, alone and combined. */
  const OTHER_FILTERS: readonly (readonly AnalyticsFilter[])[] = [
    [],
    [{ dimension: 'country', operator: 'is', values: ['NL', 'BE'] }],
    [{ dimension: 'country', operator: 'is_not', values: ['GB'] }],
    [{ dimension: 'referrer_domain', operator: 'is', values: ['news.example'] }],
    [
      { dimension: 'referrer_domain', operator: 'is', values: ['search.example'] },
      { dimension: 'country', operator: 'is', values: ['BE'] },
    ],
    [
      { dimension: 'country', operator: 'is_not', values: ['US'] },
      { dimension: 'referrer_domain', operator: 'is_not', values: ['news.example'] },
    ],
  ]

  describe('one classification: a card row and the list behind it', () => {
    const TYPES: readonly VisitorType[] = ['new', 'returning', 'unknown']
    const zero = { visitors: 0, sessions: 0 }

    it('opens, behind each row, the visitors and sessions the row counted', async () => {
      for (const other of OTHER_FILTERS) {
        const card = await split(other)
        expect(card, JSON.stringify(other)).toEqual(expectedSplit(written, keeps(other)))
        for (const type of TYPES) {
          const clicked: AnalyticsFilter[] = [
            ...other,
            { dimension: 'visitor_type', operator: 'is', values: [type] },
          ]
          const label = JSON.stringify(clicked)
          // The same statement under the click: that row, and nothing else.
          const behind = await split(clicked)
          for (const each of TYPES) {
            expect(behind[each], label).toEqual(each === type ? card[type] : zero)
          }
          // And another statement entirely counts the same sessions.
          expect(await sessionsUnder(clicked), label).toBe(card[type].sessions)
        }
      }
    })

    it('excludes a row by the same classification', async () => {
      for (const other of OTHER_FILTERS) {
        const card = await split(other)
        const excluded: AnalyticsFilter[] = [
          ...other,
          { dimension: 'visitor_type', operator: 'is_not', values: ['returning'] },
        ]
        expect(await sessionsUnder(excluded), JSON.stringify(excluded)).toBe(
          card.new.sessions + card.unknown.sessions,
        )
        const behind = await split(excluded)
        expect(behind.returning).toEqual(zero)
        expect(behind.new).toEqual(card.new)
        expect(behind.unknown).toEqual(card.unknown)
      }
    })

    it('keeps both sessions of a visitor who came on two browsers', async () => {
      // The disagreement this suite was written against: the card said the
      // account was one returning visitor with two sessions, and the click
      // showed one session, because the session on the new browser knows
      // nobody by itself.
      const card = await split()
      expect(card.returning).toEqual({ visitors: 6, sessions: 8 })
      expect(
        await sessionsUnder([{ dimension: 'visitor_type', operator: 'is', values: ['returning'] }]),
      ).toBe(8)
      // Under a filter that keeps only the new browser's session, the visitor
      // is still returning: the type does not depend on what else is filtered.
      const be = await split([{ dimension: 'country', operator: 'is', values: ['BE'] }])
      expect(be.returning).toEqual({ visitors: 1, sessions: 1 })
    })

    it('ignores an event-only session on a known browser when typing a new visit', async () => {
      const account = { userId: 'u_alice', country: 'AU' }
      const old = {
        id: 'old',
        start: '2026-07-09 08:00:00.000',
        anonymousId: cookie('old'),
        ...account,
      }
      await write([
        { id: 'prior', start: '2026-07-01 08:00:00.000', anonymousId: cookie('old') },
        old,
        { id: 'new', start: '2026-07-10 08:00:00.000', anonymousId: cookie('new'), ...account },
      ])
      // Only the latest version counts. Filtering before version selection
      // would bring the old browser's superseded pageview back.
      await write([{ ...old, version: 2, pageviews: 0 }])

      const au: AnalyticsFilter = { dimension: 'country', operator: 'is', values: ['AU'] }
      const card = await split([au])
      expect(card.new).toEqual({ visitors: 1, sessions: 1 })
      expect(card.returning).toEqual(zero)
      expect(card.firstVisits).toBe(1)
      for (const type of ['new', 'returning'] as const) {
        const clicked: AnalyticsFilter[] = [
          au,
          { dimension: 'visitor_type', operator: 'is', values: [type] },
        ]
        expect.soft(await sessionsUnder(clicked), type).toBe(card[type].sessions)
        expect.soft((await split(clicked))[type], type).toEqual(card[type])
      }
    })
  })

  /** Every answer this suite reads, to compare before and after a rebuild. */
  const everyRead = async () => {
    const reads: Record<string, unknown> = { first_seen: [...(await stored())].sort() }
    for (const other of OTHER_FILTERS) {
      reads[`split ${JSON.stringify(other)}`] = await split(other)
      for (const type of ['new', 'returning', 'unknown'] as const) {
        const filters: AnalyticsFilter[] = [
          ...other,
          { dimension: 'visitor_type', operator: 'is', values: [type] },
        ]
        reads[`sessions ${JSON.stringify(filters)}`] = await sessionsUnder(filters)
      }
    }
    return reads
  }

  /** How many rows the record should hold: one per identity of a live session. */
  const pairs = (seed: readonly Seed[]): number =>
    current(seed).reduce(
      (sum, row) =>
        sum +
        stableVisitorIdentities({ anonymousId: row.anonymousId, userId: row.userId ?? '' }).length,
      0,
    )

  describe('the backfill', () => {
    it('rebuilds the record from the stored facts alone, and every read answers as before', async () => {
      const live = await everyRead()
      // Unmerged until here: the pair the reads had to see through is still
      // two rows.
      expect(
        Number(
          (
            await rows<{ c: string }>(
              `SELECT count() AS c FROM visitor_first_seen
                WHERE site_id = '${site}' AND session_id = 'sess-r1-gone'`,
            )
          )[0]?.c,
        ),
      ).toBe(2)
      await client.command({ query: 'SYSTEM START MERGES visitor_first_seen' })

      // The state of an install that had sessions before 0035 existed: facts,
      // and no first seen. Merged first, because that is also the state of an
      // install with history — `ReplacingMergeTree(version)` has long since
      // dropped the superseded versions, so the fill sees the current version
      // of each session and nothing a tombstone replaced.
      await client.command({ query: 'OPTIMIZE TABLE session_facts_versions FINAL' })
      await client.command({ query: 'TRUNCATE TABLE visitor_first_seen' })
      expect((await stored()).size).toBe(0)

      const want = pairs(written) + 1

      const dry = await backfillFirstSeen({ ...fillOptions(), dryRun: true })
      expect(dry).toMatchObject({ dryRun: true, rows: want, retracted: 0, ledgerRecorded: false })
      expect((await stored()).size).toBe(0)

      const filled = await backfillFirstSeen(fillOptions())
      expect(filled).toMatchObject({
        dryRun: false,
        skipped: false,
        sites: 2,
        sitesFilled: 2,
        sitesSkipped: [],
        rows: want,
        retracted: 0,
        unreconciled: 0,
        complete: true,
        ledgerRecorded: true,
      })
      expect(await stored()).toEqual(firstSeenOf(written))
      expect(await stored(otherSite)).toEqual(new Map([[cookie('c2'), ms(STRANGER.start)]]))

      // Live and rebuilt agree, on the record and on every read made from it.
      expect(await everyRead()).toEqual(live)
    })

    it('records a complete fill with the model it filled, and writes nothing on a second run', async () => {
      const entry = (await readBackfillLedger(client)).find(
        (row) => row.name === 'visitor_first_seen',
      )
      expect(entry?.detail).toMatchObject({ model: FIRST_SEEN_MODEL, complete: true })
      expect(await firstSeenFillRecorded(client)).toBe(true)

      expect(await backfillFirstSeen(fillOptions())).toMatchObject({
        rows: 0,
        retracted: 0,
        sitesFilled: 0,
        complete: true,
        ledgerRecorded: false,
      })
    })

    it('with --if-needed, reads nothing once a fill of this model completed', async () => {
      const asked: string[] = []
      const watching: FirstSeenFence = {
        ...openFence,
        writable: async (siteIds) => {
          asked.push(...siteIds)
          return await Promise.resolve(siteIds)
        },
      }
      // Even with rows missing: the ledger is the answer, by design.
      await client.command({
        query: `ALTER TABLE visitor_first_seen DELETE
                 WHERE site_id = '${site}' AND identity_hash = sipHash128('${cookie('c1')}')`,
        clickhouse_settings: { mutations_sync: '2' },
      })
      const skipped = await backfillFirstSeen({ ...fillOptions(watching), ifNeeded: true })
      expect(skipped).toMatchObject({ skipped: true, sites: 0, rows: 0, ledgerRecorded: false })
      expect(asked).toEqual([])
      expect((await stored()).has(cookie('c1'))).toBe(false)
    })

    it('fills only what is missing, and retracts a row the facts no longer vouch for', async () => {
      // `v_c1` is missing (deleted above). And a stale row: an identity a
      // session's current version does not carry, at a version below it.
      await client.insert({
        table: 'visitor_first_seen',
        values: [
          {
            site_id: site,
            identity_hash: 'stale-identity00',
            session_id: 'sess-c1-in',
            version: 0,
            session_start: '2026-07-09 10:00:00.000',
            retracted: 0,
          },
        ],
        format: 'JSONEachRow',
      })
      expect((await stored()).size).toBe(firstSeenOf(written).size)

      const dry = await backfillFirstSeen({ ...fillOptions(), dryRun: true, sites: [site] })
      // Two live sessions carry `v_c1`.
      expect(dry).toMatchObject({ rows: 2, retracted: 1 })

      const filled = await backfillFirstSeen({ ...fillOptions(), sites: [site] })
      expect(filled).toMatchObject({
        sites: 1,
        sitesFilled: 1,
        rows: 2,
        retracted: 1,
        unreconciled: 0,
        // A run over named sites never stands in for a complete one.
        ledgerRecorded: false,
      })
      expect(await stored()).toEqual(firstSeenOf(written))
    })

    it('repairs what a writer left behind by changing an owner without a tombstone', async () => {
      // The contract of 0035 is the writer's: a version that drops an identity
      // is preceded by a tombstone. A worker older than the migration does not
      // know that, and the view cannot make up for it.
      await write([
        {
          id: 'forgot',
          start: '2026-07-06 12:00:00.000',
          anonymousId: daily('forgot'),
          userId: 'user-f1',
        },
        {
          id: 'forgot',
          start: '2026-07-06 12:00:00.000',
          anonymousId: daily('forgot'),
          userId: 'user-f2',
          version: 2,
        },
      ])
      // Stale: the account the session no longer belongs to is still on record.
      expect((await stored()).get('user-f1')).toBe(ms('2026-07-06 12:00:00.000'))
      expect(firstSeenOf(written).has('user-f1')).toBe(false)

      const filled = await backfillFirstSeen({ ...fillOptions(), sites: [site] })
      expect(filled).toMatchObject({ rows: 0, retracted: 1, unreconciled: 0 })
      expect(await stored()).toEqual(firstSeenOf(written))
      // And a second look finds nothing left to do.
      expect(
        await backfillFirstSeen({ ...fillOptions(), dryRun: true, sites: [site] }),
      ).toMatchObject({ rows: 0, retracted: 0 })
    })

    /**
     * The table is ordered by identity, so comparing one month reads every row
     * the site has, and on an upgrade that was every month re-reading what the
     * months before it had just written. A month the table holds nothing for
     * is copied from the facts instead. What has to hold: the copy writes the
     * rows the comparison would have written, to the row.
     */
    describe('a month the table holds nothing for', () => {
      const everyRow = async () =>
        await rows<Record<string, string>>(
          `SELECT hex(identity_hash) AS identity, session_id, toString(version) AS version,
                  toString(session_start) AS session_start, retracted
             FROM visitor_first_seen
            WHERE site_id = '${site}'
            ORDER BY identity, session_id, version, retracted`,
        )
      const empty = async () => {
        await client.command({
          query: `ALTER TABLE visitor_first_seen DELETE WHERE site_id = '${site}'`,
          clickhouse_settings: { mutations_sync: '2' },
        })
        expect(await everyRow()).toEqual([])
      }
      const months = async () =>
        await rows<{ from: string; to: string }>(
          `SELECT DISTINCT
                  formatDateTime(toStartOfMonth(session_start), '%F 00:00:00.000') AS from,
                  formatDateTime(addMonths(toStartOfMonth(session_start), 1), '%F 00:00:00.000') AS to
             FROM session_facts_versions WHERE site_id = '${site}' ORDER BY from`,
        )
      /** The statements this run sent that wrote the table, newest last. */
      const writes = async (since: string) => {
        await client.command({ query: 'SYSTEM FLUSH LOGS' })
        return (
          await rows<{ query: string }>(
            `SELECT query FROM system.query_log
              WHERE type = 'QueryFinish' AND current_database = '${database}'
                AND query_kind = 'Insert' AND query LIKE 'INSERT INTO visitor_first_seen%'
                AND event_time_microseconds >= toDateTime64('${since}', 6, 'UTC')
              ORDER BY event_time_microseconds`,
          )
        ).map((row) => row.query)
      }
      const serverNow = async () =>
        (await rows<{ t: string }>(`SELECT toString(now64(6, 'UTC')) AS t`))[0]!.t

      it('is copied from the facts, and holds the rows a comparison would have written', async () => {
        // The comparison, month by month, into an empty table: what the fill
        // did before, and still does for a month that holds rows.
        await empty()
        const windows = await months()
        expect(windows.length).toBeGreaterThan(1)
        for (const window of windows) {
          await client.command({ query: firstSeenFillStatement(site, window) })
        }
        const compared = await everyRow()
        expect(compared.length).toBeGreaterThan(0)

        await empty()
        const since = await serverNow()
        const dry = await backfillFirstSeen({ ...fillOptions(), dryRun: true, sites: [site] })
        expect(dry).toMatchObject({ rows: compared.length, retracted: 0 })
        const filled = await backfillFirstSeen({ ...fillOptions(), sites: [site] })
        expect(filled).toMatchObject({ rows: compared.length, retracted: 0, unreconciled: 0 })

        expect(await everyRow()).toEqual(compared)
        expect(await stored()).toEqual(firstSeenOf(written))

        // And it was the copy that ran: no statement read the table it wrote.
        const sent = await writes(since)
        expect(sent).toHaveLength(windows.length)
        for (const statement of sent) expect(statement).not.toContain('visitor_first_seen AS fsx')
      })

      it('is copied while a month that holds rows is still compared, and repaired', async () => {
        const windows = await months()
        const last = windows.at(-1)!
        const before = await everyRow()
        // Every month but the last is emptied; the last keeps its rows, loses
        // one, and gains a stale one.
        await client.command({
          query: `ALTER TABLE visitor_first_seen DELETE
                   WHERE site_id = '${site}'
                     AND session_start < toDateTime64('${last.from}', 3, 'UTC')`,
          clickhouse_settings: { mutations_sync: '2' },
        })
        const kept = await everyRow()
        expect(kept.length).toBeGreaterThan(1)
        expect(kept.length).toBeLessThan(before.length)
        const lost = kept[0]!
        await client.command({
          query: `ALTER TABLE visitor_first_seen DELETE
                   WHERE site_id = '${site}' AND session_id = '${lost['session_id']}'
                     AND hex(identity_hash) = '${lost['identity']}'`,
          clickhouse_settings: { mutations_sync: '2' },
        })
        await client.insert({
          table: 'visitor_first_seen',
          values: [
            {
              site_id: site,
              identity_hash: 'stale-identity01',
              session_id: kept[1]!['session_id'],
              version: 0,
              session_start: kept[1]!['session_start'],
              retracted: 0,
            },
          ],
          format: 'JSONEachRow',
        })

        const since = await serverNow()
        const filled = await backfillFirstSeen({ ...fillOptions(), sites: [site] })
        expect(filled).toMatchObject({ retracted: 1, unreconciled: 0 })
        expect(filled.rows).toBe(before.length - kept.length + 1)
        expect(await stored()).toEqual(firstSeenOf(written))

        const sent = await writes(since)
        const copies = sent.filter((statement) => !statement.includes('visitor_first_seen AS fsx'))
        // One copy per emptied month; the held month went through the
        // comparison, once to fill and once to retract.
        expect(copies).toHaveLength(windows.length - 1)
        expect(sent.length - copies.length).toBe(2)
      })
    })
  })

  describe('the fence', () => {
    const emptied = async () => {
      await client.command({ query: 'TRUNCATE TABLE visitor_first_seen' })
    }

    it('never opens a site the fence does not call writable', async () => {
      await emptied()
      // `site` is being deleted, as far as the fence knows.
      const fence: FirstSeenFence = {
        ...openFence,
        writable: async (siteIds) =>
          await Promise.resolve(siteIds.filter((siteId) => siteId !== site)),
      }
      const filled = await backfillFirstSeen(fillOptions(fence))
      expect(filled).toMatchObject({
        sites: 2,
        sitesFilled: 1,
        sitesSkipped: [{ siteId: site, reason: 'not_writable' }],
        rows: 1,
        // A deleting site is not something to come back for.
        complete: true,
      })
      expect(await maintenance.countSiteRows('visitor_first_seen', site)).toBe(0)
      expect((await stored(otherSite)).size).toBe(1)
    })

    it('writes nothing for a site whose deletion began between the listing and the claim', async () => {
      await emptied()
      const calls: string[] = []
      let asked = 0
      const fence: FirstSeenFence = {
        writable: async (siteIds) => {
          // Writable when the sites were listed. Deleting by the time the
          // lease is held and the question is asked again.
          asked += 1
          calls.push(`writable:${siteIds.length}`)
          return await Promise.resolve(asked === 1 ? siteIds : [])
        },
        hold: async (siteId) => {
          calls.push(`hold:${siteId === site ? 'site' : 'other'}`)
          return await Promise.resolve(true)
        },
        release: async (siteId) => {
          calls.push(`release:${siteId === site ? 'site' : 'other'}`)
          await Promise.resolve()
        },
      }
      const filled = await backfillFirstSeen({ ...fillOptions(fence), sites: [site] })
      expect(filled).toMatchObject({
        rows: 0,
        sitesSkipped: [{ siteId: site, reason: 'not_writable' }],
      })
      expect(await maintenance.countSiteRows('visitor_first_seen', site)).toBe(0)
      // The lease first, the question after, and the lease given back.
      expect(calls).toEqual(['writable:1', 'hold:site', 'writable:1', 'release:site'])
    })

    it('skips a site whose lease is held, and does not call the run complete', async () => {
      await emptied()
      const fence: FirstSeenFence = {
        ...openFence,
        // A finalizer run, or a deletion, has the site.
        hold: async (siteId) => await Promise.resolve(siteId !== site),
      }
      const before = (await readBackfillLedger(client)).find(
        (row) => row.name === 'visitor_first_seen',
      )
      const filled = await backfillFirstSeen(fillOptions(fence))
      expect(filled).toMatchObject({
        sitesFilled: 1,
        sitesSkipped: [{ siteId: site, reason: 'lease_held' }],
        complete: false,
        ledgerRecorded: false,
      })
      expect(await maintenance.countSiteRows('visitor_first_seen', site)).toBe(0)
      const after = (await readBackfillLedger(client)).find(
        (row) => row.name === 'visitor_first_seen',
      )
      expect(after?.completedAt).toBe(before?.completedAt)
    })

    it('takes the lease again before every statement, and caps the statement under it', async () => {
      await emptied()
      const holds: number[] = []
      const fence: FirstSeenFence = {
        ...openFence,
        hold: async (_siteId, ttlMs) => {
          holds.push(ttlMs)
          return await Promise.resolve(true)
        },
      }
      const filled = await backfillFirstSeen({
        ...fillOptions(fence),
        sites: [site],
        statementSeconds: 41,
      })
      expect(filled.rows).toBe(pairs(written))
      // Once to open the site, then once per month it copies. The table is
      // empty, so that is every month the site has a fact in: June (the late
      // `v_c2` session), July, and a month whose only fact is a tombstone,
      // which is copied to nothing rather than counted first.
      expect(holds).toEqual([82_000, 82_000, 82_000, 82_000])
      // The lease is twice the statement cap, so a statement stopped by the
      // server at its cap ended while its lease was still held.
      await client.command({ query: 'SYSTEM FLUSH LOGS' })
      const [capped] = await rows<{ statements: string }>(
        `SELECT count() AS statements
           FROM system.query_log
          WHERE current_database = '${database}' AND type = 'QueryFinish'
            AND query LIKE 'INSERT INTO visitor_first_seen%'
            AND Settings['max_execution_time'] = '41'`,
      )
      expect(Number(capped?.statements)).toBe(3)

      // Left whole for the deletion test below.
      await backfillFirstSeen(fillOptions())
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
