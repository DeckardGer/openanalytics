import { createRecordingMetrics } from '@openanalytics/observability'
import type { Database } from '@openanalytics/postgres'
import type * as PostgresModule from '@openanalytics/postgres'
import { createCapturedLogger } from '@openanalytics/testkit'
import { expect, it, vi } from 'vitest'
import { startDatacenterRefresh } from '../../apps/worker/src/datacenter-refresh.ts'
import { createDatacenterStore } from '../../apps/collector/src/datacenters.ts'

const publish = vi.hoisted(() => vi.fn(async (_db: Database, _enabled: boolean) => undefined))
vi.mock('@openanalytics/postgres', async (original) => ({
  ...(await original<typeof PostgresModule>()),
  setDatacenterRefreshEnabled: publish,
  needsDatacenterRanges: async () => true,
  datacenterFetchTimes: async () => new Map(),
  recordCrawlerRangeFailure: async () => undefined,
}))

it('retries failed downloads within an hour, backing off between attempts', async () => {
  vi.useFakeTimers()
  const calls: number[] = []
  const loop = startDatacenterRefresh({
    db: {} as Database,
    logger: createCapturedLogger().logger,
    metrics: createRecordingMetrics(),
    fetchImpl: async (url) => {
      if (String(url).includes('amazonaws')) calls.push(Date.now())
      throw new Error('timeout')
    },
  })
  try {
    await vi.advanceTimersByTimeAsync(59 * 60_000)
    expect(calls.map((t) => (t - calls[0]!) / 60_000)).toEqual([0, 5, 15, 35])
  } finally {
    await loop.stop()
    vi.useRealTimers()
  }
})

const day = 86400000
it.each(['dc-apple', 'dc-aws-exempt'])(
  'fails open as soon as %s expires even during a database outage',
  async (exception) => {
    let time = 6 * day
    const store = createDatacenterStore({
      now: () => time,
      load: async () => {
        if (time >= 7 * day) throw new Error('offline')
        return ['dc-vultr', 'dc-apple', 'dc-aws-exempt'].map((source) => ({
          source,
          fetchedAt: new Date(source === exception ? 0 : time),
          prefixes: [source === 'dc-vultr' ? '45.32.0.0/21' : '192.0.2.0/24'],
        }))
      },
    })
    await store.refresh()
    expect(store.matches('45.32.0.1')).toBe('vultr')
    time = 7 * day
    await store.refresh()
    expect(store.matches('45.32.0.1')).toBeNull()
  },
)

it('credits AWS ahead of an overlapping DB-IP range even when DB-IP loads first', async () => {
  const fetchedAt = new Date()
  const store = createDatacenterStore({
    load: async () => [
      { source: 'dc-dbip', fetchedAt, prefixes: ['3.5.140.0/22'] },
      { source: 'dc-aws', fetchedAt, prefixes: ['3.5.140.0/24'] },
      { source: 'dc-apple', fetchedAt, prefixes: ['192.0.2.0/24'] },
      { source: 'dc-aws-exempt', fetchedAt, prefixes: ['192.0.2.0/24'] },
    ],
  })
  await store.refresh()
  expect(store.matches('3.5.140.1')).toBe('aws')
  expect(store.matches('3.5.141.1')).toBe('dbip')
})

it('expires only the old hosting source and counts it by source', async () => {
  let time = 6 * day
  const metrics = createRecordingMetrics()
  const store = createDatacenterStore({
    now: () => time,
    metrics,
    load: async () => [
      { source: 'dc-gcp', fetchedAt: new Date(0), prefixes: ['198.51.100.0/24'] },
      { source: 'dc-vultr', fetchedAt: new Date(6 * day), prefixes: ['45.32.0.0/21'] },
      { source: 'dc-apple', fetchedAt: new Date(6 * day), prefixes: ['192.0.2.0/24'] },
      { source: 'dc-aws-exempt', fetchedAt: new Date(6 * day), prefixes: ['192.0.2.0/24'] },
    ],
  })
  await store.refresh()
  expect(store.matches('198.51.100.1')).toBe('gcp')
  time = 7 * day
  expect(store.matches('198.51.100.1')).toBe(false)
  expect(store.matches('45.32.0.1')).toBe('vultr')
  await store.refresh()
  expect(metrics.recorded).toContainEqual(
    expect.objectContaining({
      name: 'collector_datacenter_source_degraded',
      labels: { source: 'gcp' },
    }),
  )
})

it('keeps the split catch-all guard with room for the expanded IPv6 list', async () => {
  const { isSafeHostingList } = await import('@openanalytics/domain')
  expect(
    isSafeHostingList(Array.from({ length: 24 }, (_, i) => `2001:${(i * 16).toString(16)}::/28`)),
  ).toBe(true)
  expect(
    isSafeHostingList(Array.from({ length: 64 }, (_, i) => `2001:${(i * 16).toString(16)}::/28`)),
  ).toBe(false)
  expect(isSafeHostingList(Array.from({ length: 50001 }, () => '192.0.2.1/32'))).toBe(false)
})

it('parses a mapped address once across multiple indexes', async () => {
  const { createIpRangeMatcher, parseClientAddress } = await import('@openanalytics/domain')
  const address = parseClientAddress('[::ffff:192.0.2.7]:443')!
  expect(createIpRangeMatcher(['192.0.2.0/24']).matchesParsed(address)).toBe(true)
  expect(createIpRangeMatcher(['192.0.2.8/29']).matchesParsed(address)).toBe(false)
})

it('rejects an oversized CSV line even if split across chunks', async () => {
  const { readFeedLines } = await import('../../apps/worker/src/datacenter-csv.ts')
  const response = new Response(
    new ReadableStream({
      start(controller) {
        for (let i = 0; i < 5; i++) controller.enqueue(Buffer.from('x'.repeat(1024)))
        controller.close()
      },
    }),
  )
  await expect(readFeedLines(response, 6, false, () => {})).rejects.toThrow('oversized row')
})

it('retries publishing the disabled state off the boot path without downloading', async () => {
  vi.useFakeTimers()
  publish.mockClear().mockRejectedValueOnce(new Error('database temporarily offline'))
  const fetchImpl = vi.fn(async () => new Response(''))
  const db = {} as Database
  const loop = startDatacenterRefresh(
    {
      db,
      logger: createCapturedLogger().logger,
      metrics: createRecordingMetrics(),
      fetchImpl,
    },
    false,
  )
  try {
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(publish.mock.calls).toEqual([
      [db, false],
      [db, false],
    ])
  } finally {
    await loop.stop()
    vi.useRealTimers()
  }
})
