/** Private, resumable export of DataFast visitor timelines. Payment references only. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  statSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  normalizeCustomerEmail,
  historyVisitor,
  historyPayment,
  historyPaymentSource,
  type HistoryVisitor,
  isCalendarDate,
  zonedDateStart,
} from '@openanalytics/domain'
import { referrer } from './datafast-import.ts'

interface Profile {
  visitorId: string
  identity: {
    countryCode?: string
    region?: string
    city?: string
    browser?: { name?: string }
    os?: { name?: string }
    device?: { type?: string }
    params?: Record<string, string>
  }
  profile?: { userId?: string; metadata?: { email?: string } }
  activity: {
    pageViewCount: number
    visitorFirstSeenAt?: string
    firstVisitAt?: string
    visitedPages: { timestamp: string; url: string }[]
    completedGoals: {
      timestamp: string
      name: string
      type: string
      provider?: string
      providerRefId?: string
    }[]
  }
}
type Acquisition = Record<string, string | null>
type Visitor = { visitorId: string; acquisition?: Acquisition }
const digest = (id: string) => createHash('sha256').update(id).digest('hex')
class ExportError extends Error {}
function readProfile(path: string): Profile {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new ExportError('Invalid cached profile')
  }
}
function instant(value: string) {
  const at = Date.parse(value)
  if (!Number.isFinite(at)) throw new ExportError('Invalid activity timestamp')
  return at
}
function pageUrl(value: string, domain: string) {
  try {
    // Profiles also return host/path with no protocol.
    const bareHost = /^(?:\[[\da-f:]+\]|[\w-]+(?:\.[\w-]+)+)(?::\d+)?(?:[/?#]|$)/i.test(value)
    const url = new URL(bareHost ? 'https://' + value : value, 'https://' + domain)
    if (!/^https?:$/.test(url.protocol)) throw new Error()
    return url
  } catch {
    throw new ExportError('Invalid page URL')
  }
}

function backoff(headers: Headers, base: number) {
  const now = Date.now()
  function delay(header: string, relative: boolean) {
    const value = headers.get(header)?.trim()
    if (!value) return 0
    const number = Number(value)
    if (Number.isFinite(number)) {
      if (relative) return number * 1000
      return (number >= 1e12 ? number : number * 1000) - now
    }
    const time = Date.parse(value)
    return Number.isFinite(time) ? time - now : 0
  }
  return Math.min(
    15 * 60_000,
    Math.max(base, delay('retry-after', true), delay('x-ratelimit-reset', false)),
  )
}

function acquisitionFields(a: Acquisition, params?: Record<string, string>) {
  const param = (key: string) => a[key] || params?.[key] || ''
  return {
    referrer: referrer(a['referrer'] || ''),
    source: param('utm_source'),
    medium: param('utm_medium'),
    campaign: param('utm_campaign'),
    content: param('utm_content'),
    term: param('utm_term'),
    ref: param('ref') || param('source') || param('via'),
  }
}

export function timeline(
  p: Profile,
  a: Acquisition,
  start: number,
  end: number,
  domain: string,
): HistoryVisitor {
  const { identity: i, activity: h } = p
  if (!Number.isSafeInteger(h.pageViewCount)) throw new ExportError('Invalid page count')
  if (h.pageViewCount !== h.visitedPages.length)
    throw new ExportError(
      `Incomplete page timeline: expected ${h.pageViewCount}, received ${h.visitedPages.length}`,
    )
  const events: HistoryVisitor['events'] = []
  for (const page of h.visitedPages) {
    const at = instant(page.timestamp)
    if (at < start || at >= end) continue
    const url = pageUrl(page.url, domain)
    events.push({ at, path: url.pathname, host: url.hostname, goal: '' })
  }
  for (const g of h.completedGoals) {
    if (g.type !== 'custom') continue
    const at = instant(g.timestamp)
    if (at >= start && at < end) events.push({ at, path: '', host: '', goal: g.name })
  }
  events.sort((x, y) => x.at - y.at)
  const first = h.visitorFirstSeenAt || h.firstVisitAt
  return historyVisitor.parse({
    id: digest(p.visitorId),
    user: p.profile?.userId ?? '',
    first: first ? instant(first) : 0,
    country: i.countryCode?.toUpperCase() ?? '',
    region: i.region ?? '',
    city: i.city ?? '',
    browser: i.browser?.name ?? '',
    os: i.os?.name ?? '',
    device: i.device?.type ?? '',
    ...acquisitionFields(a, i.params),
    events,
  })
}

interface Options {
  domain: string
  from: string
  cutover: string
  directory: string
  websiteId?: string | undefined
  token: string
  rebuildOffline?: boolean
  /** Goal names to import as conversions, so they count as goals. */
  conversions?: readonly string[] | undefined
}
interface Page<T> {
  data: T
  pagination?: { total: number; offset: number; hasMore?: boolean }
}
export async function exportHistory(opts: Options, pause: (ms: number) => Promise<void> = sleep) {
  const { domain, from, cutover, directory, websiteId, token } = opts
  const conversions = new Set(opts.conversions ?? [])
  if (!isCalendarDate(from) || !isCalendarDate(cutover) || from >= cutover || from < '1970-01-02')
    throw new ExportError('Expected FROM before CUTOVER, both YYYY-MM-DD.')
  if (!opts.rebuildOffline && (!token || token.startsWith('dft_') !== Boolean(websiteId)))
    throw new ExportError('Supply the website ID only for an account token.')
  async function get<T>(path: string, query: Record<string, string> = {}): Promise<Page<T>> {
    if (opts.rebuildOffline)
      throw new ExportError('Incomplete offline cache. Resume the original export first.')
    const url = new URL('https://datafa.st/api/v1/' + path)
    url.search = new URLSearchParams(query).toString()
    if (websiteId) url.searchParams.set('websiteId', websiteId)
    for (let attempt = 0; ; attempt++) {
      await pause(1050)
      let response: Response
      try {
        response = await fetch(url, {
          headers: { Authorization: 'Bearer ' + token },
          redirect: 'error',
          signal: AbortSignal.timeout(60000),
        })
      } catch {
        if (attempt >= 5) throw new ExportError('Connection failed, rerun to resume.')
        await pause(1000 * 2 ** attempt)
        continue
      }
      if (response.ok) {
        const body = await response.json()
        if (body.status !== 'success' || !body.data)
          throw new ExportError('Invalid DataFast response')
        return body
      }
      if (attempt >= 5 || (response.status !== 429 && response.status < 500))
        throw new ExportError('DataFast HTTP ' + response.status)
      await pause(
        backoff(response.headers, (response.status === 429 ? 61000 : 1000) * 2 ** attempt),
      )
    }
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  // Do not chmod an existing directory the caller may use for other files.
  if ((statSync(directory).mode & 0o077) !== 0)
    throw new ExportError('Use a private output directory (0700).')
  const path = join(directory, 'history.json')
  const discovery = join(directory, 'discovery.json')
  let zone: string
  if (existsSync(path) && existsSync(discovery)) {
    // Discovery and every cached timeline use this exact timezone and range.
    zone = JSON.parse(readFileSync(path, 'utf8')).zone
    if (typeof zone !== 'string') throw new ExportError('Invalid history manifest')
  } else {
    const { data } = await get<{ domain: string; timezone: string }[]>('analytics/metadata')
    if (data.length !== 1 || data[0]?.domain !== domain)
      throw new ExportError('Check website and domain')
    zone = data[0].timezone
  }
  const manifest = JSON.stringify({ version: 1, domain, from, cutover, zone, websiteId })
  const start = zonedDateStart(from, zone),
    end = zonedDateStart(cutover, zone)
  if (end > Date.now()) throw new ExportError('Only completed days can be imported.')
  if (!existsSync(path)) writeFileSync(path, manifest, { flag: 'wx', mode: 0o600 })
  if (readFileSync(path, 'utf8') !== manifest)
    throw new ExportError('Use a fresh directory for a different website or range.')
  const temp = mkdtempSync(join(directory, 'build-'))
  try {
    const visitors = new Map<string, Acquisition>()
    const bounds = {
      startAt: new Date(start).toISOString(),
      endAt: new Date(end - 1).toISOString(),
      timezone: zone,
    }
    async function pages<T>(endpoint: string, query: Record<string, string>, limit: string) {
      const rows: T[] = []
      let total: number | undefined,
        offset = 0
      for (;;) {
        const r = await get<T[]>(endpoint, { ...query, limit, offset: String(offset) })
        const p = r.pagination
        if (
          !p ||
          !Number.isSafeInteger(p.total) ||
          p.offset !== offset ||
          (total !== undefined && total !== p.total)
        )
          throw new ExportError('DataFast pagination changed, rerun to resume.')
        total = p.total
        rows.push(...r.data)
        // Goal search deduplicates journeys after pagination. Its total
        // can exceed the number returned even on a single terminal page.
        if (query['completedGoal'] && p.hasMore === false) return rows
        if (total === rows.length) return rows
        offset += query['completedGoal'] ? Number(limit) : r.data.length
        if (!r.data.length || rows.length > total) throw new ExportError('Incomplete DataFast page')
      }
    }
    async function list(extra: Record<string, string>) {
      const rows = await pages<Visitor>('visitors', { ...bounds, ...extra }, '250')
      if (!extra['completedGoal'] && new Set(rows.map((r) => r.visitorId)).size !== rows.length)
        throw new ExportError(
          'Duplicate visitor in ' +
            rows.length +
            ' results (' +
            new Set(rows.map((r) => r.visitorId)).size +
            ' distinct). Rerun to resume.',
        )
      for (const row of rows) if (!row.visitorId) throw new ExportError('Missing visitor id')
      return rows
    }
    async function discover(extra: Record<string, string>) {
      for (const { visitorId, acquisition } of await list(extra)) {
        if (!visitors.has(visitorId)) visitors.set(visitorId, acquisition ?? {})
      }
    }
    // Publish discovery atomically, only after all goal pages succeeded.
    // Re-paging a changing result set on resume can skip or duplicate ids.
    if (existsSync(discovery)) {
      const entries: [string, Acquisition][] = JSON.parse(readFileSync(discovery, 'utf8'))
      for (const [id, a] of entries) visitors.set(id, a)
    } else {
      await discover({})
      // Normal visitor search is page-based. Union in goal-only visitors too.
      const goals = await pages<{ goal: string }>(
        'analytics/goals',
        {
          ...bounds,
          startAt: from,
          endAt: new Date(Date.parse(cutover) - 86400000).toISOString().slice(0, 10),
        },
        '1000',
      )
      for (const { goal } of goals) if (goal !== 'payment') await discover({ completedGoal: goal })
      const pending = join(temp, 'discovery')
      writeFileSync(pending, JSON.stringify([...visitors]), { mode: 0o600 })
      renameSync(pending, discovery)
    }
    // DataFast's List visitors docs say completedGoal uses journey analytics,
    // but neither those nor Analyze goals define which touch acquisition names.
    // Treat it as the visitor's conversion source, as observed in the referrer
    // report. Never add visitors or change the acquisition used for traffic.
    const payerFile = join(directory, 'payment-sources.json')
    const payers = new Map<string, Acquisition>()
    if (existsSync(payerFile)) {
      const entries: [string, Acquisition][] = JSON.parse(readFileSync(payerFile, 'utf8'))
      for (const [id, a] of entries) payers.set(id, a)
    } else {
      for (const { visitorId, acquisition } of await list({ completedGoal: 'payment' })) {
        if (acquisition && !payers.has(visitorId)) payers.set(visitorId, acquisition)
      }
      const pending = join(temp, 'payment-sources')
      writeFileSync(pending, JSON.stringify([...payers]), { mode: 0o600 })
      renameSync(pending, payerFile)
    }
    const file = 'datafast-history.ndjson'
    const output = join(temp, file)
    writeFileSync(output, JSON.stringify({ version: 1, from, cutover, zone, domain }) + '\n', {
      mode: 0o600,
    })
    // Discovery order is frozen on disk. Keep the first valid reference
    // across profiles, just as the streaming worker does on older archives.
    const seenPayments = new Set<string>()
    let done = 0,
      events = 0
    for (const [id, a] of visitors) {
      const cache = join(directory, digest(id) + '.json')
      const kept = join(directory, digest(id) + '.profile.json')
      if (opts.rebuildOffline || !existsSync(cache)) {
        if (opts.rebuildOffline && !existsSync(kept))
          throw new ExportError('Missing offline profile. Cannot rebuild this export.')
        const p = opts.rebuildOffline
          ? readProfile(kept)
          : (await get<Profile>('visitors/' + encodeURIComponent(id))).data
        if (p.visitorId !== id) throw new ExportError('Visitor mismatch')
        const row = timeline(p, a, start, end, domain)
        const tmp = join(temp, 'pending')
        if (!opts.rebuildOffline) {
          writeFileSync(tmp, JSON.stringify(p), { mode: 0o600 })
          renameSync(tmp, kept)
        }
        writeFileSync(tmp, JSON.stringify(row), { mode: 0o600 })
        renameSync(tmp, cache)
      }
      const row = historyVisitor.parse(JSON.parse(readFileSync(cache, 'utf8')))
      if (row.id !== digest(id)) throw new ExportError('Cache mismatch')
      // Frame long timelines without exceeding the worker's per-line budget.
      const { events: activity, ...header } = row
      if (activity.length) {
        if (existsSync(kept)) {
          const profile = readProfile(kept)
          if (profile.visitorId !== id || (profile.profile?.userId ?? '').trim() !== row.user)
            throw new ExportError('Profile mismatch')
          const email = normalizeCustomerEmail(profile.profile?.metadata?.email)
          if (row.user && email) header.email = email
          const payments = profile.activity.completedGoals.flatMap((goal) => {
            const { provider, providerRefId } = goal
            if (goal.type !== 'payment') return []
            const at = Date.parse(goal.timestamp)
            const result = historyPayment.safeParse({ provider, providerRefId, at })
            if (!result.success || at < start || at >= end) return []
            const ref = result.data.provider + ':' + result.data.providerRefId
            if (seenPayments.has(ref)) return []
            seenPayments.add(ref)
            return [result.data]
          })
          if (payments.length) {
            header.payments = payments
            const payer = payers.get(id)
            // Explicit Direct clears every field, including the profile's UTMs.
            if (payer) header.paymentSource = historyPaymentSource.parse(acquisitionFields(payer))
          }
        }
        appendFileSync(output, JSON.stringify(header) + '\n')
        // Marked here, not in the cache: changing the list needs no refetch.
        for (const event of activity)
          appendFileSync(
            output,
            JSON.stringify(
              event.goal && conversions.has(event.goal) ? { ...event, conversion: true } : event,
            ) + '\n',
          )
        events += activity.length
      }
      if (++done % 100 === 0)
        process.stderr.write('Checked ' + done + ' of ' + visitors.size + ' profiles\n')
    }
    if (!events) throw new ExportError('No activity in selected range')
    appendFileSync(output, JSON.stringify({ events }) + '\n')
    const zip = join(temp, 'history.zip')
    execFileSync('zip', ['-qXz', 'history.zip', file], {
      cwd: temp,
      input: 'OpenAnalytics-Timezone: ' + zone + '\n',
      stdio: ['pipe', 'ignore', 'ignore'],
      env: { PATH: process.env['PATH'] },
    })
    chmodSync(zip, 0o600)
    const target = join(directory, 'datafast-history.zip')
    renameSync(zip, target)
    return target
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}
if (import.meta.main) {
  try {
    const args = process.argv.slice(2)
    const flag = args.find((a) => a.startsWith('--conversions='))
    const conversions = flag
      ? flag
          .slice('--conversions='.length)
          .split(',')
          .map((name) => name.trim())
          .filter(Boolean)
      : []
    const [domain, from, cutover, out, websiteId] = args.filter((a) => !a.startsWith('--'))
    if (!domain || !from || !cutover || !out)
      throw new ExportError(
        'Usage: node scripts/datafast-history.ts DOMAIN FROM CUTOVER DIRECTORY [WEBSITE_ID] [--conversions=goal,goal] [--rebuild-offline]',
      )
    const rebuildOffline = args.includes('--rebuild-offline')
    const token = rebuildOffline
      ? ''
      : (process.env['DATAFAST_API_KEY'] ??
        JSON.parse(readFileSync(join(homedir(), '.config/datafast/config.json'), 'utf8')).token)
    await exportHistory({
      domain,
      from,
      cutover,
      directory: resolve(out),
      websiteId,
      token,
      rebuildOffline,
      conversions,
    })
    console.log('Export complete. The archive is in the private output directory.')
  } catch (e) {
    console.error(
      e instanceof ExportError
        ? e.message
        : 'Export failed. Check credentials, timeline format, network and output directory, then rerun to resume.',
    )
    process.exitCode = 1
  }
}
