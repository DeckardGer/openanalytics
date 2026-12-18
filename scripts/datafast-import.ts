/** Read-only DataFast exporter. The ZIP goes through the ordinary import review. */
import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { timezoneOffsetMinutes } from '@openanalytics/contracts'
import { PII_REDACTED, redactSensitiveText } from '../packages/domain/src/event-sanitize.ts'
import { canonicalReferrerHost, isRedirectReferrer } from '../packages/domain/src/referrer.ts'
import { isCalendarDate } from '../packages/domain/src/import-runs.ts'
import { EXCLUSION_COUNTRY_CODES } from '../packages/domain/src/iso-countries.ts'

interface Options {
  token: string
  websiteId?: string
  domain: string
  directory: string
  from: string
  cutover: string
}

type Row = Record<string, unknown>
class ExportError extends Error {}

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new ExportError('Invalid or missing DataFast count')
  return value
}

function label(value: unknown): string {
  if (typeof value !== 'string') throw new ExportError('Invalid DataFast dimension')
  return value.replace(/[\r\n]/g, ' ').trim()
}

// Check decoded path segments without changing how ordinary URLs are spelled.
function safeDimension(value: string): string {
  return value
    .split('/')
    .map((part) => {
      let decoded = part
      try {
        decoded = decodeURIComponent(part)
      } catch {
        // A literal percent sign still needs the plain-text checks.
      }
      if (isIP(decoded.replace(/^\[|\]$/g, '')) || redactSensitiveText(decoded) !== decoded)
        return PII_REDACTED
      return part
    })
    .join('/')
}

function nextDay(date: string): string {
  return new Date(Date.parse(date) + 86400000).toISOString().slice(0, 10)
}

function midnight(date: string, zone: string): number {
  const target = Date.parse(date)
  const first = target - timezoneOffsetMinutes(new Date(target), zone) * 60000
  return target - timezoneOffsetMinutes(new Date(first), zone) * 60000
}

async function request(options: Options, endpoint: string, query: Record<string, string>) {
  const url = new URL('https://datafa.st/api/v1/analytics/' + endpoint)
  url.search = new URLSearchParams(query).toString()
  if (options.websiteId) url.searchParams.set('websiteId', options.websiteId)
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, {
      headers: { Authorization: 'Bearer ' + options.token },
      redirect: 'error',
      signal: AbortSignal.timeout(60000),
    })
    if (response.ok) {
      const body = await response.json()
      if (body.status !== 'success' || !Array.isArray(body.data))
        throw new ExportError('Invalid DataFast ' + endpoint + ' response')
      return body as { data: Row[]; pagination?: { total: number; offset: number } }
    }
    if (attempt >= 4 || (response.status !== 429 && response.status < 500))
      throw new ExportError('DataFast ' + endpoint + ' returned HTTP ' + response.status)
    const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000 - Date.now()
    const retry = Number(response.headers.get('retry-after')) * 1000
    const wait = Math.max(retry, reset)
    await sleep(response.status === 429 ? (wait > 0 ? wait + 1000 : 60000) : 1000 * 2 ** attempt)
  }
}

const names = new Intl.DisplayNames(['en'], { type: 'region' })
const codes = new Map([...EXCLUSION_COUNTRY_CODES].map((code) => [names.of(code), code]))
function country(row: Row): string {
  const name = label(row['country'])
  const flag =
    typeof row['image'] === 'string'
      ? /\/([a-z]{2})\.svg$/i.exec(row['image'])?.[1]?.toUpperCase()
      : undefined
  return (
    codes.get(name) ??
    (EXCLUSION_COUNTRY_CODES.has(name)
      ? name
      : flag && EXCLUSION_COUNTRY_CODES.has(flag)
        ? flag
        : '')
  )
}

// Some DataFast sources are channel names. Keep unrecognized labels distinct
// instead of attributing them all to direct traffic.
const hosts = new Map(
  Object.entries({
    'direct/none': '',
    direct: '',
    google: 'google.com',
    bing: 'bing.com',
    duckduckgo: 'duckduckgo.com',
    brave: 'search.brave.com',
    facebook: 'facebook.com',
    instagram: 'instagram.com',
    youtube: 'youtube.com',
    reddit: 'reddit.com',
    linkedin: 'linkedin.com',
    twitter: 'x.com',
    x: 'x.com',
    chatgpt: 'chatgpt.com',
  }),
)
export function referrer(value: unknown): string {
  const name = label(value).toLowerCase()
  return (
    hosts.get(name) ??
    name
      .replace(/^https?:\/\//, '')
      .split(/[/?#]/)[0]!
      .split('@')
      .at(-1)!
  )
}

function metrics(row: Row) {
  const sessions = count(row['sessions'])
  const rate = row['bounce_rate']
  // Live DataFast overview responses use milliseconds. The worker stores total seconds.
  const duration = row['avg_session_duration']
  if (
    typeof rate !== 'number' ||
    rate < 0 ||
    rate > 100 ||
    typeof duration !== 'number' ||
    duration < 0
  )
    throw new ExportError('Missing or invalid session measures')
  return [
    count(row['visitors']),
    count(row['pageviews']),
    Math.round((sessions * rate) / 100),
    sessions,
    count(Math.round((sessions * duration) / 1000)),
  ]
}

// These are the worker's Plausible CSV columns. Zero in a dimension's
// pageviews/visit measures means unavailable. Visitors are never copied into them.
interface Report {
  table: string
  columns: string
  exact?: boolean
  values: (row: Row) => (number | string)[]
}
const measures = 'visitors,visits,visit_duration,bounces,pageviews'
const visitors = (row: Row) => [count(row['visitors']), 0, 0, 0, 0]
const reports: Record<string, Report> = {
  overview: {
    table: 'visitors',
    columns: 'visitors,pageviews,bounces,visits,visit_duration',
    exact: true,
    values: metrics,
  },
  pages: {
    table: 'pages',
    columns: 'hostname,page,visits,visitors,pageviews',
    exact: true,
    values: (r) => [
      label(r['hostname']),
      label(r['path']).split(/[?#]/)[0]!,
      0,
      count(r['visitors']),
      0,
    ],
  },
  referrers: {
    table: 'sources',
    columns: 'source,referrer,utm_source,utm_medium,utm_campaign,utm_content,utm_term,' + measures,
    values: (r) => {
      const host = referrer(r['referrer'])
      return [
        '',
        isRedirectReferrer(canonicalReferrerHost(host)) ? '' : host,
        '',
        '',
        '',
        '',
        '',
        ...visitors(r),
      ]
    },
  },
  countries: {
    table: 'locations',
    columns: 'country,region,' + measures,
    values: (r) => [country(r), '', ...visitors(r)],
  },
  devices: {
    table: 'devices',
    columns: 'device,' + measures,
    exact: true,
    values: (r) => [label(r['device']), ...visitors(r)],
  },
  browsers: {
    table: 'browsers',
    columns: 'browser,browser_version,' + measures,
    values: (r) => [label(r['browser']), '', ...visitors(r)],
  },
  'operating-systems': {
    table: 'operating_systems',
    columns: 'operating_system,operating_system_version,' + measures,
    values: (r) => [label(r['operating_system']), '', ...visitors(r)],
  },
  goals: {
    table: 'custom_events',
    columns: 'name,visitors,events',
    values: (r) => [label(r['goal']), count(r['visitors']), count(r['completions'])],
  },
}

async function fetchDay(options: Options, date: string, timezone: string) {
  const day: Record<string, string> = {}
  for (const [endpoint, report] of Object.entries(reports)) {
    // Verified against the API: equal date strings returned empty pages and
    // devices, while ISO bounds pulled adjacent days into countries/browsers.
    const query = report.exact
      ? {
          startAt: new Date(midnight(date, timezone)).toISOString(),
          endAt: new Date(midnight(nextDay(date), timezone) - 1).toISOString(),
        }
      : { startAt: date, endAt: date }
    let offset = 0
    let csv = ''
    for (;;) {
      const { data, pagination } = await request(options, endpoint, {
        timezone,
        ...query,
        limit: '1000',
        offset: String(offset),
      })
      for (const row of data) {
        const cells = report
          .values(row)
          .map((v) =>
            typeof v === 'number' ? v : '"' + safeDimension(v).replaceAll('"', '""') + '"',
          )
        csv += date + ',' + cells.join(',') + '\n'
      }
      if (endpoint === 'overview') {
        if (data.length !== 1) throw new ExportError('Expected one daily overview')
        break
      }
      if (!pagination || pagination.offset !== offset)
        throw new ExportError('Invalid DataFast pagination')
      offset += data.length
      if (offset === count(pagination.total)) break
      if (!data.length || offset > pagination.total)
        throw new ExportError('Incomplete DataFast report')
    }
    day[report.table] = csv
  }
  return day
}

export async function exportDataFast(options: Options): Promise<string> {
  const { from, cutover, domain, directory } = options
  if (!isCalendarDate(from) || !isCalendarDate(cutover) || from < '1970-01-01' || from >= cutover)
    throw new ExportError('Expected YYYY-MM-DD dates with from before cutover')
  const { data } = await request(options, 'metadata', {})
  if (!domain || data.length !== 1 || data[0]?.['domain'] !== domain)
    throw new ExportError('Check the domain and DataFast website selection')
  const timezone = label(data[0]['timezone'])
  if (midnight(cutover, timezone) > Date.now())
    throw new ExportError('Only completed days can be imported')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const identity = JSON.stringify({ domain, timezone, websiteId: options.websiteId, version: 2 })
  const manifest = join(directory, 'site.json')
  if (!existsSync(manifest)) writeFileSync(manifest, identity, { flag: 'wx', mode: 0o600 })
  if (readFileSync(manifest, 'utf8') !== identity)
    throw new ExportError('Choose a fresh output directory for this site')
  const staging = mkdtempSync(join(directory, 'build-'))
  try {
    const last = new Date(Date.parse(cutover) - 86400000).toISOString().slice(0, 10)
    const filename = (table: string) =>
      'imported_' + table + '_' + (from + '_' + last).replaceAll('-', '') + '.csv'
    const tables = Object.values(reports)
    for (const report of tables)
      writeFileSync(join(staging, filename(report.table)), 'date,' + report.columns + '\n')
    for (let date = from; date < cutover; date = nextDay(date)) {
      const path = join(directory, date + '.json')
      if (!existsSync(path)) {
        const day = await fetchDay(options, date, timezone)
        const tmp = join(staging, 'day.tmp')
        writeFileSync(tmp, JSON.stringify(day), { mode: 0o600 })
        renameSync(tmp, path)
        process.stderr.write('Completed ' + date + '\n')
      }
      const day = JSON.parse(readFileSync(path, 'utf8'))
      for (const { table } of tables) {
        if (typeof day[table] !== 'string') throw new ExportError('Incomplete daily cache')
        appendFileSync(join(staging, filename(table)), day[table])
      }
    }
    execFileSync('zip', ['-qXz', 'datafast.zip', ...tables.map((r) => filename(r.table))], {
      cwd: staging,
      input: 'OpenAnalytics-Timezone: ' + timezone + '\n',
      stdio: ['pipe', 'ignore', 'ignore'],
      env: { PATH: process.env['PATH'] },
    })
    const target = join(directory, 'datafast-' + from + '-' + last + '.zip')
    chmodSync(join(staging, 'datafast.zip'), 0o600)
    renameSync(join(staging, 'datafast.zip'), target)
    return target
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  try {
    const [domain, from, cutover, output, websiteId] = process.argv.slice(2)
    if (!domain || !from || !cutover || !output)
      throw new ExportError(
        'Usage: node scripts/datafast-import.ts DOMAIN FROM CUTOVER DIRECTORY [WEBSITE_ID]',
      )
    const token =
      process.env['DATAFAST_API_KEY'] ??
      JSON.parse(readFileSync(join(homedir(), '.config/datafast/config.json'), 'utf8')).token
    if (typeof token !== 'string' || !token || token.startsWith('dft_') !== Boolean(websiteId))
      throw new ExportError(
        'Pass a website ID only with an account token. Check DataFast authentication.',
      )
    const path = await exportDataFast({
      domain,
      from,
      cutover,
      directory: resolve(output),
      token,
      ...(websiteId ? { websiteId } : {}),
    })
    process.stdout.write('Ready for review: ' + path + '\n')
  } catch (error) {
    process.stderr.write(
      (error instanceof ExportError
        ? error.message
        : 'Export failed. Check authentication, network, output directory and zip, then rerun to resume.') +
        '\n',
    )
    process.exitCode = 1
  }
}
