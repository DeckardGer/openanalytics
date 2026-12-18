import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { datafastImportAdapter } from '@openanalytics/domain'
import { afterEach, expect, it, vi } from 'vitest'
import { openZipArchive } from '../../apps/worker/src/imports/archive.ts'
import { exportDataFast } from '../../scripts/datafast-import.ts'

const directory = mkdtempSync(join(tmpdir(), 'datafast-test-'))
const options = {
  domain: 'example.test',
  token: 'synthetic',
  websiteId: 'site',
  directory,
  from: '2025-03-09',
  cutover: '2025-03-10',
}
const rows: Record<string, unknown[]> = {
  metadata: [{ domain: 'example.test', timezone: 'America/New_York' }],
  overview: [
    { visitors: 5, pageviews: 10, sessions: 6, bounce_rate: 50, avg_session_duration: 12345 },
  ],
  pages: [
    { hostname: 'example.test', path: '/a,"b"?private=1', visitors: 4 },
    { hostname: 'example.test', path: '/c', visitors: 3 },
  ],
  countries: [{ country: 'United States', image: '/3x2/US.svg', visitors: 4 }],
  devices: [{ device: 'Desktop', visitors: 4 }],
  browsers: [{ browser: 'Mobile Safari', visitors: 3 }],
  'operating-systems': [{ operating_system: 'Mac OS', visitors: 1 }],
  referrers: [
    { referrer: 'Direct/None', visitors: 2 },
    { referrer: 'https://www.google.com/search', visitors: 3 },
    { referrer: 'https://accounts.google.mk', visitors: 5 },
    { referrer: 'https://buy.polar.sh/checkout', visitors: 1 },
  ],
  goals: [{ goal: 'join', visitors: 2, completions: 4 }],
}
afterEach(() => {
  vi.unstubAllGlobals()
  rmSync(directory, { force: true, recursive: true })
})
function mockApi(dataset = rows) {
  const calls: URL[] = []
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    expect(url.origin).toBe('https://datafa.st')
    expect(init.method ?? 'GET').toBe('GET')
    expect(init.redirect).toBe('error')
    expect(url.searchParams.get('websiteId')).toBe('site')
    calls.push(url)
    const endpoint = url.pathname.split('/').at(-1)!
    const data = dataset[endpoint]!
    const offset = Number(url.searchParams.get('offset'))
    return Response.json({
      status: 'success',
      data: data.slice(offset, offset + 1),
      ...(['overview', 'metadata'].includes(endpoint)
        ? {}
        : { pagination: { offset, limit: 1, total: data.length } }),
    })
  })
  return calls
}
it('exports one complete DST day, follows pagination and round-trips all reports through the worker', async () => {
  const calls = mockApi()
  const path = await exportDataFast(options)
  const pageRequests = calls.filter((url) => url.pathname.endsWith('/pages'))
  expect(pageRequests).toHaveLength(2)
  expect(pageRequests[0]?.searchParams.get('startAt')).toBe('2025-03-09T05:00:00.000Z')
  expect(pageRequests[0]?.searchParams.get('endAt')).toBe('2025-03-10T03:59:59.999Z')
  expect(calls.find((url) => url.pathname.endsWith('/countries'))?.searchParams.get('endAt')).toBe(
    '2025-03-09',
  )
  const archive = await openZipArchive({
    path,
    budgets: {
      maxEntries: 8,
      maxEntryBytes: 4096,
      maxRowBytes: 4096,
      maxTotalUncompressedBytes: 32768,
    },
  })
  const reports: Record<string, unknown[]> = {}
  try {
    expect(archive.comment).toBe('OpenAnalytics-Timezone: America/New_York')
    for (const entry of archive.entries) {
      const report = datafastImportAdapter.reportForEntry(entry.name)!
      const items: unknown[] = []
      for await (const batch of datafastImportAdapter.parseEntry({
        report,
        entryName: entry.name,
        lines: archive.readLines(entry),
      }))
        items.push(...batch.rows)
      reports[report] = items
    }
  } finally {
    await archive.close()
  }
  expect(reports).toMatchObject({
    metrics: [
      { date: '2025-03-09', visitors: 5, pageviews: 10, visits: 6, bounces: 3, visitDuration: 74 },
    ],
    pages: [
      { page: '/a,"b"', visitors: 4, pageviews: 0 },
      { page: '/c', visitors: 3 },
    ],
    sources: [
      { referrer: '', visitors: 2 },
      { referrer: 'google.com', visitors: 3 },
      { referrer: '', visitors: 5 },
      { referrer: '', visitors: 1 },
    ],
    geography: [{ country: 'US', visitors: 4 }],
    devices: [{ device: 'desktop' }],
    browsers: [{ browser: 'safari' }],
    os: [{ operatingSystem: 'macos' }],
    custom_events: [{ name: 'join', events: 4, visitors: 2 }],
  })
  calls.length = 0
  await exportDataFast(options)
  expect(calls.map((url) => url.pathname)).toEqual(['/api/v1/analytics/metadata'])
})
it('rejects an empty interval before fetching', async () => {
  const calls = mockApi()
  await expect(exportDataFast({ ...options, cutover: options.from })).rejects.toThrow(/cutover/)
  expect(calls).toHaveLength(0)
})
it('refuses to silently zero missing counts', async () => {
  mockApi({ ...rows, overview: [{ visitors: 1 }] })
  await expect(exportDataFast(options)).rejects.toThrow(/count/)
})
it('checks site ownership of the export before downloading reports', async () => {
  mockApi()
  await expect(exportDataFast({ ...options, domain: 'different.test' })).rejects.toThrow(/domain/)
})
it('never echoes an API error body', async () => {
  vi.stubGlobal('fetch', async () => new Response('sensitive', { status: 403 }))
  await expect(exportDataFast(options)).rejects.toThrow(/^DataFast metadata returned HTTP 403$/)
})

it('keeps sensitive labels and IP addresses out of the cache and restricts ZIP permissions', async () => {
  mockApi({
    ...rows,
    pages: [
      {
        hostname: 'example.test',
        path: '/profile/person%40example.test/3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77?code=private',
        visitors: 1,
      },
    ],
    referrers: [
      { referrer: '192.0.2.1', visitors: 1 },
      { referrer: 'www.google.com', visitors: 1 },
    ],
    goals: [{ goal: 'person@example.test', visitors: 1, completions: 1 }],
  })
  const path = await exportDataFast(options)
  const cache = readFileSync(join(directory, options.from + '.json'), 'utf8')
  expect.soft(cache).toContain('/profile/[redacted]/3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77')
  expect.soft(cache).not.toContain('www.google.com')
  expect(cache).not.toMatch(/person|192\.0\.2\.1|private/)
  expect(statSync(path).mode & 0o777).toBe(0o600)
})

it('refuses a stalled page and retries the unfinished day on resume', async () => {
  vi.stubGlobal('fetch', async (url: URL) =>
    Response.json(
      url.pathname.endsWith('/metadata')
        ? { status: 'success', data: rows['metadata'] }
        : url.pathname.endsWith('/overview')
          ? { status: 'success', data: rows['overview'] }
          : { status: 'success', data: [], pagination: { offset: 0, total: 1 } },
    ),
  )
  await expect(exportDataFast(options)).rejects.toThrow(/Incomplete/)
  const calls = mockApi()
  await exportDataFast(options)
  expect(calls.some((url) => url.pathname.endsWith('/overview'))).toBe(true)
})

it('canonicalizes legacy daily referrers and clears country login referrals', async () => {
  const rows = []
  for await (const batch of datafastImportAdapter.parseEntry({
    report: 'sources',
    entryName: 'imported_sources_20240101_20240101.csv',
    lines: (async function* () {
      yield 'date,source,referrer,utm_source,utm_medium,utm_campaign,utm_content,utm_term,pageviews,visitors,visits,visit_duration,bounces'
      yield '2024-01-01,,accounts.google.co.uk,,,,,,1,1,1,1,1'
      yield '2024-01-01,,WWW.Google.COM.:443,,,,,,1,1,1,1,1'
      yield '2024-01-01,,www.www.example.org,,,,,,1,1,1,1,1'
    })(),
  }))
    rows.push(...batch.rows)
  expect(rows).toMatchObject([
    { referrer: '' },
    { referrer: 'google.com' },
    { referrer: 'www.example.org' },
  ])
})
