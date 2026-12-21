import { DATACENTER_SOURCES as hostingSources } from '@openanalytics/contracts'
import {
  CRAWLER_RANGE_MAX_AGE_MS,
  createIpRangeMatcher,
  DATACENTER_MAX_PREFIXES,
  parseClientAddress,
  isSafeHostingList,
  type IpRangeMatcher,
} from '@openanalytics/domain'
import type { Logger, Metrics } from '@openanalytics/observability'
import type { CrawlerRangeRow } from '@openanalytics/postgres'
import {
  CRAWLER_RANGE_STORE_EMPTY_TTL_MS,
  CRAWLER_RANGE_STORE_TTL_MS,
} from './crawler-range-store.ts'
import type { CollectorDeps } from './deps.ts'
import { COLLECTOR_METRICS } from './metrics.ts'

const exemptionSources = ['apple', 'aws-exempt']

interface Source {
  readonly row: CrawlerRangeRow
  readonly matcher: IpRangeMatcher
}

/** Postgres supplies only changed arrays. Keep source timestamps alongside
 * their indexes so expiry also works while a database read is hanging. */
export function createDatacenterStore({
  load,
  now = Date.now,
  metrics,
}: {
  load: (previous: readonly CrawlerRangeRow[]) => Promise<readonly CrawlerRangeRow[]>
  now?: () => number
  metrics?: Metrics
}) {
  let rows: readonly CrawlerRangeRow[] = []
  let hosting: Source[] = []
  let exemptions: Source[] = []
  let disabled = false
  let inFlight: Promise<void> | null = null
  let reloadAt = 0
  const fresh = (source: Source, time: number) => {
    const age = time - source.row.fetchedAt.getTime()
    return age >= 0 && age < CRAWLER_RANGE_MAX_AGE_MS
  }
  const ready = (time: number) =>
    exemptions.length === exemptionSources.length &&
    exemptions.every((source) => fresh(source, time)) &&
    hosting.some((source) => fresh(source, time))

  const install = (next: readonly CrawlerRangeRow[]) => {
    const off = next.some((row) => row.source === 'dc-disabled')
    if (off && !disabled) metrics?.increment(COLLECTOR_METRICS.datacenterDisabled)
    disabled = off
    if (next === rows) return
    const existing = [...hosting, ...exemptions]
    const compile = (names: readonly string[], positive: boolean) =>
      names.flatMap((name) => {
        const row = next.find((row) => row.source === 'dc-' + name)
        if (!row || !row.prefixes.length || row.prefixes.length > DATACENTER_MAX_PREFIXES) return []
        const cached = existing.find((source) => source.row === row)
        if (cached) return [cached]
        if (positive && !isSafeHostingList(row.prefixes)) return []
        const matcher = createIpRangeMatcher(row.prefixes)
        return matcher.size === row.prefixes.length ? [{ row, matcher }] : []
      })
    const candidates = compile(hostingSources, true)
    const exceptions = compile(exemptionSources, false)
    // Check the combined reach too, even when each individual file was safe.
    hosting = isSafeHostingList(candidates.flatMap((source) => source.row.prefixes))
      ? candidates
      : []
    exemptions = exceptions
    rows = next
  }
  const refresh = (): Promise<void> => {
    inFlight ??= (async () => {
      try {
        install(await load(rows))
      } catch {
        // A database outage leaves the previous, independently expiring copy.
      } finally {
        const time = now()
        if (!disabled) {
          const sources = [...hosting, ...exemptions]
          for (const source of [...hostingSources, ...exemptionSources]) {
            if (
              !sources.some((entry) => entry.row.source === 'dc-' + source && fresh(entry, time))
            ) {
              metrics?.increment(COLLECTOR_METRICS.datacenterSourceDegraded, { source })
            }
          }
        }
        reloadAt =
          time +
          (disabled || ready(time) ? CRAWLER_RANGE_STORE_TTL_MS : CRAWLER_RANGE_STORE_EMPTY_TTL_MS)
        inFlight = null
      }
    })()
    return inFlight
  }
  void refresh()
  return {
    refresh,
    matches(address: string): string | false | null {
      const time = now()
      if (time >= reloadAt) void refresh()
      if (disabled) return false
      // Either exception feed can overlap any provider. Without both fresh
      // lists, leave the source unmarked.
      if (!ready(time)) return null
      const parsed = parseClientAddress(address)
      if (!parsed) return false
      // Credit the first matching feed in hostingSources order. Provider
      // ranges precede DB-IP so an overlap counts only once.
      const match = hosting.find(
        (source) => fresh(source, time) && source.matcher.matchesParsed(parsed),
      )
      if (!match || exemptions.some((source) => source.matcher.matchesParsed(parsed))) return false
      return match.row.source.slice(3)
    },
  }
}

/** UA classification takes precedence. Keep network decisions out of the
 * versioned signature ruleset and its metrics. */
export function markDatacenter(
  deps: CollectorDeps,
  logger: Logger,
  siteId: string,
  at: Date,
  address: string | null,
  endpoint: 'events' | 'heartbeat' | 'server_events',
  cost: number,
) {
  if (!address || !cost) return
  const match = deps.datacenters?.matches(address) ?? null
  if (match === null) {
    deps.metrics.increment(COLLECTOR_METRICS.datacenterRangesDegraded, { endpoint }, cost)
  }
  const source = hostingSources.find((name) => name === match)
  if (!source) return
  const labels = { site_id: siteId, endpoint, source }
  deps.metrics.increment(COLLECTOR_METRICS.datacenterMarked, labels, cost)
  logger.info(COLLECTOR_METRICS.datacenterMarked, { ...labels, count: cost })
  void deps.realtime.countDatacenter({ siteId, at, cost }).catch(() => undefined)
  return source
}
