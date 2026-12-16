import type { AlertsReader, ChargeSource } from '@openanalytics/clickhouse'
import {
  ALERT_HISTORY_RETENTION_DAYS,
  TRACKING_EXPECTED_EVENTS_FLOOR,
  TRAFFIC_BASELINE_WEEKS,
  classifyChannel,
  composeAlertMessage,
  decideTrackingSilence,
  decideTrafficAnomaly,
  floorToMinute,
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
  trackingBaselineWindows,
  trackingExpectedEvents,
  zonedDayStart,
  type AlertEvent,
  type RevenueSubscriptionItem,
} from '@openanalytics/domain'
import type { Logger, Metrics } from '@openanalytics/observability'
import {
  alertFactCursorAt,
  backfillAlertRuleDefaults,
  claimDueAlertRules,
  commitAlertRuleEvaluation,
  listAlertCharges,
  listAlertChargesByKey,
  listAlertSubscriptions,
  listSubscriptionsMovedBetween,
  pruneAlertHistory,
  readAlertBacklog,
  routeAlertChannels,
  siteHasRevenueConnection,
  type AlertBacklog,
  type AlertChargeFact,
  type AlertEvaluationSite,
  type AlertFactCursor,
  type AlertRuleRecord,
  type AlertSubscriptionFact,
  type ClaimedAlertRule,
  type CommitAlertRuleEvaluationInput,
  type CommitAlertRuleEvaluationResult,
  type Database,
} from '@openanalytics/postgres'
import { alertErrorFields } from './errors.ts'
import { ALERT_METRICS } from './metrics.ts'

/**
 * The alerts evaluator (Postgres migration 0057).
 *
 * Once a minute it **claims** the rules that are due — enabled rules of active
 * sites with at least one enabled channel, in bounded batches — and evaluates
 * each. A rule kind turns what the stores say into zero or more candidate
 * alerts, each with a **dedupe key** that names the incident rather than the
 * evaluation (`charge:stripe:ch_1`, `tracking_stopped:<last event>`,
 * `traffic_spike:<hour>`, `summary_weekly:2026-W50`), and a new `state`: what
 * the rule remembers (open incidents, cursors, what it already sent).
 *
 * ## One commit
 *
 * The candidates and the state are written **together**, in one transaction
 * (`commitAlertRuleEvaluation`), for the claim that is still the row's and
 * only if nobody saved the rule meanwhile. That is what makes a crash, or two
 * workers overlapping, harmless: a cursor never advances without its alerts
 * and an alert never lands without its cursor, so the next evaluation starts
 * from exactly what was recorded. The dedupe key remains underneath as the
 * last line.
 *
 * ## What it costs
 *
 * One statement claims a batch. A rule with nothing new to say — the common
 * case — writes **nothing more**: the claim already moved its schedule on, and
 * an unchanged state is not rewritten. Rules that only matter on the hour
 * (traffic, summaries) schedule themselves to the next hour. Channels are read
 * only inside a commit that has an alert to route.
 *
 * ## Arming
 *
 * A rule never looks before its `armed_at`, which is set when the rule is
 * switched on and when a site with no enabled channel gets one; both also
 * empty `state`. The boundary is on **when the thing happened**, never widened
 * to allow for late arrival — that allowance is made separately, on when the
 * fact was *seen*:
 *
 * - **revenue**: a charge, trial or cancellation that occurred at or after
 *   `armed_at` (and within 48 hours), however late it was ingested;
 * - **goals**: events received at or after `armed_at`; a daily count starts
 *   at the later of local midnight and the arming;
 * - **tracking stopped**: the silence is timed from the later of the last
 *   event and the arming, so an outage already running when the rule is
 *   switched on is announced after `hours` under the rule's own watch;
 * - **traffic**: hours that began at or after the arming;
 * - **summaries**: a summary whose send time (the configured local hour) had
 *   already passed when the rule was armed is **not sent late**. Switch the
 *   weekly summary on at 10:00 on a Monday and the first one arrives next
 *   Monday; switch it on at 07:00 with the hour at 08:00 and it arrives today.
 */

const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000

/** How often a rule is looked at, unless it schedules itself further out. */
const EVALUATION_INTERVAL_MS = MINUTE
/** Rules claimed per statement, batches per tick, and evaluations at once. */
const CLAIM_BATCH = 50
const MAX_BATCHES_PER_TICK = 40
const CONCURRENCY = 4
/** A tick stops claiming after this long; what is left is due next tick. */
const TICK_BUDGET_MS = 50_000

/** A charge is only announced if it occurred this recently. */
const REVENUE_MAX_AGE_MS = 48 * HOUR
/**
 * Facts first seen more recently than this are left for the next tick. The
 * revenue writer stamps `first_seen_at` before it commits, so a row can become
 * visible a moment *after* a cursor has passed its timestamp; the scan stays
 * this far behind the clock so that it has.
 */
const REVENUE_SETTLE_MS = MINUTE
/**
 * How far before the arming the first scan starts on `first_seen_at`. Not a
 * loosening of the occurrence boundary (that is in the statement, exactly at
 * `armed_at`): only room for a clock that differs from the provider's.
 */
const REVENUE_CLOCK_SKEW_MS = 10 * MINUTE
/** How long a charge waits for its invoice hint, which says new vs renewal. */
const INVOICE_GRACE_MS = 10 * MINUTE
/**
 * How long a sale waits for its attributed source. Attribution runs behind
 * ingest by design; the alert goes the moment a source exists, and at this
 * deadline without one.
 */
const SOURCE_ENRICHMENT_DEADLINE_MS = 3 * MINUTE
/**
 * How far a cursor may trail the settled edge while there is nothing to read.
 * An empty page proves there is nothing between the cursor and the edge, so
 * the cursor *could* move every tick — and every move is a write. It moves
 * only once it has fallen this far behind, which bounds both: an idle rule
 * writes its state every few minutes rather than every minute, and no scan
 * walks more than a few minutes of facts it has already ruled out.
 */
const CURSOR_IDLE_ADVANCE_MS = 5 * MINUTE
/**
 * How often a site with no payment provider is asked whether it has one now.
 *
 * The revenue rule is on by default, so every site with a channel has one,
 * and most self-hosted sites have nothing connected. Such a rule has no
 * charge and no subscription to find: it asks this one question and sleeps,
 * where it used to read both fact tables every minute and write its cursors
 * every five, for as long as the site existed. The first alert after a
 * provider is connected is at most this late; nothing is missed, because no
 * cursor moved while there was nothing to read.
 */
const REVENUE_UNCONNECTED_RECHECK_MS = 5 * MINUTE
/** Facts read per kind per tick; a backlog drains a page a minute. */
const FACT_LIMIT = 100
/** Charges that may be held (awaiting a hint or a source) before the scan
 * stops taking more: backpressure, so the held list cannot grow without bound. */
const HELD_MAX = 300

/** Events newer than this are left for the next tick: ingest may still be writing them. */
const GOAL_INGEST_LAG_MS = 2 * MINUTE
/**
 * How long after a goal window closed its count is still audited. An event
 * that reached ClickHouse after its window was counted (a queue backlog, a
 * slow insert) is announced when it shows up, for this long; later than that
 * it is in the dashboard and in the next daily count, and not in an alert.
 */
const GOAL_LATE_WINDOW_MS = 30 * MINUTE
/** A traffic hour is judged this long after it ends, so late events land first. */
const TRAFFIC_SETTLE_MS = 5 * MINUTE
/** A silence judged ordinary is not judged again for this long. */
const TRACKING_QUIET_RECHECK_MS = 30 * MINUTE

export interface AlertsEvaluatorStore {
  claim(input: { now: Date; limit: number; intervalMs: number }): Promise<ClaimedAlertRule[]>
  commit(input: CommitAlertRuleEvaluationInput): Promise<CommitAlertRuleEvaluationResult>
  charges(input: {
    siteId: string
    after: AlertFactCursor
    seenBefore: Date
    occurredFrom: Date
    limit: number
  }): Promise<AlertChargeFact[]>
  chargesByKey(input: {
    siteId: string
    keys: readonly { provider: string; objectId: string }[]
  }): Promise<AlertChargeFact[]>
  subscriptions(input: {
    siteId: string
    after: AlertFactCursor
    updatedBefore: Date
    limit: number
  }): Promise<AlertSubscriptionFact[]>
  subscriptionsMoved(input: {
    siteId: string
    from: Date
    to: Date
  }): Promise<{ readonly normalized: Record<string, unknown> }[]>
  hasRevenue(siteId: string): Promise<boolean>
  prune(input: { before: Date; now: Date }): Promise<number>
  backfillDefaults(): Promise<number>
  backlog(now: Date): Promise<AlertBacklog>
}

export function createAlertsEvaluatorStore(db: Database): AlertsEvaluatorStore {
  return {
    claim: (input) => claimDueAlertRules(db, input),
    commit: (input) => commitAlertRuleEvaluation(db, input),
    charges: (input) => listAlertCharges(db, input),
    chargesByKey: (input) => listAlertChargesByKey(db, input),
    subscriptions: (input) => listAlertSubscriptions(db, input),
    subscriptionsMoved: (input) => listSubscriptionsMovedBetween(db, input),
    hasRevenue: (siteId) => siteHasRevenueConnection(db, siteId),
    prune: (input) => pruneAlertHistory(db, input),
    backfillDefaults: () => backfillAlertRuleDefaults(db),
    backlog: (now) => readAlertBacklog(db, now),
  }
}

export interface AlertsEvaluatorDeps {
  readonly store: AlertsEvaluatorStore
  /** Absent without the ClickHouse maintenance credential: only revenue rules run. */
  readonly reader: AlertsReader | undefined
  readonly logger: Logger
  readonly metrics?: Metrics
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
  /** Undefined when ClickHouse could not be read this tick. */
  readonly lastEventAt: Date | null | undefined
}

interface RuleOutcome {
  readonly candidates: readonly Candidate[]
  /** Omitted leaves the rule's memory as it is. */
  readonly state?: Record<string, unknown>
  /** Overrides the one-minute schedule the claim set. */
  readonly nextEvaluationAt?: Date
}

const NOTHING: RuleOutcome = { candidates: [] }

const iso = (value: Date): string => value.toISOString()
const maxDate = (...values: Date[]): Date => new Date(Math.max(...values.map((v) => v.getTime())))
const str = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null
const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

/** Key order does not matter in jsonb, so it must not matter here either. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => sameJson(item, b[index]))
  }
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const keys = Object.keys(left).filter((key) => left[key] !== undefined)
  if (keys.length !== Object.keys(right).filter((key) => right[key] !== undefined).length)
    return false
  return keys.every((key) => sameJson(left[key], right[key]))
}

async function inParallel<T>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next] as T
      next += 1
      await run(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}

export interface EvaluateResult {
  /** Rules claimed and evaluated. */
  readonly rules: number
  readonly recorded: number
  /** Commits that wrote something (alerts, state or a schedule). */
  readonly commits: number
}

export async function evaluateAlertsOnce(deps: AlertsEvaluatorDeps): Promise<EvaluateResult> {
  const clock = () => deps.now?.() ?? new Date()
  const now = clock()
  const startedAt = Date.now()
  let rules = 0
  let recorded = 0
  let commits = 0

  for (let batch = 0; batch < MAX_BATCHES_PER_TICK; batch += 1) {
    const claimed = await deps.store.claim({
      now,
      limit: CLAIM_BATCH,
      intervalMs: EVALUATION_INTERVAL_MS,
    })
    if (claimed.length === 0) break
    rules += claimed.length

    // One read for every site in the batch whose tracking rule was claimed.
    const lastEvent = new Map<string, Date | null>()
    const tracked = claimed.filter((c) => c.rule.kind === 'tracking_stopped').map((c) => c.site.id)
    if (deps.reader && tracked.length > 0) {
      try {
        for (const row of await deps.reader.siteActivity(tracked, now)) {
          lastEvent.set(row.siteId, row.lastEventAt)
        }
      } catch (err) {
        deps.logger.warn('alerts_activity_read_failed', {
          ...alertErrorFields(err),
          retryable: true,
        })
      }
    }

    await inParallel(claimed, CONCURRENCY, async ({ site, rule, claimToken }) => {
      try {
        const outcome = await evaluateRule(deps, {
          site,
          rule,
          now,
          lastEventAt: lastEvent.get(site.id),
        })
        const stateChanged = outcome.state !== undefined && !sameJson(outcome.state, rule.state)
        // Nothing to say and nothing to remember: the claim was the only write.
        if (
          outcome.candidates.length === 0 &&
          !stateChanged &&
          outcome.nextEvaluationAt === undefined
        ) {
          return
        }
        const result = await deps.store.commit({
          siteId: site.id,
          kind: rule.kind,
          claimToken,
          version: rule.version,
          now,
          alerts: outcome.candidates.map((candidate) => ({
            event: candidate.event,
            dedupeKey: candidate.dedupeKey,
            title: composeAlertMessage({
              event: candidate.event,
              payload: candidate.payload,
              site,
              appBaseUrl: deps.appBaseUrl,
              includeRevenue: true,
            }).title,
            payload: candidate.payload,
            isRevenue: isRevenueAlertEvent(candidate.event),
            ...(candidate.occurredAt ? { occurredAt: candidate.occurredAt } : {}),
          })),
          ...(stateChanged && outcome.state !== undefined ? { state: outcome.state } : {}),
          ...(outcome.nextEvaluationAt ? { nextEvaluationAt: outcome.nextEvaluationAt } : {}),
        })
        if (!result.committed) {
          // Another worker claimed the rule since, or somebody saved it. What
          // this evaluation found is discarded whole, and the rule runs again.
          deps.metrics?.increment(ALERT_METRICS.evaluationCommitRefused, {
            reason: result.reason,
          })
          deps.logger.info('alert_evaluation_commit_refused', {
            site_id: site.id,
            kind: rule.kind,
            reason: result.reason,
          })
          return
        }
        commits += 1
        if (result.recorded > 0) {
          recorded += result.recorded
          deps.metrics?.increment(
            ALERT_METRICS.alertsRecorded,
            { kind: rule.kind },
            result.recorded,
          )
          deps.logger.info('alert_recorded', {
            site_id: site.id,
            kind: rule.kind,
            alerts: result.recorded,
            deliveries: result.deliveries,
          })
        }
      } catch (err) {
        deps.metrics?.increment(ALERT_METRICS.evaluationFailed, { kind: rule.kind })
        // A failed statement's message carries its parameters — an alert's
        // payload, with its amounts — so only its category is logged.
        deps.logger.warn('alert_rule_evaluation_failed', {
          site_id: site.id,
          kind: rule.kind,
          ...alertErrorFields(err),
          retryable: true,
        })
      }
    })

    if (claimed.length < CLAIM_BATCH || Date.now() - startedAt > TICK_BUDGET_MS) break
  }

  deps.metrics?.increment(ALERT_METRICS.rulesEvaluated, {}, rules)
  deps.metrics?.increment(ALERT_METRICS.evaluationTotal)
  deps.metrics?.increment(ALERT_METRICS.evaluationMs, {}, Date.now() - startedAt)
  return { rules, recorded, commits }
}

/** The channels one alert goes to. The commit applies this to the channels it
 * reads inside its transaction; exported for the unit suite. */
export const routeChannels = routeAlertChannels

async function evaluateRule(deps: AlertsEvaluatorDeps, ctx: RuleContext): Promise<RuleOutcome> {
  switch (ctx.rule.kind) {
    case 'revenue':
      return await evaluateRevenue(deps, ctx)
    case 'tracking_stopped':
      return await evaluateTracking(deps, ctx)
    case 'traffic_anomaly':
      return await evaluateTraffic(deps, ctx)
    case 'goal':
      return await evaluateGoal(deps, ctx)
    case 'summary':
      return await evaluateSummary(deps, ctx)
  }
}

// --- Revenue -----------------------------------------------------------------

function readCursor(value: unknown, fallback: AlertFactCursor): AlertFactCursor {
  const raw = record(value)
  if (raw === null) return fallback
  const at = str(raw['at'])
  if (at === null || Number.isNaN(new Date(at).getTime())) return fallback
  return {
    at,
    provider: typeof raw['provider'] === 'string' ? raw['provider'] : '',
    id: typeof raw['id'] === 'string' ? raw['id'] : '',
  }
}

/**
 * Where a scan resumes after reading `page` from `cursor` up to `edge`.
 * A full page: after its last row. A short page with rows in it: at the edge,
 * since everything before the edge has now been read. An empty page: where it
 * was, until it trails by `CURSOR_IDLE_ADVANCE_MS`.
 */
function advanceCursor(
  cursor: AlertFactCursor,
  page: readonly { readonly cursor: AlertFactCursor }[],
  edge: Date,
): AlertFactCursor {
  const last = page[page.length - 1]
  if (page.length >= FACT_LIMIT && last !== undefined) return last.cursor
  if (page.length > 0) return alertFactCursorAt(edge)
  return edge.getTime() - new Date(cursor.at).getTime() > CURSOR_IDLE_ADVANCE_MS
    ? alertFactCursorAt(edge)
    : cursor
}

/** The later of two scan positions; `floor` is always a bare instant. */
function cursorNotBefore(cursor: AlertFactCursor, floor: Date): AlertFactCursor {
  return new Date(cursor.at).getTime() < floor.getTime() ? alertFactCursorAt(floor) : cursor
}

interface HeldCharge {
  readonly provider: string
  readonly objectId: string
}

function readHeld(value: unknown): HeldCharge[] {
  if (!Array.isArray(value)) return []
  const held: HeldCharge[] = []
  for (const item of value) {
    const raw = record(item)
    const provider = raw === null ? null : str(raw['p'])
    const objectId = raw === null ? null : str(raw['id'])
    if (provider !== null && objectId !== null) held.push({ provider, objectId })
  }
  return held
}

/**
 * Revenue, read forward from two durable keyset cursors.
 *
 * `state.charges` and `state.subs` are positions in `(first_seen_at, provider,
 * object_id)` and `(updated_at, provider, subscription_id)`. Each tick reads
 * the next page after the cursor and moves the cursor to the page's last row —
 * or, when the page was short, to the edge of what it looked at. Facts that
 * will never be announced are filtered in the statement, so the cursor passes
 * them without their using up a page. The scan this replaces re-read the
 * oldest hundred facts of a six-hour window every minute, and whatever sat
 * behind the hundredth never came up.
 *
 * A charge that is not ready — its invoice hint has not arrived, so new and
 * renewal cannot be told apart yet, or attribution has not explained it — is
 * **held** by key in `state.held` and the cursor moves on. Held charges are
 * looked up again each tick and announced when they are ready or their
 * deadline passes. Holding them separately is what lets the cursor keep
 * moving past a charge that is waiting.
 */
async function evaluateRevenue(deps: AlertsEvaluatorDeps, ctx: RuleContext): Promise<RuleOutcome> {
  const settings = parseAlertRuleSettings('revenue', ctx.rule.settings)
  const { site, now, rule } = ctx
  const state = rule.state
  // No provider and nothing held from when there was one: nothing to read.
  // A held charge keeps the rule reading until it is announced or dropped, so
  // disconnecting a provider does not strand a sale that was waiting for its
  // source.
  if (readHeld(state['held']).length === 0 && !(await deps.store.hasRevenue(site.id))) {
    return {
      candidates: [],
      nextEvaluationAt: new Date(now.getTime() + REVENUE_UNCONNECTED_RECHECK_MS),
    }
  }
  // The occurrence boundary: exactly the arming, never earlier.
  const occurredFrom = maxDate(rule.armedAt, new Date(now.getTime() - REVENUE_MAX_AGE_MS))
  const seenBefore = new Date(now.getTime() - REVENUE_SETTLE_MS)
  // Nothing first seen before this can have occurred inside the boundary.
  const scanFloor = new Date(occurredFrom.getTime() - REVENUE_CLOCK_SKEW_MS)
  const candidates: Candidate[] = []

  // --- Charges
  let chargeCursor = cursorNotBefore(
    readCursor(state['charges'], alertFactCursorAt(scanFloor)),
    scanFloor,
  )
  const previouslyHeld = readHeld(state['held'])
  // Not while the held list is full (backpressure), nor past the settled edge.
  const scan = previouslyHeld.length < HELD_MAX && new Date(chargeCursor.at) < seenBefore
  const fresh = scan
    ? await deps.store.charges({
        siteId: site.id,
        after: chargeCursor,
        seenBefore,
        occurredFrom,
        limit: FACT_LIMIT,
      })
    : []
  if (scan) chargeCursor = advanceCursor(chargeCursor, fresh, seenBefore)
  // Held charges as they are now: the hint may have arrived, the charge may
  // have been refunded into a status that is no longer announced (then absent).
  const held =
    previouslyHeld.length === 0
      ? []
      : (await deps.store.chargesByKey({ siteId: site.id, keys: previouslyHeld })).filter(
          (charge) => charge.occurredAt >= occurredFrom,
        )
  const seenKeys = new Set<string>()
  const charges = [...held, ...fresh].filter((charge) => {
    const key = `${charge.provider}:${charge.objectId}`
    if (seenKeys.has(key)) return false
    seenKeys.add(key)
    return true
  })

  const sources = new Map<string, ChargeSource>()
  if (deps.reader && charges.length > 0) {
    const byProvider = new Map<string, string[]>()
    for (const charge of charges) {
      byProvider.set(charge.provider, [...(byProvider.get(charge.provider) ?? []), charge.objectId])
    }
    for (const [provider, ids] of byProvider) {
      try {
        for (const [id, source] of await deps.reader.chargeSources(site.id, provider, ids)) {
          sources.set(`${provider}:${id}`, source)
        }
      } catch (err) {
        // The source is "if known": an unreadable attribution delays a sale
        // to its deadline, it does not hold it back.
        deps.logger.warn('alerts_charge_source_read_failed', {
          site_id: site.id,
          ...alertErrorFields(err),
          retryable: true,
        })
      }
    }
  }

  const stillHeld: HeldCharge[] = []
  for (const charge of charges) {
    const age = now.getTime() - charge.firstSeenAt.getTime()
    const source = sources.get(`${charge.provider}:${charge.objectId}`)
    const awaitingInvoice =
      !charge.hasInvoice && charge.subscriptionId !== '' && age < INVOICE_GRACE_MS
    // Without ClickHouse there is no source to wait for.
    const awaitingSource =
      deps.reader !== undefined && source === undefined && age < SOURCE_ENRICHMENT_DEADLINE_MS
    if (awaitingInvoice || awaitingSource) {
      stillHeld.push({ provider: charge.provider, objectId: charge.objectId })
      continue
    }
    const kind = purchaseKindFor({
      billingReason: charge.billingReason,
      subscriptionId: charge.hasInvoice ? charge.invoiceSubscriptionId : charge.subscriptionId,
    })
    const event = revenueAlertEventFor(kind)
    if (event === null || !revenueRuleAllows(settings, event)) continue
    if (charge.grossMinor < settings.min_amount_minor) continue
    const sourceName = source ? (str(source.referrerDomain) ?? str(source.utmSource)) : null
    candidates.push({
      event,
      dedupeKey: `charge:${charge.provider}:${charge.objectId}`,
      // The alert is dated by the payment, not by this evaluation: a sale is
      // read minutes after it happened (the settle window, the hold for its
      // invoice and source), and the feed and a webhook say when it happened.
      occurredAt: charge.occurredAt,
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

  // --- Subscriptions
  let subCursor = cursorNotBefore(
    readCursor(state['subs'], alertFactCursorAt(scanFloor)),
    scanFloor,
  )
  if (!settings.trials && !settings.cancellations) {
    // Neither is wanted: step over the facts unread, so switching one on
    // later announces what happens from then, not what was skipped.
    subCursor = advanceCursor(subCursor, [], seenBefore)
  } else if (new Date(subCursor.at) < seenBefore) {
    const subscriptions = await deps.store.subscriptions({
      siteId: site.id,
      after: subCursor,
      updatedBefore: seenBefore,
      limit: FACT_LIMIT,
    })
    subCursor = advanceCursor(subCursor, subscriptions, seenBefore)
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
        new Date(createdAt) >= occurredFrom
      ) {
        candidates.push({
          event: 'trial_started',
          dedupeKey: `trial:${sub.provider}:${sub.subscriptionId}`,
          occurredAt: new Date(createdAt),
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
      if (settings.cancellations && canceledAt !== null && new Date(canceledAt) >= occurredFrom) {
        const ended = str(n['ended_at'])
        // A cancellation that was undone is not one.
        const scheduled = n['cancel_at_period_end'] === true || str(n['cancel_at']) !== null
        if (ended === null && !scheduled) continue
        candidates.push({
          event: 'subscription_canceled',
          dedupeKey: `cancel:${sub.provider}:${sub.subscriptionId}:${canceledAt}`,
          occurredAt: new Date(canceledAt),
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

  return {
    candidates,
    state: {
      charges: chargeCursor,
      subs: subCursor,
      held: stillHeld.map((charge) => ({ p: charge.provider, id: charge.objectId })),
    },
  }
}

// --- Tracking stopped --------------------------------------------------------------

async function evaluateTracking(deps: AlertsEvaluatorDeps, ctx: RuleContext): Promise<RuleOutcome> {
  if (deps.reader === undefined || ctx.lastEventAt === undefined) return NOTHING
  const settings = parseAlertRuleSettings('tracking_stopped', ctx.rule.settings)
  const { now, site, rule } = ctx
  const last = ctx.lastEventAt
  const open = str(record(rule.state['open'])?.['last_event_at'])
  const silence = decideTrackingSilence({
    now,
    lastEventAt: last,
    armedAt: rule.armedAt,
    hours: settings.hours,
  })

  if (silence === 'running' && last !== null) {
    if (open === null) return sameJson(rule.state, {}) ? NOTHING : { candidates: [], state: {} }
    return {
      candidates: [
        {
          event: 'tracking_resumed',
          dedupeKey: `tracking_resumed:${open}`,
          payload: {
            gap_hours: Math.max(1, Math.round((last.getTime() - new Date(open).getTime()) / HOUR)),
            resumed_at: iso(last),
            timezone: site.reportingTimezone,
          },
        },
      ],
      state: {},
    }
  }
  if (silence !== 'silent' || last === null || open !== null) return NOTHING

  // Judged ordinary a moment ago, for this same silence: not asked again yet.
  const quiet = record(rule.state['quiet'])
  const quietUntil = str(quiet?.['until'])
  if (
    quiet !== null &&
    quiet['last_event_at'] === iso(last) &&
    quietUntil !== null &&
    now < new Date(quietUntil)
  ) {
    return NOTHING
  }

  // What this stretch of the week normally holds, from weeks that ended before
  // the silence began — never from the days the silence itself has emptied.
  const windows = trackingBaselineWindows({
    now,
    lastEventAt: last,
    timezone: site.reportingTimezone,
    firstEventAt: site.firstEventAt,
  })
  const counts = windows.length === 0 ? [] : await deps.reader.eventsInWindows(site.id, windows)
  const expected = trackingExpectedEvents(
    counts.map((count, index) => count * (windows[index]?.scale ?? 1)),
  )
  if (windows.length === 0 || expected < TRACKING_EXPECTED_EVENTS_FLOOR) {
    return {
      candidates: [],
      state: {
        quiet: {
          last_event_at: iso(last),
          until: iso(new Date(now.getTime() + TRACKING_QUIET_RECHECK_MS)),
        },
      },
    }
  }
  return {
    candidates: [
      {
        event: 'tracking_stopped',
        dedupeKey: `tracking_stopped:${iso(last)}`,
        payload: {
          hours: Math.floor((now.getTime() - last.getTime()) / HOUR),
          last_event_at: iso(last),
          timezone: site.reportingTimezone,
        },
      },
    ],
    state: { open: { last_event_at: iso(last) } },
  }
}

// --- Traffic anomaly ----------------------------------------------------------------

async function evaluateTraffic(deps: AlertsEvaluatorDeps, ctx: RuleContext): Promise<RuleOutcome> {
  if (deps.reader === undefined || ctx.site.firstEventAt === null) return NOTHING
  const tz = ctx.site.reportingTimezone
  const hourStart = lastCompleteLocalHour(new Date(ctx.now.getTime() - TRAFFIC_SETTLE_MS), tz)
  // The next hour to judge ends an hour after this one, and settles after that.
  const nextEvaluationAt = new Date(hourStart.getTime() + 2 * HOUR + TRAFFIC_SETTLE_MS)
  const state = ctx.rule.state
  if (state['last_hour'] === iso(hourStart)) return { candidates: [], nextEvaluationAt }
  if (hourStart < ctx.rule.armedAt) {
    return { candidates: [], state: { ...state, last_hour: iso(hourStart) }, nextEvaluationAt }
  }

  const settings = parseAlertRuleSettings('traffic_anomaly', ctx.rule.settings)
  // A week whose local hour was skipped by a clock change is not in the list.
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
  if (decision.kind === null) return { candidates: [], state: next, nextEvaluationAt }
  const wasOpen =
    decision.kind === 'spike' ? state['open_spike'] === true : state['open_drop'] === true
  // The second hour of one spike is the same incident.
  if (wasOpen) return { candidates: [], state: next, nextEvaluationAt }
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
    nextEvaluationAt,
  }
}

// --- Goal ----------------------------------------------------------------------------

interface GoalWindow {
  readonly from: string
  readonly to: string
  readonly counts: Record<string, number>
}

function readGoalWindows(value: unknown): GoalWindow[] {
  if (!Array.isArray(value)) return []
  const windows: GoalWindow[] = []
  for (const item of value) {
    const raw = record(item)
    const from = raw === null ? null : str(raw['from'])
    const to = raw === null ? null : str(raw['to'])
    const counts = raw === null ? null : record(raw['counts'])
    if (from === null || to === null || counts === null) continue
    const clean: Record<string, number> = {}
    for (const [name, count] of Object.entries(counts)) {
      if (typeof count === 'number' && Number.isFinite(count) && count > 0) clean[name] = count
    }
    windows.push({ from, to, counts: clean })
  }
  return windows
}

/**
 * Goal alerts.
 *
 * **`each`** counts events *received* in the window `[cursor, upTo)`, where
 * `upTo` is a minute edge two minutes behind the clock and the cursor is where
 * the last committed window ended. The alert, the new cursor and the window's
 * counts are one commit, and the dedupe key is the window's **start** — a
 * durable value — so a crash before the commit re-evaluates from the same
 * start under the same key, whatever the end has moved to. (The key used to
 * hold both ends, and the cursor was saved separately: a crash between the two
 * re-announced the same events under a different key.)
 *
 * **Events that reach ClickHouse late.** `received_at` is stamped by the
 * collector; the row is written later, usually within seconds and under a
 * backlog not. A window counted before a row landed has missed it. So each
 * evaluation also re-counts the windows of the last thirty minutes
 * (`state.windows` remembers what each announced) and announces the
 * difference as its own alert. Past thirty minutes a late event is not
 * alerted on; it is still in the dashboard and in the daily count.
 *
 * **`daily_count`** is by occurrence, from the later of local midnight and the
 * arming (rounded up to the rollup's quarter hour), once per event per day.
 */
async function evaluateGoal(deps: AlertsEvaluatorDeps, ctx: RuleContext): Promise<RuleOutcome> {
  const settings = parseAlertRuleSettings('goal', ctx.rule.settings)
  if (deps.reader === undefined || settings.events.length === 0) return NOTHING
  const { now, site, rule } = ctx

  if (settings.mode === 'daily_count') {
    const dayStart = zonedDayStart(now, site.reportingTimezone)
    const day = localDay(now, site.reportingTimezone)
    const quarter = 15 * MINUTE
    const armedEdge = new Date(Math.ceil(rule.armedAt.getTime() / quarter) * quarter)
    const from = maxDate(dayStart, armedEdge)
    const counts = await deps.reader.eventCounts(
      site.id,
      settings.events,
      from,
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

  const upTo = floorToMinute(new Date(now.getTime() - GOAL_INGEST_LAG_MS))
  const stored = str(rule.state['cursor'])
  // From the arming instant on the first run; never more than a day behind,
  // so a worker that was down for a week does not announce a week at once.
  const cursor = maxDate(
    stored === null ? rule.armedAt : new Date(stored),
    rule.armedAt,
    new Date(upTo.getTime() - DAY),
  )
  if (cursor >= upTo) return NOTHING

  // The audited windows: those still inside the late window, whole, and only
  // if they counted the same events the rule watches now.
  const names = [...settings.events].sort()
  const sameEvents = sameJson(rule.state['events'], names)
  const auditFloor = maxDate(new Date(upTo.getTime() - GOAL_LATE_WINDOW_MS), rule.armedAt)
  let earlierFrom = cursor
  const audited: GoalWindow[] = []
  if (sameEvents) {
    // Walked back from the cursor, keeping only an unbroken chain: a gap (the
    // cursor was moved up after a long outage) would count the gap's events
    // as late ones.
    const stored = readGoalWindows(rule.state['windows'])
    let expectedTo = iso(cursor)
    for (let index = stored.length - 1; index >= 0; index -= 1) {
      const window = stored[index] as GoalWindow
      if (window.to !== expectedTo || new Date(window.from) < auditFloor) break
      audited.unshift(window)
      expectedTo = window.from
    }
    const first = audited[0]
    if (first !== undefined) earlierFrom = new Date(first.from)
  }

  const { fresh, earlier } = await deps.reader.eventsReceived(site.id, settings.events, {
    earlierFrom,
    from: cursor,
    upTo,
  })
  const candidates: Candidate[] = []
  const rows = settings.events
    .map((name) => ({ name, count: fresh.get(name) ?? 0 }))
    .filter((row) => row.count > 0)
  if (rows.length > 0) {
    candidates.push({
      event: 'goal_hit',
      dedupeKey: `goal:${iso(cursor)}`,
      payload: { mode: 'each', counts: rows, from: iso(cursor), to: iso(upTo) },
    })
  }

  // What the audited windows hold now, against what they announced.
  const late: { name: string; count: number }[] = []
  for (const name of settings.events) {
    const announced = audited.reduce((sum, window) => sum + (window.counts[name] ?? 0), 0)
    const extra = (earlier.get(name) ?? 0) - announced
    if (extra > 0) late.push({ name, count: extra })
  }
  const last = audited[audited.length - 1]
  if (late.length > 0 && last !== undefined) {
    candidates.push({
      event: 'goal_hit',
      dedupeKey: `goal_late:${iso(cursor)}`,
      payload: {
        mode: 'each',
        late: true,
        counts: late,
        from: iso(earlierFrom),
        to: iso(cursor),
      },
    })
    // Now announced: folded into the newest audited window so it is not again.
    const counts = { ...last.counts }
    for (const row of late) counts[row.name] = (counts[row.name] ?? 0) + row.count
    audited[audited.length - 1] = { ...last, counts }
  }

  // Nothing arrived and nothing is late: the window stays open, unwritten,
  // until it has something in it or has grown long enough to be closed empty.
  if (candidates.length === 0 && upTo.getTime() - cursor.getTime() <= CURSOR_IDLE_ADVANCE_MS) {
    return NOTHING
  }

  const freshCounts: Record<string, number> = {}
  for (const row of rows) freshCounts[row.name] = row.count
  return {
    candidates,
    state: {
      cursor: iso(upTo),
      events: names,
      windows: [...audited, { from: iso(cursor), to: iso(upTo), counts: freshCounts }],
    },
  }
}

// --- Summary --------------------------------------------------------------------------

async function evaluateSummary(deps: AlertsEvaluatorDeps, ctx: RuleContext): Promise<RuleOutcome> {
  if (deps.reader === undefined) return NOTHING
  const settings = parseAlertRuleSettings('summary', ctx.rule.settings)
  const { site, now, rule } = ctx
  const candidates: Candidate[] = []
  const state = { ...rule.state }
  // A summary is only ever due from the top of a local hour.
  const nextEvaluationAt = new Date(
    lastCompleteLocalHour(now, site.reportingTimezone).getTime() + 2 * HOUR,
  )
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
    state[stateKey] = period.key
    // Its hour had passed before the rule was armed: not sent late.
    if (period.dueAt < rule.armedAt) continue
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
  }
  return { candidates, state, nextEvaluationAt }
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

/** Publishes what is waiting: two indexed counts, once a tick. */
export async function publishAlertBacklog(
  deps: Pick<AlertsEvaluatorDeps, 'store' | 'metrics'>,
  now: Date,
): Promise<void> {
  if (deps.metrics === undefined) return
  const backlog = await deps.store.backlog(now)
  deps.metrics.gauge(ALERT_METRICS.rulesDue, backlog.dueRules)
  deps.metrics.gauge(ALERT_METRICS.evaluationLagSeconds, backlog.evaluationLagSeconds)
  deps.metrics.gauge(ALERT_METRICS.deliveriesPending, backlog.pendingDeliveries)
  deps.metrics.gauge(ALERT_METRICS.deliveriesRetrying, backlog.retryingDeliveries)
  deps.metrics.gauge(ALERT_METRICS.deliveriesSending, backlog.sendingDeliveries)
  deps.metrics.gauge(ALERT_METRICS.deliveriesQueued, backlog.queuedDeliveries)
  deps.metrics.gauge(ALERT_METRICS.deliveryOldestPendingSeconds, backlog.oldestPendingSeconds)
}

export function startAlertsEvaluator(
  deps: AlertsEvaluatorDeps & {
    readonly intervalMs?: number
    /**
     * Called after a tick that recorded at least one alert, so the delivery
     * loop of this process looks at once instead of at its next idle turn.
     */
    readonly onRecorded?: () => void
  },
): AlertsLoop {
  let running = false
  let stopped = false
  let lastPrune = 0
  let defaultsChecked = false
  const tick = async (): Promise<void> => {
    if (running || stopped) return
    running = true
    try {
      if (!defaultsChecked) {
        // Once per process: a site's rules are written with its first channel,
        // and this is only the net under that.
        const written = await deps.store.backfillDefaults()
        defaultsChecked = true
        if (written > 0) deps.logger.info('alert_rule_defaults_written', { rules: written })
      }
      const now = deps.now?.() ?? new Date()
      // Before the claim, so the gauges say how far behind this tick started.
      await publishAlertBacklog(deps, now)
      const result = await evaluateAlertsOnce(deps)
      if (result.recorded > 0) {
        deps.logger.info('alerts_evaluated', { ...result })
        deps.onRecorded?.()
      }
      if (now.getTime() - lastPrune > HOUR) {
        lastPrune = now.getTime()
        const pruned = await deps.store.prune({
          before: new Date(now.getTime() - ALERT_HISTORY_RETENTION_DAYS * DAY),
          now,
        })
        if (pruned > 0) deps.logger.info('alert_history_pruned', { alerts: pruned })
      }
    } catch (err) {
      deps.logger.error('alerts_evaluation_failed', { ...alertErrorFields(err), retryable: true })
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
