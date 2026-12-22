import { createClient } from '@clickhouse/client'
import { migrateClickHouse } from '@openanalytics/clickhouse'
import { createCapturedLogger } from '@openanalytics/testkit'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * `history_payment_credits`: which imported acquisition a live payment gets.
 *
 * Money is attributed from this, so the rules are pinned against a real server
 * and not against the statement's text, which 0043 rewrote for speed.
 */

const URL_ = process.env['TEST_CLICKHOUSE_URL']
const USERNAME = process.env['TEST_CLICKHOUSE_USER'] ?? 'default'
const PASSWORD = process.env['TEST_CLICKHOUSE_PASSWORD'] ?? ''
const describeIfClickHouse = URL_ ? describe : describe.skip

const day = (n: number): string => `2026-08-${String(n).padStart(2, '0')} 00:00:00.000`
const BOUNDARY = day(20)

interface Order {
  id: string
  day: number
  sub?: string
  kind?: string
  status?: string
  version?: number
  /** How the live side matched it; `none` is what an import may credit. */
  via?: string
  provider?: string
}

describeIfClickHouse('imported payment credits', () => {
  const database = `credits_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let client: ReturnType<typeof createClient>
  let site: string
  const run = randomUUID()

  beforeAll(async () => {
    const admin = createClient({ url: URL_ as string, username: USERNAME, password: PASSWORD })
    await admin.command({ query: `CREATE DATABASE ${database}` })
    await admin.close()
    await migrateClickHouse({
      url: URL_ as string,
      username: USERNAME,
      password: PASSWORD,
      database,
      directory: fileURLToPath(new URL('../../packages/clickhouse/migrations/', import.meta.url)),
      logger: createCapturedLogger().logger,
    })
    client = createClient({
      url: URL_ as string,
      username: USERNAME,
      password: PASSWORD,
      database,
    })
  }, 120_000)

  afterAll(async () => {
    await client?.command({ query: `DROP DATABASE IF EXISTS ${database}` })
    await client?.close()
  })

  beforeEach(() => {
    site = randomUUID()
  })

  const orders = async (rows: Order[]): Promise<void> => {
    await client.insert({
      table: 'revenue_events',
      format: 'JSONEachRow',
      values: rows.map((row) => ({
        site_id: site,
        provider: row.provider ?? 'polar',
        object_id: row.id,
        version: row.version ?? 1,
        object_kind: row.kind ?? 'charge',
        occurred_at: day(row.day),
        status: row.status ?? 'paid',
        currency: 'usd',
        gross_minor: 900,
        subscription_id: row.sub ?? '',
      })),
    })
    await client.insert({
      table: 'revenue_attributions',
      format: 'JSONEachRow',
      values: rows.map((row) => ({
        site_id: site,
        provider: row.provider ?? 'polar',
        object_id: row.id,
        version: row.version ?? 1,
        occurred_at: day(row.day),
        matched_via: row.via ?? 'none',
      })),
    })
  }
  const imported = async (ids: string[], over: Record<string, unknown> = {}): Promise<void> => {
    await client.insert({
      table: 'history_attributions',
      format: 'JSONEachRow',
      values: ids.map((id) => ({
        site_id: site,
        import_run_id: run,
        provider: 'polar',
        object_id: id,
        version: 1,
        occurred_at: day(1),
        visitor_id: `visitor of ${id}`,
        ...over,
      })),
    })
  }
  const view = (): string =>
    `history_payment_credits(site='${site}', run='${run}', boundary='${BOUNDARY}')`
  /** `order: whose acquisition it got, and how`. */
  const credits = async (): Promise<Record<string, string>> => {
    const result = await client.query({
      query: `SELECT object_id, visitor_id, toString(matched_via) AS via FROM ${view()}`,
      format: 'JSONEachRow',
    })
    const rows = await result.json<{ object_id: string; visitor_id: string; via: string }>()
    return Object.fromEntries(rows.map((row) => [row.object_id, `${row.visitor_id}, ${row.via}`]))
  }

  it('credits an imported order, and the later orders of its subscription', async () => {
    await orders([
      { id: 'first', day: 2, sub: 's' },
      { id: 'renewal', day: 9, sub: 's' },
      { id: 'after-cutover', day: 25, sub: 's' },
      { id: 'other-sub', day: 9, sub: 't' },
    ])
    await imported(['first'])
    expect(await credits()).toEqual({
      first: 'visitor of first, import',
      renewal: 'visitor of first, subscription',
      'after-cutover': 'visitor of first, subscription',
    })
  })

  it('credits nothing before the first direct match', async () => {
    await orders([
      { id: 'earlier', day: 1, sub: 's' },
      { id: 'known', day: 5, sub: 's' },
    ])
    await imported(['known'])
    expect(await credits()).toEqual({ known: 'visitor of known, import' })
  })

  it('leaves the subscription to a live match that came first', async () => {
    await orders([
      { id: 'live', day: 1, sub: 's', via: 'order_id' },
      { id: 'known', day: 5, sub: 's' },
      { id: 'later', day: 9, sub: 's' },
    ])
    await imported(['known'])
    expect(await credits()).toEqual({ known: 'visitor of known, import' })
  })

  it('takes a credit back when the live side matches the order later', async () => {
    await orders([{ id: 'known', day: 2 }])
    await imported(['known'])
    expect(Object.keys(await credits())).toEqual(['known'])
    await orders([{ id: 'known', day: 2, version: 2, via: 'order_id' }])
    expect(await credits()).toEqual({})
  })

  it('never joins orders that have no subscription', async () => {
    await orders([
      { id: 'known', day: 2 },
      { id: 'stranger', day: 9 },
    ])
    await imported(['known'])
    expect(await credits()).toEqual({ known: 'visitor of known, import' })
  })

  it('credits only money that moved, but follows a subscription through a failed order', async () => {
    await orders([
      { id: 'failed', day: 2, sub: 's', status: 'failed' },
      { id: 'refund', day: 3, sub: 's', kind: 'refund' },
      { id: 'known', day: 5, sub: 's', status: 'refunded' },
      { id: 'renewal', day: 9, sub: 's' },
    ])
    await imported(['failed'])
    // `failed` ties the subscription to the import, and nobody owns it yet.
    expect(await credits()).toEqual({})
    await imported(['known'])
    expect(await credits()).toEqual({
      known: 'visitor of known, import',
      renewal: 'visitor of known, subscription',
    })
  })

  it('ignores another run, another provider and imports past the boundary', async () => {
    await orders([
      { id: 'a', day: 2 },
      { id: 'b', day: 2 },
      { id: 'c', day: 2, provider: 'stripe' },
    ])
    await imported(['a'], { import_run_id: randomUUID() })
    await imported(['b'], { occurred_at: day(21) })
    await imported(['c'], { provider: 'stripe' })
    expect(await credits()).toEqual({})
  })

  it('reads each live table once', async () => {
    // Every filtered revenue statement names this view several times over, and
    // each pass is paid for again there.
    const result = await client.query({
      query: `EXPLAIN SELECT object_id, visitor_id FROM ${view()}`,
      format: 'TabSeparatedRaw',
    })
    const plan = await result.text()
    const reads = (table: string): number =>
      plan.match(new RegExp(`ReadFromMergeTree \\(${database}\\.${table}\\)`, 'g'))?.length ?? 0
    expect(reads('revenue_events')).toBe(1)
    expect(reads('revenue_attributions')).toBe(1)
  })
})
