import type { PersistedCrawlerHit } from '@openanalytics/contracts'

/**
 * `crawler_hits` (ClickHouse migration 0033): one row per request a documented
 * crawler made, as the site's own server reported it.
 *
 * The row has no column for an address, a user agent or a visitor, and
 * `toCrawlerHitRow` takes a payload type that has no such field either, so a
 * hit cannot carry one into the table by any path through this module.
 */

export const CRAWLER_HITS_TABLE = 'crawler_hits'
export const CRAWLER_HITS_15M_TABLE = 'crawler_hits_15m'

export interface CrawlerHitRow {
  readonly site_id: string
  readonly event_id: string
  readonly batch_id: string
  readonly occurred_at: string
  readonly accepted_at: string
  readonly ingest_generation: number
  readonly path: string
  readonly crawler: string
  readonly company: string
  readonly purpose: string
  readonly verdict: string
  readonly status: number
  readonly directory_version: number
}

/** `2026-07-01T00:00:00.000Z` → `2026-07-01 00:00:00.000`. */
function toClickHouseDateTime64(instant: string): string {
  return new Date(instant).toISOString().replace('T', ' ').replace('Z', '')
}

export function toCrawlerHitRow(
  hit: PersistedCrawlerHit,
  options: { readonly batchId: string },
): CrawlerHitRow {
  return {
    site_id: hit.site_id,
    event_id: hit.event_id,
    batch_id: options.batchId,
    occurred_at: toClickHouseDateTime64(hit.occurred_at),
    accepted_at: toClickHouseDateTime64(hit.accepted_at),
    ingest_generation: hit.ingest_generation,
    path: hit.path,
    crawler: hit.crawler,
    company: hit.company,
    purpose: hit.purpose,
    verdict: hit.verdict,
    status: hit.status,
    directory_version: hit.directory_version,
  }
}
