import { createHmac } from 'node:crypto'
import {
  DEFAULT_SESSION_CONFIG,
  IDENTITY_DERIVATION_VERSION,
  normalizeUserAgentLabels,
  refSourceOf,
  isEngaged,
  externalUserIdHash,
  historyVisitor,
  ImportRunFailure,
  isCalendarDate,
  zonedDateStart,
  type HistoryVisitor,
  type IdentityKey,
  type ImportRunSummary,
} from '@openanalytics/domain'
import type { ImportedAggregatesWriter } from '@openanalytics/clickhouse'
import { recordStagingProgress } from '@openanalytics/postgres'
import type { JobExecutorContext } from '../jobs/runner.ts'

function invalid(): never {
  throw new ImportRunFailure('malformed_archive', 'Invalid DataFast history')
}
const stamp = (at: number) => new Date(at).toISOString().slice(0, -1).replace('T', ' ')

// The provider has no per-visit keys. Give each inferred session its own
// hint so filtered events and visitor trails have the same owner.
export function reconstruct(
  row: HistoryVisitor,
  siteId: string,
  runId: string,
  key: IdentityKey,
  aliases?: ReadonlyMap<string, string>,
) {
  const hash = (label: string) =>
    createHmac('sha256', key.secret)
      .update(
        [IDENTITY_DERIVATION_VERSION, 'datafast', key.keyVersion, siteId, row.id, label].join('\n'),
      )
      .digest('hex')
  // A browser hint cannot assign an account. Preserve the identify path,
  // and keep all per-visit keys scoped to their original DataFast visitor.
  const alias = row.user.trim() ? undefined : aliases?.get(row.id)
  const anonymous_id = alias ?? 'v_' + hash('visitor')
  const user_id = row.user.trim()
    ? externalUserIdHash({ siteId, externalUserId: row.user, key }).userId
    : ''
  const ua = normalizeUserAgentLabels(row.browser, row.os, row.device)
  const ref = !row.source && !row.referrer ? refSourceOf({ query: { ref: row.ref } }) : null
  const base = {
    site_id: siteId,
    import_run_id: runId,
    anonymous_id,
    referrer_domain: ref?.domain ?? row.referrer,
    utm_source: row.source,
    utm_medium: row.medium,
    utm_campaign: row.campaign,
    device_type: ua.deviceType,
    browser: ua.browser,
    os: ua.os,
    country: row.country,
    city: row.city,
  }
  const gap = DEFAULT_SESSION_CONFIG.SESSION_INACTIVITY_MINUTES * 60000
  const cap = DEFAULT_SESSION_CONFIG.SESSION_MAX_LENGTH_HOURS * 3600000
  const sessions = [],
    events = []
  for (let n = 0; n < row.events.length;) {
    const first = row.events[n]!
    let j = n + 1
    while (
      j < row.events.length &&
      row.events[j]!.at - row.events[j - 1]!.at < gap &&
      row.events[j]!.at - first.at < cap
    )
      j++
    const last = row.events[j - 1]!
    const hint = hash('hint:' + first.at)
    const pages = row.events.slice(n, j).filter((e) => e.path)
    const start = stamp(first.at)
    sessions.push({
      ...base,
      session_id: hash('session:' + first.at),
      session_hint: hint,
      session_hints: [hint],
      version: 1,
      finalized: 1,
      visitor_id: user_id || anonymous_id,
      user_id,
      session_start: start,
      session_end: stamp(last.at),
      first_seen: stamp(Math.min(first.at, row.first || first.at)),
      pageviews: pages.length,
      engaged: Number(
        isEngaged({
          pageviews: pages.length,
          activeDurationMs: 0,
          hasMeaningfulCustomOrConversion: pages.length < j - n,
        }),
      ),
      session_duration_ms: last.at - first.at,
      active_duration_ms: 0,
      entry_page_path: pages[0]?.path ?? '',
      exit_page_path: pages.at(-1)?.path ?? '',
      computed_at: start,
    })
    let host = ''
    function event(at: number, type: string, name: string, path: string, index: number) {
      const id = hash([at, type, index].join(':'))
      const occurred_at = stamp(at)
      return {
        ...base,
        session_id: hint,
        user_id: type === 'identify' ? user_id : '',
        type,
        name,
        page_path: path,
        page_url: host ? 'https://' + host + path : '',
        region: row.region,
        utm_content: row.content,
        utm_term: row.term,
        ref_source: ref?.value ?? '',
        schema_version: 1,
        origin: 'import',
        sdk: 'datafast',
        batch_id: runId,
        billable: 0,
        properties: '{}',
        occurred_at,
        received_at: occurred_at,
        accepted_at: occurred_at,
        event_id: [
          id.slice(0, 8),
          id.slice(8, 12),
          '4' + id.slice(13, 16),
          '8' + id.slice(17, 20),
          id.slice(20, 32),
        ].join('-'),
      }
    }
    // Live pageviews count cookie ids. Only an identify row carries the
    // external hash, for profile linking, search and funnel folding.
    if (user_id) events.push(event(first.at, 'identify', '', '', n))
    let path = ''
    for (; n < j; n++) {
      const e = row.events[n]!
      path = e.path || path
      if (e.path) host = e.host
      const type = e.goal ? (e.conversion ? 'conversion' : 'custom_event') : 'page_view'
      events.push(event(e.at, type, e.goal, path, n))
    }
  }
  return { sessions, events, joined: alias !== undefined }
}

export async function stageHistory(input: {
  aliases: ReadonlyMap<string, string>
  lines: AsyncIterable<string>
  siteId: string
  runId: string
  job: JobExecutorContext
  writer: ImportedAggregatesWriter
  cutover: string
  timezone: string
  progress: Record<string, number>
  chunkBytes: number
}): Promise<ImportRunSummary | null> {
  const { siteId, runId, job, writer, cutover, timezone, progress } = input
  const key = job.resources?.historyKey
  if (!key || !writer.insertHistory)
    throw new ImportRunFailure('adapter_unavailable', 'Missing history writer or identity key')
  const reports = { events: { rows: 0, chunks: 0 }, sessions: { rows: 0, chunks: 0 } }
  const batch: { events: Record<string, unknown>[]; sessions: Record<string, unknown>[] } = {
    events: [],
    sessions: [],
  }
  let bytes = 0,
    from = '',
    start = 0,
    total = 0,
    joined = 0,
    finished = false
  const end = zonedDateStart(cutover, timezone)
  const seen = new Set<string>()
  const monthly: NonNullable<ImportRunSummary['monthly']> = {}
  const formatter = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone })
  async function flush() {
    if (!(await job.extendLease())) return false
    for (const report of ['events', 'sessions'] as const) {
      const rows = batch[report]
      if (!rows.length) continue
      const chunk = reports[report].chunks++
      reports[report].rows += rows.length
      if (chunk >= (progress[report] ?? 0)) {
        await writer.insertHistory!({
          report,
          rows,
          insertDeduplicationToken: runId + ':' + report + ':' + chunk,
        })
        await recordStagingProgress(job.db, { importRunId: runId, report, nextChunk: chunk + 1 })
      }
      batch[report] = []
    }
    bytes = 0
    return true
  }
  let header: Record<string, unknown> | undefined
  let activity: unknown[] = []
  function finishVisitor() {
    if (!header || !activity.length) invalid()
    const result = historyVisitor.safeParse({ ...header, events: activity })
    if (!result.success) invalid()
    const row = result.data
    if (seen.has(row.id)) invalid()
    seen.add(row.id)
    const days = new Set<string>()
    let previous = start
    for (const e of row.events) {
      if (e.at < previous || e.at >= end) invalid()
      previous = e.at
      if (!e.path) continue
      const day = formatter.format(e.at)
      const counts = (monthly[day.slice(0, 7)] ??= { pageviews: 0, visitors: 0 })
      counts.pageviews++
      if (!days.has(day)) counts.visitors++
      days.add(day)
    }
    const data = reconstruct(row, siteId, runId, key!, input.aliases)
    if (data.joined) joined++
    for (const event of data.events) batch.events.push(event)
    for (const session of data.sessions) batch.sessions.push(session)
    total += row.events.length
    activity = []
  }
  for await (const line of input.lines) {
    if (!line) continue
    if (finished) invalid()
    let data: Record<string, unknown>
    try {
      data = JSON.parse(line)
    } catch {
      invalid()
    }
    if (!data || typeof data !== 'object') invalid()
    if (!from) {
      if (
        data['version'] !== 1 ||
        data['zone'] !== timezone ||
        data['cutover'] !== cutover ||
        !isCalendarDate(data['from']) ||
        data['from'] >= cutover ||
        data['from'] < '1970-01-02' ||
        end > Date.now()
      )
        invalid()
      from = data['from']
      start = zonedDateStart(from, timezone)
    } else if ('at' in data) {
      if (!header || activity.length >= 100000) invalid()
      activity.push(data)
      bytes += Buffer.byteLength(line) + 1024
    } else {
      if (header) finishVisitor()
      if (bytes >= input.chunkBytes && !(await flush())) return null
      if ('events' in data) {
        if (data['events'] !== total || !total) invalid()
        finished = true
      } else header = data
    }
  }
  if (!finished) invalid()
  if (!(await flush())) return null
  return {
    reports,
    monthly,
    joined_visitors: joined,
    total_rows: reports.events.rows + reports.sessions.rows,
    date_range: { from, to: new Date(Date.parse(cutover) - 86400000).toISOString().slice(0, 10) },
    source_timezone: timezone,
    proposed_cutover_date: cutover,
    warnings: [
      { code: 'sessions_reconstructed', count: reports.sessions.rows },
      { code: 'goal_properties_unavailable', count: 0 },
    ],
  }
}
