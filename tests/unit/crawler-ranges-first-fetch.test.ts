import type { StoredCrawlerRanges } from '@openanalytics/domain'
import { createRecordingMetrics, type Metrics } from '@openanalytics/observability'
import type { Database } from '@openanalytics/postgres'
import type * as PostgresModule from '@openanalytics/postgres'
import { createCapturedLogger } from '@openanalytics/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * The first crawler verdicts on a fresh install.
 *
 * A hit's verdict is decided once, at ingest, from the vendor ranges the
 * collector holds then, and the address it was judged by is never kept, so a
 * hit stored `unknown` stays `unknown`. On a fresh install there are no
 * ranges until the worker's first pass, and that pass waits for the first
 * server-ingest key. Everything between the key and the ranges reaching the
 * collector is therefore `unknown` for good, so that gap has to be short: the
 * worker notices a new key within a minute, and a collector that holds no
 * ranges at all looks again within half a minute.
 */

const stored: { rows: StoredCrawlerRanges[]; loads: number } = { rows: [], loads: 0 }

vi.mock('@openanalytics/postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof PostgresModule>()
  return {
    ...actual,
    listCrawlerRanges: async () => {
      stored.loads += 1
      return stored.rows
    },
    recordCrawlerRangeFailure: async () => undefined,
    storeCrawlerRanges: async () => undefined,
  }
})

const { startCrawlerRangeRefresh } = await import('../../apps/worker/src/crawlers/range-refresh.ts')
const { createCrawlerRangeStore } = await import('../../apps/collector/src/crawler-range-store.ts')

afterEach(() => {
  vi.useRealTimers()
  stored.rows = []
  stored.loads = 0
})

describe('the worker after the first server-ingest key', () => {
  it('fetches the ranges within a minute or two, not the next hour', async () => {
    vi.useFakeTimers()
    let keyExists = false
    const fetched: string[] = []
    const loop = startCrawlerRangeRefresh({
      db: {} as Database,
      logger: createCapturedLogger().logger,
      metrics: createRecordingMetrics() as Metrics,
      hasIngestKeys: async () => keyExists,
      fetchImpl: async (input) => {
        fetched.push(String(input))
        return new Response('nope', { status: 503 })
      },
    })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(fetched).toEqual([])

    // The operator mints the install's first server-ingest key.
    keyExists = true
    await vi.advanceTimersByTimeAsync(90_000)
    expect(fetched.length).toBeGreaterThan(0)
    await loop.stop()
  })
})

describe('the collector before the first ranges arrive', () => {
  it('looks again within half a minute while it holds none', async () => {
    let nowMs = Date.parse('2026-12-16T12:00:00.000Z')
    const store = createCrawlerRangeStore({ db: {} as Database, now: () => nowMs })
    expect((await store.current()).loadedSources).toEqual([])

    // The worker's first pass lands.
    stored.rows = [
      { source: 'openai-gptbot', prefixes: ['132.196.86.0/24'], fetchedAt: new Date(nowMs) },
    ]
    nowMs += 31_000
    await store.current()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect((await store.current()).loadedSources).toEqual(['openai-gptbot'])
  })

  it('keeps its five-minute reload once it holds a list', async () => {
    let nowMs = Date.parse('2026-12-16T12:00:00.000Z')
    stored.rows = [
      { source: 'openai-gptbot', prefixes: ['132.196.86.0/24'], fetchedAt: new Date(nowMs) },
    ]
    const store = createCrawlerRangeStore({ db: {} as Database, now: () => nowMs })
    await store.current()
    nowMs += 60_000
    await store.current()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(stored.loads).toBe(1)
  })
})
