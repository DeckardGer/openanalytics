import {
  CRAWLER_RANGE_MAX_AGE_MS,
  createCrawlerVerifier,
  type CrawlerVerifier,
} from '@openanalytics/domain'
import { listCrawlerRanges, type Database } from '@openanalytics/postgres'

/**
 * The published crawler ranges, as the collector holds them.
 *
 * The worker refreshes the vendors' range files into Postgres once a day
 * (`apps/worker/src/crawlers/range-refresh.ts`); this is the read side: one
 * small query every few minutes, compiled into a matcher that every crawler
 * hit is judged against in memory.
 *
 * **It never fails a request and never makes one wait on Postgres twice.**
 * The first caller waits for the first load; after that every caller gets the
 * verifier in hand and a stale one is refreshed in the background. A load that
 * throws keeps the previous verifier — until that copy is itself older than
 * `CRAWLER_RANGE_MAX_AGE_MS`, at which point it is replaced by an empty one
 * and every verdict becomes `unknown`. The direction is deliberate: with no
 * current evidence the honest answer is "not checked", never "spoofed".
 */

export interface CrawlerRangeStore {
  current(): Promise<CrawlerVerifier>
}

export interface CrawlerRangeStoreOptions {
  readonly db: Database
  /** How long a loaded set is served before a background reload. */
  readonly ttlMs?: number
  readonly now?: () => number
  /** Called when a load fails, so the caller can count it. */
  readonly onError?: (error: unknown) => void
}

/** Five minutes: the lists change daily at most, and a new one is not urgent. */
export const CRAWLER_RANGE_STORE_TTL_MS = 5 * 60 * 1000

/**
 * Half a minute while the store holds no list at all. On a fresh install the
 * first one arrives minutes after the first server-ingest key, and every hit
 * judged before it reaches here is `unknown` for good (the address is not
 * kept), so the wait for it is short. One small query per half minute, only
 * on an install with nothing loaded.
 */
export const CRAWLER_RANGE_STORE_EMPTY_TTL_MS = 30 * 1000

export function createCrawlerRangeStore(options: CrawlerRangeStoreOptions): CrawlerRangeStore {
  const ttlMs = options.ttlMs ?? CRAWLER_RANGE_STORE_TTL_MS
  const emptyTtlMs = Math.min(ttlMs, CRAWLER_RANGE_STORE_EMPTY_TTL_MS)
  const now = options.now ?? Date.now

  let verifier: CrawlerVerifier | null = null
  let loadedAtMs = 0
  let lastSuccessMs = 0
  let inFlight: Promise<void> | null = null

  const empty = (): CrawlerVerifier => createCrawlerVerifier([], { now: new Date(now()) })

  const load = (): Promise<void> => {
    inFlight ??= (async () => {
      try {
        const rows = await listCrawlerRanges(options.db)
        verifier = createCrawlerVerifier(rows, { now: new Date(now()) })
        lastSuccessMs = now()
      } catch (error) {
        options.onError?.(error)
        if (verifier === null || now() - lastSuccessMs > CRAWLER_RANGE_MAX_AGE_MS) {
          verifier = empty()
        }
      } finally {
        // Stamped on failure too, so a Postgres outage costs one attempt per
        // TTL rather than one per request.
        loadedAtMs = now()
        inFlight = null
      }
    })()
    return inFlight
  }

  return {
    async current(): Promise<CrawlerVerifier> {
      if (verifier === null) {
        await load()
      } else if (now() - loadedAtMs > (verifier.loadedSources.length === 0 ? emptyTtlMs : ttlMs)) {
        void load()
      }
      return verifier ?? empty()
    },
  }
}
