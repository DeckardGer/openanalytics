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
 * `analytics.recent_visitors` against a real ClickHouse: how many users one
 * anonymous id identified as.
 *
 * The row folds the id's most recent `identify()` hash on as `user_id`, and
 * the api joins an email address on that hash for a caller who may see one.
 * On a shared browser that is the last person to sign in, labelling the whole
 * row. So the row also says how many distinct hashes the id carried in the
 * window (`user_hashes`), the same count `visitor_search` and
 * `visitor_identity` give, and the api shows an address only for exactly one.
 */

const URL_ = process.env['TEST_CLICKHOUSE_URL']
const USERNAME = process.env['TEST_CLICKHOUSE_USER'] ?? 'default'
const PASSWORD = process.env['TEST_CLICKHOUSE_PASSWORD'] ?? ''

const describeIfClickHouse = URL_ ? describe : describe.skip

const MIGRATIONS_DIR = fileURLToPath(
  new URL('../../packages/clickhouse/migrations/', import.meta.url),
)

describeIfClickHouse('recent visitors: how many users an anonymous id identified as', () => {
  const url = URL_ as string
  const database = `rvi_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let client: ReturnType<typeof createClient>
  const reader = createHttpClickHouseReader({
    url,
    database,
    username: USERNAME,
    password: PASSWORD,
  })
  const site = randomUUID()

  const event = (visitor: string, at: string, userId = '', type = 'page_view') => ({
    schema_version: 1,
    site_id: site,
    event_id: randomUUID(),
    batch_id: 'b1',
    type,
    name: '',
    occurred_at: at,
    received_at: at,
    accepted_at: at,
    billable: 1,
    anonymous_id: visitor,
    session_id: '',
    user_id: userId,
    page_path: '/',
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
    await client.insert({
      table: 'events_raw',
      format: 'JSONEachRow',
      values: [
        // A shared browser: Alice signs in, then Bob.
        event('v_shared', '2026-07-23 10:00:00.000'),
        event('v_shared', '2026-07-23 10:01:00.000', 'ALICE', 'identify'),
        event('v_shared', '2026-07-23 10:02:00.000', 'ALICE'),
        event('v_shared', '2026-07-23 11:00:00.000', 'BOB', 'identify'),
        event('v_shared', '2026-07-23 11:01:00.000', 'BOB'),
        // One person, signed in on every event after the first.
        event('v_own', '2026-07-23 09:00:00.000'),
        event('v_own', '2026-07-23 09:01:00.000', 'CAROL', 'identify'),
        event('v_own', '2026-07-23 09:02:00.000', 'CAROL'),
        // Nobody.
        event('v_anon', '2026-07-23 08:00:00.000'),
      ],
    })
  }, 120_000)

  afterAll(async () => {
    if (client) {
      await client.command({ query: `DROP DATABASE IF EXISTS ${database}` })
      await client.close()
    }
  })

  it('counts the distinct users of each id beside the latest one', async () => {
    const operation = findOperation('analytics.recent_visitors')
    if (!operation) throw new Error('no analytics.recent_visitors operation')
    const parameters = operation.bindParams({
      site_id: site,
      from: '2026-07-23T00:00:00.000Z',
      to: '2026-07-24T00:00:00.000Z',
      limit: 50,
    }) as Record<string, QueryParameterValue>
    const result = await reader.query({
      sql: operation.sql,
      parameters,
      signal: new AbortController().signal,
      queryId: randomUUID(),
      settings: { max_execution_time: 20, max_result_rows: 200_000, result_overflow_mode: 'throw' },
    })
    const rows = [...result.rows].map((row) => [
      row['visitor'],
      row['user_id'],
      Number(row['user_hashes']),
    ])
    expect(rows).toEqual([
      ['v_shared', 'BOB', 2],
      ['v_own', 'CAROL', 1],
      ['v_anon', '', 0],
    ])
  })
})
