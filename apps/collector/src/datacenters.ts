import {
  CRAWLER_RANGE_MAX_AGE_MS,
  createIpRangeMatcher,
  isSafeHostingList,
  type IpRangeMatcher,
} from '@openanalytics/domain'
import type { CrawlerRangeRow } from '@openanalytics/postgres'
import {
  CRAWLER_RANGE_STORE_EMPTY_TTL_MS,
  CRAWLER_RANGE_STORE_TTL_MS,
} from './crawler-range-store.ts'
import type { CollectorDeps } from './deps.ts'
import { COLLECTOR_METRICS } from './metrics.ts'

interface Snapshot {
  readonly hosting: IpRangeMatcher
  readonly exempt: IpRangeMatcher
  readonly fetchedAt: number
}

/** The age of the last successful download, never the last Postgres read,
 * controls expiry. Even a hung refresh cannot extend it. No request waits
 * for a download or a cache refill. */
export function createDatacenterStore({
  load,
  now = Date.now,
}: {
  load: () => Promise<readonly CrawlerRangeRow[]>
  now?: () => number
}) {
  let snapshot: Snapshot | null = null
  let inFlight: Promise<void> | null = null
  let reloadAt = 0
  const fresh = (copy: Snapshot) => {
    const age = now() - copy.fetchedAt
    return age >= 0 && age < CRAWLER_RANGE_MAX_AGE_MS
  }
  const refresh = (): Promise<void> => {
    inFlight ??= (async () => {
      try {
        const rows = await load()
        const hosting = rows.find((row) => row.source === 'dc-hosting')
        const exempt = rows.find((row) => row.source === 'dc-exempt')
        if (!hosting || !exempt || hosting.fetchedAt.getTime() !== exempt.fetchedAt.getTime()) {
          snapshot = null
          return
        }
        const fetchedAt = hosting.fetchedAt.getTime()
        if (snapshot?.fetchedAt === fetchedAt) return
        if (!isSafeHostingList(hosting.prefixes)) {
          snapshot = null
          return
        }
        const candidate = {
          fetchedAt,
          hosting: createIpRangeMatcher(hosting.prefixes),
          exempt: createIpRangeMatcher(exempt.prefixes),
        }
        snapshot =
          candidate.hosting.size &&
          candidate.exempt.size &&
          candidate.hosting.size === hosting.prefixes.length &&
          candidate.exempt.size === exempt.prefixes.length
            ? candidate
            : null
      } catch {
        // A database outage leaves the previous, independently expiring copy.
      } finally {
        reloadAt =
          now() +
          (snapshot && fresh(snapshot)
            ? CRAWLER_RANGE_STORE_TTL_MS
            : CRAWLER_RANGE_STORE_EMPTY_TTL_MS)
        inFlight = null
      }
    })()
    return inFlight
  }
  void refresh()
  return {
    refresh,
    matches(address: string): boolean | null {
      if (now() >= reloadAt) void refresh()
      if (!snapshot || !fresh(snapshot)) return null
      return (
        snapshot.hosting.matches(address) === true && snapshot.exempt.matches(address) === false
      )
    },
  }
}

/** UA classification takes precedence. Keep network decisions out of the
 * versioned signature ruleset and its metrics. */
export function isDatacenter(
  deps: CollectorDeps,
  enabled: boolean,
  address: string | null,
  endpoint: 'events' | 'heartbeat' | 'server_events',
  cost: number,
): boolean {
  if (!enabled || !address) return false
  const match = deps.datacenters?.matches(address) ?? null
  if (match === null) {
    deps.metrics.increment(COLLECTOR_METRICS.datacenterRangesDegraded, { endpoint }, cost)
  }
  if (match) deps.metrics.increment(COLLECTOR_METRICS.datacenterFiltered, { endpoint }, cost)
  return match === true
}
