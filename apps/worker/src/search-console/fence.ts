import {
  claimFinalizerSite,
  isSearchConsoleConnectionLive,
  releaseFinalizerSite,
  type Database,
} from '@openanalytics/postgres'
import type { SearchConsoleFence } from './sync.ts'

/**
 * The Search Console sync's deletion fence, from Postgres (`sync.ts` has the
 * protocol and why it exists).
 *
 * Nothing here is new, on purpose. It is the fence the first-seen history fill
 * already uses for the same problem, a worker that writes a site's rows into
 * ClickHouse outside the ingest pipeline (`sessions/first-seen-fence.ts`):
 *
 * - **the lease** is the session finalizer's per-site lease. A site deletion
 *   takes it in `finalizer_fence` and re-takes it before every purge, so while
 *   a sync holds it the purge waits, and while a deletion holds it the sync is
 *   refused. The ingest pipeline's own fence (`ingest_batch_sites`) is keyed by
 *   batch manifest and has no row a sync could register
 * - **liveness** is one read of the connection this sync started from, joined
 *   to its site: gone when the site left `active` (a deletion's first
 *   transaction sets `deleting` and drops the connection), and gone when the
 *   connection was removed, reconnected or pointed at another property
 *
 * `claimedBy` must not be the finalizer's own holder name. The lease treats a
 * claim by its current holder as an extension, so a sync sharing the
 * finalizer's name would be handed a lease mid-run and then release it.
 */
export function createSearchConsoleFence(input: {
  readonly db: Database
  readonly claimedBy: string
  readonly now?: () => Date
}): SearchConsoleFence {
  const now = input.now ?? (() => new Date())
  return {
    async hold(siteId, ttlMs) {
      const claim = await claimFinalizerSite(input.db, {
        siteId,
        claimedBy: input.claimedBy,
        leaseTtlMs: ttlMs,
        now: now(),
      })
      return claim !== null
    },
    async live(identity) {
      return await isSearchConsoleConnectionLive(input.db, identity)
    },
    async release(siteId) {
      await releaseFinalizerSite(input.db, { siteId, claimedBy: input.claimedBy, now: now() })
    },
  }
}
