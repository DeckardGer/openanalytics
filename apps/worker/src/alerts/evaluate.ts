import type { AlertsReader } from '@openanalytics/clickhouse'
import {
  ALERT_HISTORY_RETENTION_DAYS,
  ALERT_RULE_KINDS,
  TRAFFIC_BASELINE_WEEKS,
  alertRuleDefaults,
  classifyChannel,
  composeAlertMessage,
  decideTrackingStopped,
  decideTrafficAnomaly,
  hourOfWeekBaselineStarts,
  isRevenueAlertEvent,
  lastCompleteLocalHour,
  localDay,
  parseAlertRuleSettings,
  purchaseKindFor,
  revenueAlertEventFor,
  revenueRuleAllows,
  subscriptionMrrMinor,
  summaryPeriodDue,
  zonedDayStart,
  type AlertEvent,
  type AlertRuleKind,
  type RevenueSubscriptionItem,
} from '@openanalytics/domain'
import type { Logger } from '@openanalytics/observability'
import {
  ensureAlertRules,
  listAlertChannels,
  listAlertCharges,
  listAlertEvaluationSites,
  listAlertSubscriptions,
  listSubscriptionsMovedBetween,
  pruneAlertHistory,
  recordAlert,
  saveAlertRuleState,
  siteHasRevenueConnection,
  type AlertChannelRecord,
  type AlertChargeFact,
  type AlertEvaluationSite,
  type AlertRuleRecord,
  type AlertSubscriptionFact,
  type Database,
  type RecordAlertInput,
} from '@openanalytics/postgres'

/**
 * The alerts evaluator (Postgres migration 0056).
 *
 * Once a minute: every active site with at least one enabled channel, every
 * enabled rule of it. Each rule kind turns what the stores say into zero or
 * more candidate alerts, each with a **dedupe key** that names the incident
 * rather than the evaluation (`charge:stripe:ch_1`, `tracking_stopped:<last
 * event>`, `traffic_spike:<hour>`, `summary_weekly:2026-W50`). `recordAlert`
 * inserts with `ON CONFLICT DO NOTHING` on that key, so an incident that is
 * still true on the next tick — or on another worker — records nothing new.
 * Rule `state` remembers what is open (a silent site, a spike) so the *end* of
 * an incident can be told apart from its continuation.
 *
 * What a rule never does is look before its `armed_at`: switching a rule on,
 * or a payment provider's backfill importing a year of charges, is not news.
 *
 * Routing: a rule goes to its chosen channels, or every enabled channel when
 * it chose none. Revenue events go only to channels an owner allowed revenue
 * on; the email channel is gated per recipient at delivery instead.
 */

const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000

/** How long a charge waits for its invoice hint, which says new vs renewal. */
const INVOICE_GRACE_MS = 10 * MINUTE
/** A charge is only announced if it occurred this recently. */
const REVENUE_MAX_AGE_MS = 48 * HOUR
/** How far back each tick looks for charges first seen (covers a slow worker). */
const REVENUE_SCAN_MS = 6 * HOUR
/** Events newer than this are left for the next tick: ingest may still be writing them. */
const GOAL_INGEST_LAG_MS = 2 * MINUTE
/** A traffic hour is judged this long after it ends, so late events land first. */
const TRAFFIC_SETTLE_MS = 5 * MINUTE
/** Facts read per kind per tick; a backlog drains over a few ticks. */
const FACT_LIMIT = 100

export interface AlertsEvaluatorStore {
  listSites(): Promise<AlertEvaluationSite[]>
  ensureRules(
    siteId: string,
    defaults: readonly {
      kind: AlertRuleKind
      enabled: boolean
      settings: Record<string, unknown>
    }[],
  ): Promise<AlertRuleRecord[]>
  listChannels(siteId: string): Promise<AlertChannelRecord[]>
  saveState(
    siteId: string,
    kind: AlertRuleKind,
    state: Record<string, unknown>,
    at: Date,
  ): Promise<void>
  record(input: RecordAlertInput): Promise<{ readonly alertId: string } | null>
  charges(input: {
    siteId: string
    since: Date
    seenBefore: Date
    occurredAfter: Date
    limit: number
  }): Promise<AlertChargeFact[]>
  subscriptions(input: {
    siteId: string
    since: Date
    limit: number
  }): Promise<AlertSubscriptionFact[]>
  subscriptionsMoved(input: {
    siteId: string
    from: Date
    to: Date
  }): Promise<{ readonly normalized: Record<string, unknown> }[]>
  hasRevenue(siteId: string): Promise<boolean>
  prune(input: { before: Date; now: Date }): Promise<number>
}

export function createAlertsEvaluatorStore(db: Database): AlertsEvaluatorStore {
  return {
    listSites: () => listAlertEvaluationSites(db),
    ensureRules: (siteId, defaults) => ensureAlertRules(db, siteId, defaults),
    listChannels: (siteId) => listAlertChannels(db, siteId),
    saveState: (siteId, kind, state, at) =>
      saveAlertRuleState(db, { siteId, kind, state, evaluatedAt: at }),
    record: (input) => recordAlert(db, input),
    charges: (input) => listAlertCharges(db, input),
    subscriptions: (input) => listAlertSubscriptions(db, input),
    subscriptionsMoved: (input) => listSubscriptionsMovedBetween(db, input),
    hasRevenue: (siteId) => siteHasRevenueConnection(db, siteId),
    prune: (input) => pruneAlertHistory(db, input),
  }
}

export interface AlertsEvaluatorDeps {
  readonly store: AlertsEvaluatorStore
  /** Absent without the ClickHouse maintenance credential: only revenue rules run. */
  readonly reader: AlertsReader | undefined
  readonly logger: Logger
  readonly appBaseUrl: string | undefined
  readonly now?: () => Date
}

interface Candidate {
  readonly event: AlertEvent
  readonly dedupeKey: string
  readonly payload: Record<string, unknown>
  readonly occurredAt?: Date
}

interface RuleContext {
  readonly site: AlertEvaluationSite
  readonly rule: AlertRuleRecord
  readonly now: Date
  readonly activity: { lastEventAt: Date | null; eventsLastWeek: number } | undefined
}

interface RuleOutcome {
  readonly candidates: readonly Candidate[]
  readonly state?: Record<string, unknown>
}

const iso = (value: Date): string => value.toISOString()
const maxDate = (...values: Date[]): Date => new Date(Math.max(...values.map((v) => v.getTime())))
const str = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null

export interface EvaluateResult {
  readonly sites: number
  readonly recorded: number
}

export async function evaluateAlertsOnce(deps: AlertsEvaluatorDeps): Promise<EvaluateResult> {
  const now = deps.now?.() ?? new Date()
  const sites = await deps.store.listSites()
  let recorded = 0

  const activity = new Map<string, { lastEventAt: Date | null; eventsLastWeek: number }>()
  if (deps.reader && sites.length > 0) {
    try {
      for (const row of await deps.reader.siteActivity(
        sites.map((site) => site.id),
        now,
      )) {
        activity.set(row.siteId, row)
      }
    } catch (err) {
      deps.logger.warn('alerts_activity_read_failed', { err, retryable: true })
    }
  }

  for (const site of sites) {
    let rules: AlertRuleRecord[]
    let channels: AlertChannelRecord[]
    try {
      rules = await deps.store.ensureRules(
        site.id,
        ALERT_RULE_KINDS.map((kind) => {
          const defaults = alertRuleDefaults(kind)
          return { kind, enabled: defaults.enabled, settings: { ...defaults.settings } }
        }),
      )
      channels = (await deps.store.listChannels(site.id)).filter((channel) => channel.enabled)
    } catch (err) {
      deps.logger.warn('alerts_site_read_failed', { site_id: site.id, err, retryable: true })
      continue
    }

    for (const rule of rules) {
      if (!rule.enabled) continue
      try {
        const outcome = await evaluateRule(deps, {
          site,
          rule,
          now,
          activity: activity.get(site.id),
        })
        for (const candidate of outcome.candidates) {
          const routed = routeChannels(rule, channels, candidate.event)
          const message = composeAlertMessage({
            event: candidate.event,
            payload: candidate.payload,
            site,
            appBaseUrl: deps.appBaseUrl,
            includeRevenue: true,
          })
          const saved = await deps.store.record({
            siteId: site.id,
            event: candidate.event,
            dedupeKey: candidate.dedupeKey,
            title: message.title,
            payload: candidate.payload,
            isRevenue: isRevenueAlertEvent(candidate.event),
            ...(candidate.occurredAt ? { occurredAt: candidate.occurredAt } : {}),
            channels: routed.map((channel) => ({
              id: channel.id,
              kind: channel.kind,
              label: channel.label,
            })),
          })
          if (saved !== null) {
            recorded += 1
            deps.logger.info('alert_recorded', {
              site_id: site.id,
              event: candidate.event,
              channels: routed.length,
            })
          }
        }
        if (outcome.state !== undefined) {
          await deps.store.saveState(site.id, rule.kind, outcome.state, now)
        }
      } catch (err) {
        deps.logger.warn('alert_rule_evaluation_failed', {
          site_id: site.id,
          kind: rule.kind,
          err,
          retryable: true,
        })
      }
    }
  }

  return { sites: sites.length, recorded }
}

/** The channels one alert goes to. */
export function routeChannels(
  rule: Pick<AlertRuleRecord, 'channelIds'>,
  enabled: readonly AlertChannelRecord[],
  event: AlertEvent,
): AlertChannelRecord[] {
  const chosen =
    rule.channelIds === null ? enabled : enabled.filter((c) => rule.channelIds?.includes(c.id))
  if (!isRevenueAlertEvent(event)) return [...chosen]
  // Email decides per recipient (owners only) at delivery.
  return chosen.filter((channel) => channel.kind === 'email' || channel.includeRevenue)
}

async function evaluateRule(deps: AlertsEvaluatorDeps, ctx: RuleContext): Promise<RuleOutcome> {
  switch (ctx.rule.kind) {
    case 'revenue':
      return await evaluateRevenue(deps, ctx)
    case 'tracking_stopped':
      return evaluateTracking(ctx)
    case 'traffic_anomaly':
      return await evaluateTraffic(deps, ctx)
    case 'goal':
      return await evaluateGoal(deps, ctx)
    case 'summary':
      return await evaluateSummary(deps, ctx)
  }
}

// --- Revenue -----------------------------------------------------------------

async function evaluateRevenue(deps: AlertsEvaluatorDeps, ctx: RuleContext): Promise<RuleOutcome> {
  const settings = parseAlertRuleSettings('revenue', ctx.rule.settings)
  const { site, now } = ctx
  const occurredAfter = maxDate(
    new Date(ctx.rule.armedAt.getTime() - 10 * MINUTE),
    new Date(now.getTime() - REVENUE_MAX_AGE_MS),
  )
  const since = maxDate(
    new Date(ctx.rule.armedAt.getTime() - 10 * MINUTE),
    new Date(now.getTime() - REVENUE_SCAN_MS),
  )
  const candidates: Candidate[] = []

  const charges = await deps.store.charges({
    siteId: site.id,
    since,
    seenBefore: now,
    occurredAfter,
    limit: FACT_LIMIT,
  })
  const ready = charges.filter(
    (charge) =>
      charge.hasInvoice ||
      charge.subscriptionId === '' ||
      now.getTime() - charge.firstSeenAt.getTime() >= INVOICE_GRACE_MS,
  )
  const sources = new Map<
    string,
    { referrerDomain: string; utmSource: string; utmMedium: string }
  >()
  if (deps.reader && ready.length > 0) {
    const byProvider = new Map<string, string[]>()
    for (const charge of ready) {
      byProvider.set(charge.provider, [...(byProvider.get(charge.provider) ?? []), charge.objectId])
    }
    for (const [provider, ids] of byProvider) {
      try {
        for (const [id, source] of await deps.reader.chargeSources(site.id, provider, ids)) {
          sources.set(`${provider}:${id}`, source)
        }
      } catch (err) {
        // The source is "if known"; an unreadable attribution is not a reason
        // to hold the sale back.
        deps.logger.warn('alerts_charge_source_read_failed', {
          site_id: site.id,
          err,
          retryable: true,
        })
      }
    }
  }
  for (const charge of ready) {
    const kind = purchaseKindFor({
      billingReason: charge.billingReason,
      subscriptionId: charge.hasInvoice ? charge.invoiceSubscriptionId : charge.subscriptionId,
    })
    const event = revenueAlertEventFor(kind)
    if (!revenueRuleAllows(settings, event)) continue
    if (charge.grossMinor < settings.min_amount_minor) continue
    const source = sources.get(`${charge.provider}:${charge.objectId}`)
    const sourceName = source ? (str(source.referrerDomain) ?? str(source.utmSource)) : null
    candidates.push({
      event,
      dedupeKey: `charge:${charge.provider}:${charge.objectId}`,
      payload: {
        amount_minor: charge.grossMinor,
        currency: charge.currency,
        product: charge.productName === '' ? null : charge.productName,
        purchase_kind: kind,
        source: sourceName,
        channel: source
          ? classifyChannel({
              referrerDomain: source.referrerDomain,
              utmSource: source.utmSource,
              utmMedium: source.utmMedium,
            })
          : null,
        occurred_at: iso(charge.occurredAt),
        timezone: site.reportingTimezone,
      },
    })
  }

  if (settings.trials || settings.cancellations) {
    const subscriptions = await deps.store.subscriptions({
      siteId: site.id,
      since,
      limit: FACT_LIMIT,
    })
    for (const sub of subscriptions) {
      const n = sub.normalized
      const items = (Array.isArray(n['items']) ? n['items'] : []) as RevenueSubscriptionItem[]
      const currency = str(n['currency']) ?? ''
      const createdAt = str(n['created_at'])
      const product = sub.productName === '' ? null : sub.productName
      if (
        settings.trials &&
        n['status'] === 'trialing' &&
        createdAt !== null &&
        new Date(createdAt) >= occurredAfter
      ) {
        candidates.push({
          event: 'trial_started',
          dedupeKey: `trial:${sub.provider}:${sub.subscriptionId}`,
          payload: {
            product,
            trial_end: str(n['trial_end']),
            mrr_minor: subscriptionMrrMinor(items),
            currency,
            timezone: site.reportingTimezone,
          },
        })
      }
      const canceledAt = str(n['canceled_at']) ?? str(n['ended_at'])
      if (settings.cancellations && canceledAt !== null && new Date(canceledAt) >= occurredAfter) {
        const ended = str(n['ended_at'])
        // A cancellation that was undone is not one.
        const scheduled = n['cancel_at_period_end'] === true || str(n['cancel_at']) !== null
        if (ended === null && !scheduled) continue
        candidates.push({
          event: 'subscription_canceled',
          dedupeKey: `cancel:${sub.provider}:${sub.subscriptionId}:${canceledAt}`,
          payload: {
            product,
            mrr_minor: subscriptionMrrMinor(items),
            currency,
            ends_at: ended === null ? str(n['cancel_at']) : null,
            timezone: site.reportingTimezone,
          },
        })
      }
    }
  }
  return { candidates }
}

// --- Tracking stopped --------------------------------------------------------------

function evaluateTracking(ctx: RuleContext): RuleOutcome {
  if (ctx.activity === undefined) return { candidates: [] }
  const settings = parseAlertRuleSettings('tracking_stopped', ctx.rule.settings)
  const open = str(
    (ctx.rule.state['open'] as Record<string, unknown> | undefined)?.['last_event_at'],
  )
  const decision = decideTrackingStopped({
    now: ctx.now,
    lastEventAt: ctx.activity.lastEventAt,
    hours: settings.hours,
    eventsLastWeek: ctx.activity.eventsLastWeek,
  })
  const last = ctx.activity.lastEventAt
  if (decision === 'stopped' && last !== null && open === null) {
    return {
      candidates: [
        {
          event: 'tracking_stopped',
          dedupeKey: `tracking_stopped:${iso(last)}`,
          payload: {
            hours: Math.floor((ctx.now.getTime() - last.getTime()) / HOUR),
            last_event_at: iso(last),
            timezone: ctx.site.reportingTimezone,
          },
        },
      ],
      state: { open: { last_event_at: iso(last) } },
    }
  }
  if (decision === 'running' && open !== null && last !== null) {
    return {
      candidates: [
        {
          event: 'tracking_resumed',
          dedupeKey: `tracking_resumed:${open}`,
          payload: {
            gap_hours: Math.max(1, Math.round((last.getTime() - new Date(open).getTime()) / HOUR)),
            resumed_at: iso(last),
            timezone: ctx.site.reportingTimezone,
          },
        },
      ],
      state: {},
    }
  }
  return { candidates: [] }
}

// --- Traffic anomaly ----------------------------------------------------------------

async function evaluateTraffic(deps: AlertsEvaluatorDeps, ctx: RuleContext): Promise<RuleOutcome> {
  if (deps.reader === undefined || ctx.site.firstEventAt === null) return { candidates: [] }
  const tz = ctx.site.reportingTimezone
  const hourStart = lastCompleteLocalHour(new Date(ctx.now.getTime() - TRAFFIC_SETTLE_MS), tz)
  const state = ctx.rule.state
  if (state['last_hour'] === iso(hourStart)) return { candidates: [] }
  if (hourStart < ctx.rule.armedAt)
    return { candidates: [], state: { ...state, last_hour: iso(hourStart) } }

  const settings = parseAlertRuleSettings('traffic_anomaly', ctx.rule.settings)
  const baselineStarts = hourOfWeekBaselineStarts(hourStart, tz, TRAFFIC_BASELINE_WEEKS)
  const counts = await deps.reader.hourlyVisitors(ctx.site.id, [hourStart, ...baselineStarts])
  const firstEvent = ctx.site.firstEventAt
  // A week before the site's first event is not a quiet week; it is no week.
  const baseline = baselineStarts
    .map((start, index) => ({ start, visitors: counts[index + 1] ?? 0 }))
    .filter((week) => week.start >= firstEvent)
    .map((week) => week.visitors)
  const current = counts[0] ?? 0
  const decision = decideTrafficAnomaly({ current, baseline, settings })

  const next: Record<string, unknown> = {
    last_hour: iso(hourStart),
    open_spike: decision.kind === 'spike',
    open_drop: decision.kind === 'drop',
  }
  if (decision.kind === null) return { candidates: [], state: next }
  const wasOpen =
    decision.kind === 'spike' ? state['open_spike'] === true : state['open_drop'] === true
  // The second hour of one spike is the same incident.
  if (wasOpen) return { candidates: [], state: next }
  const hourEnd = new Date(hourStart.getTime() + HOUR)
  const referrer =
    decision.kind === 'spike'
      ? await deps.reader.topReferrer(ctx.site.id, hourStart, hourEnd)
      : null
  return {
    candidates: [
      {
        event: decision.kind === 'spike' ? 'traffic_spike' : 'traffic_drop',
        dedupeKey: `traffic_${decision.kind}:${iso(hourStart)}`,
        payload: {
          hour_start: iso(hourStart),
          visitors: current,
          baseline: Math.round(decision.median),
          top_referrer: referrer,
          timezone: tz,
        },
      },
    ],
    state: next,
  }
}

// --- Goal ----------------------------------------------------------------------------

async function evaluateGoal(deps: AlertsEvaluatorDeps, ctx: RuleContext): Promise<RuleOutcome> {
  const settings = parseAlertRuleSettings('goal', ctx.rule.settings)
  if (deps.reader === undefined || settings.events.length === 0) return { candidates: [] }
  const { now, site } = ctx

  if (settings.mode === 'daily_count') {
    const dayStart = zonedDayStart(now, site.reportingTimezone)
    const day = localDay(now, site.reportingTimezone)
    const counts = await deps.reader.eventCounts(
      site.id,
      settings.events,
      dayStart,
      new Date(now.getTime() + MINUTE),
    )
    const candidates: Candidate[] = []
    for (const name of settings.events) {
      const count = counts.get(name) ?? 0
      if (count < settings.daily_threshold) continue
      candidates.push({
        event: 'goal_hit',
        dedupeKey: `goal_daily:${name}:${day}`,
        payload: {
          mode: 'daily_count',
          counts: [{ name, count }],
          threshold: settings.daily_threshold,
          day,
        },
      })
    }
    return { candidates }
  }

  const upTo = new Date(now.getTime() - GOAL_INGEST_LAG_MS)
  const stored = str(ctx.rule.state['cursor'])
  // From the arming instant on the first run; never more than a day behind,
  // so a worker that was down for a week does not announce a week at once.
  let cursor = stored === null ? ctx.rule.armedAt : new Date(stored)
  cursor = maxDate(cursor, ctx.rule.armedAt, new Date(upTo.getTime() - DAY))
  if (cursor >= upTo) return { candidates: [] }
  const counts = await deps.reader.eventsReceivedBetween(site.id, settings.events, cursor, upTo)
  const rows = settings.events
    .map((name) => ({ name, count: counts.get(name) ?? 0 }))
    .filter((row) => row.count > 0)
  const state = { cursor: iso(upTo) }
  if (rows.length === 0) return { candidates: [], state }
  return {
    candidates: [
      {
        event: 'goal_hit',
        dedupeKey: `goal:${iso(cursor)}:${iso(upTo)}`,
        payload: { mode: 'each', counts: rows, from: iso(cursor), to: iso(upTo) },
      },
    ],
    state,
  }
}

// --- Summary --------------------------------------------------------------------------

async function evaluateSummary(deps: AlertsEvaluatorDeps, ctx: RuleContext): Promise<RuleOutcome> {
  if (deps.reader === undefined) return { candidates: [] }
  const settings = parseAlertRuleSettings('summary', ctx.rule.settings)
  const { site, now } = ctx
  const candidates: Candidate[] = []
  const state = { ...ctx.rule.state }
  for (const cadence of ['daily', 'weekly'] as const) {
    if (!settings[cadence]) continue
    const period = summaryPeriodDue({
      now,
      timezone: site.reportingTimezone,
      cadence,
      hour: settings.hour,
    })
    if (period === null) continue
    const stateKey = `last_${cadence}`
    if (state[stateKey] === period.key) continue
    const figures = await deps.reader.summary(site.id, period)
    const hasRevenue = await deps.store.hasRevenue(site.id)
    const mrr = hasRevenue ? await mrrMovements(deps.store, site.id, period.from, period.to) : []
    candidates.push({
      event: cadence === 'weekly' ? 'summary_weekly' : 'summary_daily',
      dedupeKey: `summary_${cadence}:${period.key}`,
      payload: {
        cadence,
        period_label: period.key,
        from: iso(period.from),
        to: iso(period.to),
        visitors: figures.visitors,
        previous_visitors: figures.previousVisitors,
        top_sources: figures.topSources,
        top_pages: figures.topPages,
        revenue:
          hasRevenue && figures.netRevenueMinor !== null
            ? {
                net_minor: figures.netRevenueMinor,
                previous_net_minor: figures.previousNetRevenueMinor,
                currency: site.reportingCurrency,
              }
            : null,
        mrr,
      },
    })
    state[stateKey] = period.key
  }
  return { candidates, state }
}

/** New and churned MRR per currency: subscriptions that started, or ended,
 * inside the period, at their monthly-normalized list price. */
async function mrrMovements(
  store: AlertsEvaluatorStore,
  siteId: string,
  from: Date,
  to: Date,
): Promise<{ currency: string; new_minor: number; churned_minor: number }[]> {
  const moved = await store.subscriptionsMoved({ siteId, from, to })
  const byCurrency = new Map<string, { new_minor: number; churned_minor: number }>()
  for (const { normalized: n } of moved) {
    const currency = str(n['currency'])
    if (currency === null) continue
    const items = (Array.isArray(n['items']) ? n['items'] : []) as RevenueSubscriptionItem[]
    const mrr = subscriptionMrrMinor(items)
    const entry = byCurrency.get(currency) ?? { new_minor: 0, churned_minor: 0 }
    const started = str(n['started_at'])
    const ended = str(n['ended_at'])
    const status = str(n['status'])
    if (
      started !== null &&
      new Date(started) >= from &&
      new Date(started) < to &&
      status !== 'incomplete' &&
      status !== 'incomplete_expired' &&
      status !== 'trialing'
    ) {
      entry.new_minor += mrr
    }
    if (ended !== null && new Date(ended) >= from && new Date(ended) < to)
      entry.churned_minor += mrr
    byCurrency.set(currency, entry)
  }
  return [...byCurrency.entries()]
    .filter(([, entry]) => entry.new_minor > 0 || entry.churned_minor > 0)
    .map(([currency, entry]) => ({ currency, ...entry }))
}

// --- The loop -------------------------------------------------------------------------

export interface AlertsLoop {
  stop(): Promise<void>
}

export function startAlertsEvaluator(
  deps: AlertsEvaluatorDeps & { readonly intervalMs?: number },
): AlertsLoop {
  let running = false
  let stopped = false
  let lastPrune = 0
  const tick = async (): Promise<void> => {
    if (running || stopped) return
    running = true
    try {
      const result = await evaluateAlertsOnce(deps)
      if (result.recorded > 0) deps.logger.info('alerts_evaluated', { ...result })
      const now = deps.now?.() ?? new Date()
      if (now.getTime() - lastPrune > HOUR) {
        lastPrune = now.getTime()
        const pruned = await deps.store.prune({
          before: new Date(now.getTime() - ALERT_HISTORY_RETENTION_DAYS * DAY),
          now,
        })
        if (pruned > 0) deps.logger.info('alert_history_pruned', { alerts: pruned })
      }
    } catch (err) {
      deps.logger.error('alerts_evaluation_failed', { err, retryable: true })
    } finally {
      running = false
    }
  }
  setImmediate(() => void tick())
  const timer = setInterval(() => void tick(), deps.intervalMs ?? MINUTE)
  timer.unref()
  return {
    async stop() {
      stopped = true
      clearInterval(timer)
      while (running) await new Promise((resolve) => setTimeout(resolve, 20))
    },
  }
}
