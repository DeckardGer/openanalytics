import type * as PostgresModule from '@openanalytics/postgres'
import type {
  Database,
  SearchConsoleConnectionRecord,
  SearchConsoleSyncIdentity,
} from '@openanalytics/postgres'
import type {
  SearchConsoleDatasetWrite,
  SearchConsoleRowInsert,
  SearchConsoleStore,
} from '@openanalytics/clickhouse'
import {
  createCredentialVault,
  createGoogleSearchConsoleClient,
  type GoogleSearchConsoleClient,
  type SearchAnalyticsInput,
  type SearchAnalyticsResult,
} from '@openanalytics/integrations'
import { searchConsoleCredentialAad, type SearchConsoleError } from '@openanalytics/domain'
import type { Metrics } from '@openanalytics/observability'
import { createCapturedLogger } from '@openanalytics/testkit'
import type { SearchConsoleFence } from '../../apps/worker/src/search-console/sync.ts'
import { randomBytes } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  GSC_ACCESS_TOKEN,
  GSC_CLIENT_SECRET,
  GSC_REFRESH_TOKEN,
  GSC_SECRETS,
  invalidGrantResponse,
  queryResponse,
  quotaExceededResponse,
  tokenRefreshResponse,
  totalsResponse,
} from '../support/google-search-console-fixtures.ts'

/**
 * The Google Search Console sync (Postgres 0053, ClickHouse 0032): the days it
 * reads, what it writes and in what grain, how the stored range moves, what it
 * records for each failure, how it backs off, and that no token ever reaches a
 * log line.
 */

const vault = createCredentialVault(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
)
// 20:00 UTC on 15 Dec is 12:00 on 15 Dec in Los Angeles.
const NOW = new Date('2026-12-15T20:00:00.000Z')
const MINUTE = 60_000
const HOUR = 3_600_000
const PROPERTY = 'sc-domain:example.com'

type Advance = SearchConsoleSyncIdentity & {
  syncedThrough: string
  backfillCursor: string
  backfillComplete: boolean
}
type Recorded = SearchConsoleSyncIdentity & {
  at: Date
  error: SearchConsoleError | null
  nextSyncAt: Date
}

const state = {
  due: [] as SearchConsoleConnectionRecord[],
  dueArgs: [] as { includeUndecryptable?: boolean }[],
  advances: [] as Advance[],
  records: [] as Recorded[],
  /** The connection changed while the sync ran. */
  superseded: false,
}

vi.mock('@openanalytics/postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof PostgresModule>()
  return {
    ...actual,
    listDueSearchConsoleConnections: async (
      _db: unknown,
      input: { includeUndecryptable?: boolean },
    ) => {
      state.dueArgs.push(input)
      return state.due
    },
    advanceSearchConsoleRange: async (_db: unknown, input: Advance) => {
      if (state.superseded) return false
      state.advances.push(input)
      return true
    },
    recordSearchConsoleSync: async (_db: unknown, input: Recorded) => {
      state.records.push(input)
      return true
    },
  }
})

const { syncSearchConsoleOnce } = await import('../../apps/worker/src/search-console/sync.ts')

function connection(overrides: Partial<SearchConsoleConnectionRecord> = {}) {
  const siteId = overrides.siteId ?? '11111111-1111-4111-8111-111111111111'
  const encrypted = vault.encrypt(GSC_REFRESH_TOKEN, searchConsoleCredentialAad({ siteId }))
  return {
    siteId,
    property: PROPERTY,
    permissionLevel: 'siteOwner',
    encryptedRefreshToken: encrypted.stored,
    keyVersion: encrypted.keyVersion,
    authorizedByUserId: '22222222-2222-4222-8222-222222222222',
    status: 'active',
    connectedAt: new Date('2026-12-01T00:00:00.000Z'),
    nextSyncAt: new Date('2026-12-15T00:00:00.000Z'),
    lastAttemptedAt: null,
    lastSyncedAt: null,
    syncedThrough: null,
    backfillCursor: null,
    backfillComplete: false,
    lastError: null,
    ...overrides,
  } satisfies SearchConsoleConnectionRecord
}

/** A fake Google: the probe sees data through 12 Dec, and every day has one query row. */
function google(
  overrides: {
    refresh?: Awaited<ReturnType<GoogleSearchConsoleClient['refreshAccessToken']>>
    query?: (input: SearchAnalyticsInput) => SearchAnalyticsResult | null
  } = {},
) {
  const calls: SearchAnalyticsInput[] = []
  const refreshed: string[] = []
  const impl: GoogleSearchConsoleClient = {
    exchangeCode: async () => {
      throw new Error('the worker never exchanges a code')
    },
    listProperties: async () => {
      throw new Error('the worker never lists properties')
    },
    revoke: async () => {
      throw new Error('the worker never revokes')
    },
    refreshAccessToken: async (token) => {
      refreshed.push(token)
      return overrides.refresh ?? { ok: true, accessToken: GSC_ACCESS_TOKEN }
    },
    query: async (input) => {
      calls.push(input)
      const custom = overrides.query?.(input)
      if (custom) return custom
      if (input.dataset === 'totals' && input.startDate !== input.endDate) {
        return {
          ok: true,
          rows: [
            {
              date: '2026-12-11',
              query: '',
              page: '',
              country: '',
              device: '',
              clicks: 1,
              impressions: 2,
              position: 3,
            },
            {
              date: '2026-12-12',
              query: '',
              page: '',
              country: '',
              device: '',
              clicks: 1,
              impressions: 2,
              position: 3,
            },
          ],
          skipped: 0,
          pages: 1,
          capped: false,
        }
      }
      return {
        ok: true,
        rows:
          input.dataset === 'query'
            ? [
                {
                  date: input.startDate,
                  query: 'q',
                  page: '',
                  country: '',
                  device: '',
                  clicks: 5,
                  impressions: 50,
                  position: 2.5,
                },
              ]
            : [],
        skipped: 0,
        pages: 1,
        capped: false,
      }
    },
  }
  return { impl, calls, refreshed }
}

/** What the fence and the store were asked, in order, across one test. */
const timeline: string[] = []
const fenceState = {
  /** Sites whose lease somebody else holds. */
  busy: new Set<string>(),
  /** Sites being deleted, or whose connection is gone or replaced. */
  gone: new Set<string>(),
  holds: [] as { siteId: string; ttlMs: number }[],
}
const fence: SearchConsoleFence = {
  hold: async (siteId, ttlMs) => {
    fenceState.holds.push({ siteId, ttlMs })
    const held = !fenceState.busy.has(siteId)
    timeline.push(`${held ? 'hold' : 'refused'}:${siteId.slice(0, 1)}`)
    return held
  },
  live: async (identity) => {
    timeline.push(`live:${identity.siteId.slice(0, 1)}`)
    return !fenceState.gone.has(identity.siteId)
  },
  release: async (siteId) => {
    timeline.push(`release:${siteId.slice(0, 1)}`)
  },
}

function recordingStore(fail: Error | null = null) {
  const inserts: SearchConsoleRowInsert[][] = []
  const caps: number[] = []
  /** Every (dataset, day) written, with or without rows. */
  const writes: SearchConsoleDatasetWrite[] = []
  const store: SearchConsoleStore = {
    writeDataset: async (write, options) => {
      if (fail !== null) throw fail
      timeline.push(`insert:${write.siteId.slice(0, 1)}`)
      writes.push(write)
      if (write.rows.length > 0) inserts.push([...write.rows])
      if (options?.maxExecutionSeconds !== undefined) caps.push(options.maxExecutionSeconds)
      return { token: 't' }
    },
    insertRows: async () => {
      throw new Error('the worker writes whole datasets')
    },
    close: async () => {},
  }
  return { store, inserts, caps, writes }
}

function recordingMetrics() {
  const increments: { name: string; labels: Record<string, string> | undefined }[] = []
  const metrics = {
    increment: (name: string, labels?: Record<string, string>) => {
      increments.push({ name, labels })
    },
    gauge: () => {},
    observe: () => {},
  } as unknown as Metrics
  return { metrics, increments }
}

function deps(
  client: GoogleSearchConsoleClient,
  store: SearchConsoleStore,
  extra: { daysPerSync?: number; backoff?: { until: number } } = {},
) {
  const captured = createCapturedLogger()
  const { metrics, increments } = recordingMetrics()
  return {
    deps: {
      db: {} as Database,
      logger: captured.logger,
      metrics,
      client,
      store,
      fence,
      vault,
      // The lease is asked for again at once in a test: nothing to wait out.
      leaseWaitMs: 0,
      now: () => NOW,
      ...extra,
    },
    captured,
    increments,
  }
}

function noSecretIn(value: unknown) {
  const text = JSON.stringify(value)
  for (const secret of GSC_SECRETS) expect(text).not.toContain(secret)
  expect(text).not.toContain('SeCrEt')
  expect(text).not.toContain(PROPERTY)
}

beforeEach(() => {
  state.due = []
  state.dueArgs = []
  state.advances = []
  state.records = []
  state.superseded = false
  timeline.length = 0
  fenceState.busy.clear()
  fenceState.gone.clear()
  fenceState.holds = []
})

describe('a first sync', () => {
  it('probes ten Pacific days, then reads every dataset of each day back from the newest final one', async () => {
    state.due = [connection()]
    const g = google()
    const s = recordingStore()
    const { deps: d, increments } = deps(g.impl, s.store, { daysPerSync: 2 })

    const result = await syncSearchConsoleOnce(d)

    expect(result).toEqual({ sites: 1, failed: 0, days: 2 })
    expect(g.refreshed).toEqual([GSC_REFRESH_TOKEN])
    expect(g.calls[0]).toMatchObject({
      property: PROPERTY,
      dataset: 'totals',
      startDate: '2026-12-05',
      endDate: '2026-12-15',
    })
    // Six datasets for 12 Dec, then six for 11 Dec, one day per request.
    expect(g.calls.slice(1).map((c) => `${c.startDate}:${c.endDate}:${c.dataset}`)).toEqual([
      '2026-12-12:2026-12-12:totals',
      '2026-12-12:2026-12-12:query',
      '2026-12-12:2026-12-12:page',
      '2026-12-12:2026-12-12:query_page',
      '2026-12-12:2026-12-12:country',
      '2026-12-12:2026-12-12:device',
      '2026-12-11:2026-12-11:totals',
      '2026-12-11:2026-12-11:query',
      '2026-12-11:2026-12-11:page',
      '2026-12-11:2026-12-11:query_page',
      '2026-12-11:2026-12-11:country',
      '2026-12-11:2026-12-11:device',
    ])
    // One insert per non-empty (dataset, day), every row at the sync's generation.
    expect(s.inserts.map((rows) => rows.map((r) => [r.dataset, r.date, r.query]))).toEqual([
      [['query', '2026-12-12', 'q']],
      [['query', '2026-12-11', 'q']],
    ])
    expect(new Set(s.inserts.flat().map((r) => r.generation))).toEqual(new Set([NOW.getTime()]))
    expect(s.inserts[0]?.[0]).toMatchObject({
      site_id: '11111111-1111-4111-8111-111111111111',
      property: PROPERTY,
      clicks: 5,
      impressions: 50,
      position: 2.5,
      written_at: '2026-12-15 20:00:00.000',
    })
    // The run grows one whole day at a time, newest first.
    expect(
      state.advances.map((a) => [a.syncedThrough, a.backfillCursor, a.backfillComplete]),
    ).toEqual([
      ['2026-12-12', '2026-12-12', false],
      ['2026-12-12', '2026-12-11', false],
    ])
    // History is left, so it comes back after one load-quota chunk.
    expect(state.records).toHaveLength(1)
    expect(state.records[0]).toMatchObject({ error: null })
    expect(state.records[0]?.nextSyncAt.getTime()).toBe(NOW.getTime() + 10 * MINUTE)
    expect(increments).toContainEqual({
      name: 'worker_search_console_sync',
      labels: { status: 'backfilling' },
    })
  })

  it('anchors ten days back when the probe finds no data at all', async () => {
    state.due = [connection()]
    const g = google({
      query: (input) =>
        input.startDate !== input.endDate
          ? { ok: true, rows: [], skipped: 0, pages: 1, capped: false }
          : null,
    })
    const { deps: d } = deps(g.impl, recordingStore().store, { daysPerSync: 1 })
    await syncSearchConsoleOnce(d)
    expect(state.advances[0]).toMatchObject({
      syncedThrough: '2026-12-05',
      backfillCursor: '2026-12-05',
    })
  })
})

describe('a routine sync', () => {
  it('reads the days after the stored run first, then history, and is due in six hours once both are done', async () => {
    state.due = [
      connection({
        syncedThrough: '2026-12-11',
        backfillCursor: '2025-08-16',
        lastSyncedAt: new Date('2026-12-14T00:00:00.000Z'),
      }),
    ]
    const g = google()
    const { deps: d, increments } = deps(g.impl, recordingStore().store)
    await syncSearchConsoleOnce(d)
    const days = [...new Set(g.calls.slice(1).map((c) => c.startDate))]
    expect(days).toEqual(['2026-12-12', '2025-08-15'])
    expect(
      state.advances.map((a) => [a.syncedThrough, a.backfillCursor, a.backfillComplete]),
    ).toEqual([
      ['2026-12-12', '2025-08-16', false],
      ['2026-12-12', '2025-08-15', true],
    ])
    expect(state.records[0]?.nextSyncAt.getTime()).toBe(NOW.getTime() + 6 * HOUR)
    expect(increments).toContainEqual({
      name: 'worker_search_console_sync',
      labels: { status: 'ok' },
    })
  })

  it('stops, without recording, when the connection changed under it', async () => {
    state.due = [connection()]
    state.superseded = true
    const g = google()
    const { deps: d, increments } = deps(g.impl, recordingStore().store, { daysPerSync: 3 })
    await syncSearchConsoleOnce(d)
    expect(state.records).toEqual([])
    // It stopped after the first day it could not record.
    expect(new Set(g.calls.slice(1).map((c) => c.startDate))).toEqual(new Set(['2026-12-12']))
    expect(increments).toContainEqual({
      name: 'worker_search_console_sync',
      labels: { status: 'superseded' },
    })
  })
})

describe('a read that returns nothing', () => {
  // Google has no rows for a dataset of a day: no countries on a quiet day,
  // or nothing at all once a property lost its traffic. That is an answer, and
  // it has to replace what an earlier read of the same day stored.
  it('is still written, at this sync’s generation, for every dataset of the day', async () => {
    state.due = [connection()]
    const { store, writes } = recordingStore()
    const { deps: d } = deps(google().impl, store, { daysPerSync: 1 })

    await syncSearchConsoleOnce(d)

    expect(writes.map((write) => [write.dataset, write.rows.length])).toEqual([
      ['totals', 0],
      ['query', 1],
      ['page', 0],
      ['query_page', 0],
      ['country', 0],
      ['device', 0],
    ])
    expect(new Set(writes.map((write) => write.generation))).toEqual(new Set([NOW.getTime()]))
    expect(new Set(writes.map((write) => write.date))).toEqual(new Set(['2026-12-12']))
    expect(state.advances).toHaveLength(1)
  })
})

describe('a site deletion', () => {
  const A = '11111111-1111-4111-8111-111111111111'
  const B = '22222222-2222-4222-8222-222222222222'

  // The tick lists its connections once and works them one after another. A
  // site deleted while the worker is busy with the one before it can have had
  // its ClickHouse rows purged by the time the worker reaches it, and rows
  // written then outlive the site: nothing deletes them again.
  it('writes nothing for a site deleted while the worker was busy with the one before it', async () => {
    state.due = [connection({ siteId: A }), connection({ siteId: B })]
    const g = google({
      query: (input) => {
        // B's deletion starts, and finishes, while A is still being read.
        if (input.startDate === input.endDate) fenceState.gone.add(B)
        return null
      },
    })
    const { store, inserts } = recordingStore()
    const { deps: d, increments } = deps(g.impl, store, { daysPerSync: 1 })

    const result = await syncSearchConsoleOnce(d)

    expect(inserts.flat().map((row) => row.site_id)).toEqual([A])
    expect(state.advances.map((advance) => advance.siteId)).toEqual([A])
    // Nothing is recorded for B either: its connection row is gone.
    expect(state.records.map((record) => record.siteId)).toEqual([A])
    expect(result).toEqual({ sites: 2, failed: 0, days: 1 })
    expect(increments).toContainEqual({
      name: 'worker_search_console_sync',
      labels: { status: 'superseded' },
    })
  })

  it('asks whether the site is still live under its lease, immediately before every insert', async () => {
    state.due = [connection({ siteId: A })]
    const { store, inserts, caps } = recordingStore()
    const { deps: d } = deps(google().impl, store, { daysPerSync: 1 })

    await syncSearchConsoleOnce(d)

    expect(inserts).toHaveLength(1)
    // Each write is hold, live, (insert), release; the one dataset with rows:
    const at = timeline.indexOf('insert:1')
    expect(timeline.slice(at - 2, at + 2)).toEqual(['hold:1', 'live:1', 'insert:1', 'release:1'])
    // No insert outside a lease, and no lease left held.
    expect(timeline.filter((e) => e === 'hold:1')).toHaveLength(
      timeline.filter((e) => e === 'release:1').length,
    )
    // The insert is capped at half the lease, so it cannot still be writing
    // when a deletion takes a lease this sync no longer holds.
    expect(fenceState.holds.every((hold) => hold.ttlMs === fenceState.holds[0]!.ttlMs)).toBe(true)
    expect(caps[0]! * 1000 * 2).toBeLessThanOrEqual(fenceState.holds[0]!.ttlMs)
  })

  it('stops a site in the middle of a sync once its deletion starts', async () => {
    state.due = [connection({ siteId: A })]
    let days = 0
    const g = google({
      query: (input) => {
        if (input.startDate === input.endDate && input.dataset === 'totals') {
          days += 1
          if (days === 2) fenceState.gone.add(A)
        }
        return null
      },
    })
    const { store, inserts } = recordingStore()
    const { deps: d } = deps(g.impl, store, { daysPerSync: 5 })

    const result = await syncSearchConsoleOnce(d)

    expect(inserts).toHaveLength(1)
    expect(state.advances).toHaveLength(1)
    expect(state.records).toEqual([])
    expect(result).toEqual({ sites: 1, failed: 0, days: 1 })
  })

  it('leaves a site whose lease is held for the next tick, writing and recording nothing', async () => {
    state.due = [connection({ siteId: A })]
    fenceState.busy.add(A)
    const { store, inserts } = recordingStore()
    const { deps: d, increments } = deps(google().impl, store, { daysPerSync: 1 })

    const result = await syncSearchConsoleOnce(d)

    expect(inserts).toEqual([])
    expect(state.advances).toEqual([])
    // Not recorded: `next_sync_at` is untouched, so the next tick lists it again.
    expect(state.records).toEqual([])
    expect(result).toEqual({ sites: 1, failed: 0, days: 0 })
    expect(increments).toContainEqual({
      name: 'worker_search_console_sync',
      labels: { status: 'deferred' },
    })
    expect(timeline).not.toContain('insert:1')
  })
})

describe('failures', () => {
  it('flips to needs_reconnect when Google refuses the refresh token (revoked, or a Testing app’s seven days)', async () => {
    state.due = [connection()]
    // The real client over a fake fetch, so the whole path from Google's
    // `invalid_grant` body to the recorded category is exercised.
    const fetchImpl = (async (url: string | URL | Request) => {
      if (String(url).includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify(invalidGrantResponse), { status: 400 })
      }
      throw new Error('no Search Analytics call after a refused refresh')
    }) as typeof fetch
    const client = createGoogleSearchConsoleClient(
      { clientId: 'client-1', clientSecret: GSC_CLIENT_SECRET },
      fetchImpl,
    )
    const { deps: d, captured, increments } = deps(client, recordingStore().store)

    const result = await syncSearchConsoleOnce(d)

    expect(result).toEqual({ sites: 1, failed: 1, days: 0 })
    expect(state.records).toEqual([
      expect.objectContaining({
        error: 'unauthorized',
        nextSyncAt: new Date(NOW.getTime() + 6 * HOUR),
      }),
    ])
    expect(increments).toContainEqual({
      name: 'worker_search_console_sync',
      labels: { status: 'unauthorized' },
    })
    expect(JSON.stringify(captured.lines)).toContain('token refresh responded 400 (invalid_grant)')
    noSecretIn(captured.lines)
    // The record names the property (it is the connection's identity), never a token.
    for (const secret of GSC_SECRETS) expect(JSON.stringify(state.records)).not.toContain(secret)
  })

  it('backs the whole loop off for fifteen minutes on a quota error, keeping the days already written', async () => {
    state.due = [connection(), connection({ siteId: '22222222-2222-4222-8222-222222222222' })]
    let dayCalls = 0
    const g = google({
      query: (input) => {
        if (input.startDate === input.endDate) dayCalls += 1
        // The second day's first dataset hits the load quota.
        return dayCalls === 7
          ? {
              ok: false,
              reason: 'rate_limited',
              detail: 'search analytics responded 429 (RESOURCE_EXHAUSTED)',
            }
          : null
      },
    })
    const backoff = { until: 0 }
    const { deps: d } = deps(g.impl, recordingStore().store, { daysPerSync: 5, backoff })

    const result = await syncSearchConsoleOnce(d)

    expect(result).toEqual({ sites: 1, failed: 1, days: 1 })
    expect(state.advances).toHaveLength(1)
    expect(state.records).toEqual([
      expect.objectContaining({
        error: 'rate_limited',
        nextSyncAt: new Date(NOW.getTime() + 15 * MINUTE),
      }),
    ])
    expect(backoff.until).toBe(NOW.getTime() + 15 * MINUTE)
    // While backing off, a tick calls nobody.
    const again = await syncSearchConsoleOnce(d)
    expect(again).toEqual({ sites: 0, failed: 0, days: 0 })
  })

  it('records an undecryptable token without calling Google, and keeps polling', async () => {
    state.due = [connection({ encryptedRefreshToken: 'k1.AAAA.BBBB' })]
    const g = google()
    const { deps: d } = deps(g.impl, recordingStore().store)
    await syncSearchConsoleOnce(d)
    expect(g.refreshed).toEqual([])
    expect(state.records[0]).toMatchObject({ error: 'credential_undecryptable' })
  })

  it('records a ClickHouse failure as a store failure and does not move the range', async () => {
    state.due = [connection()]
    const failure = Object.assign(new Error(`Not enough privileges ${GSC_ACCESS_TOKEN}`), {
      code: '497',
    })
    const { deps: d, captured, increments } = deps(google().impl, recordingStore(failure).store)
    await syncSearchConsoleOnce(d)
    expect(state.advances).toEqual([])
    expect(state.records[0]).toMatchObject({ error: 'invalid_response' })
    expect(increments).toContainEqual({
      name: 'worker_search_console_sync',
      labels: { status: 'store_failed' },
    })
    expect(JSON.stringify(captured.lines)).toContain('"clickhouse_code":"497"')
    noSecretIn(captured.lines)
  })

  it('never logs a token or the property across a whole run of real-client calls', async () => {
    state.due = [connection()]
    const responses = [
      { status: 200, body: tokenRefreshResponse },
      { status: 200, body: totalsResponse },
      { status: 200, body: totalsResponse },
      { status: 200, body: queryResponse },
      { status: 429, body: quotaExceededResponse },
    ]
    const fetchImpl = (async () => {
      const next = responses.shift() ?? { status: 500, body: {} }
      return new Response(JSON.stringify(next.body), { status: next.status })
    }) as typeof fetch
    const client = createGoogleSearchConsoleClient(
      { clientId: 'client-1', clientSecret: GSC_CLIENT_SECRET },
      fetchImpl,
    )
    const { deps: d, captured } = deps(client, recordingStore().store)
    await syncSearchConsoleOnce(d)
    expect(state.records[0]).toMatchObject({ error: 'rate_limited' })
    noSecretIn(captured.lines)
  })
})
