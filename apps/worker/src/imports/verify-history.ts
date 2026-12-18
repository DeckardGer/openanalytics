import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import {
  readHistoryParity,
  type BrowserActivity,
  type HistoryWindow,
} from '@openanalytics/clickhouse'
import {
  DEFAULT_SESSION_CONFIG,
  externalUserIdHash,
  historyVisitor,
  isCalendarDate,
  loadServiceEnv,
  refSourceOf,
  zonedDateStart,
  type IdentityKey,
  type ImportRunSummary,
} from '@openanalytics/domain'
import {
  createDatabase,
  createPool,
  readImportRun,
  resolveImportSite,
} from '@openanalytics/postgres'
import { historyHash, seededVisitor } from './history.ts'

const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const short = (value: string) => digest(value).slice(0, 12)

interface Profile {
  visitorId: string
  profile?: { userId?: string }
  activity: {
    visitCount?: number
    pageViewCount: number
    visitedPages: { timestamp: string }[]
    completedGoals: {
      timestamp: string
      type: string
      name: string
      provider?: string
      providerRefId?: string
    }[]
  }
}

type Activity = Omit<BrowserActivity, 'browser' | 'accounts' | 'trail'>
interface Expected extends Activity {
  id: string
  user: string
  orders: string[]
  trail: string
  inferred: boolean
}

function instant(value: string) {
  const at = Date.parse(value)
  if (!Number.isFinite(at)) throw new Error('Invalid timestamp')
  return at
}

// The private raw profile supplies counts and times independently of the
// archive. Acquisition comes from List visitors, cached in the sibling file.
export async function readProfiles(
  directory: string,
  range: { from: string; zone: string; cutover: string },
  conversions: readonly string[],
) {
  async function load<T>(name: string): Promise<T> {
    return JSON.parse(await readFile(join(directory, name + '.json'), 'utf8'))
  }
  const manifest = await load<{ from: string; zone: string; cutover: string; version: number }>(
    'history',
  )
  if (
    manifest.version !== 1 ||
    manifest.from !== range.from ||
    manifest.zone !== range.zone ||
    !isCalendarDate(manifest.cutover) ||
    manifest.cutover < range.cutover
  )
    throw new Error('Wrong export interval')
  const start = zonedDateStart(range.from, range.zone)
  const cutover = zonedDateStart(range.cutover, range.zone)
  const end = zonedDateStart(manifest.cutover, range.zone)
  if (end > Date.now() || start >= cutover) throw new Error('Invalid export interval')
  const inRange = (at: number) => at >= start && at < end
  const profiles: Expected[] = []
  const seen = new Set<string>()
  const ordersSeen = new Set<string>()
  const entries = await load<[string, unknown][]>('discovery')
  for (const [visitor] of entries) {
    const id = digest(visitor)
    const p = await load<Profile>(id + '.profile')
    const row = historyVisitor.parse(await load(id))
    const h = p.activity
    if (
      !visitor ||
      seen.has(id) ||
      p.visitorId !== visitor ||
      id !== row.id ||
      row.user !== (p.profile?.userId ?? '').trim() ||
      h.pageViewCount !== h.visitedPages.length
    )
      throw new Error('Incomplete profile')
    seen.add(id)
    const pages = h.visitedPages.map((page) => instant(page.timestamp))
    const goals = h.completedGoals.filter((g) => g.type === 'custom')
    const all = [...pages, ...goals.map((g) => instant(g.timestamp))]
    const times = all.filter(inRange).sort((a, b) => a - b)
    const orders: string[] = []
    for (const g of h.completedGoals) {
      if (
        g.type !== 'payment' ||
        g.provider?.toLowerCase() !== 'polar' ||
        !g.providerRefId ||
        !inRange(instant(g.timestamp))
      )
        continue
      const order = digest(g.providerRefId)
      if (!ordersSeen.has(order)) orders.push(order)
      ordersSeen.add(order)
    }
    if (!times.length && !orders.length) continue
    const first = times[0] ?? 0
    const selected = goals.filter((g) => inRange(instant(g.timestamp)))
    const views = pages.filter(inRange)
    const inferred = times.length !== all.length || !Number.isSafeInteger(h.visitCount)
    let sessions = 0,
      previous = 0,
      began = 0
    for (const at of times) {
      if (
        !sessions ||
        at - previous >= DEFAULT_SESSION_CONFIG.SESSION_INACTIVITY_MINUTES * 60000 ||
        at - began >= DEFAULT_SESSION_CONFIG.SESSION_MAX_LENGTH_HOURS * 3600000
      ) {
        sessions++
        began = at
      }
      previous = at
    }
    // Compare paths, names, types and order even when counts match. Sort
    // equal-time events by digest on both sides, since neither records
    // a total order for those. Keep the private labels out of the report.
    const trail = row.events
      .map((e) => {
        const type = e.path
          ? 'page_view'
          : conversions.includes(e.goal)
            ? 'conversion'
            : 'custom_event'
        return { at: e.at, hash: digest(type + ':' + (e.path || e.goal)) }
      })
      .sort((a, b) => a.at - b.at || (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0))
    profiles.push({
      trail: digest(trail.map((e) => e.hash).join('')),
      id,
      user: row.user,
      orders,
      inferred,
      sessions: inferred ? sessions : h.visitCount!,
      pageviews: views.length,
      goals: selected.length,
      conversions: selected.filter((g) => conversions.includes(g.name)).length,
      first,
      last: times.at(-1) ?? 0,
      firstPage: views.sort((a, b) => a - b)[0] ?? 0,
      source: row.source || row.referrer || refSourceOf({ query: { ref: row.ref } })?.domain || '',
    })
  }
  if (!profiles.length) throw new Error('No profiles')
  return { profiles, start, cutover, end }
}

type Observed = Awaited<ReturnType<typeof readHistoryParity>>
const empty = (): Activity => ({
  sessions: 0,
  pageviews: 0,
  goals: 0,
  conversions: 0,
  first: 0,
  last: 0,
  firstPage: 0,
  source: '',
})
function add(total: Activity, row: Activity) {
  total.sessions += row.sessions
  total.pageviews += row.pageviews
  total.goals += row.goals
  total.conversions += row.conversions
  if (row.first && (!total.first || row.first < total.first)) total.first = row.first
  total.last = Math.max(total.last, row.last)
  if (row.firstPage && (!total.firstPage || row.firstPage < total.firstPage)) {
    total.firstPage = row.firstPage
    total.source = row.source
  }
}
function report(a: Activity, payments: number) {
  return {
    sessions: a.sessions,
    pageviews: a.pageviews,
    goals: a.goals,
    conversions: a.conversions,
    payments,
    firstSeen: a.first ? new Date(a.first).toISOString() : null,
    lastSeen: a.last ? new Date(a.last).toISOString() : null,
    firstTouch: a.firstPage ? (a.source ? short(a.source) : 'direct') : null,
  }
}

export function compareHistory(
  { siteId, key, cutover }: HistoryWindow & { key: IdentityKey },
  profiles: Expected[],
  observed: Observed,
) {
  const owners = new Map(observed.owners.map((r) => [r.session, r.browser]))
  const accounts = new Map<string, string>()
  const trails = new Map<string, string>()
  const prefixes = new Map<string, string>()
  const people = new Map<string, Activity>()
  const orders = new Map<string, string[]>()
  const actual = empty(),
    expected = empty()
  // Like Visitors, expand only an unambiguous identify link. Never use
  // an email address as proof that two profiles are the same person.
  for (const b of observed.browsers) {
    const person = b.accounts.length === 1 ? b.accounts[0]! : b.browser
    accounts.set(b.browser, person)
    if (/^v_[a-f0-9]{64}$/.test(b.browser)) prefixes.set(person, b.browser.slice(0, 14))
    // A merged account can have several partial trails. Don't claim an
    // exact sequence match when only per-browser order is available.
    trails.set(person, trails.has(person) ? '' : b.trail)
    const a = people.get(person) ?? empty()
    add(a, b)
    add(actual, b)
    people.set(person, a)
  }
  for (const { buyer, order } of observed.payments) {
    const person = accounts.get(buyer) ?? buyer
    const list = orders.get(person) ?? []
    list.push(order)
    orders.set(person, list)
    if (!people.has(person)) people.set(person, empty())
  }
  const matched = new Set<string>()
  let paymentCount = 0
  const visitors = profiles.map((p) => {
    add(expected, p)
    paymentCount += p.orders.length
    const seed = seededVisitor(p.id, siteId, key)
    const historical = p.first > 0 && p.first < cutover
    const stored = historical
      ? owners.get(historyHash(p.id, siteId, key, 'session:' + p.first))
      : undefined
    const legacy = stored === 'v_' + historyHash(p.id, siteId, key, 'visitor')
    const browser = stored && !legacy ? stored : seed
    const user = p.user ? externalUserIdHash({ siteId, key, externalUserId: p.user }).userId : ''
    const person = user || accounts.get(browser) || browser
    const via = user ? 'identify' : browser !== seed ? 'alias' : 'seed'
    const datafast = report(p, p.orders.length)
    const paid = orders.get(person) ?? []
    const openanalytics = report(people.get(person) ?? empty(), paid.length)
    const mismatches: string[] = Object.keys(datafast).filter(
      (k) =>
        datafast[k as keyof typeof datafast] !== openanalytics[k as keyof typeof openanalytics],
    )
    if (p.orders.slice().sort().join() !== paid.slice().sort().join())
      mismatches.push('paymentReferences')
    if (historical && (!stored || legacy)) mismatches.push('historyIdentity')
    if (user && (historical || accounts.has(browser)) && accounts.get(browser) !== user)
      mismatches.push('identify')
    if (trails.has(person) && trails.get(person) !== p.trail)
      mismatches.push(trails.get(person) ? 'activityOrder' : 'multipleBrowsers')
    if (!people.has(person)) mismatches.push('missingVisitor')
    matched.add(person)
    return {
      visitor: p.id.slice(0, 12),
      visitorPrefix:
        accounts.get(browser) === person && /^v_[a-f0-9]{64}$/.test(browser)
          ? browser.slice(0, 14)
          : (prefixes.get(person) ?? null),
      owner: short(person),
      via,
      inferred: p.inferred,
      datafast,
      openanalytics,
      mismatches,
    }
  })
  const extra = [...people]
    .filter(([id]) => !matched.has(id))
    .map(([id, a]) => ({
      owner: short(id),
      visitorPrefix: prefixes.get(id) ?? null,
      openanalytics: report(a, orders.get(id)?.length ?? 0),
      mismatches: ['openanalyticsOnly'],
    }))
  const datafast = report(expected, paymentCount)
  const openanalytics = report(actual, observed.payments.length)
  return {
    visitors,
    extra,
    aggregate: {
      profiles: profiles.length,
      people: people.size,
      mismatched: visitors.filter((v) => v.mismatches.length).length + extra.length,
      datafast,
      openanalytics,
    },
  }
}

async function main() {
  const {
    values: { site, run, profiles, conversions },
  } = parseArgs({
    options: {
      site: { type: 'string' },
      run: { type: 'string' },
      profiles: { type: 'string' },
      conversions: { type: 'string' },
    },
  })
  if (!site || !run || !profiles) throw new Error()
  const env = loadServiceEnv('worker')
  if (
    !env.DATABASE_URL ||
    !env.CLICKHOUSE_URL ||
    !env.CLICKHOUSE_MAINTENANCE_USER ||
    !env.CLICKHOUSE_MAINTENANCE_PASSWORD ||
    !env.ANONYMOUS_IDENTITY_SECRET
  )
    throw new Error()
  const pool = createPool(env.DATABASE_URL)
  try {
    const db = createDatabase(pool)
    const target = await resolveImportSite(db, site)
    if (!target) throw new Error()
    const generation = await readImportRun(db, { siteId: target.id, importRunId: run })
    const summary = generation?.summary as unknown as ImportRunSummary | null
    const cutover = generation?.cutoverDate ?? summary?.proposed_cutover_date
    if (
      generation?.provider !== 'datafast' ||
      !['ready_for_review', 'published'].includes(generation.state) ||
      !summary?.reports['events'] ||
      !summary.source_timezone ||
      !summary.date_range ||
      !cutover
    )
      throw new Error()
    const { profiles: input, ...window } = await readProfiles(
      profiles,
      { from: summary.date_range.from, zone: summary.source_timezone, cutover },
      conversions?.split(',').map((s) => s.trim()) ?? [],
    )
    const scope = { ...window, siteId: target.id, runId: run }
    const observed = await readHistoryParity(
      {
        url: env.CLICKHOUSE_URL,
        database: env.CLICKHOUSE_DB,
        username: env.CLICKHOUSE_MAINTENANCE_USER,
        password: env.CLICKHOUSE_MAINTENANCE_PASSWORD,
      },
      scope,
    )
    const key = {
      secret: env.ANONYMOUS_IDENTITY_SECRET,
      keyVersion: env.ANONYMOUS_IDENTITY_KEY_VERSION,
    }
    const result = compareHistory({ ...scope, key }, input, observed)
    for (const row of result.visitors) console.log(JSON.stringify(row))
    for (const row of result.extra) console.log(JSON.stringify(row))
    console.log(JSON.stringify({ window, aggregate: result.aggregate }))
    if (result.aggregate.mismatched) process.exitCode = 2
  } finally {
    await pool.end()
  }
}

if (import.meta.main) {
  try {
    await main()
  } catch {
    console.error(
      'Could not verify history. Check worker credentials, site, timeline run, private export files and date range.',
    )
    process.exitCode = 1
  }
}
