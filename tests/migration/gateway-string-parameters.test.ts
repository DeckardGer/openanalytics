import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createHttpClickHouseReader } from '../../apps/query-gateway/src/clickhouse-http.ts'

/**
 * What a filter value looks like once ClickHouse has read it.
 *
 * The reader and a real server, because the escaping under test is the server's
 * own: a `String` parameter arrives as one tab-separated field. A value that is
 * mangled on the way does not fail, it matches the wrong rows.
 */

const URL_ = process.env['TEST_CLICKHOUSE_URL']
const describeIfClickHouse = URL_ ? describe : describe.skip

const VALUES = [
  'plain',
  'say "hi"',
  String.raw`C:\new\table`,
  'a\tb',
  'a\nb\r',
  "it's",
  '100%_off',
  String.raw`\N`,
  'é ✓',
  '',
]

describeIfClickHouse('gateway string parameters', () => {
  const reader = createHttpClickHouseReader({
    url: URL_ as string,
    database: 'default',
    username: process.env['TEST_CLICKHOUSE_USER'] ?? 'default',
    password: process.env['TEST_CLICKHOUSE_PASSWORD'] ?? '',
  })
  const one = async (sql: string, parameters: Record<string, string>) => {
    const result = await reader.query({
      sql,
      parameters,
      signal: new AbortController().signal,
      queryId: randomUUID(),
      settings: {},
    })
    return result.rows[0]?.['v']
  }

  it.each(VALUES)('delivers %j as itself', async (value) => {
    expect(await one('SELECT {v:String} AS v', { v: value })).toBe(value)
  })

  it('delivers a filter slot’s JSON list whole', async () => {
    const sql = "SELECT JSONExtract({v:String}, 'Array(String)') AS v"
    expect(await one(sql, { v: JSON.stringify(VALUES) })).toEqual(VALUES)
  })

  it('keeps an escaped LIKE pattern a literal match', async () => {
    const sql = "SELECT like('100%_off', {v:String}) AND NOT like('100x_off', {v:String}) AS v"
    expect(Number(await one(sql, { v: String.raw`100\%\_%` }))).toBe(1)
  })
})
