import type { FirstSeenFence } from '@openanalytics/clickhouse'
import {
  claimFinalizerSite,
  filterFinalizableSites,
  releaseFinalizerSite,
  type Database,
} from '@openanalytics/postgres'

/**
 * The first-seen history fill's fence, from Postgres (ClickHouse migration
 * 0035; `backfill-first-seen.ts` in the clickhouse package has the protocol).
 *
 * Nothing here is new. Both halves are the session finalizer's own:
 *
 * - **who may be written to** is `filterFinalizableSites` — `active` and
 *   `suspended`, so never a `deleting` or a `deleted` site, and never an id
 *   Postgres does not know
 * - **the lease** is the finalizer's per-site lease, which a site deletion
 *   takes in its `finalizer_fence` phase and re-takes before every purge. While
 *   the fill holds it a deletion waits, and while a deletion holds it the fill
 *   is refused
 *
 * A fill holding the finalizer's lease also keeps the finalizer off the site
 * for as long as it writes, so the two never interleave on one site.
 */
export function createFirstSeenFence(input: {
  readonly db: Database
  /** Who holds the lease. Unique per run, so two fills cannot share one. */
  readonly claimedBy: string
  readonly now?: () => Date
}): FirstSeenFence {
  const now = input.now ?? (() => new Date())
  return {
    async writable(siteIds) {
      return await filterFinalizableSites(input.db, siteIds)
    },
    async hold(siteId, ttlMs) {
      const claim = await claimFinalizerSite(input.db, {
        siteId,
        claimedBy: input.claimedBy,
        leaseTtlMs: ttlMs,
        now: now(),
      })
      return claim !== null
    },
    async release(siteId) {
      await releaseFinalizerSite(input.db, { siteId, claimedBy: input.claimedBy, now: now() })
    },
  }
}
