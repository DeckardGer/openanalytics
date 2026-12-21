import { crawlerRows } from './crawler-history.ts'
import { toAttributionRow } from '../revenue/attribute.ts'
import { createHash, createHmac } from 'node:crypto'
import {
  revenueJourneyOf,
  REVENUE_ATTRIBUTION_MODEL_VERSION,
  REVENUE_ATTRIBUTION_WINDOW_DAYS,
  REVENUE_JOURNEY_MAX_TOUCHPOINTS,
  DEFAULT_SESSION_CONFIG,
  IDENTITY_DERIVATION_VERSION,
  normalizeUserAgentLabels,
  refSourceOf,
  isEngaged,
  anonymousIdentityFor,
  externalUserIdHash,
  historyVisitor,
  historyCrawlerPage,
  ImportRunFailure,
  isCalendarDate,
  zonedDateStart,
  type HistoryVisitor,
  type IdentityKey,
  type ImportRunSummary,
} from '@openanalytics/domain'
import type { ImportedAggregatesWriter } from '@openanalytics/clickhouse'
import {
  stageHistoryEmails,
  countHistoryEmails,
  type HistoryEmail,
  recordStagingProgress,
} from '@openanalytics/postgres'
import type { JobExecutorContext } from '../jobs/runner.ts'

function invalid(): never {
  throw new ImportRunFailure('malformed_archive', 'Invalid DataFast history')
}
const stamp = (at: number) => new Date(at).toISOString().slice(0, -1).replace('T', ' ')

// The archive id is already SHA-256 of the decoded, untrimmed cookie.
// The collector's stable branch ignores date, address and user agent.
export function seededVisitor(id: string, siteId: string, key: IdentityKey) {
  return anonymousIdentityFor({
    visitorId: id.slice(0, 32),
    siteId,
    key,
    occurredAt: new Date(0),
    ip: 'unknown',
    userAgent: null,
  }).anonymousId
}

export function historyHash(id: string, siteId: string, key: IdentityKey, label: string) {
  return createHmac('sha256', key.secret)
    .update([IDENTITY_DERIVATION_VERSION, 'datafast', key.keyVersion, siteId, id, label].join('\n'))
    .digest('hex')
}

// The provider has no per-visit keys. Give each inferred session its own
// hint so filtered events and visitor trails have the same owner.
export function reconstruct(
  row: HistoryVisitor,
  siteId: string,
  runId: string,
  key: IdentityKey,
  aliases?: ReadonlyMap<string, string[]>,
) {
  const hash = (label: string) => historyHash(row.id, siteId, key, label)
  // A browser hint cannot assign an account. Preserve the identify path,
  // and keep all per-visit keys scoped to their original DataFast visitor.
  const alias = aliases?.get(row.id)
  // Pageview rollups count browser ids even on identified sessions. Keep
  // the seed there too, while identify and payment ownership use user_id.
  const seed = seededVisitor(row.id, siteId, key)
  // Identified rows keep their own seed. Store candidates separately so
  // even a later conflicting sign-in can veto the link at read time.
  const anonymous_id = row.user.trim() ? seed : (alias?.[0] ?? seed)
  // Keep the seed reachable even if the cookie resets after publication.
  const links = alias ? [...new Set([...alias, seed])].filter((id) => id !== anonymous_id) : []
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
      utm_content: row.content,
      utm_term: row.term,
      session_id: hash('session:' + first.at),
      session_hint: hint,
      session_hints: [hint],
      linked_browsers: n === 0 ? links : [],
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
  return { sessions, events, joined: anonymous_id !== seed }
}

type Sessions = ReturnType<typeof reconstruct>['sessions']

type Order = { sessions: Sessions; paymentSource: HistoryVisitor['paymentSource'] }

function historyCredit({ sessions, paymentSource }: Order, objectId: string, paid: number) {
  const from = paid - REVENUE_ATTRIBUTION_WINDOW_DAYS * 86400000
  const touches = sessions.flatMap((s) => {
    const sessionStartMs = Date.parse(s.session_start.replace(' ', 'T') + 'Z')
    if (sessionStartMs < from || sessionStartMs > paid) return []
    return [
      {
        sessionStartMs,
        sessionId: s.session_id,
        userId: s.user_id,
        anonymousId: s.anonymous_id,
        referrerDomain: s.referrer_domain,
        utmSource: s.utm_source,
        utmMedium: s.utm_medium,
        utmCampaign: s.utm_campaign,
        utmContent: s.utm_content,
        utmTerm: s.utm_term,
        entryPagePath: s.entry_page_path,
      },
    ]
  })
  if (!touches.length) return null
  let journey = revenueJourneyOf(touches, REVENUE_JOURNEY_MAX_TOUCHPOINTS)
  if (paymentSource) {
    // Override only the two credit blocks. Preserve entry pages, session
    // identities and the serialized list of actual reconstructed visits.
    const { referrer, source, medium, campaign, content, term, ref } = paymentSource
    const inferred = !referrer && !source ? refSourceOf({ query: { ref } }) : null
    const fields = {
      referrerDomain: inferred?.domain ?? referrer,
      utmSource: source,
      utmMedium: medium,
      utmCampaign: campaign,
      utmContent: content,
      utmTerm: term,
    }
    journey = {
      ...journey,
      firstTouch: { ...journey.firstTouch, ...fields },
      lastTouch: { ...journey.lastTouch, ...fields },
    }
  }
  const first = sessions[0]!
  return {
    import_run_id: first.import_run_id,
    ...toAttributionRow({
      siteId: first.site_id,
      computedAtMs: paid,
      attribution: {
        ...journey,
        provider: 'polar',
        objectId,
        occurredAtMs: paid,
        version: 1,
        subscriptionId: '',
        matchedVia: 'import',
        confidence: 'linked',
        identityScope: first.user_id ? 'identified' : 'anonymous_stable',
        userId: first.user_id,
        visitorId: first.visitor_id,
        modelVersion: REVENUE_ATTRIBUTION_MODEL_VERSION,
        windowDays: REVENUE_ATTRIBUTION_WINDOW_DAYS,
      },
    }),
  }
}

export async function stageHistory(input: {
  aliases: ReadonlyMap<string, string[]>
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
  const reports = {
    events: { rows: 0, chunks: 0 },
    sessions: { rows: 0, chunks: 0 },
    crawlers: { rows: 0, chunks: 0 },
  }
  const batch: Record<keyof typeof reports, Record<string, unknown>[]> = {
    events: [],
    sessions: [],
    crawlers: [],
  }
  const crawlers = new Set<string>()
  let includeCrawlers = false,
    nextDay = '',
    bucket = '',
    outstanding = 0,
    days = 0,
    requests = 0
  const orders = new Map<string, Order>()
  const seenOrders = new Set<string>()
  let paymentChunk = 0
  const emails: HistoryEmail[] = []
  let hasEmails = false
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
    for (const report of ['events', 'sessions', 'crawlers'] as const) {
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
    if (orders.size) {
      if (!writer.readHistoryOrders || !writer.countHistoryCredits)
        throw new ImportRunFailure('adapter_unavailable', 'Missing history payment reader')
      const chunk = paymentChunk++
      if (chunk >= (progress['attributions'] ?? 0)) {
        const live = await writer.readHistoryOrders(siteId, [...orders.keys()])
        const rows = []
        for (const [digest, order] of orders) {
          const charge = live.get(digest)
          if (!charge || Number(charge.paid) < start || Number(charge.paid) >= end) continue
          const row = historyCredit(order, charge.object_id, Number(charge.paid))
          if (row) rows.push(row)
        }
        if (rows.length)
          await writer.insertHistory!({
            report: 'attributions',
            rows,
            insertDeduplicationToken: runId + ':attributions:' + chunk,
          })
        await recordStagingProgress(job.db, {
          importRunId: runId,
          report: 'attributions',
          nextChunk: chunk + 1,
        })
      }
      orders.clear()
    }
    if (emails.length) {
      await stageHistoryEmails(job.db, siteId, runId, emails)
      emails.length = 0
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
    for (const payment of row.payments ?? []) {
      if (payment.at < start || payment.at >= end) invalid()
      if (payment.provider !== 'polar') continue
      const digest = createHash('sha256').update(payment.providerRefId).digest('hex')
      // Match the exporter even when a repeated order spans flushes or a retry.
      if (seenOrders.has(digest)) continue
      seenOrders.add(digest)
      orders.set(digest, { sessions: data.sessions, paymentSource: row.paymentSource })
    }
    if (row.email && row.user) {
      hasEmails = true
      emails.push({
        identityHash: data.sessions[0]!.user_id,
        email: row.email,
        seenAt: new Date(previous),
      })
    }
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
        (data['version'] !== 1 && data['version'] !== 2) ||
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
      includeCrawlers = data['version'] === 2
      nextDay = from
    } else if ('at' in data) {
      if (!header || activity.length >= 100000) invalid()
      activity.push(data)
      bytes += Buffer.byteLength(line) + 1024
    } else {
      if (header) {
        finishVisitor()
        header = undefined
      }
      if (bytes >= input.chunkBytes && !(await flush())) return null
      if ('events' in data) {
        if (
          data['events'] !== total ||
          !total ||
          (includeCrawlers && (nextDay !== cutover || outstanding))
        )
          invalid()
        finished = true
      } else if ('crawlerDay' in data) {
        const count = data['requestCount']
        if (
          !includeCrawlers ||
          outstanding ||
          nextDay >= cutover ||
          data['crawlerDay'] !== nextDay ||
          typeof count !== 'number' ||
          !Number.isSafeInteger(count) ||
          count < 0
        )
          invalid()
        outstanding = count
        const midnight = zonedDateStart(nextDay, timezone)
        nextDay = new Date(Date.parse(nextDay) + 86400000).toISOString().slice(0, 10)
        bucket = stamp((midnight + zonedDateStart(nextDay, timezone)) / 2).slice(0, 19)
        days++
      } else if (days) {
        const page = historyCrawlerPage.safeParse(data)
        if (!page.success || page.data.requestCount > outstanding) invalid()
        outstanding -= page.data.requestCount
        requests += page.data.requestCount
        if (!Number.isSafeInteger(requests)) invalid()
        const rows = crawlerRows(page.data)
        for (const row of rows) {
          crawlers.add(row.crawler)
          batch.crawlers.push({
            ...row,
            site_id: siteId,
            import_run_id: runId,
            bucket_start: bucket,
          })
        }
        bytes += Buffer.byteLength(line) + rows.length * 512
      } else header = data
    }
  }
  if (!finished) invalid()
  if (!(await flush())) return null
  return {
    reports: includeCrawlers ? reports : { events: reports.events, sessions: reports.sessions },
    ...(includeCrawlers && { crawler_history: { days, requests, crawlers: crawlers.size } }),
    monthly,
    payments_to_credit: paymentChunk
      ? await writer.countHistoryCredits!(siteId, runId, stamp(end))
      : 0,
    emails_to_file: hasEmails ? await countHistoryEmails(job.db, siteId, runId) : 0,
    joined_visitors: joined,
    total_rows: reports.events.rows + reports.sessions.rows + reports.crawlers.rows,
    date_range: { from, to: new Date(Date.parse(cutover) - 86400000).toISOString().slice(0, 10) },
    source_timezone: timezone,
    proposed_cutover_date: cutover,
    warnings: [
      { code: 'sessions_reconstructed', count: reports.sessions.rows },
      { code: 'goal_properties_unavailable', count: 0 },
    ],
  }
}
