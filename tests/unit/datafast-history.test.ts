import { expect, it } from 'vitest'
import { timeline } from '../../scripts/datafast-history.ts'
import { reconstruct, stageHistory } from '../../apps/worker/src/imports/history.ts'
import { historySql } from '../../apps/query-gateway/src/history.ts'
import { externalUserIdHash, zonedDateStart } from '@openanalytics/domain'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vi } from 'vitest'
import { exportHistory } from '../../scripts/datafast-history.ts'

const start = Date.parse('2024-12-31T16:00Z')
const end = start + 86400000
const visitorId = 'private-datafast-id'
const key = { secret: 'synthetic', keyVersion: 1 }
const profile = {
  visitorId,
  identity: {
    countryCode: 'AU',
    browser: { name: 'Safari' },
    device: { type: 'mobile' },
    os: { name: 'iOS' },
  },
  profile: { userId: 'account', metadata: { email: 'hidden@example.org' } },
  activity: {
    visitCount: 2,
    pageViewCount: 3,
    visitorFirstSeenAt: '2024-12-01T12:00:00Z',
    visitedPages: [
      { timestamp: new Date(start).toISOString(), url: 'example.org/a?code=private' },
      { timestamp: new Date(start + 1900000).toISOString(), url: 'example.org/b#secret' },
      { timestamp: new Date(end).toISOString(), url: 'example.org/c' },
    ],
    completedGoals: [
      { timestamp: new Date(start + 5000).toISOString(), type: 'custom', name: 'signup' },
      { timestamp: new Date(start + 8000).toISOString(), type: 'payment', name: 'paid' },
    ],
  },
}
it('keeps the half-open timeline, strips private fields and never creates payment events', () => {
  const rows = timeline(profile, { referrer: 'Google' }, start, end)
  expect(JSON.stringify(rows)).not.toMatch(/hidden|private|secret|paid|\/c"/)
  expect(rows.events.map((e) => e.path)).toEqual(['/a', '', '/b'])
  const result = reconstruct(rows, 'site', 'run', key)
  expect(JSON.stringify(result)).not.toMatch(/account|private-datafast/)
  expect(result.sessions).toHaveLength(2)
  expect(result.sessions[0]).toMatchObject({
    pageviews: 1,
    engaged: 1,
    session_duration_ms: 5000,
    referrer_domain: 'google.com',
  })
  expect(result.events.find((e) => e.type === 'identify')?.user_id).toBe(
    externalUserIdHash({ siteId: 'site', externalUserId: 'account', key }).userId,
  )
  expect(result.events.every((e) => e.origin === 'import' && !e.billable)).toBe(true)
  expect(result.events[0]?.anonymous_id).toMatch(/^v_[a-f0-9]{64}$/)
  expect(reconstruct(rows, 'site', 'other', key).events[0]?.anonymous_id).toEqual(
    result.events[0]?.anonymous_id,
  )
  expect(reconstruct(rows, 'other', 'run', key).events[0]?.anonymous_id).not.toEqual(
    result.events[0]?.anonymous_id,
  )
})
it('partitions raw, stable identity, rollup and session reads, leaving money alone', () => {
  for (const table of [
    'events_raw',
    'session_facts_versions',
    'visitor_first_seen',
    'metrics_15m',
    'pages_1d',
    'session_rollups_15m',
  ]) {
    const sql = historySql('SELECT * FROM ' + table + ' AS t')
    expect(sql).toContain('{history_run:UUID}')
    expect(sql).toContain('{history_cutover:String}')
  }
  expect(historySql('SELECT * FROM revenue_events')).toBe('SELECT * FROM revenue_events')
})

it('backs off, uses goal search hasMore despite inflated totals, and resumes without refetching profiles', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'history-'))
  const delays: number[] = []
  let calls = 0,
    profiles = 0
  vi.stubGlobal('fetch', async (url: URL) => {
    if (!calls++) return new Response('', { status: 429, headers: { 'retry-after': '65' } })
    const path = url.pathname.split('/').at(-1)
    const result = (data: unknown, total = 1) =>
      Response.json({ status: 'success', data, pagination: { total, offset: 0, hasMore: false } })
    if (path === 'metadata') return result([{ domain: 'example.org', timezone: 'Australia/Perth' }])
    if (path === 'goals') return result([{ goal: 'signup' }])
    if (path === 'visitors')
      return result([{ visitorId }], url.searchParams.has('completedGoal') ? 2 : 1)
    profiles++
    return result(profile)
  })
  try {
    for (let n = 0; n < 2; n++)
      await exportHistory(
        {
          domain: 'example.org',
          from: '2025-01-01',
          cutover: '2025-01-02',
          token: 'synthetic',
          directory,
        },
        async (ms) => {
          delays.push(ms)
        },
      )
    expect(delays).toContain(65000)
    expect(profiles).toBe(1)
  } finally {
    vi.unstubAllGlobals()
    rmSync(directory, { recursive: true, force: true })
  }
})

it('recovers from a dropped connection without losing the profile cache or sending credentials elsewhere', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'history-'))
  let calls = 0
  vi.stubGlobal('fetch', async (url: URL) => {
    if (!calls++) throw new TypeError('fetch failed')
    expect(url.origin).toBe('https://datafa.st')
    if (url.pathname.endsWith('/metadata'))
      return Response.json({
        status: 'success',
        data: [{ domain: 'example.org', timezone: 'UTC' }],
      })
    return Response.json({ status: 'success', data: [], pagination: { offset: 0, total: 0 } })
  })
  try {
    await expect(
      exportHistory(
        {
          domain: 'example.org',
          from: '2025-01-01',
          cutover: '2025-01-02',
          token: 'synthetic',
          directory,
        },
        async () => {},
      ),
    ).rejects.toThrow('No activity')
  } finally {
    vi.unstubAllGlobals()
    rmSync(directory, { recursive: true, force: true })
  }
})

it('uses midnight before the Sydney spring offset change for the worker and gateway', () => {
  expect(zonedDateStart('2025-10-05', 'Australia/Sydney')).toBe(Date.parse('2025-10-04T14:00Z'))
})

it('rejects repeated visitors, truncated archives and activity on the cutover', async () => {
  const { events, ...header } = timeline(profile, {}, start, end)
  const range = { version: 1, zone: 'Australia/Perth', from: '2025-01-01', cutover: '2025-01-02' }
  for (const rows of [
    [header, ...events],
    [header, ...events, header, ...events, { events: events.length * 2 }],
    [header, { ...events[0], at: end }, { events: 1 }],
  ]) {
    const insertHistory = vi.fn()
    await expect(
      stageHistory({
        lines: (async function* () {
          for (const line of [range, ...rows]) yield JSON.stringify(line)
        })(),
        siteId: 'site',
        runId: 'run',
        job: { resources: { historyKey: key } } as Parameters<typeof stageHistory>[0]['job'],
        writer: { insertHistory, insertRows: vi.fn(), close: vi.fn(), ping: vi.fn() },
        cutover: range.cutover,
        timezone: range.zone,
        progress: {},
        chunkBytes: 8388608,
      }),
    ).rejects.toThrow('Invalid DataFast history')
    expect(insertHistory).not.toHaveBeenCalled()
  }
})
