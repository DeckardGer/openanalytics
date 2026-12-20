import { setImmediate } from 'node:timers/promises'
import { isSafeHostingList, normalizeExclusionIpRange } from '@openanalytics/domain'
import { needsDatacenterRanges, storeCrawlerRanges } from '@openanalytics/postgres'
import {
  readCapped,
  startRangeRefreshLoop,
  type CrawlerRangeRefreshDeps,
} from './crawlers/range-refresh.ts'
import { WORKER_METRICS } from './ingest/metrics.ts'

// Never infer hosting from a whole ASN. The service and scope fields separate
// customer compute from consumer products and edge infrastructure.
const sources = {
  aws: 'https://ip-ranges.amazonaws.com/ip-ranges.json',
  gcp: 'https://www.gstatic.com/ipranges/cloud.json',
  digitalocean: 'https://www.digitalocean.com/geo/google.csv',
  apple: 'https://mask-api.icloud.com/egress-ip-ranges.csv',
} as const
type Source = keyof typeof sources
type Deps = Omit<CrawlerRangeRefreshDeps, 'hasIngestKeys'>

function prefixOf(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 64 || !raw.includes('/')) {
    throw new Error('invalid prefix')
  }
  const cidr = normalizeExclusionIpRange(raw)
  if (!cidr || Number(cidr.split('/')[1]) < (cidr.includes(':') ? 28 : 10)) {
    throw new Error('invalid range')
  }
  return cidr
}

async function parse(source: Source, body: string, hosting: Set<string>, exempt: Set<string>) {
  const before = hosting.size
  if (source === 'aws') {
    const data = JSON.parse(body) as { prefixes: unknown[]; ipv6_prefixes: unknown[] }
    let cloudfront = false
    for (const item of [...data.prefixes, ...data.ipv6_prefixes]) {
      const row = item as Record<string, unknown>
      const service = row['service']
      const prefix = row['ip_prefix'] ?? row['ipv6_prefix']
      if (service === 'EC2') hosting.add(prefixOf(prefix))
      // Service tags can overlap. The edge and desktop tags always win.
      if (
        service === 'CLOUDFRONT' ||
        service === 'CLOUDFRONT_ORIGIN_FACING' ||
        service === 'WORKSPACES_GATEWAYS'
      ) {
        exempt.add(prefixOf(prefix))
        if (service === 'CLOUDFRONT') cloudfront = true
      }
    }
    if (!cloudfront) throw new Error('missing edge ranges')
  } else if (source === 'gcp') {
    const data = JSON.parse(body) as { prefixes: Record<string, unknown>[] }
    for (const row of data.prefixes) {
      const scope = row['scope']
      if (
        row['service'] === 'Google Cloud' &&
        typeof scope === 'string' &&
        /^[a-z]+-[a-z]+\d+$/.test(scope)
      ) {
        hosting.add(prefixOf(row['ipv4Prefix'] ?? row['ipv6Prefix']))
      }
    }
  } else {
    // Only the first column is a network. Apple publishes hundreds of
    // thousands of tiny per-city subnets. Widen exemptions (never blocks)
    // to /24 and /40 and yield between chunks so ingestion can keep up.
    let count = 0
    for (const [line] of body.matchAll(/[^\r\n]+/g)) {
      const comma = line.indexOf(',')
      if (++count > 500_000 || comma < 1) throw new Error('invalid geofeed')
      if (count % 4096 === 0) await setImmediate()
      const cidr = prefixOf(line.slice(0, comma))
      if (source === 'digitalocean') hosting.add(cidr)
      else {
        const [ip, length] = cidr.split('/')
        const bits = Math.min(Number(length), cidr.includes(':') ? 40 : 24)
        exempt.add(prefixOf(`${ip}/${bits}`))
      }
    }
    if (!count) throw new Error('empty geofeed')
  }
  if (source !== 'apple' && (hosting.size === before || !isSafeHostingList(hosting))) {
    throw new Error('unsafe hosting list')
  }
  if (hosting.size > 20000 || exempt.size > 50000) throw new Error('too many ranges')
}

/** Publish the positive and exception lists together. A broken exception file
 * must never turn a previously protected address into a filtered visitor. */
export async function refreshDatacenterRangesOnce(deps: Deps) {
  if (!(await needsDatacenterRanges(deps.db))) return { ran: false }
  const hosting = new Set<string>()
  const exempt = new Set<string>()
  for (const source of Object.keys(sources) as Source[]) {
    let status = 'unavailable'
    try {
      const response = await (deps.fetchImpl ?? fetch)(sources[source], {
        method: 'GET',
        headers: { accept: source === 'aws' || source === 'gcp' ? 'application/json' : 'text/csv' },
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      })
      if (!response.ok) throw new Error('fetch failed')
      const body = await readCapped(response, (source === 'apple' ? 24 : 6) * 1024 * 1024)
      status = 'too_large'
      if (body === null) throw new Error('oversized response')
      status = 'unparseable'
      await parse(source, body, hosting, exempt)
      status = 'ok'
    } catch {
      deps.logger.warn('datacenter_range_refresh_failed', { source, status, retryable: true })
      return { ran: true }
    } finally {
      deps.metrics.increment(WORKER_METRICS.datacenterRangeFetch, { source, status })
    }
  }

  const fetchedAt = deps.now?.() ?? new Date()
  await deps.db.transaction(async (tx) => {
    await storeCrawlerRanges(tx, {
      source: 'dc-hosting',
      prefixes: [...hosting],
      creationTime: null,
      fetchedAt,
    })
    await storeCrawlerRanges(tx, {
      source: 'dc-exempt',
      prefixes: [...exempt],
      creationTime: null,
      fetchedAt,
    })
  })
  deps.logger.info('datacenter_ranges_refreshed', { hosting: hosting.size, exempt: exempt.size })
  return { ran: true }
}

export function startDatacenterRefresh(deps: Deps) {
  return startRangeRefreshLoop(
    deps,
    () => refreshDatacenterRangesOnce(deps),
    'datacenter_range_tick_failed',
  )
}
