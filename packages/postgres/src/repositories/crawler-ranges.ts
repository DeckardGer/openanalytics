import { and, eq, inArray, isNotNull, isNull, like, notLike, or } from 'drizzle-orm'
import { siteIngestSettings } from '../schema/ingest.ts'
import { sites } from '../schema/sites.ts'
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

/** Keep the two consumers separate even on installs with both refreshes enabled. */
export async function listCrawlerRanges(db: Executor): Promise<CrawlerRangeRow[]> {
  return listRanges(db)
}

/** A durable signal from the worker, the only service that reads the switch.
 * The marker has no ranges, and never changes a site's stored preference. */
export async function setDatacenterRefreshEnabled(db: Executor, enabled: boolean) {
  if (enabled) {
    await db.delete(crawlerIpRanges).where(eq(crawlerIpRanges.source, 'dc-disabled'))
  } else {
    await storeCrawlerRanges(db, {
      source: 'dc-disabled',
      prefixes: [],
      creationTime: null,
      fetchedAt: new Date(),
    })
  }
}

export async function datacenterFetchTimes(db: Executor) {
  const rows = await db
    .select({ source: crawlerIpRanges.source, fetchedAt: crawlerIpRanges.fetchedAt })
    .from(crawlerIpRanges)
    .where(and(like(crawlerIpRanges.source, 'dc-%'), isNotNull(crawlerIpRanges.fetchedAt)))
  return new Map(rows.map((row) => [row.source, row.fetchedAt!.getTime()]))
}

/** Leave unchanged arrays in Postgres. Preserve identity on a cache hit so
 * collectors can also skip parsing and compiling the ranges. */
export async function listDatacenterRanges(
  db: Executor,
  previous: readonly CrawlerRangeRow[] = [],
): Promise<readonly CrawlerRangeRow[]> {
  const versions = await datacenterFetchTimes(db)
  const keep = previous.filter((row) => versions.get(row.source) === row.fetchedAt.getTime())
  if (keep.length === previous.length && keep.length === versions.size) return previous
  for (const row of keep) versions.delete(row.source)
  if (versions.size === 0) return keep
  return [...keep, ...(await listRanges(db, [...versions.keys()]))]
}

async function listRanges(db: Executor, sources?: string[]): Promise<CrawlerRangeRow[]> {
  const rows = await db
    .select({
      source: crawlerIpRanges.source,
      prefixes: crawlerIpRanges.prefixes,
      fetchedAt: crawlerIpRanges.fetchedAt,
    })
    .from(crawlerIpRanges)
    .where(
      and(
        isNotNull(crawlerIpRanges.fetchedAt),
        sources
          ? inArray(crawlerIpRanges.source, sources)
          : notLike(crawlerIpRanges.source, 'dc-%'),
      ),
    )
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

/** A site without a settings row uses the enabled default. */
export async function needsDatacenterRanges(db: Executor): Promise<boolean> {
  const rows = await db
    .select({ id: sites.id })
    .from(sites)
    .leftJoin(siteIngestSettings, eq(sites.id, siteIngestSettings.siteId))
    .where(
      and(
        eq(sites.status, 'active'),
        or(isNull(siteIngestSettings.siteId), eq(siteIngestSettings.filterDatacenters, true)),
      ),
    )
    .limit(1)
  return rows.length > 0
}
