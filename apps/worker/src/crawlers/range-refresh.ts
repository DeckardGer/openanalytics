import {
  CRAWLER_RANGE_FILE_MAX_BYTES,
  CRAWLER_RANGE_REFRESH_INTERVAL_MS,
  CRAWLER_RANGE_SOURCES,
  CRAWLER_RANGE_SOURCE_KEYS,
  parseCrawlerRangeFile,
  type CrawlerRangeSourceKey,
} from '@openanalytics/domain'
import type { Logger, Metrics } from '@openanalytics/observability'
import {
  hasLiveServerIngestKey,
  recordCrawlerRangeFailure,
  storeCrawlerRanges,
  type Database,
} from '@openanalytics/postgres'
import { WORKER_METRICS } from '../ingest/metrics.ts'

/**
 * Refreshes the address ranges AI crawler vendors publish.
 *
 * OpenAI, Anthropic, Perplexity, Google and others each publish a JSON file of
 * the ranges their crawlers fetch from (`CRAWLER_RANGE_SOURCES` lists every
 * one, with the vendor page that names it). The collector uses them to say
 * whether a hit claiming to be GPTBot came from OpenAI. This loop is the only
 * thing that fetches them: once a day, into `crawler_ip_ranges`.
 *
 * **What leaves the install.** One anonymous `GET` per file per day, to the
 * vendor's own host, carrying nothing: no site, no key, no visitor, no
 * identifying user agent. It is the same kind of request as the ECB rate
 * fetch, and it starts on the same condition — only when there is something to
 * verify *for*. With no live `server_ingest` key on the install nobody can
 * send a crawler hit, and a daily request to twenty public hosts for nobody is
 * traffic an operator did not ask for. `CRAWLER_RANGE_REFRESH_ENABLED=false`
 * turns it off outright, and every verdict is then `unknown`.
 *
 * **A failed fetch keeps yesterday's list.** The stored prefixes and their
 * `fetched_at` are untouched by a failure, and the collector stops trusting a
 * list by its age (`CRAWLER_RANGE_MAX_AGE_MS`), so one vendor's outage degrades
 * that vendor's hits to `unknown` after a week and never to a false
 * `unverified`. A file that parses to nothing is a failure for the same
 * reason: an empty list would call every genuine crawler spoofed.
 */

const FETCH_TIMEOUT_MS = 20_000

export interface CrawlerRangeRefreshDeps {
  readonly db: Database
  readonly logger: Logger
  readonly metrics: Metrics
  readonly fetchImpl?: typeof fetch
  readonly intervalMs?: number
  readonly now?: () => Date
  /** Overrides the "is anybody sending hits" probe. Tests only. */
  readonly hasIngestKeys?: () => Promise<boolean>
}

export type CrawlerRangeFetchStatus = 'ok' | 'unavailable' | 'too_large' | 'unparseable'

export interface CrawlerRangeRefreshResult {
  /** False when the pass was skipped because no site can send hits. */
  readonly ran: boolean
  readonly outcomes: readonly {
    readonly source: CrawlerRangeSourceKey
    readonly status: CrawlerRangeFetchStatus
    readonly prefixes: number
  }[]
}

/** Reads a body up to the cap, so a hostile or broken file costs one buffer. */
export async function readCapped(
  response: Response,
  maxBytes = CRAWLER_RANGE_FILE_MAX_BYTES,
): Promise<string | null> {
  const declared = Number(response.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > maxBytes) return null
  const reader = response.body?.getReader()
  if (reader === undefined) {
    const text = await response.text()
    return text.length > maxBytes ? null : text
  }
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function fetchOne(
  deps: CrawlerRangeRefreshDeps,
  source: CrawlerRangeSourceKey,
): Promise<{ status: CrawlerRangeFetchStatus; prefixes: number }> {
  const fetchImpl = deps.fetchImpl ?? fetch
  const now = deps.now ?? (() => new Date())
  const { url } = CRAWLER_RANGE_SOURCES[source]

  const fail = async (status: Exclude<CrawlerRangeFetchStatus, 'ok'>) => {
    await recordCrawlerRangeFailure(deps.db, { source, error: status, attemptedAt: now() })
    return { status, prefixes: 0 }
  }

  let body: string | null
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      // Never followed off the vendor's host: a redirect to somewhere else is
      // not the vendor's list, whatever it contains.
      redirect: 'error',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (!response.ok) return await fail('unavailable')
    body = await readCapped(response)
  } catch {
    return await fail('unavailable')
  }
  if (body === null) return await fail('too_large')

  let document: unknown
  try {
    document = JSON.parse(body)
  } catch {
    return await fail('unparseable')
  }
  const parsed = parseCrawlerRangeFile(document)
  if (parsed === null) return await fail('unparseable')

  await storeCrawlerRanges(deps.db, {
    source,
    prefixes: parsed.prefixes,
    creationTime: parsed.creationTime,
    fetchedAt: now(),
  })
  return { status: 'ok', prefixes: parsed.prefixes.length }
}

export async function refreshCrawlerRangesOnce(
  deps: CrawlerRangeRefreshDeps,
): Promise<CrawlerRangeRefreshResult> {
  const wanted = await (deps.hasIngestKeys ?? (() => hasLiveServerIngestKey(deps.db)))()
  if (!wanted) return { ran: false, outcomes: [] }

  const outcomes: CrawlerRangeRefreshResult['outcomes'][number][] = []
  // One at a time. Twenty small files once a day is not worth a burst, and a
  // sequential pass means one slow vendor delays the rest instead of being
  // raced by them for the pool.
  for (const source of CRAWLER_RANGE_SOURCE_KEYS) {
    let outcome: { status: CrawlerRangeFetchStatus; prefixes: number }
    try {
      outcome = await fetchOne(deps, source)
    } catch (err) {
      // The fetch reports its own failures; this is Postgres refusing the
      // write. Logged per source and the pass carries on.
      deps.logger.warn('crawler_range_store_failed', { source, err, retryable: true })
      outcome = { status: 'unavailable', prefixes: 0 }
    }
    deps.metrics.increment(WORKER_METRICS.crawlerRangeFetch, { source, status: outcome.status })
    if (outcome.status !== 'ok') {
      deps.logger.warn('crawler_range_refresh_failed', {
        source,
        status: outcome.status,
        // The next pass tries again and the stored list keeps serving until
        // it is a week old.
        retryable: true,
      })
    }
    outcomes.push({ source, ...outcome })
  }

  deps.logger.info('crawler_ranges_refreshed', {
    sources: outcomes.length,
    ok: outcomes.filter((outcome) => outcome.status === 'ok').length,
    prefixes: outcomes.reduce((total, outcome) => total + outcome.prefixes, 0),
  })
  return { ran: true, outcomes }
}

export interface CrawlerRangeRefreshLoop {
  stop(): Promise<void>
}

/**
 * How often the loop looks, as distinct from how often it fetches.
 *
 * The first `server_ingest` key may be minted any time after the worker
 * boots, and a crawler hit is judged once, at ingest, by the ranges the
 * collector holds then — the address is never kept, so a hit stored `unknown`
 * because no list had arrived yet stays `unknown`. So until a pass has run the
 * loop asks every minute whether a key exists (one indexed `LIMIT 1`), and
 * fetches as soon as one does. After that it wakes hourly and fetches when a
 * day has passed since the last pass that ran.
 */
const CHECK_INTERVAL_MS = 60 * 60 * 1000
const FIRST_KEY_CHECK_INTERVAL_MS = 60 * 1000

export function startCrawlerRangeRefresh(deps: CrawlerRangeRefreshDeps): CrawlerRangeRefreshLoop {
  return startRangeRefreshLoop(
    deps,
    () => refreshCrawlerRangesOnce(deps),
    'crawler_range_tick_failed',
  )
}

export function startRangeRefreshLoop(
  deps: CrawlerRangeRefreshDeps,
  refresh: () => Promise<{ ran: boolean; retry?: boolean; oldest?: number }>,
  failureMessage: string,
): CrawlerRangeRefreshLoop {
  const intervalMs = deps.intervalMs ?? CRAWLER_RANGE_REFRESH_INTERVAL_MS
  const now = deps.now ?? (() => new Date())
  let running = false
  let stopped = false
  let lastRanAtMs: number | null = null
  let retryMs = 0

  const tick = async (): Promise<void> => {
    if (running || stopped) return
    if (lastRanAtMs !== null && now().getTime() - lastRanAtMs < intervalMs) return
    running = true
    try {
      const result = await refresh()
      // A partial pass retries only the failed files, with a bounded delay.
      // A successful retry must not postpone the other sources' next refresh.
      retryMs = result.retry ? Math.min(CHECK_INTERVAL_MS, retryMs ? retryMs * 2 : 5 * 60_000) : 0
      if (result.ran) lastRanAtMs = result.oldest ?? now().getTime()
    } catch (err) {
      deps.logger.error(failureMessage, { err, retryable: true })
    } finally {
      running = false
    }
  }

  // Deferred off the boot path, like the ECB loop: twenty slow hosts must not
  // delay the health endpoint binding. Each wake is scheduled after the last
  // one finishes, at the short interval until a pass has run.
  let timer: ReturnType<typeof setTimeout> | undefined
  const schedule = (delayMs: number): void => {
    if (stopped) return
    timer = setTimeout(() => {
      void tick().finally(() => {
        schedule(
          Math.min(
            retryMs || (lastRanAtMs === null ? FIRST_KEY_CHECK_INTERVAL_MS : CHECK_INTERVAL_MS),
            intervalMs,
          ),
        )
      })
    }, delayMs)
    timer.unref()
  }
  schedule(0)

  return {
    async stop() {
      stopped = true
      clearTimeout(timer)
      while (running) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    },
  }
}
