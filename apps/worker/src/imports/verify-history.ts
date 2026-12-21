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

type Activity = Omit<BrowserActivity, 'browser' | 'accounts' | 'steps' | 'hints'>
interface Expected extends Activity {
  id: string
  user: string
  orders: string[]
  firstActivity: number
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
    const paymentTimes: number[] = []
    for (const g of h.completedGoals) {
      if (
        g.type !== 'payment' ||
        g.provider?.toLowerCase() !== 'polar' ||
        !g.providerRefId ||
        !inRange(instant(g.timestamp))
      )
        continue
      const order = digest(g.providerRefId)
      if (!ordersSeen.has(order)) {
        orders.push(order)
        paymentTimes.push(instant(g.timestamp))
      }
      ordersSeen.add(order)
    }
    if (!times.length && !orders.length) continue
    const seenTimes = [...times, ...paymentTimes].sort((a, b) => a - b)
    const selected = goals.filter((g) => inRange(instant(g.timestamp)))
    const views = pages.filter(inRange)
    const inferred = times.length !== all.length || !Number.isSafeInteger(h.visitCount)
    const pageTimes = new Set(views)
    let sessions = 0,
      counted = false,
      previous = 0,
      began = times[0] ?? 0
    for (const at of times) {
      if (
        at - previous >= DEFAULT_SESSION_CONFIG.SESSION_INACTIVITY_MINUTES * 60000 ||
        at - began >= DEFAULT_SESSION_CONFIG.SESSION_MAX_LENGTH_HOURS * 3600000
      ) {
        counted = false
        began = at
      }
      if (!counted && pageTimes.has(at)) {
        sessions++
        counted = true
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
      firstActivity: times[0] ?? 0,
      first: seenTimes[0] ?? 0,
      last: seenTimes.at(-1) ?? 0,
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

// Resolve a browser exactly as Visitors does: frozen cookie links first,
// then the group's sole sign-in. Live aliases are evidence for locating
// activity, never proof that the dashboard actually joins two profiles.
function indexPeople(observed: Observed) {
  const groups = new Map<string, string>()
  for (const { browser, links } of observed.owners) {
    if (!links.length) continue
    for (const id of [browser, ...links]) {
      const previous = groups.get(id)
      groups.set(id, previous === undefined || previous === browser ? browser : '')
    }
  }
  const group = (id: string) => groups.get(id) || id
  const retained = new Map<string, Set<string>>()
  for (const b of [...observed.browsers, ...observed.outsideAccounts]) {
    const id = groups.get(b.browser)
    if (!id) continue
    const users = retained.get(id) ?? new Set<string>()
    for (const user of b.accounts) users.add(user)
    retained.set(id, users)
  }
  // Decide the entire group before changing any of its memberships.
  const rejected = new Set<string>()
  for (const [member, id] of groups) {
    if (id && (groups.get(id) !== id || (retained.get(id)?.size ?? 0) > 1)) rejected.add(member)
  }
  for (const member of rejected) groups.delete(member)

  const accounts = new Map<string, Set<string>>()
  for (const b of observed.browsers) {
    const id = group(b.browser)
    const users = accounts.get(id) ?? new Set<string>()
    for (const user of b.accounts) users.add(user)
    accounts.set(id, users)
  }
  function owner(browser: string) {
    const id = group(browser)
    const users = accounts.get(id)
    return users?.size === 1 ? [...users][0]! : id
  }
  const people = new Map<string, { browsers: BrowserActivity[]; payments: Observed['payments'] }>()
  function person(id: string) {
    const data = people.get(id) ?? { browsers: [], payments: [] }
    people.set(id, data)
    return data
  }
  for (const b of observed.browsers) if (b.steps.length) person(owner(b.browser)).browsers.push(b)
  for (const p of observed.payments) person(owner(p.buyer)).payments.push(p)
  const aliases = new Map<string, string[]>()
  for (const { digest, browser } of observed.aliases) {
    const ids = aliases.get(digest) ?? []
    ids.push(browser)
    aliases.set(digest, ids)
  }
  return { owner, people, aliases }
}

function combine(browsers: BrowserActivity[], payments: Observed['payments']) {
  const activity = empty()
  const hints = new Set<string>()
  for (const b of browsers) {
    add(activity, b)
    for (const hint of b.hints) hints.add(hint)
  }
  activity.sessions = hints.size
  for (const { at } of payments) {
    if (!activity.first || at < activity.first) activity.first = at
    activity.last = Math.max(activity.last, at)
  }
  return activity
}

export function compareHistory(
  { siteId, key, cutover }: HistoryWindow & { key: IdentityKey },
  profiles: Expected[],
  observed: Observed,
) {
  const owners = new Map(observed.owners.map((r) => [r.session, r.browser]))
  const { owner, people, aliases } = indexPeople(observed)
  const matched = new Set<string>()
  const actual = empty(),
    expected = empty()
  let paymentCount = 0
  const prefix = (ids: string[]) =>
    ids.find((id) => /^v_[a-f0-9]{64}$/.test(id))?.slice(0, 14) ?? null
  const visitors = profiles.map((p) => {
    add(expected, p)
    paymentCount += p.orders.length
    const seed = seededVisitor(p.id, siteId, key)
    const first = p.firstActivity
    const historical = first > 0 && first < cutover
    const stored = historical
      ? owners.get(historyHash(p.id, siteId, key, 'session:' + first))
      : undefined
    const legacy = stored === 'v_' + historyHash(p.id, siteId, key, 'visitor')
    const user = p.user ? externalUserIdHash({ siteId, key, externalUserId: p.user }).userId : ''
    const candidates = [seed, ...(aliases.get(p.id) ?? [])]
    if (stored && !legacy) candidates.push(stored)
    const ids = [...new Set([...candidates.map(owner), user].filter((id) => id && people.has(id)))]
    for (const id of ids) matched.add(id)
    const browsers = ids.flatMap((id) => people.get(id)!.browsers)
    const payments = ids.flatMap((id) => people.get(id)!.payments)
    const paid = payments.map((p) => p.order)
    const browser = browsers.find((b) => b.browser === seed)?.browser ?? browsers[0]?.browser
    const via = user ? 'identify' : browser && browser !== seed ? 'alias' : 'seed'
    const datafast = report(p, p.orders.length)
    const openanalytics = report(combine(browsers, payments), paid.length)
    const mismatches: string[] = Object.keys(datafast).filter(
      (k) =>
        datafast[k as keyof typeof datafast] !== openanalytics[k as keyof typeof openanalytics],
    )
    if (p.orders.slice().sort().join() !== paid.sort().join()) mismatches.push('paymentReferences')
    if (historical && (!stored || legacy)) mismatches.push('historyIdentity')
    if (user && !ids.includes(user)) mismatches.push('identify')
    if (ids.length > 1) mismatches.push('splitVisitor')
    if (!ids.length) mismatches.push('missingVisitor')
    const steps = browsers
      .flatMap((b) => b.steps)
      .sort(([a, x], [b, y]) => a - b || (x < y ? -1 : x > y ? 1 : 0))
    if (steps.length && digest(steps.map((step) => step[1]).join('')) !== p.trail)
      mismatches.push('activityOrder')
    return {
      visitor: historyHash(p.id, siteId, key, 'parity-report').slice(0, 12),
      visitorPrefix: prefix([browser ?? '', ...browsers.map((b) => b.browser)]),
      owners: ids.map(short),
      via,
      inferred: p.inferred,
      datafast,
      openanalytics,
      mismatches,
    }
  })
  const extra = []
  for (const [id, { browsers, payments }] of people) {
    const activity = combine(browsers, payments)
    add(actual, activity)
    if (!matched.has(id))
      extra.push({
        owner: short(id),
        visitorPrefix: prefix(browsers.map((b) => b.browser)),
        openanalytics: report(activity, payments.length),
        mismatches: ['openanalyticsOnly'],
      })
  }
  const reasons: Record<string, number> = {}
  for (const row of [...visitors, ...extra])
    for (const reason of row.mismatches) reasons[reason] = (reasons[reason] ?? 0) + 1
  const ok = visitors.filter((v) => !v.mismatches.length).length
  // The gate is DataFast visitors. A person only OpenAnalytics saw (a browser
  // that blocked DataFast's script, or a bot one filter kept) is listed in
  // `extra` but does not fail the check: a DataFast visitor whose activity sits
  // in such an unlinked browser already fails on its own row.
  const mismatched = visitors.length - ok
  return {
    visitors,
    extra,
    exitCode: mismatched ? 2 : 0,
    aggregate: {
      profiles: profiles.length,
      people: people.size,
      matched: ok,
      mismatched,
      reasons,
      datafast: report(expected, paymentCount),
      openanalytics: report(actual, observed.payments.length),
    },
  }
}

const reasonLabels: Record<string, string> = {
  sessions: 'Different visit count',
  pageviews: 'Different pageview count',
  goals: 'Different goal count',
  conversions: 'Different conversion count',
  payments: 'Different payment count',
  firstSeen: 'Different first activity time',
  lastSeen: 'Different last activity time',
  firstTouch: 'Different first traffic source',
  paymentReferences: 'Different payment references',
  historyIdentity: 'Missing imported session or old visitor ID',
  identify: 'Account could not be linked',
  splitVisitor: 'Activity split across separate profiles',
  missingVisitor: 'No matching OpenAnalytics visitor',
  activityOrder: 'Different pages, goals or activity order',
  openanalyticsOnly: 'No matching DataFast visitor',
}

export function historySummary(result: ReturnType<typeof compareHistory>) {
  const { profiles, matched, reasons } = result.aggregate
  const noun = profiles === 1 ? 'visitor' : 'visitors'
  return [
    `Compared ${profiles} DataFast ${noun}. ${matched} matched, ${profiles - matched} differed. ${result.extra.length} only in OpenAnalytics.`,
    ...Object.entries(reasons).map(
      ([reason, count]) => `  ${count} — ${reasonLabels[reason] ?? reason}`,
    ),
  ]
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
    for (const line of historySummary(result)) console.log(line)
    for (const row of result.visitors) console.log(JSON.stringify(row))
    for (const row of result.extra) console.log(JSON.stringify(row))
    console.log(JSON.stringify({ window, aggregate: result.aggregate }))
    process.exitCode = result.exitCode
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
