import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { expect, it } from 'vitest'
import { externalUserIdHash } from '@openanalytics/domain'
import { visitorToken } from '../../apps/tracker/src/visitor.ts'
import { memoryStorage } from '../../apps/tracker/src/storage.ts'
import { timeline } from '../../scripts/datafast-history.ts'
import {
  compareHistory,
  readProfiles,
  historySummary,
} from '../../apps/worker/src/imports/verify-history.ts'
import { reconstruct } from '../../apps/worker/src/imports/history.ts'

const visitorId = ' é+cookie= '
const digest = createHash('sha256').update(visitorId).digest('hex')
const key = { secret: 'test', keyVersion: 3 }
const start = Date.parse('2024-01-01T00:00:00Z')
const cutover = start + 86400000
const end = cutover + 86400000
const scope = { siteId: 'site', runId: 'run', start, cutover, end, key }
const profile = {
  visitorId,
  identity: {},
  profile: { metadata: { email: 'secret@example.org' } },
  activity: {
    visitCount: 2,
    pageViewCount: 2,
    visitedPages: [
      { url: '/landing', timestamp: new Date(start).toISOString() },
      { url: '/paid', timestamp: new Date(cutover).toISOString() },
    ],
    completedGoals: [
      { timestamp: new Date(start + 1000).toISOString(), type: 'custom', name: 'signup' },
      {
        timestamp: new Date(start + 2000).toISOString(),
        type: 'payment',
        provider: 'polar',
        providerRefId: 'private-order',
        name: 'paid',
      },
    ],
  },
}
const row = timeline(profile, { utm_source: 'hidden-source' }, start, end, 'example.org')
const directory = () => mkdtempSync(join(tmpdir(), 'parity-'))
it('compares private profile activity with actual history, flags extra browsers and never prints identifiers', async () => {
  const dir = directory()
  try {
    for (const [name, data] of [
      ['history', { version: 1, zone: 'UTC', from: '2024-01-01', cutover: '2024-01-03' }],
      ['discovery', [[visitorId, {}]]],
      [digest, row],
      [digest + '.profile', profile],
    ])
      writeFileSync(join(dir, name + '.json'), JSON.stringify(data))
    const input = await readProfiles(
      dir,
      { from: '2024-01-01', zone: 'UTC', cutover: '2024-01-02' },
      ['signup'],
    )
    expect(input.end).toBe(end)
    const laterGoal = {
      timestamp: new Date(start + 3600000).toISOString(),
      type: 'custom',
      name: 'later',
    }
    const activity = {
      ...profile.activity,
      visitCount: undefined,
      completedGoals: [...profile.activity.completedGoals, laterGoal],
    }
    writeFileSync(join(dir, digest + '.profile.json'), JSON.stringify({ ...profile, activity }))
    const inferred = await readProfiles(
      dir,
      { from: '2024-01-01', zone: 'UTC', cutover: '2024-01-02' },
      ['signup'],
    )
    expect(inferred.profiles[0]?.sessions).toBe(2)
    writeFileSync(join(dir, digest + '.profile.json'), JSON.stringify(profile))
    const live = 'v_' + 'a'.repeat(64)
    const session = reconstruct(row, 'site', 'run', key).sessions[0]!
    const actual = {
      outsideAccounts: [],
      aliases: [{ digest, browser: live }],
      browsers: [
        {
          browser: live,
          steps: ['page_view:/landing', 'conversion:signup', 'page_view:/paid'].map(
            (s, i): [number, string] => [
              [start, start + 1000, cutover][i]!,
              createHash('sha256').update(s).digest('hex'),
            ],
          ),
          hints: ['a', 'b'],
          accounts: [],
          sessions: 2,
          pageviews: 2,
          goals: 1,
          conversions: 1,
          first: start,
          last: cutover,
          source: 'hidden-source',
          firstPage: start,
        },
      ],
      owners: [{ session: session.session_id, browser: live, links: [] }],
      payments: [
        {
          buyer: live,
          at: start + 2000,
          order: createHash('sha256').update('private-order').digest('hex'),
        },
      ],
    }
    const result = compareHistory(scope, input.profiles, actual)
    expect(result.visitors[0]).toMatchObject({
      via: 'alias',
      visitorPrefix: live.slice(0, 14),
      mismatches: [],
      datafast: { sessions: 2, pageviews: 2, goals: 1, conversions: 1, payments: 1 },
    })
    expect(result.aggregate.mismatched).toBe(0)
    expect.soft(JSON.stringify(result)).not.toContain(digest.slice(0, 12))
    expect
      .soft(result.visitors[0]?.visitor)
      .toBe(compareHistory(scope, input.profiles, actual).visitors[0]?.visitor)
    expect.soft(result.aggregate).toMatchObject({ matched: 1, reasons: {} })
    const newVisitor = compareHistory({ ...scope, cutover: start }, input.profiles, {
      ...actual,
      owners: [],
    })
    expect.soft(newVisitor.visitors[0]).toMatchObject({ via: 'alias', mismatches: [] })
    expect.soft(newVisitor.extra).toEqual([])
    expect.soft(newVisitor.exitCode).toBe(0)
    const missing = compareHistory(scope, input.profiles, { ...actual, owners: [] })
    expect.soft(missing.exitCode).toBe(2)
    expect.soft(missing.aggregate).toMatchObject({ matched: 0, reasons: { historyIdentity: 1 } })
    const split = compareHistory(scope, input.profiles, {
      ...actual,
      owners: [{ session: session.session_id, browser: session.anonymous_id, links: [] }],
      browsers: [
        {
          ...actual.browsers[0]!,
          browser: session.anonymous_id,
          hints: ['a'],
          steps: actual.browsers[0]!.steps.slice(0, 2),
          sessions: 1,
          pageviews: 1,
          last: start + 1000,
        },
        {
          ...actual.browsers[0]!,
          hints: ['b'],
          steps: actual.browsers[0]!.steps.slice(2),
          sessions: 1,
          pageviews: 1,
          goals: 0,
          conversions: 0,
          first: cutover,
          firstPage: cutover,
        },
      ],
    })
    expect.soft(split.exitCode).toBe(2)
    expect(historySummary(split)).toEqual([
      'Compared 1 DataFast visitor. 0 matched, 1 differed. 0 only in OpenAnalytics.',
      '  1 — Activity split across separate profiles',
    ])
    expect.soft(split.visitors[0]?.mismatches).toContain('splitVisitor')
    expect.soft(split.visitors[0]?.openanalytics).toEqual(result.visitors[0]?.openanalytics)
    const latePayment = cutover + 5000
    const paid = compareHistory(scope, [{ ...input.profiles[0]!, last: latePayment }], {
      ...actual,
      payments: [{ ...actual.payments[0]!, at: latePayment }],
    })
    expect.soft(paid.visitors[0]?.mismatches).toEqual([])
    const wrongTrail = compareHistory(scope, input.profiles, {
      ...actual,
      browsers: [{ ...actual.browsers[0]!, steps: [[start, 'different']] }],
    })
    expect.soft(wrongTrail.visitors[0]?.mismatches).toEqual(['activityOrder'])
    const badKey = compareHistory(
      { ...scope, key: { ...key, keyVersion: 4 } },
      input.profiles,
      actual,
    )
    expect(badKey.visitors[0]?.mismatches).toContain('historyIdentity')
    const account = externalUserIdHash({
      siteId: scope.siteId,
      externalUserId: 'login',
      key,
    }).userId
    const signedIn = compareHistory(
      { ...scope, cutover: start },
      [{ ...input.profiles[0]!, user: 'login' }],
      { ...actual, owners: [], browsers: [{ ...actual.browsers[0]!, accounts: [account] }] },
    )
    expect(signedIn.visitors[0]).toMatchObject({ via: 'identify', mismatches: [] })
    const changed = compareHistory(scope, input.profiles, {
      ...actual,
      browsers: [
        { ...actual.browsers[0]!, pageviews: 1 },
        { ...actual.browsers[0]!, browser: 'extra-id' },
      ],
      payments: [],
    })
    expect(changed.visitors[0]?.mismatches).toEqual(
      expect.arrayContaining(['pageviews', 'payments']),
    )
    // Only DataFast visitors that differ count; an OpenAnalytics-only person
    // (for example a browser that blocked DataFast) is reported, not failed.
    expect(changed.aggregate.mismatched).toBe(1)
    expect(changed.extra).toHaveLength(1)
    const extraOnly = compareHistory(scope, input.profiles, {
      ...actual,
      browsers: [...actual.browsers, { ...actual.browsers[0]!, browser: 'only-oa' }],
    })
    expect(extraOnly.visitors.every((v) => !v.mismatches.length)).toBe(true)
    expect(extraOnly.extra).toHaveLength(1)
    expect(extraOnly.aggregate.mismatched).toBe(0)
    expect(extraOnly.exitCode).toBe(0)
    expect(changed.aggregate.openanalytics.pageviews).toBe(3)
    for (const value of [
      visitorId,
      digest,
      live,
      'extra-id',
      'hidden-source',
      'private-order',
      'secret@example.org',
    ])
      expect(JSON.stringify([result, changed])).not.toContain(value)
    writeFileSync(
      join(dir, digest + '.profile.json'),
      JSON.stringify({ ...profile, visitorId: 'wrong' }),
    )
    await expect(
      readProfiles(dir, { from: '2024-01-01', zone: 'UTC', cutover: '2024-01-02' }, []),
    ).rejects.toThrow()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('runs the documented consent gate before loading the tracker and preserves valid cookies', async () => {
  const doc = readFileSync(new URL('../../SELF-HOSTING.md', import.meta.url), 'utf8')
  const snippet = doc
    .split('##### Seed the visitor cookie')[1]
    ?.split('```js\n')[1]
    ?.split('\n```')[0]
  expect(snippet).toBeTruthy()
  async function run(
    allowed: boolean,
    current = '',
    gpc = false,
    df = encodeURIComponent(visitorId),
    race = false,
  ) {
    const prefix = 'oa_v_oa_pk_example='
    let cookie = 'datafast_visitor_id=' + df + '; ' + prefix + current
    const writes: string[] = []
    const scripts: unknown[] = []
    const document = {
      get cookie() {
        return cookie
      },
      set cookie(raw: string) {
        writes.push(raw)
        if (!raw.includes('Domain=co.uk;')) cookie = raw.split(';')[0]!
      },
      createElement: () => ({ dataset: {} }),
      head: { append: (script: unknown) => scripts.push(script) },
    }
    const window = {
      document,
      location: { hostname: 'sub.example.co.uk', protocol: 'https:' },
      navigator: { globalPrivacyControl: gpc },
      crypto,
    }
    const context = { ...window, window, TextEncoder, hasVisitorConsent: () => allowed }
    const pending = runInNewContext(snippet!, context)
    if (race) cookie = prefix + 'b'.repeat(32)
    await pending
    return { window, scripts, writes }
  }
  const { window, scripts, writes } = await run(true, 'bad')
  expect(writes).toHaveLength(2)
  expect(writes[1]).toBe(
    'oa_v_oa_pk_example=' +
      digest.slice(0, 32) +
      ';Path=/;SameSite=Lax;Max-Age=31536000;Domain=example.co.uk;Secure',
  )
  expect(scripts).toMatchObject([
    {
      dataset: {
        key: 'oa_pk_example',
        collector: 'https://c.example.org',
        visitorConsent: 'granted',
        visitorId: 'cookie',
      },
    },
  ])
  const storage = memoryStorage()
  storage.set('oa_v_oa_pk_example', 'a'.repeat(32) + Date.now())
  expect(
    visitorToken(
      window as unknown as Window & typeof globalThis,
      storage,
      'oa_pk_example',
      Date.now(),
    ),
  ).toBe(digest.slice(0, 32))
  expect((await run(false)).scripts).toEqual([])
  expect((await run(true, '', true)).writes).toEqual([])
  expect((await run(true, 'a'.repeat(32))).writes).toEqual([])
  expect((await run(true, '', false, 'invalid%')).writes).toEqual([])
  expect((await run(true, '', false, undefined, true)).writes).toEqual([])
})

it('sends a compatibility alias only for an existing unseeded cookie with consent', async () => {
  const doc = readFileSync(new URL('../../SELF-HOSTING.md', import.meta.url), 'utf8')
  const code = doc
    .split('##### Optional anonymous visitor matching')[1]!
    .split('```js\n')[1]!
    .split('\n```')[0]!
  const run = async (token: string, consent = true) => {
    const sent: unknown[] = []
    await runInNewContext(code, {
      document: {
        cookie:
          'datafast_visitor_id=' + encodeURIComponent(visitorId) + '; oa_v_oa_pk_example=' + token,
      },
      window: { oa: { track: (...args: unknown[]) => sent.push(args) } },
      navigator: {},
      crypto,
      TextEncoder,
      hasVisitorConsent: () => consent,
    })
    return sent
  }
  expect(await run(digest.slice(0, 32))).toEqual([])
  expect(await run('a'.repeat(32), false)).toEqual([])
  expect(await run('')).toEqual([])
  expect(await run('a'.repeat(32))).toEqual([
    ['datafast_alias', { df_sha256: expect.stringMatching(/^[a-p]{64}$/) }],
  ])
})
