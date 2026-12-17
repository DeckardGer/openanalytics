import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createClient } from '@clickhouse/client'
import { migrateClickHouse } from '@openanalytics/clickhouse'
import { createCapturedLogger } from '@openanalytics/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHttpClickHouseReader } from '../../apps/query-gateway/src/clickhouse-http.ts'
import type { QueryParameterValue } from '../../apps/query-gateway/src/clickhouse.ts'
import { findOperation } from '../../apps/query-gateway/src/operations.ts'

/**
 * `analytics.revenue_transaction_identities` against a real ClickHouse.
 *
 * The read behind the buyer's email address on a transaction: for a page of
 * object ids, the two hashes the fact carries. The api joins an address on
 * them from Postgres, for a dashboard owner on a site that turned customer
 * emails on, and asks for them in no other case.
 *
 * 1. Each object answers with the hashes of its newest version.
 * 2. Only the objects named, and only this site's.
 * 3. Only inside the page's range, which is what lets ClickHouse skip every
 *    monthly partition the page is not in.
 * 4. The shared transactions read still returns neither hash.
 * 5. No address is in ClickHouse to return: the fact table has no such column.
 */

/** The range of the page every fixture row but one is on. */
const PAGE = { from: '2026-07-01T00:00:00.000Z', to: '2026-07-08T00:00:00.000Z' }

const URL_ = process.env['TEST_CLICKHOUSE_URL']
const USERNAME = process.env['TEST_CLICKHOUSE_USER'] ?? 'default'
const PASSWORD = process.env['TEST_CLICKHOUSE_PASSWORD'] ?? ''

const describeIfClickHouse = URL_ ? describe : describe.skip

const MIGRATIONS_DIR = fileURLToPath(
  new URL('../../packages/clickhouse/migrations/', import.meta.url),
)

function charge(over: Record<string, unknown>): Record<string, unknown> {
  return {
    provider: 'polar',
    object_kind: 'charge',
    version: 1,
    status: 'succeeded',
    livemode: 1,
    occurred_at: '2026-07-03 12:00:00.000',
    currency: 'usd',
    gross_minor: 1000,
    reporting_currency: 'usd',
    reporting_gross_minor: 1000,
    conversion_source: 'none',
    conversion_rate: 1,
    ingested_via: 'webhook',
    ingested_at: '2026-07-10 00:00:00.000',
    ...over,
  }
}

describeIfClickHouse('revenue transaction identities: who paid, as hashes', () => {
  const url = URL_ as string
  const database = `rti_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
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
  ): Promise<Record<string, unknown>[]> => {
    const operation = findOperation(operationId)
    if (!operation) throw new Error(`no ${operationId} operation`)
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

  const site = randomUUID()
  const otherSite = randomUUID()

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
    await client.insert({
      table: 'revenue_events',
      format: 'JSONEachRow',
      values: [
        charge({
          site_id: site,
          object_id: 'ord_user',
          customer_hash: 'CUST_1',
          external_user_hash: 'USER_1',
        }),
        // The provider knows this customer by its own id alone.
        charge({ site_id: site, object_id: 'ord_guest', customer_hash: 'CUST_2' }),
        // Two versions: the customer gained the site's id between them.
        charge({ site_id: site, object_id: 'ord_later', customer_hash: 'CUST_3' }),
        charge({
          site_id: site,
          object_id: 'ord_later',
          version: 2,
          customer_hash: 'CUST_3',
          external_user_hash: 'USER_3',
        }),
        charge({ site_id: site, object_id: 'ord_unasked', customer_hash: 'CUST_4' }),
        // Named, and in another month: not on the page that is being read.
        charge({
          site_id: site,
          object_id: 'ord_march',
          occurred_at: '2026-03-03 12:00:00.000',
          customer_hash: 'CUST_5',
        }),
        // The same object id on another site is another site's.
        charge({
          site_id: otherSite,
          object_id: 'ord_user',
          customer_hash: 'CUST_X',
          external_user_hash: 'USER_X',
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

  it('answers each named object with the hashes of its newest version', async () => {
    const rows = await run('analytics.revenue_transaction_identities', {
      site_id: site,
      object_ids: ['ord_user', 'ord_guest', 'ord_later', 'ord_missing'],
      ...PAGE,
    })
    expect(rows).toEqual([
      {
        provider: 'polar',
        object_id: 'ord_guest',
        external_user_hash: '',
        customer_hash: 'CUST_2',
      },
      {
        provider: 'polar',
        object_id: 'ord_later',
        external_user_hash: 'USER_3',
        customer_hash: 'CUST_3',
      },
      {
        provider: 'polar',
        object_id: 'ord_user',
        external_user_hash: 'USER_1',
        customer_hash: 'CUST_1',
      },
    ])
  })

  it('reads only this site’s objects', async () => {
    const rows = await run('analytics.revenue_transaction_identities', {
      site_id: otherSite,
      object_ids: ['ord_user', 'ord_guest'],
      ...PAGE,
    })
    expect(rows).toEqual([
      {
        provider: 'polar',
        object_id: 'ord_user',
        external_user_hash: 'USER_X',
        customer_hash: 'CUST_X',
      },
    ])
  })

  it('refuses a page with no object named, rather than reading everything', () => {
    const operation = findOperation('analytics.revenue_transaction_identities')
    expect(() => operation?.bindParams({ site_id: site, object_ids: [], ...PAGE })).toThrow()
  })

  it('reads only the page’s range, and so only the partitions the page is in', async () => {
    const named = { site_id: site, object_ids: ['ord_user', 'ord_march'] }
    const july = await run('analytics.revenue_transaction_identities', { ...named, ...PAGE })
    expect(july.map((row) => row['object_id'])).toEqual(['ord_user'])
    const march = await run('analytics.revenue_transaction_identities', {
      ...named,
      from: '2026-03-01T00:00:00.000Z',
      to: '2026-03-08T00:00:00.000Z',
    })
    expect(march.map((row) => row['object_id'])).toEqual(['ord_march'])

    // What that buys: the fact table is partitioned by month, and the bound
    // is on the partition key, so the plan names one part of the two.
    const operation = findOperation('analytics.revenue_transaction_identities')!
    const plan = await reader.query({
      sql: `EXPLAIN indexes = 1 ${operation.sql}`,
      parameters: operation.bindParams({ ...named, ...PAGE }) as Record<
        string,
        QueryParameterValue
      >,
      signal: new AbortController().signal,
      queryId: randomUUID(),
      settings: { max_execution_time: 20, max_result_rows: 200_000, result_overflow_mode: 'throw' },
    })
    const text = plan.rows.map((row) => String(row['explain'])).join('\n')
    expect(text).toMatch(/MinMax[\s\S]*?Parts: 1\/2/)
  })

  it('leaves the shared transactions read without either hash', async () => {
    const rows = await run('analytics.revenue_transactions', {
      site_id: site,
      from: '2026-07-01T00:00:00.000Z',
      to: '2026-07-08T00:00:00.000Z',
      cursor_occurred_at: '2026-07-08T00:00:00.000Z',
      cursor_object_id: '',
      limit: 20,
    })
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      expect(row).not.toHaveProperty('customer_hash')
      expect(row).not.toHaveProperty('external_user_hash')
      expect(JSON.stringify(row)).not.toMatch(/CUST_|USER_/)
    }
  })

  it('has no column in ClickHouse that could hold an address', async () => {
    const result = await client.query({
      query: `SELECT table, name FROM system.columns
               WHERE database = {database:String} AND positionCaseInsensitive(name, 'email') > 0`,
      query_params: { database },
      format: 'JSONEachRow',
    })
    expect(await result.json()).toEqual([])
  })
})
