import {
  QUERY_OPERATIONS,
  historyPlan,
  revenueSelectedPaymentsSql,
} from '../../apps/query-gateway/src/operations.ts'
import { expect, it, vi } from 'vitest'
import { timeline, exportHistory } from '../../scripts/datafast-history.ts'
import { reconstruct, stageHistory } from '../../apps/worker/src/imports/history.ts'
import {
  paymentCreditsSql,
  paymentSessionsSql,
  historySql,
} from '../../apps/query-gateway/src/history.ts'
import {
  classifyChannel,
  resolveReferrer,
  sanitizeUrl,
  historyReadPolicy,
  historyVisitor,
  externalUserIdHash,
  zonedDateStart,
} from '@openanalytics/domain'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  snapshotFile,
  removeSnapshot,
  snapshotAliases,
} from '../../apps/worker/src/imports/file-source.ts'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'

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
      {
        timestamp: new Date(start + 8000).toISOString(),
        type: 'payment',
        name: 'paid',
        provider: 'polar',
        providerRefId: 'order-1',
        amount: 12345,
      },
    ],
  },
}
it('keeps the half-open timeline, strips private fields and never creates payment events', () => {
  const rows = timeline(profile, { referrer: 'Google' }, start, end, 'example.org')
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
it('keeps private fields out of staged analytics, summaries and errors', async () => {
  const { events, ...row } = timeline(profile, {}, start, end, 'example.org')
  const written: unknown[] = []
  const header = {
    ...row,
    email: 'Hidden@Example.org',
    payments: [{ provider: 'polar', providerRefId: 'private-order', at: start + 7000 }],
  }
  const lines = [
    { version: 1, zone: 'Australia/Perth', from: '2025-01-01', cutover: '2025-01-02' },
    header,
    ...events,
    { events: events.length },
  ]
  const run = () =>
    stageHistory({
      siteId: 'site',
      runId: 'run',
      cutover: '2025-01-02',
      timezone: 'Australia/Perth',
      progress: {},
      aliases: new Map(),
      chunkBytes: 10000,
      lines: (async function* () {
        for (const l of lines) yield JSON.stringify(l)
      })(),
      job: {
        resources: { historyKey: key },
        extendLease: async () => true,
        db: { execute: async () => ({ rows: [{ n: 1 }] }) },
      } as unknown as Parameters<typeof stageHistory>[0]['job'],
      writer: {
        async insertHistory(input) {
          written.push(input)
          return { rows: input.rows.length, durationMs: 0 }
        },
        async readHistoryOrders(_site, hashes) {
          written.push(hashes)
          return new Map()
        },
        async countHistoryCredits() {
          return 0
        },
        async insertRows() {
          throw new Error()
        },
        async ping() {
          return true
        },
        async close() {},
      },
    })
  const summary = await run()
  expect(summary).toMatchObject({ emails_to_file: 1, payments_to_credit: 0 })
  expect(JSON.stringify({ summary, written })).not.toMatch(
    /hidden|example.org@|private-order|account/i,
  )
  header.payments[0]!.at = end
  await expect(run()).rejects.toThrow(/^Invalid DataFast history$/)
})
const direct = {
  referrer: '',
  source: '',
  medium: '',
  campaign: '',
  content: '',
  term: '',
  ref: '',
}
const paymentSource = {
  ...direct,
  referrer: 'google.com',
  source: 'search',
  medium: 'cpc',
  campaign: 'launch',
  content: 'ad',
  term: 'tools',
}
it.each([
  ['legacy archive', undefined, 'x.com', 'social'],
  ['payment search', paymentSource, 'google.com', 'search'],
  ['legacy www', { ...direct, referrer: 'WWW.Bing.com.:443' }, 'bing.com', ''],
  ['country login', { ...direct, referrer: 'accounts.google.co.uk', ref: 'bing' }, '', ''],
  ['explicit direct', direct, '', ''],
  ['checkout', { ...direct, referrer: 'polar.sh', ref: 'google' }, '', ''],
  [
    'private fields',
    { ...direct, source: 'hidden@example.org', medium: '192.0.2.1' },
    '',
    '[redacted]',
  ],
] as const)(
  'stages the correct Polar source once across chunks and respects charge and touch windows (%s)',
  async (_, acquisition, domain, source) => {
    const { events, ...header } = timeline(
      profile,
      { referrer: 'X', utm_source: 'social' },
      start,
      end,
      'example.org',
    )
    const cutover = zonedDateStart('2025-03-01', 'Australia/Perth')
    // The out-of-range charge has an otherwise valid touch right before cutover.
    events.push({ ...events[0]!, at: cutover - 1000 })
    const at = start + 8000
    const payment = { provider: 'Polar', providerRefId: 'valid', at }
    const payments = [
      payment,
      { ...payment, provider: 'polar' },
      { ...payment, provider: 'polar' },
      { ...payment, provider: 'other', providerRefId: 'ignore' },
      { ...payment, providerRefId: 'outside' },
      { ...payment, providerRefId: 'stale' },
    ]
    const lines = [
      { version: 1, zone: 'Australia/Perth', from: '2025-01-01', cutover: '2025-03-01' },
      { ...header, referrer: 'www.x.com', payments, paymentSource: acquisition },
      ...events,
      { ...header, id: 'b'.repeat(64), payments: [payment] },
      ...events,
      { events: events.length * 2 },
    ]
    const digest = (id: string) => createHash('sha256').update(id).digest('hex')
    const readHistoryOrders = vi.fn(
      async () =>
        new Map([
          [digest('valid'), { object_id: 'current', paid: String(at) }],
          [digest('outside'), { object_id: 'outside', paid: String(cutover) }],
          [digest('stale'), { object_id: 'stale', paid: String(start + 32 * 86400000) }],
        ]),
    )
    const credits: unknown[] = []
    const traffic: unknown[] = []
    await stageHistory({
      siteId: 'site',
      runId: 'run',
      cutover: '2025-03-01',
      timezone: 'Australia/Perth',
      progress: {},
      aliases: new Map(),
      chunkBytes: 1,
      lines: (async function* () {
        for (const line of lines) yield JSON.stringify(line)
      })(),
      job: {
        resources: { historyKey: key },
        extendLease: async () => true,
        db: { execute: async () => ({ rows: [] }) },
      } as unknown as Parameters<typeof stageHistory>[0]['job'],
      writer: {
        insertRows: vi.fn(),
        ping: vi.fn(),
        close: vi.fn(),
        readHistoryOrders,
        countHistoryCredits: async () => 1,
        async insertHistory(input) {
          if (input.report === 'attributions') credits.push(...input.rows)
          else traffic.push(...input.rows)
          return { rows: input.rows.length, durationMs: 0 }
        },
      },
    })
    expect(readHistoryOrders).toHaveBeenCalledExactlyOnceWith(
      'site',
      ['valid', 'outside', 'stale'].map(digest),
    )
    expect(traffic.length).toBeGreaterThan(0)
    for (const fact of traffic)
      expect(fact).toMatchObject({ referrer_domain: 'x.com', utm_source: 'social' })
    expect(JSON.stringify(credits)).not.toMatch(/hidden|192\.0\.2\.1/)
    expect(credits).toMatchObject([
      {
        object_id: 'current',
        ft_referrer_domain: domain,
        lt_referrer_domain: domain,
        ft_utm_source: source,
        lt_utm_source: source,
        ...(acquisition === paymentSource && {
          ft_utm_medium: 'cpc',
          lt_utm_campaign: 'launch',
          ft_utm_content: 'ad',
          lt_utm_term: 'tools',
        }),
        ft_session_id: reconstruct({ ...header, events }, 'site', 'run', key).sessions[0]!
          .session_id,
      },
    ])
  },
)

it('accepts either email flag on both visitor search operations during a rolling upgrade', () => {
  for (const suffix of ['', '_filtered']) {
    const op = QUERY_OPERATIONS.get('analytics.visitor_search' + suffix)!
    for (const flags of [
      { live_identity_only: true },
      { email_search: true },
      { live_identity_only: true, email_search: false },
    ]) {
      const bound = op.bindParams({
        site_id: randomUUID(),
        from: '2024-01-01T00:00:00.000Z',
        to: '2024-01-02T00:00:00.000Z',
        ...(suffix && { filters: [{ dimension: 'country', operator: 'is', values: ['AU'] }] }),
        ...flags,
      })
      expect(bound['email_search']).toBe(1)
    }
  }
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
    if (!calls++)
      return new Response('', {
        status: 429,
        headers: { 'retry-after': '65', 'x-ratelimit-reset': 'bad' },
      })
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
    expect.soft(delays).toContain(65000)
    expect(profiles).toBe(1)
    expect(calls).toBe(7)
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
  const { events, ...header } = timeline(profile, {}, start, end, 'example.org')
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
        aliases: new Map(),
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

it.each([
  ['Chrome', 'Windows', 'Desktop', 'chrome', 'windows', 'desktop'],
  ['Mobile Safari', 'iOS', 'Mobile', 'safari', 'ios', 'mobile'],
  ['Safari', 'Mac OS', 'Tablet', 'safari', 'macos', 'tablet'],
  ['Firefox', 'Linux', 'desktop', 'firefox', 'linux', 'desktop'],
  ['Edge', 'Chrome OS', 'desktop', 'edge', 'chromeos', 'desktop'],
  ['Opera', 'Android', 'mobile', 'opera', 'android', 'mobile'],
  ['Samsung Internet', 'Android', 'mobile', 'samsung', 'android', 'mobile'],
  ['Chrome Mobile', 'Mac OS X', 'desktop', 'chrome', 'macos', 'desktop'],
  ['Other', '', 'wearable', 'unknown', 'unknown', 'unknown'],
])('shares the live vocabulary for %s / %s', (browser, os, device, b, o, d) => {
  const row = timeline(profile, {}, start, end, 'example.org')
  const result = reconstruct({ ...row, browser, os, device }, 'site', 'run', key)
  for (const part of [result.events, result.sessions])
    expect(part[0]).toMatchObject({ browser: b, os: o, device_type: d })
})
it('trims identify values and refuses oversized keys', () => {
  const row = timeline({ ...profile, profile: { userId: '   ' } }, {}, start, end, 'example.org')
  const first = reconstruct(row, 'site', 'run', key)
  expect(first.sessions[0]?.user_id).toBe('')
  expect(first.events.some((e) => e.type === 'identify')).toBe(false)
  expect(() =>
    timeline({ ...profile, profile: { userId: 'x'.repeat(129) } }, {}, start, end, 'example.org'),
  ).toThrow()
})
it('uses ref only in the absence of a referrer and campaign source', () => {
  for (const [a, domain, ref] of [
    [{ ref: 'ProductHunt' }, 'producthunt.com', 'producthunt'],
    [{ ref: 'ProductHunt', utm_source: 'other' }, '', ''],
    [{ ref: 'ProductHunt', referrer: 'Google' }, 'google.com', ''],
  ] as const) {
    const data = reconstruct(timeline(profile, a, start, end, 'example.org'), 'site', 'run', key)
    expect(data.events[0]).toMatchObject({ referrer_domain: domain, ref_source: ref })
    expect(data.sessions[0]?.referrer_domain).toBe(domain)
  }
})
it('handles site-relative, bare-host and IPv6 URLs and reports only a safe failure kind', () => {
  const page = (url: string) =>
    timeline(
      {
        ...profile,
        activity: {
          ...profile.activity,
          pageViewCount: 1,
          visitedPages: [{ url, timestamp: new Date(start).toISOString() }],
        },
      },
      {},
      start,
      end,
      'example.org',
    ).events[0]
  expect(page('/book marks')).toMatchObject({ host: 'example.org', path: '/book%20marks' })
  expect(page('bookmarks')).toMatchObject({ host: 'example.org', path: '/bookmarks' })
  expect(page('other.example.org/hello world')).toMatchObject({
    host: 'other.example.org',
    path: '/hello%20world',
  })
  expect(page('https://[2001:db8::1]/a')).toMatchObject({ host: '', path: '/a' })
  expect(() => page('https://bad host/secret')).toThrow(/^Invalid page URL$/)
})
it('stops incomplete archives with counts only', () => {
  expect(() =>
    timeline(
      { ...profile, activity: { ...profile.activity, pageViewCount: 1214 } },
      {},
      start,
      end,
      'example.org',
    ),
  ).toThrow(/^Incomplete page timeline.*1214.*3$/)
})

it.each(['seconds', 'milliseconds', 'iso', 'broken', 'huge'])(
  'bounds retry waits for %s reset headers',
  async (kind) => {
    const directory = mkdtempSync(join(tmpdir(), 'history-'))
    const delays: number[] = []
    const at = Date.now() + 95000
    const reset =
      kind === 'seconds'
        ? String(at / 1000)
        : kind === 'milliseconds'
          ? String(at)
          : kind === 'iso'
            ? new Date(at).toISOString()
            : kind === 'huge'
              ? '1e90'
              : 'invalid'
    let calls = 0
    vi.stubGlobal('fetch', async () =>
      ++calls === 1
        ? new Response('', { status: 429, headers: { 'x-ratelimit-reset': reset } })
        : new Response('', { status: 403 }),
    )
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
          async (ms) => {
            delays.push(ms)
          },
        ),
      ).rejects.toThrow('403')
      expect(delays[1]).toBeGreaterThanOrEqual(kind === 'broken' ? 61000 : 94000)
      expect(delays[1]).toBeLessThanOrEqual(15 * 60 * 1000)
    } finally {
      vi.unstubAllGlobals()
      rmSync(directory, { recursive: true, force: true })
    }
  },
)
it('uses the key version for stable history identities', () => {
  const row = timeline(profile, {}, start, end, 'example.org')
  expect(
    reconstruct(row, 'site', 'run', { ...key, keyVersion: 2 }).sessions[0]?.anonymous_id,
  ).not.toBe(reconstruct(row, 'site', 'run', key).sessions[0]?.anonymous_id)
})

it('includes published credits in attribution and LTV lookups', () => {
  for (const name of [
    'revenue_transactions',
    'revenue_segment_totals',
    'revenue_segments',
    'lifetime_value_acquisition_country',
    'lifetime_value_acquisition_device',
  ]) {
    for (const prefix of ['', 'filtered_']) {
      const id = 'analytics.' + prefix + name
      expect.soft(historyPlan(id), id).toContain('history_payment_credits')
    }
  }
  for (const name of [
    'filtered_funnel_session',
    'filtered_revenue_events_before_purchase',
    'filtered_revenue_purchase_population',
  ]) {
    const sql = historyPlan('analytics.' + name)!
    expect
      .soft(
        sql.includes('FROM session_facts_versions WHERE site_id = {site_id:UUID} UNION ALL'),
        name,
      )
      .toBe(true)
    expect.soft(sql.includes('FROM history_events'), name).toBe(true)
  }
})
it('looks up credit sources once per payment predicate, leaving nested event and identity lookups on the visits', () => {
  const sql = historyPlan('analytics.filtered_revenue_attribution_first_referrer_domain')!
  expect(sql.match(/SELECT s\.\* REPLACE/g)).toHaveLength(1)
})
it('keeps full days on daily states for mixed site cards', () => {
  const sql = historyPlan('analytics.sites_all_time')!
  expect(sql).toContain('FROM metrics_1d')
  expect(sql).toContain('FROM metrics_15m')
  expect(sql).toContain('toDate(bucket_start) IN {history_split_days:Array(Date)}')
  const site = '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77'
  const live = '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c78'
  const utc = '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c79'
  const args = QUERY_OPERATIONS.get('analytics.sites_all_time')!.bindParams({
    from: '2024-01-01T00:00:00.000Z',
    to: '2024-03-04T00:00:00.000Z',
    site_ids: [live, site, utc],
    histories: [
      { site_id: site, run: live, cutover: '2024-01-31T16:00:00.001Z' },
      { site_id: utc, run: site, cutover: '2024-02-02T00:00:00.000Z' },
    ],
  })
  expect(args['history_split_sites']).toBe(`['${site}']`)
  expect(args['history_split_days']).toBe("['2024-01-31']")
})

it('classifies every registry operation and covers every traffic reference within the ClickHouse query budget', () => {
  // Count table tokens independently of the compiler's FROM matcher. This
  // catches a JOIN, quoted name or formatting change even in a nested read.
  const table =
    /\b(?:crawler_hits_15m|events_raw|session_facts_versions|visitor_first_seen|(?:metrics|pages|sources|geography|devices|custom_events|custom_event_samples|custom_event_properties|session_rollups)_(?:1m|15m|1d))\b/gi
  for (const [id, op] of QUERY_OPERATIONS) {
    const policy = historyReadPolicy(id)
    expect(policy, id).toBeDefined()
    const sql = historyPlan(id)!
    expect(sql, id).not.toContain('__PAYMENT_VISITS__')
    expect(op.sql, id).not.toContain('__PAYMENT_VISITS__')
    expect(Buffer.byteLength(sql), id).toBeLessThan(262144)
    if (op.sql.includes('FROM revenue_attributions'))
      expect(sql, id).toContain('history_payment_credits')
    if (policy === 'live') {
      expect(sql === op.sql, id).toBe(true)
      continue
    }
    expect(sql !== op.sql, id).toBe(true)
    if (id === 'analytics.sites_all_time') {
      expect(op.sql.match(table)).toEqual(['metrics_1d', 'metrics_1d'])
      expect(sql.match(table)).toEqual(['metrics_1d', 'metrics_15m', 'metrics_1d', 'metrics_15m'])
      expect(sql.match(/FROM history_events/g)).toHaveLength(2)
      continue
    }
    if (policy === 'payments') {
      expect(sql, id).toContain('history_payment_credits')
      if (op.sql.includes('FROM session_facts_versions'))
        expect(sql, id).toContain('FROM history_sessions')
      continue
    }
    const predicate = revenueSelectedPaymentsSql()
    const traffic = (statement: string) =>
      statement
        .replaceAll(predicate.replaceAll('__PAYMENT_VISITS__', 'session_facts_versions'), '')
        .replaceAll(paymentCreditsSql(paymentSessionsSql(predicate)), '')
    const refs = traffic(op.sql).match(table) ?? []
    expect(refs.length, id).toBeGreaterThan(0)
    const plan = traffic(sql).replaceAll(
      /history_payment_credits\([^\n]+?boundary=toDateTime64\(.*?\)\)/g,
      '',
    )
    const liveRefs = [...plan.matchAll(table)]
    // The alias guard reads both sides once for retained sign-ins.
    const signIns = Number(plan.includes('AS accounts ON candidates.member'))
    expect(liveRefs.length, id).toBe(refs.length + signIns)
    for (const m of liveRefs)
      expect(
        plan.slice(m.index + m[0].length).startsWith(' WHERE site_id = {site_id:UUID} AND '),
        id,
      ).toBe(true)
    expect(plan.match(/\{history_cutover:String\}/g)?.length, id).toBe(
      liveRefs.length + (plan.match(/FROM history_(events|sessions|crawler_hits)/g)?.length ?? 0),
    )
    if (id === 'analytics.sessions_finalized_day')
      expect(sql).toContain('toStartOfDay(cur.bucket_start) AS bucket')
  }
})

it('uses the matched browser on anonymous events and sessions without rekeying sessions or accounts', () => {
  const row = timeline(profile, {}, start, end, 'example.org')
  const anonymous = { ...row, user: '' }
  const live = 'v_' + 'a'.repeat(64)
  const aliases = new Map([[row.id, [live]]])
  const original = reconstruct(anonymous, 'site', 'run', key)
  const seed = original.sessions[0]!.anonymous_id
  expect
    .soft(reconstruct(anonymous, 'site', 'run', key, new Map([[row.id, [seed]]])).joined)
    .toBe(false)
  const joined = reconstruct(anonymous, 'site', 'run', key, aliases)
  expect(joined.events.every((e) => e.anonymous_id === live)).toBe(true)
  expect(joined.sessions.every((s) => s.anonymous_id === live && s.visitor_id === live)).toBe(true)
  expect(joined.sessions.map((s) => s.session_id)).toEqual(
    original.sessions.map((s) => s.session_id),
  )
  const signed = reconstruct(row, 'site', 'run', key, aliases)
  expect(signed.sessions[0]?.linked_browsers).toEqual([live])
  expect(signed.events).toEqual(reconstruct(row, 'site', 'run', key).events)
  expect(reconstruct(anonymous, 'site', 'run', key, new Map())).toEqual(original)
})

it('rejects a retry after an identity change or a legacy alias snapshot', async () => {
  const run = randomUUID()
  try {
    const path = await snapshotFile(run, new URL(import.meta.url).pathname, 1000000)
    const load = async () => new Map<string, string[]>()
    await snapshotAliases(run, load, 'first')
    await expect(snapshotAliases(run, load, 'second')).rejects.toThrow()
    writeFileSync(join(dirname(path), 'aliases.json'), '[]')
    await expect(snapshotAliases(run, load, 'first')).rejects.toThrow()
  } finally {
    await removeSnapshot(run)
  }
})

it('freezes aliases with the private archive across retries and picks up late joins on a fresh run', async () => {
  const first = randomUUID()
  const next = randomUUID()
  const file = new URL(import.meta.url).pathname
  const read = vi.fn(async () => new Map<string, string[]>())
  try {
    await snapshotFile(first, file, 1000000)
    await snapshotFile(next, file, 1000000)
    expect((await snapshotAliases(first, read, 'first')).size).toBe(0)
    read.mockResolvedValue(new Map([['a'.repeat(64), ['v_' + 'b'.repeat(64)]]]))
    expect((await snapshotAliases(first, read, 'first')).size).toBe(0)
    expect((await snapshotAliases(next, read, 'next')).size).toBe(1)
    expect(read).toHaveBeenCalledTimes(2)
  } finally {
    await removeSnapshot(first)
    await removeSnapshot(next)
  }
})

it('imports the goals named as conversions as conversions, so they count as goals', () => {
  const rows = timeline(profile, {}, start, end, 'example.org')
  const marked = {
    ...rows,
    events: rows.events.map((e) => (e.goal === 'signup' ? { ...e, conversion: true } : e)),
  }
  const types = reconstruct(historyVisitor.parse(marked), 'site', 'run', key).events.map(
    (e) => e.type + ':' + e.name,
  )
  expect(types).toContain('conversion:signup')
  expect(types).not.toContain('custom_event:signup')
})

it('marks the named goals in the archive it writes, from cache, without refetching', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'history-'))
  vi.stubGlobal('fetch', async (url: URL) => {
    const path = url.pathname.split('/').at(-1)
    const result = (data: unknown, total = 1) =>
      Response.json({ status: 'success', data, pagination: { total, offset: 0, hasMore: false } })
    if (path === 'metadata') return result([{ domain: 'example.org', timezone: 'Australia/Perth' }])
    if (path === 'goals') return result([{ goal: 'signup' }])
    if (path === 'visitors') return result([{ visitorId }])
    return result(profile)
  })
  try {
    const zip = await exportHistory(
      {
        domain: 'example.org',
        from: '2025-01-01',
        cutover: '2025-01-02',
        token: 'synthetic',
        directory,
        conversions: ['signup'],
      },
      async () => {},
    )
    const lines = execFileSync('unzip', ['-p', zip], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    const signup = lines.find((line) => line['goal'] === 'signup')
    expect(signup).toMatchObject({ conversion: true })
  } finally {
    vi.unstubAllGlobals()
    rmSync(directory, { recursive: true, force: true })
  }
})

it('exports only valid, provider-scoped payment references once across profiles', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'history-'))
  vi.stubGlobal('fetch', async (url: URL) => {
    const path = url.pathname.split('/').at(-1)
    const result = (data: unknown, total = 1) =>
      Response.json({ status: 'success', data, pagination: { total, offset: 0, hasMore: false } })
    if (path === 'metadata') return result([{ domain: 'example.org', timezone: 'Australia/Perth' }])
    if (path === 'goals') return result([], 0)
    if (path === 'visitors') return result([{ visitorId }, { visitorId: 'second' }], 2)
    const goal = profile.activity.completedGoals[1]!
    return result({
      ...profile,
      visitorId: path,
      activity: {
        ...profile.activity,
        completedGoals: [
          { ...goal, provider: 'Polar' },
          goal,
          { ...goal, provider: 'Other' },
          { ...goal, provider: 'invalid provider' },
          { ...goal, providerRefId: 'x'.repeat(256) },
          { ...goal, providerRefId: '  ' },
        ],
      },
    })
  })
  try {
    const zip = await exportHistory(
      {
        domain: 'example.org',
        from: '2025-01-01',
        cutover: '2025-01-02',
        token: 'synthetic',
        directory,
      },
      async () => {},
    )
    const payments = execFileSync('unzip', ['-p', zip], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .flatMap((line) => JSON.parse(line).payments ?? [])
    expect(payments).toEqual(
      ['polar', 'other'].map((provider) => ({
        provider,
        providerRefId: 'order-1',
        at: start + 8000,
      })),
    )
  } finally {
    vi.unstubAllGlobals()
    rmSync(directory, { recursive: true, force: true })
  }
})

it('keeps each fetched profile whole beside its cache, outside the archive', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'history-'))
  vi.stubGlobal('fetch', async (url: URL) => {
    const path = url.pathname.split('/').at(-1)
    const result = (data: unknown, total = 1) =>
      Response.json({ status: 'success', data, pagination: { total, offset: 0, hasMore: false } })
    if (path === 'metadata') return result([{ domain: 'example.org', timezone: 'Australia/Perth' }])
    if (path === 'goals') return result([{ goal: 'signup' }])
    if (path === 'visitors') return result([{ visitorId }])
    return result(profile)
  })
  try {
    const zip = await exportHistory(
      {
        domain: 'example.org',
        from: '2025-01-01',
        cutover: '2025-01-02',
        token: 'synthetic',
        directory,
      },
      async () => {},
    )
    const digest = createHash('sha256').update(visitorId).digest('hex')
    const kept = join(directory, digest + '.profile.json')
    expect(JSON.parse(readFileSync(kept, 'utf8'))).toEqual(profile)
    expect(statSync(kept).mode & 0o777).toBe(0o600)
    const read = () => execFileSync('unzip', ['-p', zip], { encoding: 'utf8' })
    expect(read()).toContain('"email":"hidden@example.org"')
    expect(read()).not.toContain('metadata')
    expect(read()).toContain('"providerRefId":"order-1"')
    expect(read()).not.toContain('amount')
    rmSync(kept)
    await exportHistory(
      {
        domain: 'example.org',
        from: '2025-01-01',
        cutover: '2025-01-02',
        token: 'synthetic',
        directory,
      },
      async () => {},
    )
    expect(read()).not.toContain('hidden@example.org')
    expect(read()).not.toContain('order-1')
  } finally {
    vi.unstubAllGlobals()
    rmSync(directory, { recursive: true, force: true })
  }
})

it('drops checkout and sign-in redirects from new and cached acquisitions, including ref tags', () => {
  for (const host of [
    'polar.sh',
    'accounts.google.com',
    'accounts.google.mk',
    'accounts.google.co.uk',
    'accounts.google.com.au',
    'checkout.stripe.com',
  ]) {
    const row = timeline(
      profile,
      { referrer: 'https://' + host + '/return', ref: 'reddit' },
      start,
      end,
      'example.org',
    )
    for (const parsed of [
      row,
      historyVisitor.parse({ ...row, referrer: host, ref: 'reddit' }),
      { ...row, ref: host },
    ]) {
      const result = reconstruct(parsed, 'site', 'run', key)
      expect(result.sessions[0]?.referrer_domain).toBe('')
      expect(result.events[0]).toMatchObject({ referrer_domain: '', ref_source: '' })
    }
  }
})

it('caches the payment search separately and upgrades a v1 cache with only that search', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'history-'))
  const calls: URL[] = []
  vi.stubGlobal('fetch', async (url: URL) => {
    calls.push(url)
    const result = (data: unknown, total = 1) =>
      Response.json({ status: 'success', data, pagination: { total, offset: 0, hasMore: false } })
    if (url.pathname.endsWith('/metadata'))
      return result([{ domain: 'example.org', timezone: 'Australia/Perth' }])
    if (url.pathname.endsWith('/goals')) return result([{ goal: 'payment' }])
    if (url.searchParams.get('completedGoal') === 'payment')
      return result(
        [
          {
            visitorId,
            acquisition: {
              referrer: 'Google',
              utm_source: 'search',
              utm_medium: 'cpc',
              utm_campaign: 'launch',
              utm_term: 'tools',
              utm_content: 'ad',
            },
          },
          { visitorId: 'undiscovered', acquisition: { referrer: 'X' } },
        ],
        4,
      )
    if (url.pathname.endsWith('/visitors'))
      return result([{ visitorId, acquisition: { referrer: 'X' } }])
    return result(profile)
  })
  const run = async () => {
    calls.length = 0
    const zip = await exportHistory(
      {
        domain: 'example.org',
        from: '2025-01-01',
        cutover: '2025-01-02',
        token: 'synthetic',
        directory,
      },
      async () => {},
    )
    return JSON.parse(execFileSync('unzip', ['-p', zip], { encoding: 'utf8' }).split('\n')[1]!)
  }
  try {
    expect(await run()).toMatchObject({ referrer: 'x.com', paymentSource })
    const search = calls.filter((url) => url.searchParams.get('completedGoal') === 'payment')
    expect(search).toHaveLength(1)
    expect(search[0]!.pathname).toBe('/api/v1/visitors')
    expect(Object.fromEntries(search[0]!.searchParams)).toMatchObject({
      startAt: new Date(start).toISOString(),
      endAt: new Date(end - 1).toISOString(),
      timezone: 'Australia/Perth',
    })
    const file = join(directory, 'payment-sources.json')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    rmSync(file)
    expect(await run()).toMatchObject({ referrer: 'x.com', paymentSource })
    expect(calls).toEqual(search)
    expect(await run()).toMatchObject({ paymentSource })
    expect(calls).toHaveLength(0)
  } finally {
    vi.unstubAllGlobals()
    rmSync(directory, { recursive: true, force: true })
  }
})

it('adds daily crawlers to a visitor cache, checking every cursor and day before atomically resuming', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'history-'))
  const opts = {
    domain: 'example.org',
    from: '2025-01-01',
    cutover: '2025-01-03',
    token: 'dft_synthetic',
    websiteId: 'site',
    directory,
  }
  const pause = async () => {}
  const result = (data: unknown, pagination: unknown = { total: 1, offset: 0 }) =>
    Response.json({ status: 'success', data, pagination })
  vi.stubGlobal('fetch', async (url: URL) => {
    if (url.pathname.endsWith('/metadata'))
      return result([{ domain: opts.domain, timezone: 'Australia/Perth' }])
    if (url.pathname.endsWith('/goals')) return result([], { total: 0, offset: 0 })
    if (url.pathname.endsWith('/visitors')) return result([{ visitorId }])
    return result(profile)
  })
  try {
    const zip = await exportHistory(opts, pause)
    const original = readFileSync(zip)
    const cached = join(
      directory,
      createHash('sha256').update(visitorId).digest('hex') + '.profile.json',
    )
    const modified = statSync(cached).mtimeMs
    const calls: string[] = []
    let problem = 'cursor'
    vi.stubGlobal('fetch', async (url: URL) => {
      const q = url.searchParams
      const startAt = q.get('startAt')!
      // A busy day is split by time: sub-day windows carry exact instants.
      const sub = startAt.includes('T')
      const date = sub
        ? new Date(Date.parse(startAt) + 8 * 3600e3).toISOString().slice(0, 10)
        : startAt
      const first = date === opts.from
      const offset = Number(q.get('offset'))
      calls.push(startAt + ' ' + url.pathname.split('/').at(-1) + ' ' + offset)
      if (
        q.get('websiteId') !== 'site' ||
        q.get('timezone') !== 'Australia/Perth' ||
        (q.get('interval') !== 'day' && q.get('interval') !== 'hour') ||
        (!sub && q.get('endAt') !== date)
      )
        return new Response('', { status: 400 })
      if (url.pathname.endsWith('/bot-traffic')) {
        const requestCount = first ? 101 : problem === 'sum' ? 5 : 1
        return result([
          {
            domain: opts.domain,
            websiteId: 'site',
            totalRequests: requestCount,
            ipVerifiedRequests: problem === 'verified' ? 1 : requestCount,
            userAgentOnlyRequests: problem === 'verified' ? requestCount - 1 : 0,
            // DataFast's own format for a day bucket, as seen on the live API.
            timeseries:
              q.get('interval') === 'hour'
                ? []
                : [{ date: problem === 'date' ? 123 : date + ' 00:00:00', requestCount }],
            crawlers: [{ id: 'OpenAI::ChatGPT-User::answer_fetch', requestCount }],
          },
        ])
      }
      // The first day overflows one response, as does its one crawler over
      // the whole day; each hour of it fits.
      const more = first && !sub
      const hour = sub ? (Date.parse(startAt) - Date.parse('2024-12-31T16:00:00Z')) / 3600e3 : -1
      const numbers = !first
        ? [0]
        : !sub
          ? Array.from({ length: 100 }, (_, i) => i)
          : hour === 0
            ? Array.from({ length: 50 }, (_, i) => i)
            : hour === 1
              ? Array.from({ length: 51 }, (_, i) => i + 50)
              : []
      const data = numbers.map((n) => ({
        id: 'example.org::/' + (problem === 'duplicate' && sub ? 'same' : n),
        path: (n === 0 ? bookmark : '/' + n) + '?private=secret',
        hostname: opts.domain,
        requestCount: 1,
        statusCodes: [{ statusCode: 200, requestCount: 1 }],
        crawlers: [
          {
            id: 'OpenAI::ChatGPT-User::answer_fetch',
            company: 'OpenAI',
            userAgent: 'ChatGPT-User',
            category: 'answer_fetch',
            requestCount: 1,
            ipVerifiedRequests: 1,
            userAgentOnlyRequests: 0,
          },
        ],
      }))
      return result(data, {
        offset,
        limit: 100,
        hasMore: more,
        nextOffset: more ? (problem === 'cursor' ? 99 : 100) : null,
        ...(problem === 'total' && more ? { total: 100 } : {}),
      })
    })
    const run = () => exportHistory({ ...opts, crawlers: true }, pause)
    await expect(run()).rejects.toThrow(/pagination/)
    problem = 'date'
    await expect(run()).rejects.toThrow(/Invalid DataFast crawler summary/)
    problem = 'total'
    await expect(run()).rejects.toThrow(/pagination/)
    problem = 'duplicate'
    await expect(run()).rejects.toThrow(/Duplicate/)
    problem = 'verified'
    await expect(run()).rejects.toThrow(/verification/)
    problem = 'sum'
    await expect(run()).rejects.toThrow(/expected 5, received 1/)
    expect(readFileSync(zip)).toEqual(original)
    expect(calls).toContain('2024-12-31T17:00:00.000Z pages 0')
    expect(calls.some((c) => c.includes('pages 100'))).toBe(false)
    calls.length = 0
    problem = ''
    await run()
    await run()
    expect(calls).toEqual(['2025-01-02 bot-traffic 0', '2025-01-02 pages 0'])
    expect(statSync(cached).mtimeMs).toBe(modified)
    const text = execFileSync('unzip', ['-p', zip], { encoding: 'utf8' })
    expect(text).not.toContain('?private')
    expect(text).toContain(bookmark)
    expect(text.match(/ChatGPT-User/g)).toHaveLength(102)
    expect(text).toContain('"statusCode":200')
    expect(text).toContain('"crawlerDay":"2025-01-02"')
    calls.length = 0
    await exportHistory({ ...opts, crawlers: true, rebuildOffline: true, token: '' }, pause)
    expect(calls).toEqual([])
    expect(execFileSync('unzip', ['-p', zip], { encoding: 'utf8' })).toBe(text)
    rmSync(join(directory, 'crawlers-2025-01-02.json'))
    await expect(
      exportHistory({ ...opts, crawlers: true, rebuildOffline: true, token: '' }, pause),
    ).rejects.toThrow(/offline/i)
    expect(calls).toEqual([])
    expect(execFileSync('unzip', ['-p', zip], { encoding: 'utf8' })).toBe(text)
  } finally {
    vi.unstubAllGlobals()
    rmSync(directory, { recursive: true, force: true })
  }
})

it.each(['local', 'iso', 'no IDs', 'fallback', 'unsupported', 'mismatch', 'wrong hour'])(
  'splits by crawler and active hour and reconciles page totals (%s)',
  async (mode) => {
    const directory = mkdtempSync(join(tmpdir(), 'history-'))
    const opts = {
      domain: 'example.org',
      from: '2025-01-01',
      cutover: '2025-01-02',
      token: 'dft_synthetic',
      websiteId: 'site',
      directory,
    }
    const pause = async () => {}
    const result = (data: unknown, pagination: unknown = { total: 1, offset: 0 }) =>
      Response.json({ status: 'success', data, pagination })
    const chatgpt = 'OpenAI::ChatGPT-User::answer_fetch'
    const amazon = 'Amazon::Amazonbot::training'
    const crawler = (id: string, n: number) => ({
      id: mode === 'no IDs' ? undefined : id,
      company: id.split('::')[0],
      userAgent: id.split('::')[1],
      category: id.split('::')[2],
      requestCount: n,
      ipVerifiedRequests: n,
      userAgentOnlyRequests: 0,
    })
    const row = (n: number, crawlers: ReturnType<typeof crawler>[], status: number) => {
      const count = crawlers.reduce((t, c) => t + c.requestCount, 0)
      return {
        id: 'example.org::/p' + n,
        path: '/p' + n,
        hostname: opts.domain,
        requestCount: count,
        ipVerifiedRequests: count,
        userAgentOnlyRequests: 0,
        statusCodes: [{ statusCode: status, requestCount: count }],
        crawlers,
      }
    }
    const windows: string[] = []
    const hourlyQueries: string[] = []
    vi.stubGlobal('fetch', async (url: URL) => {
      const q = url.searchParams
      if (url.pathname.endsWith('/metadata'))
        return result([{ domain: opts.domain, timezone: 'Australia/Perth' }])
      if (url.pathname.endsWith('/goals')) return result([], { total: 0, offset: 0 })
      if (url.pathname.endsWith('/visitors')) return result([{ visitorId }])
      if (url.pathname.endsWith('/bot-traffic') && q.get('interval') === 'hour') {
        hourlyQueries.push(q.get('crawlerId')!)
        if (mode === 'unsupported') return new Response('', { status: 400 })
        return result([
          {
            domain: opts.domain,
            websiteId: 'site',
            totalRequests: 102,
            timeseries: [
              {
                date:
                  mode === 'fallback'
                    ? 'unknown'
                    : mode === 'iso'
                      ? '2024-12-31T16:00:00.000Z'
                      : '2025-01-01 00:00:00',
                requestCount: mode === 'wrong hour' ? 61 : 60,
              },
              { date: '2025-01-01 01:00:00', requestCount: 0 },
              {
                date: mode === 'iso' ? '2025-01-01T12:00:00+08:00' : '2025-01-01 12:00:00',
                requestCount: mode === 'mismatch' || mode === 'wrong hour' ? 41 : 42,
              },
            ],
          },
        ])
      }
      if (url.pathname.endsWith('/bot-traffic'))
        return result([
          {
            domain: opts.domain,
            websiteId: 'site',
            totalRequests: 103,
            ipVerifiedRequests: 103,
            userAgentOnlyRequests: 0,
            timeseries: [{ date: '2025-01-01 00:00:00', requestCount: 103 }],
            crawlers: [
              { id: chatgpt, requestCount: 102 },
              { id: amazon, requestCount: 1 },
            ],
          },
        ])
      if (url.pathname.endsWith('/pages')) {
        const offset = Number(q.get('offset'))
        const startAt = q.get('startAt')!
        const id = q.get('crawlerId')
        windows.push(startAt + ' ' + (id ?? 'all') + ' ' + offset)
        const full = { offset, limit: 100, hasMore: true, nextOffset: 100 }
        const done = { offset, limit: 100, hasMore: false, nextOffset: null }
        // Whole day, every crawler: overflows (and its next page would repeat).
        if (!id)
          return result(
            Array.from({ length: 100 }, (_, i) => row(i, [crawler(chatgpt, 1)], 200)),
            full,
          )
        if (id === amazon) return result([row(5, [crawler(amazon, 1)], 404)], done)
        // ChatGPT-User over the whole day still overflows; each hour fits.
        if (!startAt.includes('T'))
          return result(
            Array.from({ length: 100 }, (_, i) => row(i, [crawler(chatgpt, 1)], 200)),
            full,
          )
        const hour = (Date.parse(startAt) - Date.parse('2024-12-31T16:00:00Z')) / 3600e3
        const data =
          hour === 0
            ? Array.from({ length: 60 }, (_, i) => row(i, [crawler(chatgpt, 1)], 200))
            : hour === 12
              ? [
                  ...Array.from({ length: 41 }, (_, i) => row(i + 60, [crawler(chatgpt, 1)], 200)),
                  // /p5 is crawled in both hours.
                  row(5, [crawler(chatgpt, 1)], 404),
                ]
              : []
        return result(data, done)
      }
      return result(profile)
    })
    try {
      const run = exportHistory({ ...opts, crawlers: true }, pause)
      if (mode === 'mismatch' || mode === 'wrong hour') {
        await expect(run).rejects.toThrow(/do not add up/)
        return
      }
      const zip = await run
      expect.soft(hourlyQueries).toEqual([chatgpt])
      expect.soft(windows).toHaveLength(mode === 'fallback' || mode === 'unsupported' ? 27 : 5)
      expect(windows.every((w) => w.endsWith(' 0'))).toBe(true)
      const lines = execFileSync('unzip', ['-p', zip], { encoding: 'utf8' })
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
      expect(lines.find((line) => line['crawlerDay'] === '2025-01-01')).toMatchObject({
        requestCount: 103,
      })
      const pages = lines.filter((line) => Array.isArray(line['crawlers'])) as {
        path: string
        requestCount: number
        crawlers: { userAgent: string; requestCount: number }[]
        statusCodes: { statusCode: number; requestCount: number }[]
      }[]
      expect(pages).toHaveLength(101)
      expect(pages.reduce((n, p) => n + p.requestCount, 0)).toBe(103)
      const shared = pages.find((p) => p.path === '/p5')!
      expect(shared.requestCount).toBe(3)
      expect(shared.crawlers.find((c) => c.userAgent === 'ChatGPT-User')?.requestCount).toBe(2)
      expect(shared.crawlers.find((c) => c.userAgent === 'Amazonbot')?.requestCount).toBe(1)
      expect(shared.statusCodes).toEqual(
        expect.arrayContaining([
          { statusCode: 200, requestCount: 1 },
          { statusCode: 404, requestCount: 2 },
        ]),
      )
    } finally {
      vi.unstubAllGlobals()
      rmSync(directory, { recursive: true, force: true })
    }
  },
)

it.each([
  'retry',
  'hourly tally',
  'offset',
  'limit',
  'oversize',
  'empty',
  'bound',
  'duplicate tally',
  'wrong domain',
  'zero tally',
  'zero count',
  'fraction',
  'unsafe',
])('validates and deduplicates overflow crawler-hour pages (%s)', async (mode) => {
  const directory = mkdtempSync(join(tmpdir(), 'history-'))
  const opts = {
    domain: 'example.org',
    from: '2025-01-01',
    cutover: '2025-01-02',
    token: 'dft_synthetic',
    websiteId: 'site',
    directory,
  }
  const result = (data: unknown, pagination: unknown = { total: 1, offset: 0 }) =>
    Response.json({ status: 'success', data, pagination })
  const id = 'OpenAI::ChatGPT-User::answer_fetch'
  const row = (n: number) => ({
    id: 'example.org::/p' + n,
    path: '/p' + n,
    hostname: opts.domain,
    requestCount: 1,
    statusCodes: [{ statusCode: 200, requestCount: 1 }],
    crawlers: [
      {
        id,
        company: 'OpenAI',
        userAgent: 'ChatGPT-User',
        category: 'answer_fetch',
        requestCount: 1,
        ipVerifiedRequests: 1,
        userAgentOnlyRequests: 0,
      },
    ],
  })
  let second = 0
  let honest = true
  let tallies = 0
  let largestOffset = 0
  vi.stubGlobal('fetch', async (url: URL) => {
    const q = url.searchParams
    if (url.pathname.endsWith('/metadata'))
      return result([{ domain: opts.domain, timezone: 'Australia/Perth' }])
    if (url.pathname.endsWith('/goals')) return result([], { total: 0, offset: 0 })
    if (url.pathname.endsWith('/visitors')) return result([{ visitorId }])
    const hourly = (q.get('startAt') ?? '').includes('T')
    if (url.pathname.endsWith('/bot-traffic') && q.get('interval') === 'hour')
      return result([
        {
          domain: opts.domain,
          websiteId: 'site',
          totalRequests: 101,
          timeseries:
            mode === 'hourly tally' ? [{ date: '2025-01-01 00:00:00', requestCount: 101 }] : [],
        },
      ])
    if (url.pathname.endsWith('/bot-traffic') && hourly) {
      tallies++
      const tally = {
        domain: mode === 'wrong domain' ? 'other.org' : opts.domain,
        totalRequests: mode === 'zero tally' ? 0 : 101,
      }
      return result(mode === 'duplicate tally' ? [tally, tally] : [tally])
    }
    if (url.pathname.endsWith('/bot-traffic'))
      return result([
        {
          domain: opts.domain,
          websiteId: 'site',
          totalRequests: 101,
          ipVerifiedRequests: 101,
          userAgentOnlyRequests: 0,
          timeseries: hourly ? [] : [{ date: '2025-01-01 00:00:00', requestCount: 101 }],
          crawlers: [{ id, requestCount: 101 }],
        },
      ])
    if (!url.pathname.endsWith('/pages')) return result(profile)
    const offset = Number(q.get('offset'))
    const firstHour = q.get('startAt') === '2024-12-31T16:00:00.000Z'
    if (hourly && !firstHour)
      return result([], { offset, limit: 100, hasMore: false, nextOffset: null })
    if (!offset)
      return result(
        Array.from({ length: 100 }, (_, i) => row(i)),
        { offset, limit: 100, hasMore: true, nextOffset: 100 },
      )
    // The next page first repeats /p99 and drops /p100; asked again, it is right.
    second++
    largestOffset = Math.max(largestOffset, offset)
    const done = { offset, limit: 100, hasMore: false, nextOffset: null }
    if (mode === 'offset') return result([row(100)], { ...done, offset: 0 })
    if (mode === 'limit') return result([row(100)], { ...done, limit: 50 })
    if (mode === 'oversize') return result([...Array(100).fill(row(99)), row(100)], done)
    if (mode === 'empty' && offset === 100) return result([], { ...done, hasMore: true })
    if (mode === 'bound') return result([row(99)], { ...done, hasMore: true })
    const badCount =
      mode === 'zero count'
        ? 0
        : mode === 'fraction'
          ? 1.5
          : mode === 'unsafe'
            ? Number.MAX_SAFE_INTEGER + 1
            : undefined
    if (badCount !== undefined)
      return result([{ ...row(99), requestCount: badCount }, row(100)], done)
    const page = honest && second > 1 ? [row(100)] : [row(99)]
    return result(page, { offset, limit: 100, hasMore: false, nextOffset: null })
  })
  try {
    const run = exportHistory({ ...opts, crawlers: true }, async () => {})
    if (mode !== 'retry' && mode !== 'hourly tally') {
      await expect(run).rejects.toThrow(
        ['duplicate tally', 'wrong domain', 'zero tally'].includes(mode)
          ? /Invalid DataFast crawler summary/
          : /Invalid DataFast crawler pag/,
      )
      expect(largestOffset).toBeLessThanOrEqual(100_000)
      return
    }
    const zip = await run
    expect(tallies).toBe(mode === 'hourly tally' ? 0 : 1)
    const text = execFileSync('unzip', ['-p', zip], { encoding: 'utf8' })
    expect(text.match(/"path":"\/p\d+"/g)).toHaveLength(101)
    honest = false
    second = 0
    rmSync(join(directory, 'crawlers-2025-01-01.json'))
    await expect(exportHistory({ ...opts, crawlers: true }, async () => {})).rejects.toThrow(
      /do not add up/,
    )
  } finally {
    vi.unstubAllGlobals()
    rmSync(directory, { recursive: true, force: true })
  }
})

const bookmark = '/bookmarks/3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77'
it.each<[string, string]>([
  [bookmark, bookmark],
  ...[
    '/blog/2026-07-20-summer-update',
    '/blog/upgrading-to-node-24-in-production',
    '/docs/migrate-from-ga4-to-openanalytics',
    '/releases/openanalytics-v0.18.0-release',
    '/products/iphone-16-pro-max-256gb-black',
    '/blog/best-read-it-later-apps-in-2026',
    '/docs/release_notes_for_openanalytics_2026',
    '/docs/release.notes.for.openanalytics.2026',
    '/blog/How-To-Upgrade-Node-24-In-Production',
    '/blog/best-c++-libraries-for-2026',
    '/search/how+to+read+it+later+apps',
    '/docs/GetUserProfileByIdAndRole',
    '/docs/HTMLParserForWebAssembly',
    '/wiki/TypeScript-JavaScript-WebAssembly',
    '/blog/iPhone-16-Pro-vs-iPhone-15-Pro-vs-iPad-Air',
    '/reviews/best-4k-hdr-tvs-2026-lg-c4-vs-g4-oled',
    '/blog/best-mp3-players-for-ps5-and-xbox-360',
    '/blog/log4j-cve-2021-44228',
    '/package/react@18.3.1',
    '/package/eslint-plugin-react-hooks@5.1.0',
  ].map((slug): [string, string] => [slug, slug]),
  ['/u/jane@mail.example.co.uk', '/u/[redacted]'],
  ['/call/x@555.123.4567', '/call/[redacted]'],
  ...[
    '/magic/aB3dE5fG7hI9jK1lM3.nO5pQ7rS9tU1vW3xY5',
    '/magic/9f8e7d6c5b4a321a.a1b2c3d4e5f6a7b8',
    '/magic/MQ.aB3dE5fG7hI9jK1l.xY9zW7vU5tS3rQ1p',
    '/oauth/Ab3~Cd5~Ef7~Gh9~Ij1~Kl3~Mn5',
    '/reset/tok_live_abc123def456ghi789',
    '/reset/ea_SHPEjQV32-lsukxc14IYN',
    '/reset/tok_deadbeef_cafebabe_12345678',
  ].map((token): [string, string] => [token, token.replace(/[^/]+$/, '[redacted]')]),
  ['/reset/AbC123xyZ8GqT2VnP9wL6kRs4cdEf7jMo0HUi5aB', '/reset/[redacted]'],
  ['/verify/a1x2b3m4k5p6n7v8r9z0', '/verify/[redacted]'],
  ['/reset/PaKsQnWw_RmEhTz-XYpCuBvVg', '/reset/[redacted]'],
  ['/reset/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhIn0.signature', '/reset/[redacted]'],
  ['/reset/deadbeefcafebabeabcdefabcdefabcd', '/reset/[redacted]'],
  ['/reset/oa_' + bookmark.split('/')[2], '/reset/[redacted]'],
  ['/reset/sk_synthetic_key', '/reset/[redacted]'],
  ['/phone/123-456-789', '/phone/[redacted]'],
  ['/u/jane@example.com', '/u/[redacted]'],
  ['/u/jane%40example.com', '/u/[redacted]'],
  ['/reset/abc123def456ghi789jkl012mno345', '/reset/[redacted]'],
  [bookmark + '-extra', '/bookmarks/[redacted]'],
  ['/docs/saving-from-tiktok', '/docs/saving-from-tiktok'],
  ['/items/123456', '/items/123456'],
  ['/users/192.0.2.1', '/users/[redacted]'],
])('keeps live and imported page paths in sync for %s', (path, expected) => {
  const url = 'https://example.org' + path + '?utm_source=search#ignored'
  const live = sanitizeUrl(url)
  expect.soft(live?.path).toBe(expected)
  expect.soft(live?.url).toBe('https://example.org' + expected + '?utm_source=search')
  const imported = timeline(
    {
      ...profile,
      activity: {
        ...profile.activity,
        pageViewCount: 1,
        visitedPages: [{ timestamp: new Date(start).toISOString(), url }],
      },
    },
    {},
    start,
    end,
    'example.org',
  )
  expect(imported.events[0]?.path).toBe(expected)
})

it('keeps slugs in path-shaped import labels without exempting opaque labels or query values', () => {
  const slug = 'best-read-it-later-apps-in-2026'
  const visitor = timeline(profile, {}, start, end, 'example.org')
  expect(
    historyVisitor.parse({ ...visitor, campaign: '/blog/' + slug, source: slug }),
  ).toMatchObject({
    campaign: '/blog/' + slug,
    source: '[redacted]',
  })
  expect(sanitizeUrl('https://example.org/?q=' + slug)?.query['q']).toBe('[redacted]')
})

it('rebuilds converted paths and the ZIP offline from private profiles, failing closed on incomplete caches', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'history-'))
  const opts = {
    domain: 'example.org',
    from: '2025-01-01',
    cutover: '2025-01-02',
    directory,
    token: '',
    rebuildOffline: true,
    conversions: ['signup'],
  }
  const digest = createHash('sha256').update(visitorId).digest('hex')
  const save = (name: string, value: unknown) =>
    writeFileSync(join(directory, name + '.json'), JSON.stringify(value), { mode: 0o600 })
  const fetch = vi.fn(() => {
    throw new Error('offline')
  })
  vi.stubGlobal('fetch', fetch)
  const run = () => exportHistory(opts, async () => {})
  try {
    save('history', {
      version: 1,
      domain: opts.domain,
      from: opts.from,
      cutover: opts.cutover,
      zone: 'Australia/Perth',
    })
    save('discovery', [[visitorId, { referrer: 'Google' }]])
    save('payment-sources', [[visitorId, { referrer: 'https://www.bing.com/search' }]])
    const cached = timeline(profile, {}, start, end, opts.domain)
    cached.events[0]!.path = '/bookmarks/[redacted]'
    save(digest, cached)
    await expect(run()).rejects.toThrow(/profile/i)
    const raw = {
      ...profile,
      activity: {
        ...profile.activity,
        visitedPages: profile.activity.visitedPages.map((p, i) =>
          i === 0 ? { ...p, url: bookmark } : p,
        ),
      },
    }
    save(digest + '.profile', raw)
    const zip = await run()
    expect(JSON.parse(readFileSync(join(directory, digest + '.json'), 'utf8')).events[0].path).toBe(
      bookmark,
    )
    const archive = execFileSync('unzip', ['-p', zip], { encoding: 'utf8' })
    expect(archive).toContain(bookmark)
    expect(archive).toContain('"conversion":true')
    expect(archive).toContain('"referrer":"bing.com"')
    expect(archive).not.toContain('metadata')
    rmSync(join(directory, 'payment-sources.json'))
    await expect(run()).rejects.toThrow(/offline/i)
    expect(execFileSync('unzip', ['-p', zip], { encoding: 'utf8' })).toBe(archive)
    expect(fetch).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
    rmSync(directory, { recursive: true, force: true })
  }
})

it.each(['WWW.Google.com.:443', 'www.bing.com', 'accounts.google.evil.com'])(
  'uses the live source key and channel for %s at export and when staging an old archive',
  (host) => {
    const url = 'https://' + host + '/search'
    const live = resolveReferrer(url, { siteDomains: ['example.org'] })
    const row = timeline(profile, { referrer: url }, start, end, 'example.org')
    expect(row.referrer).toBe(live.domain)
    const old = historyVisitor.parse({ ...row, referrer: host })
    const staged = reconstruct(old, 'site', 'run', key)
    for (const fact of [...staged.events, ...staged.sessions]) {
      expect(fact.referrer_domain).toBe(live.domain)
      const channel = (referrerDomain: string) =>
        classifyChannel({ referrerDomain, utmSource: '', utmMedium: '' })
      expect(channel(fact.referrer_domain)).toBe(channel(live.domain!))
    }
  },
)
