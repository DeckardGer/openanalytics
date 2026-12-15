import { isNotNull } from 'drizzle-orm'
import type { Executor } from '../client.ts'
import { crawlerIpRanges } from '../schema/crawler-ranges.ts'

/**
 * The published crawler address ranges: written by the worker's refresh,
 * read by the collector's verifier.
 */

export interface CrawlerRangeRow {
  readonly source: string
  readonly prefixes: readonly string[]
  readonly fetchedAt: Date
}

/** Every list that has been fetched at least once. */
export async function listCrawlerRanges(db: Executor): Promise<CrawlerRangeRow[]> {
  const rows = await db
    .select({
      source: crawlerIpRanges.source,
      prefixes: crawlerIpRanges.prefixes,
      fetchedAt: crawlerIpRanges.fetchedAt,
    })
    .from(crawlerIpRanges)
    .where(isNotNull(crawlerIpRanges.fetchedAt))
  return rows.flatMap((row) =>
    row.fetchedAt === null
      ? []
      : [{ source: row.source, prefixes: row.prefixes, fetchedAt: row.fetchedAt }],
  )
}

/** A fetch that parsed: the list is replaced whole and the error cleared. */
export async function storeCrawlerRanges(
  db: Executor,
  input: {
    readonly source: string
    readonly prefixes: readonly string[]
    readonly creationTime: string | null
    readonly fetchedAt: Date
  },
): Promise<void> {
  const values = {
    prefixes: [...input.prefixes],
    creationTime: input.creationTime,
    fetchedAt: input.fetchedAt,
    lastAttemptedAt: input.fetchedAt,
    lastError: null,
  }
  await db
    .insert(crawlerIpRanges)
    .values({ source: input.source, ...values })
    .onConflictDoUpdate({ target: crawlerIpRanges.source, set: values })
}

/**
 * A fetch that failed. The stored list and its `fetched_at` are deliberately
 * left alone: yesterday's ranges are still the best evidence there is, and
 * their age is what the collector judges them by.
 */
export async function recordCrawlerRangeFailure(
  db: Executor,
  input: { readonly source: string; readonly error: string; readonly attemptedAt: Date },
): Promise<void> {
  const values = { lastAttemptedAt: input.attemptedAt, lastError: input.error.slice(0, 64) }
  await db
    .insert(crawlerIpRanges)
    .values({ source: input.source, ...values })
    .onConflictDoUpdate({ target: crawlerIpRanges.source, set: values })
}
