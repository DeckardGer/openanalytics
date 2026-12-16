import { createHash } from 'node:crypto'
import { createClient, type ClickHouseClient } from '@clickhouse/client'

/**
 * The Google Search Console row store (migration 0032).
 *
 * Insert-only for the worker, in `subscription-lifecycle.ts`'s shape: one
 * (dataset, day) read in full is one insert at one generation, and the
 * content-derived `insert_deduplication_token` makes a retry of that insert a
 * no-op. The reads live in the query gateway, under its read-only credential.
 */

export const SEARCH_CONSOLE_ROWS_TABLE = 'search_console_rows'

export interface SearchConsoleRowInsert {
  readonly site_id: string
  readonly property: string
  readonly dataset: string
  /** `YYYY-MM-DD`, a Pacific day. */
  readonly date: string
  readonly query: string
  readonly page: string
  readonly country: string
  readonly device: string
  readonly generation: number
  readonly clicks: number
  readonly impressions: number
  readonly position: number
  /** `YYYY-MM-DD hh:mm:ss.sss`, UTC. */
  readonly written_at: string
}

export interface SearchConsoleStoreOptions {
  readonly url: string
  readonly username: string
  readonly password: string
  readonly database: string
  readonly requestTimeoutMs?: number
}

export interface SearchConsoleInsertOptions {
  /**
   * The server-side ceiling on the insert, in seconds. The worker writes under
   * a lease a site deletion waits on, and sets this to half the lease: an
   * insert that could outlive the lease could land after the purge.
   */
  readonly maxExecutionSeconds?: number
}

export interface SearchConsoleStore {
  /** One (dataset, day)'s rows, all at one generation. Empty writes nothing. */
  insertRows(
    rows: readonly SearchConsoleRowInsert[],
    options?: SearchConsoleInsertOptions,
  ): Promise<{ readonly token: string | null }>
  close(): Promise<void>
}

/** The insert token: the rows, hashed. Identical batches deduplicate. */
export function searchConsoleInsertToken(rows: readonly SearchConsoleRowInsert[]): string {
  return createHash('sha256')
    .update(SEARCH_CONSOLE_ROWS_TABLE)
    .update('\n')
    .update(JSON.stringify(rows))
    .digest('hex')
    .slice(0, 32)
}

export function createSearchConsoleStore(options: SearchConsoleStoreOptions): SearchConsoleStore {
  const client: ClickHouseClient = createClient({
    url: options.url,
    username: options.username,
    password: options.password,
    database: options.database,
    request_timeout: options.requestTimeoutMs ?? 60_000,
    clickhouse_settings: { async_insert: 0, wait_for_async_insert: 1 },
  })

  return {
    async insertRows(rows, insertOptions) {
      if (rows.length === 0) return { token: null }
      const token = searchConsoleInsertToken(rows)
      const cap = insertOptions?.maxExecutionSeconds
      await client.insert({
        table: SEARCH_CONSOLE_ROWS_TABLE,
        values: rows as SearchConsoleRowInsert[],
        format: 'JSONEachRow',
        clickhouse_settings: {
          insert_deduplication_token: token,
          ...(cap === undefined ? {} : { max_execution_time: cap }),
        },
      })
      return { token }
    },
    async close() {
      await client.close()
    },
  }
}
