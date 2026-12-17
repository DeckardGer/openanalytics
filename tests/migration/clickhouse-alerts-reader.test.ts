import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createClient } from '@clickhouse/client'
import { createAlertsReader, migrateClickHouse, type AlertsReader } from '@openanalytics/clickhouse'
import { createCapturedLogger } from '@openanalytics/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * The alerts evaluator's ClickHouse reads (Postgres migration 0057) against a
 * real, migrated ClickHouse: that each one reads the rollups the materialized
 * views fill, counts a visitor once per window, takes only the current
 * generation of a revenue bucket, skips an attribution that found no journey,
 * and never reads another site.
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

const ch = (iso: string) => iso.replace('T', ' ').replace('Z', '')

describeIfClickHouse('alerts reader over the rollups', () => {
  const url = URL_ as string
  const database = `alerts_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let client: ReturnType<typeof createClient>
  let reader: AlertsReader
  const site = randomUUID()
  const other = randomUUID()

  const event = (input: {
    site?: string
    at: string
    received?: string
    visitor: string
    type?: string
    name?: string
    path?: string
    referrer?: string
  }) => ({
    schema_version: 1,
    site_id: input.site ?? site,
    event_id: randomUUID(),
    batch_id: 'b1',
    type: input.type ?? 'page_view',
    name: input.name ?? '',
    occurred_at: ch(input.at),
    received_at: ch(input.received ?? input.at),
    accepted_at: ch(input.received ?? input.at),
    billable: 1,
    anonymous_id: input.visitor,
    session_id: '',
    user_id: '',
    page_path: input.path ?? '/',
    referrer_domain: input.referrer ?? '',
    referrer_path: '',
    utm_source: '',
    utm_medium: '',
    utm_campaign: '',
    country: '',
    city: '',
    device_type: '',
    browser: '',
    os: '',
    properties: '{}',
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
    reader = createAlertsReader({ url, username: USERNAME, password: PASSWORD, database })
    await client.insert({
      table: 'events_raw',
      format: 'JSONEachRow',
      values: [
        // The hour 10:00-11:00 on 16 Dec: three visitors, one twice, two from HN.
        event({
          at: '2026-12-16T10:05:00Z',
          visitor: 'a',
          referrer: 'news.ycombinator.com',
          path: '/pricing',
        }),
        event({ at: '2026-12-16T10:20:00Z', visitor: 'a', path: '/docs' }),
        event({
          at: '2026-12-16T10:40:00Z',
          visitor: 'b',
          referrer: 'news.ycombinator.com',
          path: '/pricing',
        }),
        event({ at: '2026-12-16T10:50:00Z', visitor: 'c', referrer: 'google.com', path: '/' }),
        // The same hour a week before: one visitor.
        event({ at: '2026-12-09T10:10:00Z', visitor: 'd' }),
        // Goals: two signups received in the window, one before it.
        event({
          at: '2026-12-16T10:30:00Z',
          received: '2026-12-16T10:30:01Z',
          visitor: 'a',
          type: 'custom_event',
          name: 'signup',
        }),
        event({
          at: '2026-12-16T10:31:00Z',
          received: '2026-12-16T10:31:01Z',
          visitor: 'b',
          type: 'custom_event',
          name: 'signup',
        }),
        event({
          at: '2026-12-16T09:00:00Z',
          received: '2026-12-16T09:00:01Z',
          visitor: 'c',
          type: 'conversion',
          name: 'signup',
        }),
        event({
          at: '2026-12-16T10:32:00Z',
          visitor: 'a',
          type: 'custom_event',
          name: 'oa:outbound_link',
        }),
        event({
          site,
          at: '2026-12-16T10:31:10Z',
          visitor: 'a',
          type: 'custom_event',
          name: 'datafast_alias',
        }),
        // Another site, busier, in the same hour.
        event({ site: other, at: '2026-12-16T10:15:00Z', visitor: 'x', referrer: 'evil.example' }),
        event({ site: other, at: '2026-12-16T10:16:00Z', visitor: 'y', referrer: 'evil.example' }),
        event({
          site: other,
          at: '2026-12-16T10:17:00Z',
          visitor: 'z',
          referrer: 'evil.example',
          type: 'custom_event',
          name: 'signup',
        }),
      ],
    })
    // Two generations of one revenue bucket: only the newer counts.
    await client.insert({
      table: 'revenue_15m',
      format: 'JSONEachRow',
      values: [
        {
          site_id: site,
          bucket_start: '2026-12-15 12:00:00',
          generation: 1,
          net_minor: 1000,
          computed_at: '2026-12-15 12:30:00.000',
        },
        {
          site_id: site,
          bucket_start: '2026-12-15 12:00:00',
          generation: 2,
          net_minor: 4000,
          computed_at: '2026-12-15 13:30:00.000',
        },
        {
          site_id: site,
          bucket_start: '2026-12-08 12:00:00',
          generation: 1,
          net_minor: 2000,
          computed_at: '2026-12-08 12:30:00.000',
        },
      ],
    })
    await client.insert({
      table: 'revenue_attributions',
      format: 'JSONEachRow',
      values: [
        {
          site_id: site,
          provider: 'stripe',
          object_id: 'ch_1',
          version: 1,
          matched_via: 'none',
          occurred_at: '2026-12-16 10:00:00.000',
        },
        {
          site_id: site,
          provider: 'stripe',
          object_id: 'ch_1',
          version: 2,
          matched_via: 'conversion_event',
          lt_referrer_domain: 'news.ycombinator.com',
          occurred_at: '2026-12-16 10:00:00.000',
        },
        {
          site_id: site,
          provider: 'stripe',
          object_id: 'ch_2',
          version: 1,
          matched_via: 'none',
          occurred_at: '2026-12-16 10:00:00.000',
        },
      ],
    })
  }, 180_000)

  afterAll(async () => {
    await reader?.close()
    await client?.command({ query: `DROP DATABASE IF EXISTS ${database}` })
    await client?.close()
  })

  it('reports the last event per site, including a site with none', async () => {
    const empty = randomUUID()
    const rows = await reader.siteActivity([site, empty], new Date('2026-12-16T12:00:00Z'))
    expect(rows).toEqual([
      { siteId: site, lastEventAt: new Date('2026-12-16T10:51:00Z') },
      { siteId: empty, lastEventAt: null },
    ])
  })

  it('counts the events of past windows, one count per window, in order', async () => {
    const counts = await reader.eventsInWindows(site, [
      { from: new Date('2026-12-16T10:00:00Z'), to: new Date('2026-12-16T11:00:00Z') },
      { from: new Date('2026-12-09T10:00:00Z'), to: new Date('2026-12-09T11:00:00Z') },
      { from: new Date('2026-12-02T10:00:00Z'), to: new Date('2026-12-02T11:00:00Z') },
    ])
    // The heartbeat includes all ingest traffic, even a migration signal.
    expect(counts.reduce((sum, n) => sum + n, 0)).toBe(9)
    expect(counts[2]).toBe(0)
    expect(counts[0]).toBeGreaterThan(counts[1] ?? 0)
    expect(await reader.eventsInWindows(site, [])).toEqual([])
  })

  it('counts each hour’s distinct page-view visitors, for this site only', async () => {
    const counts = await reader.hourlyVisitors(site, [
      new Date('2026-12-16T10:00:00Z'),
      new Date('2026-12-09T10:00:00Z'),
      new Date('2026-12-02T10:00:00Z'),
    ])
    expect(counts).toEqual([3, 1, 0])
  })

  it('names the hour’s top referrer', async () => {
    expect(
      await reader.topReferrer(
        site,
        new Date('2026-12-16T10:00:00Z'),
        new Date('2026-12-16T11:00:00Z'),
      ),
    ).toBe('news.ycombinator.com')
  })

  it('summarizes a period against the one before, with the current revenue generation only', async () => {
    const figures = await reader.summary(site, {
      from: new Date('2026-12-14T00:00:00Z'),
      to: new Date('2026-12-21T00:00:00Z'),
      previousFrom: new Date('2026-12-07T00:00:00Z'),
    })
    expect(figures).toEqual({
      visitors: 3,
      previousVisitors: 1,
      topSources: [
        { name: 'news.ycombinator.com', visitors: 2 },
        { name: '(direct)', visitors: 1 },
        { name: 'google.com', visitors: 1 },
      ],
      topPages: [
        { name: '/pricing', visitors: 2 },
        { name: '/', visitors: 1 },
        { name: '/docs', visitors: 1 },
      ],
      netRevenueMinor: 4000,
      previousNetRevenueMinor: 2000,
    })
  })

  it('counts goal events by occurrence and by receipt', async () => {
    const day = await reader.eventCounts(
      site,
      ['signup', 'oa:outbound_link', 'never', 'datafast_alias'],
      new Date('2026-12-16T00:00:00Z'),
      new Date('2026-12-17T00:00:00Z'),
    )
    expect.soft(Object.fromEntries(day)).toEqual({ signup: 3, 'oa:outbound_link': 1 })
    // Half-open, on minute edges: what arrived in the window just closed, and
    // what arrived in the stretch before it.
    const received = await reader.eventsReceived(site, ['signup', 'never', 'datafast_alias'], {
      earlierFrom: new Date('2026-12-16T10:00:00Z'),
      from: new Date('2026-12-16T10:31:00Z'),
      upTo: new Date('2026-12-16T10:32:00Z'),
    })
    expect(Object.fromEntries(received.fresh)).toEqual({ signup: 1 })
    expect(Object.fromEntries(received.earlier)).toEqual({ signup: 1 })
    expect(received.fresh.has('never')).toBe(false)
    const none = await reader.eventsReceived(site, ['signup'], {
      earlierFrom: new Date('2026-12-16T10:32:00Z'),
      from: new Date('2026-12-16T10:33:00Z'),
      upTo: new Date('2026-12-16T10:34:00Z'),
    })
    expect(none.fresh.size + none.earlier.size).toBe(0)
  })

  it('names a charge’s last-touch source only when attribution found a journey', async () => {
    const sources = await reader.chargeSources(site, 'stripe', ['ch_1', 'ch_2', 'ch_3'])
    expect([...sources.keys()]).toEqual(['ch_1'])
    expect(sources.get('ch_1')).toMatchObject({ referrerDomain: 'news.ycombinator.com' })
  })
})
