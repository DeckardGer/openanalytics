import { createHash } from 'node:crypto'
import { createClient, type ClickHouseClient } from '@clickhouse/client'
import { SEARCH_CONSOLE_GENERATION_DATASET } from '@openanalytics/domain'

/**
 * The Google Search Console row store (migration 0032).
 *
 * Insert-only for the worker, in `subscription-lifecycle.ts`'s shape: one
 * (dataset, day) read in full is one insert at one generation, and the
 * content-derived `insert_deduplication_token` makes a retry of that insert a
 * no-op. The reads live in the query gateway, under its read-only credential.
 *
 * **A read that returned nothing is still written.** Each (dataset, day) goes
 * in with one marker row at the read's generation
 * (`SEARCH_CONSOLE_GENERATION_DATASET`, with `query` naming the dataset), in
 * the same insert as its rows, so the two cannot be seen apart. The gateway
 * takes a day's highest generation from the markers and the rows together.
 * Without the marker an empty re-read wrote nothing, the day's highest
 * generation stayed the old populated one, and its rows kept being reported.
 * Rows written before the marker existed have none and read as they always
 * did. The table is unchanged: a marker is an ordinary row of migration 0032.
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

/** One dataset of one day, as one read returned it in full. */
export interface SearchConsoleDatasetWrite {
  readonly siteId: string
  readonly property: string
  readonly dataset: string
  /** `YYYY-MM-DD`, a Pacific day. */
  readonly date: string
  readonly generation: number
  /** `YYYY-MM-DD hh:mm:ss.sss`, UTC. */
  readonly writtenAt: string
  readonly rows: readonly SearchConsoleRowInsert[]
}

/** The row that records that `write.dataset` was read for `write.date` at `write.generation`. */
export function searchConsoleGenerationMarker(
  write: Omit<SearchConsoleDatasetWrite, 'rows'>,
): SearchConsoleRowInsert {
  return {
    site_id: write.siteId,
    property: write.property,
    dataset: SEARCH_CONSOLE_GENERATION_DATASET,
    date: write.date,
    query: write.dataset,
    page: '',
    country: '',
    device: '',
    generation: write.generation,
    clicks: 0,
    impressions: 0,
    position: 0,
    written_at: write.writtenAt,
  }
}

export interface SearchConsoleStore {
  /**
   * One read of one (dataset, day), in one insert at one generation: its
   * rows, and the generation marker. With no rows, the marker alone.
   */
  writeDataset(
    write: SearchConsoleDatasetWrite,
    options?: SearchConsoleInsertOptions,
  ): Promise<{ readonly token: string | null }>
  /** Rows exactly as given, in one insert. Empty writes nothing. */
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

  const insertRows: SearchConsoleStore['insertRows'] = async (rows, insertOptions) => {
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
  }

  return {
    insertRows,
    async writeDataset(write, insertOptions) {
      return await insertRows([...write.rows, searchConsoleGenerationMarker(write)], insertOptions)
    },
    async close() {
      await client.close()
    },
  }
}
