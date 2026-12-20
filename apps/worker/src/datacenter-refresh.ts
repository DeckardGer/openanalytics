import {
  CRAWLER_RANGE_REFRESH_INTERVAL_MS,
  DATACENTER_MAX_PREFIXES,
  isSafeHostingList,
  normalizeExclusionIpRange,
} from '@openanalytics/domain'
import {
  datacenterFetchTimes,
  needsDatacenterRanges,
  recordCrawlerRangeFailure,
  setDatacenterRefreshEnabled,
  storeCrawlerRanges,
} from '@openanalytics/postgres'
import {
  readCapped,
  startRangeRefreshLoop,
  type CrawlerRangeRefreshDeps,
} from './crawlers/range-refresh.ts'
import { FeedTooLarge, readHostingAsns, readFeedLines } from './datacenter-csv.ts'
import { WORKER_METRICS } from './ingest/metrics.ts'

// Never infer hosting from a whole ASN on mixed networks. Use service and
// scope tags or the provider's compute geofeed. Only dedicated hosting ASNs
// are eligible for the separate, explicit DB-IP allowlist in datacenter-csv.ts.
const sources = {
  aws: 'https://ip-ranges.amazonaws.com/ip-ranges.json',
  gcp: 'https://www.gstatic.com/ipranges/cloud.json',
  oracle: 'https://docs.oracle.com/en-us/iaas/tools/public_ip_ranges.json',
  linode: 'https://geoip.linode.com/',
  vultr: 'https://geofeed.constant.com/?csv',
  digitalocean: 'https://www.digitalocean.com/geo/google.csv',
  apple: 'https://mask-api.icloud.com/egress-ip-ranges.csv',
  dbip: 'https://download.db-ip.com/free/dbip-asn-lite-YYYY-MM.csv.gz',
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

function parseJson(source: Source, body: string, hosting: Set<string>, exempt: Set<string>) {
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
  } else if (source === 'oracle') {
    const data = JSON.parse(body) as { regions: { cidrs: { cidr: unknown; tags: string[] }[] }[] }
    for (const region of data.regions) {
      for (const row of region.cidrs) {
        if (Array.isArray(row.tags) && row.tags.length === 1 && row.tags[0] === 'OCI') {
          hosting.add(prefixOf(row.cidr))
        }
      }
    }
  }
}

async function parseGeofeed(
  source: Source,
  response: Response,
  hosting: Set<string>,
  exempt: Set<string>,
) {
  // Only the first column is a network. Apple publishes hundreds of
  // thousands of tiny per-city subnets. Widen exemptions (never blocks)
  // to /24 and /40 and yield between chunks so ingestion can keep up.
  let count = 0
  await readFeedLines(response, source === 'apple' ? 48 : 6, false, (line) => {
    if (!line.trim() || line.trimStart().startsWith('#')) return
    const comma = line.indexOf(',')
    if (++count > 1_000_000 || comma < 1) throw new Error('invalid geofeed')
    const cidr = prefixOf(line.slice(0, comma))
    if (source !== 'apple') hosting.add(cidr)
    else {
      const [ip, length] = cidr.split('/')
      const bits = Math.min(Number(length), cidr.includes(':') ? 40 : 24)
      exempt.add(prefixOf(`${ip}/${bits}`))
    }
    if (hosting.size > DATACENTER_MAX_PREFIXES || exempt.size > DATACENTER_MAX_PREFIXES)
      throw new Error('too many ranges')
  })
  if (!count) throw new Error('empty geofeed')
}

async function download(source: Source, deps: Deps, now: () => Date) {
  let status = 'unavailable'
  try {
    const json = source === 'aws' || source === 'gcp' || source === 'oracle'
    const url = sources[source].replace('YYYY-MM', now().toISOString().slice(0, 7))
    const response = await (deps.fetchImpl ?? fetch)(url, {
      method: 'GET',
      headers: {
        accept: json ? 'application/json' : source === 'dbip' ? 'application/gzip' : 'text/csv',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(source === 'apple' || source === 'dbip' ? 120_000 : 30_000),
    })
    if (!response.ok) throw new Error('fetch failed')
    const hosting = new Set<string>()
    const exempt = new Set<string>()
    if (source === 'dbip') {
      status = 'unparseable'
      await readHostingAsns(response, hosting)
    } else if (!json) {
      status = 'unparseable'
      await parseGeofeed(source, response, hosting, exempt)
    } else {
      const body = await readCapped(response, 6 * 1024 * 1024)
      status = 'too_large'
      if (body === null) throw new Error('oversized response')
      status = 'unparseable'
      parseJson(source, body, hosting, exempt)
    }
    if (source !== 'apple' && !isSafeHostingList(hosting)) throw new Error('unsafe hosting list')
    if (exempt.size > DATACENTER_MAX_PREFIXES) throw new Error('too many exceptions')
    status = 'unavailable'
    const fetchedAt = now()
    const row = {
      source: `dc-${source}`,
      prefixes: [...(source === 'apple' ? exempt : hosting)],
      creationTime: null,
      fetchedAt,
    }
    // The two halves of the AWS file must always advance together.
    if (source === 'aws') {
      await deps.db.transaction(async (tx) => {
        await storeCrawlerRanges(tx, row)
        await storeCrawlerRanges(tx, { ...row, source: 'dc-aws-exempt', prefixes: [...exempt] })
      })
    } else {
      await storeCrawlerRanges(deps.db, row)
    }
    status = 'ok'
    deps.logger.info('datacenter_ranges_refreshed', {
      source,
      hosting: hosting.size,
      exempt: exempt.size,
    })
    return fetchedAt.getTime()
  } catch (error) {
    if (error instanceof FeedTooLarge) status = 'too_large'
    if (error instanceof DOMException && error.name === 'TimeoutError') status = 'unavailable'
    deps.logger.warn('datacenter_range_refresh_failed', { source, status, retryable: true })
    await recordCrawlerRangeFailure(deps.db, {
      source: `dc-${source}`,
      error: status,
      attemptedAt: now(),
    }).catch(() => undefined)
    return null
  } finally {
    deps.metrics.increment(WORKER_METRICS.datacenterRangeFetch, { source, status })
  }
}

export async function refreshDatacenterRangesOnce(deps: Deps) {
  if (!(await needsDatacenterRanges(deps.db))) return { ran: false }
  const versions = await datacenterFetchTimes(deps.db)
  const now = deps.now ?? (() => new Date())
  const interval = deps.intervalMs ?? CRAWLER_RANGE_REFRESH_INTERVAL_MS
  let oldest = now().getTime()
  let failed = false
  for (const source of Object.keys(sources) as Source[]) {
    const previous = versions.get(`dc-${source}`)
    const age = previous === undefined ? Infinity : now().getTime() - previous
    if (
      previous !== undefined &&
      age >= 0 &&
      age < interval &&
      (source !== 'aws' || versions.get('dc-aws-exempt') === previous)
    ) {
      oldest = Math.min(oldest, previous)
      continue
    }
    const fetched = await download(source, deps, now)
    if (fetched === null) failed = true
    else oldest = Math.min(oldest, fetched)
  }
  return failed ? { ran: false, retry: true } : { ran: true, oldest }
}

export function startDatacenterRefresh(deps: Deps, enabled = true) {
  // Only the worker reads the environment flag. Publish it even with no
  // active sites, retrying a failed write without blocking other jobs.
  let published = false
  return startRangeRefreshLoop(
    deps,
    async () => {
      if (!published) {
        await setDatacenterRefreshEnabled(deps.db, enabled)
        published = true
      }
      return enabled ? refreshDatacenterRangesOnce(deps) : { ran: true }
    },
    'datacenter_range_tick_failed',
  )
}
