import { sql } from 'drizzle-orm'
import { check, pgTable, text } from 'drizzle-orm/pg-core'
import { instant } from './_shared.ts'

/**
 * Published crawler address ranges (mirror of migration 0053).
 *
 * One row per vendor range file, refreshed by the worker and read by the
 * collector. Global reference data with no `site_id`, like `currency_rates`:
 * not a deletion target.
 */
export const crawlerIpRanges = pgTable(
  'crawler_ip_ranges',
  {
    source: text('source').primaryKey(),
    prefixes: text('prefixes')
      .array()
      .notNull()
      .default(sql`'{}'`),
    creationTime: text('creation_time'),
    fetchedAt: instant('fetched_at'),
    lastAttemptedAt: instant('last_attempted_at'),
    lastError: text('last_error'),
  },
  (t) => [
    check('crawler_ip_ranges_source_check', sql`${t.source} ~ '^[a-z0-9-]{1,64}$'`),
    check(
      'crawler_ip_ranges_last_error_check',
      sql`${t.lastError} IS NULL OR char_length(${t.lastError}) <= 64`,
    ),
  ],
)
