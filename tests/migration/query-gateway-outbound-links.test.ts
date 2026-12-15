import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createClient } from '@clickhouse/client'
import { migrateClickHouse } from '@openanalytics/clickhouse'
import { createCapturedLogger } from '@openanalytics/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHttpClickHouseReader } from '../../apps/query-gateway/src/clickhouse-http.ts'
import { findOperation } from '../../apps/query-gateway/src/operations.ts'
import type { QueryParameterValue } from '../../apps/query-gateway/src/clickhouse.ts'

/**
 * The outbound-link operations against a real, migrated ClickHouse.
 *
 * What the unit suite cannot prove: that the unfiltered read is fed by the
 * custom-event property views (migration 0030) without a table of its own —
 * hosts from the `host` key, the URLs under a host from the `url` key — that
 * `uniqMerge` counts a visitor who clicked two links to one host once on the
 * host row, that the filtered twin selects by the session facts and reads the
 * JSON properties of the raw events, and that one site never reads another's
 * clicks.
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

const RANGE = { from: '2026-07-01T00:00:00.000Z', to: '2026-07-08T00:00:00.000Z' }

describeIfClickHouse('outbound links over the property rollup and events_raw', () => {
  const url = URL_ as string
  const database = `outbound_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let client: ReturnType<typeof createClient>

  const reader = createHttpClickHouseReader({
    url,
    database,
    username: USERNAME,
    password: PASSWORD,
  })

  const run = async (operationId: string, input: Record<string, unknown>) => {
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
    return [...result.rows].map((row) => [
      row['destination'],
      Number(row['clicks']),
      Number(row['visitors']),
    ])
  }

  const siteA = randomUUID()
  const siteB = randomUUID()

  let seq = 0
  const click = (
    site: string,
    destination: { host: string; url: string },
    anonymous_id: string,
    session_id = '',
    name = 'oa:outbound_link',
  ) => ({
    schema_version: 1,
    site_id: site,
    event_id: randomUUID(),
    batch_id: 'b1',
    type: 'custom_event',
    name,
    occurred_at: `2026-07-02 10:00:${String(seq++ % 60).padStart(2, '0')}.000`,
    billable: 1,
    anonymous_id,
    session_id,
    user_id: '',
    page_path: '/pricing',
    referrer_domain: '',
    referrer_path: '',
    utm_source: '',
    utm_medium: '',
    utm_campaign: '',
    country: '',
    city: '',
    device_type: '',
    browser: '',
    os: '',
    properties: JSON.stringify(destination),
  })

  const gh = (path: string) => ({ host: 'github.com', url: `github.com${path}` })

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
    await client.insert({
      table: 'events_raw',
      values: [
        // v1 clicks two pages on one host: two clicks, one visitor on the host.
        click(siteA, gh('/openlabs'), 'v1', 'hint-de'),
        click(siteA, gh('/openlabs/openanalytics'), 'v1', 'hint-de'),
        click(siteA, gh('/openlabs'), 'v2', 'hint-us'),
        click(siteA, gh(''), 'v3', 'hint-us'),
        // A host whose name starts with the other's: not under it.
        click(siteA, { host: 'github.community', url: 'github.community/t/1' }, 'v4'),
        click(siteA, { host: 'docs.stripe.com', url: 'docs.stripe.com/payments' }, 'v5'),
        // A site's own event with the same properties is not an outbound click.
        click(siteA, gh('/elsewhere'), 'v6', '', 'github_click'),
        // Another site's click.
        click(siteB, gh('/other-site'), 'w1'),
        // The US session also scrolled halfway down a page: the tracker's own
        // scroll-depth event, which an `event` filter selects by name.
        { ...click(siteA, gh(''), 'v2', 'hint-us', 'oa:scroll_50'), properties: '{}' },
      ],
      format: 'JSONEachRow',
      clickhouse_settings: { insert_deduplication_token: 'outbound-1' },
    })
    // One finalized session in Germany carrying hint-de, and one in the US.
    await client.insert({
      table: 'session_facts_versions',
      values: [
        ['hint-de', 'DE'],
        ['hint-us', 'US'],
      ].map(([hint, country]) => ({
        site_id: siteA,
        session_id: `s-${hint}`,
        version: 1,
        anonymous_id: 'x',
        session_hint: hint,
        session_hints: [hint],
        session_start: '2026-07-02 09:59:00.000',
        session_end: '2026-07-02 10:05:00.000',
        country,
        retracted: 0,
      })),
      format: 'JSONEachRow',
    })
    // Every ClickHouse migration runs first, which takes longer than the
    // default hook timeout on a cold server.
  }, 120_000)

  afterAll(async () => {
    await client?.command({ query: `DROP DATABASE IF EXISTS ${database}` })
    await client?.close()
  })

  for (const grain of ['hour', 'day'] as const) {
    it(`lists destination hosts from the ${grain} property rollup`, async () => {
      expect(await run(`analytics.outbound_links_${grain}`, { site_id: siteA, ...RANGE })).toEqual([
        ['github.com', 4, 3],
        ['docs.stripe.com', 1, 1],
        ['github.community', 1, 1],
      ])
    })

    it(`lists the URLs under one host from the ${grain} rollup, and nothing beside it`, async () => {
      expect(
        await run(`analytics.outbound_links_${grain}`, {
          site_id: siteA,
          ...RANGE,
          host: 'github.com',
        }),
      ).toEqual([
        ['github.com/openlabs', 2, 2],
        ['github.com', 1, 1],
        ['github.com/openlabs/openanalytics', 1, 1],
      ])
    })
  }

  it('honours the limit', async () => {
    const rows = await run('analytics.outbound_links_day', { site_id: siteA, ...RANGE, limit: 1 })
    expect(rows).toEqual([['github.com', 4, 3]])
  })

  it('answers a filter from the matching sessions’ raw events', async () => {
    const filters = [{ dimension: 'country', operator: 'is', values: ['DE'] }]
    expect(
      await run('analytics.filtered_outbound_links', { site_id: siteA, ...RANGE, filters }),
    ).toEqual([['github.com', 2, 1]])
    expect(
      await run('analytics.filtered_outbound_links', {
        site_id: siteA,
        ...RANGE,
        filters,
        host: 'github.com',
      }),
    ).toEqual([
      ['github.com/openlabs', 1, 1],
      ['github.com/openlabs/openanalytics', 1, 1],
    ])
  })

  it('selects sessions by the tracker’s own events, as every filtered card does', async () => {
    // `event is oa:scroll_50`: the sessions that scrolled halfway — the US one.
    expect(
      await run('analytics.filtered_outbound_links', {
        site_id: siteA,
        ...RANGE,
        filters: [{ dimension: 'event', operator: 'is', values: ['oa:scroll_50'] }],
      }),
    ).toEqual([['github.com', 2, 2]])
    // `is_not`: the sessions that never did — the German one.
    expect(
      await run('analytics.filtered_outbound_links', {
        site_id: siteA,
        ...RANGE,
        filters: [{ dimension: 'event', operator: 'is_not', values: ['oa:scroll_50'] }],
      }),
    ).toEqual([['github.com', 2, 1]])
    // An outbound click with a property condition: the sessions that went to
    // one particular URL, and every other link those sessions followed.
    expect(
      await run('analytics.filtered_outbound_links', {
        site_id: siteA,
        ...RANGE,
        host: 'github.com',
        filters: [
          {
            dimension: 'event',
            operator: 'is',
            values: ['oa:outbound_link'],
            where: { key: 'url', value: 'github.com/openlabs/openanalytics' },
          },
        ],
      }),
    ).toEqual([
      ['github.com/openlabs', 1, 1],
      ['github.com/openlabs/openanalytics', 1, 1],
    ])
  })

  it('takes a resolved channel as entry source tuples', async () => {
    // Neither session arrived from anywhere, so the direct tuple holds both.
    const direct = ['\u001f\u001f']
    expect(
      await run('analytics.filtered_outbound_links', {
        site_id: siteA,
        ...RANGE,
        filters: [{ dimension: 'source_tuple', operator: 'is', values: direct }],
      }),
    ).toEqual([['github.com', 4, 3]])
    expect(
      await run('analytics.filtered_outbound_links', {
        site_id: siteA,
        ...RANGE,
        filters: [{ dimension: 'source_tuple', operator: 'is_not', values: direct }],
      }),
    ).toEqual([])
  })
})
