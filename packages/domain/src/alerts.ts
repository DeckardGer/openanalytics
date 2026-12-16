import { createHash } from 'node:crypto'
import { timezoneOffsetMinutes } from '@openanalytics/contracts'
import { z } from 'zod'
import type { PurchaseKind } from './subscription-lifecycle.ts'
import {
  localDay,
  localHour,
  localIsoWeekKey,
  localWeekday,
  zonedDayStart,
  zonedWeekStart,
} from './zoned-calendar.ts'

/**
 * Alerts (Postgres migration 0057): per-site rules the worker evaluates on a
 * schedule, and the messages it delivers to the channels a site chose.
 *
 * Pure. No I/O, no clock, no secret: the worker reads the stores and calls
 * these functions, the API validates with them, and the renderers turn one
 * stored alert into what each channel sends. Keeping the decisions here is
 * what lets one unit suite pin the thresholds, the calendar arithmetic and the
 * escaping without a database.
 *
 * ## What an alert may carry
 *
 * Counts, amounts, page paths, referrer hosts, product names and the site's
 * own name. **Never anything about a visitor**: no visitor id, no customer id,
 * no email, no IP, no city. A revenue alert names the product and the amount,
 * not who paid. That is the whole privacy contract of this module, and every
 * payload type below is built to hold nothing else.
 */

// --- Vocabulary --------------------------------------------------------------

export const ALERT_RULE_KINDS = [
  'revenue',
  'tracking_stopped',
  'traffic_anomaly',
  'goal',
  'summary',
] as const
export type AlertRuleKind = (typeof ALERT_RULE_KINDS)[number]

export function isAlertRuleKind(value: unknown): value is AlertRuleKind {
  return typeof value === 'string' && (ALERT_RULE_KINDS as readonly string[]).includes(value)
}

export const ALERT_CHANNEL_KINDS = ['telegram', 'email', 'webhook'] as const
export type AlertChannelKind = (typeof ALERT_CHANNEL_KINDS)[number]

export function isAlertChannelKind(value: unknown): value is AlertChannelKind {
  return typeof value === 'string' && (ALERT_CHANNEL_KINDS as readonly string[]).includes(value)
}

/** What happened. One rule kind produces one or more of these. */
export const ALERT_EVENTS = [
  'sale',
  'subscription_new',
  'trial_started',
  'renewal',
  'plan_change',
  'subscription_canceled',
  'tracking_stopped',
  'tracking_resumed',
  'traffic_spike',
  'traffic_drop',
  'goal_hit',
  'summary_daily',
  'summary_weekly',
  'test',
] as const
export type AlertEvent = (typeof ALERT_EVENTS)[number]

export function isAlertEvent(value: unknown): value is AlertEvent {
  return typeof value === 'string' && (ALERT_EVENTS as readonly string[]).includes(value)
}

/** The rule kind an event belongs to; `test` belongs to none. */
export function alertRuleKindOf(event: AlertEvent): AlertRuleKind | null {
  switch (event) {
    case 'sale':
    case 'subscription_new':
    case 'trial_started':
    case 'renewal':
    case 'plan_change':
    case 'subscription_canceled':
      return 'revenue'
    case 'tracking_stopped':
    case 'tracking_resumed':
      return 'tracking_stopped'
    case 'traffic_spike':
    case 'traffic_drop':
      return 'traffic_anomaly'
    case 'goal_hit':
      return 'goal'
    case 'summary_daily':
    case 'summary_weekly':
      return 'summary'
    case 'test':
      return null
  }
}

/**
 * Whether an event is a statement about money. Revenue is owner-only in this
 * product (`revenue:read`), so such an event is routed only to channels an
 * owner allowed revenue on, and only owners see it in the history.
 */
export function isRevenueAlertEvent(event: AlertEvent): boolean {
  return alertRuleKindOf(event) === 'revenue'
}

/** The purchase kind's event. A one-off purchase is a sale; the first payment
 * of a subscription is a new subscription. A trial's start order (`trial`, the
 * zero-value order Polar writes when a trial begins) is none: the trial is
 * announced once, as `trial_started`, from the subscription, and its first
 * paid cycle arrives as `new`. */
export function revenueAlertEventFor(kind: PurchaseKind): AlertEvent | null {
  switch (kind) {
    case 'one_off':
      return 'sale'
    case 'new':
      return 'subscription_new'
    case 'renewal':
      return 'renewal'
    case 'plan_change':
      return 'plan_change'
    case 'trial':
      return null
  }
}

// --- Settings ----------------------------------------------------------------

const revenueSettingsSchema = z.strictObject({
  sales: z.boolean().default(true),
  new_subscriptions: z.boolean().default(true),
  trials: z.boolean().default(true),
  renewals: z.boolean().default(false),
  plan_changes: z.boolean().default(false),
  cancellations: z.boolean().default(true),
  /** A sale below this, in its own currency's minor units, is not announced. */
  min_amount_minor: z.number().int().min(0).max(1_000_000_000).default(0),
})

const trackingStoppedSettingsSchema = z.strictObject({
  /** Hours without a single event before the site counts as not tracking. */
  hours: z.number().int().min(1).max(168).default(6),
})

export const ALERT_SENSITIVITIES = ['low', 'medium', 'high'] as const
export type AlertSensitivity = (typeof ALERT_SENSITIVITIES)[number]

const trafficAnomalySettingsSchema = z.strictObject({
  spikes: z.boolean().default(true),
  drops: z.boolean().default(true),
  sensitivity: z.enum(ALERT_SENSITIVITIES).default('medium'),
  /** Visitors an hour needs (a spike) or the baseline needs (a drop) before
   * either is judged at all, so a site with five visitors an hour is not told
   * that ten is a spike. */
  min_visitors: z.number().int().min(1).max(1_000_000).default(20),
})

export const GOAL_ALERT_MAX_EVENTS = 20
export const GOAL_ALERT_EVENT_NAME_MAX = 200

const goalSettingsSchema = z.strictObject({
  /** Custom event names, conversions and `oa:` events alike, exactly as sent. */
  events: z
    .array(z.string().trim().min(1).max(GOAL_ALERT_EVENT_NAME_MAX))
    .max(GOAL_ALERT_MAX_EVENTS)
    .default([]),
  /** `each`: every new occurrence, batched per evaluation. `daily_count`: once
   * a day, when the day's count reaches `daily_threshold`. */
  mode: z.enum(['each', 'daily_count']).default('each'),
  daily_threshold: z.number().int().min(1).max(10_000_000).default(10),
})

const summarySettingsSchema = z.strictObject({
  daily: z.boolean().default(false),
  weekly: z.boolean().default(true),
  /** The local hour, in the site's reporting timezone, the summary goes out. */
  hour: z.number().int().min(0).max(23).default(8),
})

const SETTINGS_SCHEMAS = {
  revenue: revenueSettingsSchema,
  tracking_stopped: trackingStoppedSettingsSchema,
  traffic_anomaly: trafficAnomalySettingsSchema,
  goal: goalSettingsSchema,
  summary: summarySettingsSchema,
} as const

export type RevenueAlertSettings = z.infer<typeof revenueSettingsSchema>
export type TrackingStoppedAlertSettings = z.infer<typeof trackingStoppedSettingsSchema>
export type TrafficAnomalyAlertSettings = z.infer<typeof trafficAnomalySettingsSchema>
export type GoalAlertSettings = z.infer<typeof goalSettingsSchema>
export type SummaryAlertSettings = z.infer<typeof summarySettingsSchema>

export interface AlertSettingsByKind {
  readonly revenue: RevenueAlertSettings
  readonly tracking_stopped: TrackingStoppedAlertSettings
  readonly traffic_anomaly: TrafficAnomalyAlertSettings
  readonly goal: GoalAlertSettings
  readonly summary: SummaryAlertSettings
}

/**
 * A rule as it is when nobody has touched it: every kind on, except goal, which
 * has nothing to watch until somebody picks the events.
 */
export function alertRuleDefaults<K extends AlertRuleKind>(
  kind: K,
): { readonly enabled: boolean; readonly settings: AlertSettingsByKind[K] } {
  return {
    enabled: kind !== 'goal',
    settings: SETTINGS_SCHEMAS[kind].parse({}) as AlertSettingsByKind[K],
  }
}

/**
 * A stored row's settings, with every field present.
 *
 * Lenient on purpose: a row written by an older build lacks a field a newer one
 * added, and a row that no longer validates (a bound tightened) falls back to
 * the defaults rather than stopping the evaluation of every other rule.
 */
export function parseAlertRuleSettings<K extends AlertRuleKind>(
  kind: K,
  raw: unknown,
): AlertSettingsByKind[K] {
  const parsed = SETTINGS_SCHEMAS[kind].safeParse(raw ?? {})
  if (parsed.success) return parsed.data as AlertSettingsByKind[K]
  // Keep the fields that still validate on their own, then default the rest.
  const record = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
  const shape = SETTINGS_SCHEMAS[kind].shape as Record<string, z.ZodType>
  const kept: Record<string, unknown> = {}
  for (const [key, schema] of Object.entries(shape)) {
    if (!(key in record)) continue
    const field = schema.safeParse(record[key])
    if (field.success) kept[key] = field.data
  }
  const second = SETTINGS_SCHEMAS[kind].safeParse(kept)
  return (second.success ? second.data : SETTINGS_SCHEMAS[kind].parse({})) as AlertSettingsByKind[K]
}

export interface AlertValidationIssue {
  readonly field: string
  readonly message: string
}

/** A submitted settings object, strictly: unknown keys and bad values are named. */
export function validateAlertRuleSettings<K extends AlertRuleKind>(
  kind: K,
  raw: unknown,
):
  | { readonly ok: true; readonly settings: AlertSettingsByKind[K] }
  | { readonly ok: false; readonly issues: readonly AlertValidationIssue[] } {
  const parsed = SETTINGS_SCHEMAS[kind].safeParse(raw ?? {})
  if (parsed.success) return { ok: true, settings: parsed.data as AlertSettingsByKind[K] }
  return {
    ok: false,
    issues: parsed.error.issues.map((issue) => ({
      field: ['settings', ...issue.path.map(String)].join('.'),
      message: issue.message,
    })),
  }
}

/** Whether a revenue rule announces an event. */
export function revenueRuleAllows(settings: RevenueAlertSettings, event: AlertEvent): boolean {
  switch (event) {
    case 'sale':
      return settings.sales
    case 'subscription_new':
      return settings.new_subscriptions
    case 'trial_started':
      return settings.trials
    case 'renewal':
      return settings.renewals
    case 'plan_change':
      return settings.plan_changes
    case 'subscription_canceled':
      return settings.cancellations
    default:
      return false
  }
}

// --- Decisions ---------------------------------------------------------------

/** The median, which one odd week (a launch, an outage) cannot drag. */
export function medianOf(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2
}

/**
 * The multipliers each sensitivity applies to the median: a spike is at least
 * `spike × median`, a drop at most `drop × median`.
 */
export const TRAFFIC_ANOMALY_FACTORS: Readonly<
  Record<AlertSensitivity, { readonly spike: number; readonly drop: number }>
> = {
  high: { spike: 1.5, drop: 0.6 },
  medium: { spike: 2, drop: 0.5 },
  // A third, as the settings screen says; `0.33` was not one.
  low: { spike: 3, drop: 1 / 3 },
}

/** Weeks of baseline the anomaly rule reads, and how many must have data. */
export const TRAFFIC_BASELINE_WEEKS = 4
export const TRAFFIC_BASELINE_MIN_WEEKS = 3

/**
 * Whether an hour's visitors are a spike or a drop against the same local hour
 * of the previous weeks.
 *
 * `baseline` holds one count per week that had data at all; a week before the
 * site's first event is left out by the caller, not passed as a zero, because a
 * site that did not exist yet did not have a quiet hour.
 */
export function decideTrafficAnomaly(input: {
  readonly current: number
  readonly baseline: readonly number[]
  readonly settings: TrafficAnomalyAlertSettings
}): { readonly kind: 'spike' | 'drop' | null; readonly median: number } {
  const median = medianOf(input.baseline)
  if (input.baseline.length < TRAFFIC_BASELINE_MIN_WEEKS) return { kind: null, median }
  const factors = TRAFFIC_ANOMALY_FACTORS[input.settings.sensitivity]
  const floor = input.settings.min_visitors
  if (
    input.settings.spikes &&
    input.current >= floor &&
    input.current >= Math.max(1, median) * factors.spike
  ) {
    return { kind: 'spike', median }
  }
  // The epsilon is for `1 / 3`: 300 × (1 / 3) is a hair under 100 in binary.
  if (input.settings.drops && median >= floor && input.current <= median * factors.drop + 1e-9) {
    return { kind: 'drop', median }
  }
  return { kind: null, median }
}

/** A site silent for longer than this is abandoned, not broken. */
export const TRACKING_ABANDONED_AFTER_DAYS = 14

/** Events the silent window would normally have held before it counts. */
export const TRACKING_EXPECTED_EVENTS_FLOOR = 5

/** Comparable weeks the tracking rule reads for what a silence usually holds. */
export const TRACKING_BASELINE_WEEKS = 4

/**
 * What a site's silence is, before anything is known about what the site
 * normally does:
 *
 * - `unknown`: no event on record at all.
 * - `running`: an event arrived inside the threshold.
 * - `abandoned`: silent so long it is not an incident any more.
 * - `waiting`: silent for the threshold, but not *since the rule was armed*.
 *   The clock of a rule starts when it is switched on: an outage already
 *   running then is announced once it has lasted `hours` under the rule's own
 *   watch, never the minute the switch is flipped.
 * - `silent`: silent for the threshold under the rule. Whether that is an
 *   outage or an ordinary quiet stretch is `trackingExpectedEvents`' question.
 */
export function decideTrackingSilence(input: {
  readonly now: Date
  readonly lastEventAt: Date | null
  readonly armedAt: Date
  readonly hours: number
}): 'unknown' | 'running' | 'abandoned' | 'waiting' | 'silent' {
  if (input.lastEventAt === null) return 'unknown'
  const threshold = input.hours * 3_600_000
  const now = input.now.getTime()
  const last = input.lastEventAt.getTime()
  if (now - last < threshold) return 'running'
  if (now - last > TRACKING_ABANDONED_AFTER_DAYS * 86_400_000) return 'abandoned'
  if (now - Math.max(last, input.armedAt.getTime()) < threshold) return 'waiting'
  return 'silent'
}

export interface TrackingBaselineWindow {
  readonly from: Date
  readonly to: Date
  /** What the window's count is multiplied by to stand for the silent stretch. */
  readonly scale: number
}

/**
 * The windows that say what a silence would normally have held.
 *
 * The same local stretch — the same weekday and hours on the site's calendar —
 * in each of the previous weeks, **only weeks that ended before the silence
 * began**. Two things follow from that. A long threshold can fire: the week
 * that *is* the outage is never the baseline, which it was when the estimate
 * came from the seven days ending now. And a site that is ordinarily silent at
 * night or over a weekend is compared with its other nights and weekends, not
 * with its weekday average.
 *
 * A site too young to have a comparable week falls back to the stretch of the
 * same length just before the silence, scaled if the site is younger than that.
 */
export function trackingBaselineWindows(input: {
  readonly now: Date
  readonly lastEventAt: Date
  readonly timezone: string
  readonly firstEventAt: Date | null
  readonly weeks?: number
}): TrackingBaselineWindow[] {
  const { now, lastEventAt, timezone, firstEventAt } = input
  const weeks = input.weeks ?? TRACKING_BASELINE_WEEKS
  const windows: TrackingBaselineWindow[] = []
  if (firstEventAt === null) return windows
  for (let k = 1; k <= 12 && windows.length < weeks; k += 1) {
    const to = shiftLocalDays(now, timezone, -7 * k)
    // Still inside the silence: this week is the outage, not a baseline.
    if (to > lastEventAt) continue
    const from = shiftLocalDays(lastEventAt, timezone, -7 * k)
    if (from < firstEventAt) break
    windows.push({ from, to, scale: 1 })
  }
  if (windows.length > 0) return windows
  const length = now.getTime() - lastEventAt.getTime()
  const from = new Date(Math.max(firstEventAt.getTime(), lastEventAt.getTime() - length))
  const covered = lastEventAt.getTime() - from.getTime()
  if (covered <= 0) return []
  return [{ from, to: lastEventAt, scale: length / covered }]
}

/** Events a silence would normally have held: the median of the comparable
 * windows' (scaled) counts. Compared with `TRACKING_EXPECTED_EVENTS_FLOOR`. */
export function trackingExpectedEvents(counts: readonly number[]): number {
  return medianOf(counts)
}

// --- Calendar ----------------------------------------------------------------

function localParts(instant: Date, timezone: string): [number, number, number, number, number] {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(instant)
  const at = (type: string): number => Number(parts.find((part) => part.type === type)?.value)
  return [at('year'), at('month'), at('day'), at('hour'), at('minute')]
}

/**
 * The UTC instant of a wall-clock time in `timezone`. Two offset passes, for
 * the reason `zonedDayStart` gives: the first uses the offset at the wrong
 * instant whenever the zone changes between the two.
 */
function zonedWallTime(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timezone: string,
): Date {
  const target = Date.UTC(year, month - 1, day, hour, minute)
  const first = target - timezoneOffsetMinutes(new Date(target), timezone) * 60_000
  return new Date(target - timezoneOffsetMinutes(new Date(first), timezone) * 60_000)
}

/**
 * Every instant a wall-clock time names in `timezone`, earliest first: one on
 * an ordinary day, none inside a spring-forward gap, two inside a fall-back
 * repeat. The offsets tried are the ones in force a day before and a day after,
 * which between them cover any single transition near the wall time.
 */
function wallTimeInstants(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timezone: string,
): Date[] {
  const target = Date.UTC(year, month - 1, day, hour, minute)
  const wanted = new Date(target)
  const offsets = new Set([
    timezoneOffsetMinutes(new Date(target - 86_400_000), timezone),
    timezoneOffsetMinutes(new Date(target + 86_400_000), timezone),
  ])
  const found: Date[] = []
  for (const offset of offsets) {
    const instant = new Date(target - offset * 60_000)
    const [y, m, d, h, min] = localParts(instant, timezone)
    if (
      y === wanted.getUTCFullYear() &&
      m === wanted.getUTCMonth() + 1 &&
      d === wanted.getUTCDate() &&
      h === wanted.getUTCHours() &&
      min === wanted.getUTCMinutes()
    ) {
      found.push(instant)
    }
  }
  return found.sort((a, b) => a.getTime() - b.getTime())
}

/**
 * `instant`, moved by whole days on the zone's calendar: the same wall-clock
 * time that many days away. Where that wall time does not exist (a
 * spring-forward gap) the plain 24-hour shift stands in for it.
 */
function shiftLocalDays(instant: Date, timezone: string, days: number): Date {
  const [year, month, day, hour, minute] = localParts(instant, timezone)
  const [first] = wallTimeInstants(year, month, day + days, hour, minute, timezone)
  if (first === undefined) return new Date(instant.getTime() + days * 86_400_000)
  return new Date(first.getTime() + (((instant.getTime() % 60_000) + 60_000) % 60_000))
}

/** The start of the minute `instant` falls in. */
export function floorToMinute(instant: Date): Date {
  return new Date(Math.floor(instant.getTime() / 60_000) * 60_000)
}

/**
 * The start of the last completed hour before `now`, on the zone's own hour
 * edges.
 *
 * **Derived from the instant, not from the wall clock.** The edge of the
 * current local hour is `now` minus the minutes the local clock shows past the
 * hour, and the completed hour is the sixty real minutes before that. Naming
 * "local hour − 1" and converting it back is wrong on the two days a year the
 * clock moves: after a fall-back it names the first of the two identical hours
 * (two real hours ago), and after a spring-forward it names an hour that never
 * happened. A local hour, still: in a zone at UTC+05:30 or +05:45 the edge sits
 * at half past or a quarter past a UTC hour, and every offset in use is a
 * multiple of fifteen minutes, so the result is always a rollup bucket edge.
 */
export function lastCompleteLocalHour(now: Date, timezone: string): Date {
  const minute = localParts(now, timezone)[4]
  const sinceEdge = minute * 60_000 + now.getUTCSeconds() * 1000 + now.getUTCMilliseconds()
  return new Date(now.getTime() - sinceEdge - 3_600_000)
}

/**
 * The same local hour-of-week in each of the `weeks` previous weeks, most
 * recent first. Calendar arithmetic, so a DST change in between moves the UTC
 * instant and keeps the local hour.
 *
 * A week whose local hour was **skipped** (the spring-forward gap) has no
 * comparable hour and is left out, so the result can be shorter than `weeks`;
 * a week whose local hour happened **twice** contributes its first occurrence.
 */
export function hourOfWeekBaselineStarts(hourStart: Date, timezone: string, weeks: number): Date[] {
  const [year, month, day, hour, minute] = localParts(hourStart, timezone)
  const starts: Date[] = []
  for (let k = 1; k <= weeks; k += 1) {
    const [first] = wallTimeInstants(year, month, day - 7 * k, hour, minute, timezone)
    if (first !== undefined) starts.push(first)
  }
  return starts
}

export interface SummaryPeriod {
  /** Dedupe key and label: `2026-W50` or `2026-12-15`. */
  readonly key: string
  readonly from: Date
  readonly to: Date
  /** Start of the period before, which ends at `from`. */
  readonly previousFrom: Date
  /**
   * The instant this summary was due: the configured local hour of the day it
   * goes out. A rule armed after it does not send this period late.
   */
  readonly dueAt: Date
}

/**
 * The period a summary is due for at `now`, or null when none is.
 *
 * Weekly: on Monday from the configured local hour, for the ISO week that just
 * ended. Daily: from the configured local hour, for yesterday. Both on the
 * site's reporting calendar; the caller's dedupe key makes "due all morning"
 * mean "sent once".
 */
export function summaryPeriodDue(input: {
  readonly now: Date
  readonly timezone: string
  readonly cadence: 'daily' | 'weekly'
  readonly hour: number
}): SummaryPeriod | null {
  const { now, timezone } = input
  if (localHour(now, timezone) < input.hour) return null
  const [year, month, day] = localParts(now, timezone)
  const dueAt =
    wallTimeInstants(year, month, day, input.hour, 0, timezone)[0] ??
    zonedWallTime(year, month, day, input.hour, 0, timezone)
  if (input.cadence === 'weekly') {
    if (localWeekday(now, timezone) !== 1) return null
    const from = zonedWeekStart(now, timezone, { weeks: -1 })
    return {
      key: localIsoWeekKey(from, timezone),
      from,
      to: zonedWeekStart(now, timezone),
      previousFrom: zonedWeekStart(now, timezone, { weeks: -2 }),
      dueAt,
    }
  }
  const from = zonedDayStart(now, timezone, { days: -1 })
  return {
    key: localDay(from, timezone),
    from,
    to: zonedDayStart(now, timezone),
    previousFrom: zonedDayStart(now, timezone, { days: -2 }),
    dueAt,
  }
}

// --- Delivery policy ---------------------------------------------------------

/** Alerts one channel takes in an hour before the rest are suppressed. Far
 * below Telegram's group ceiling (20 messages a minute, Bot FAQ), and the
 * point is the reader rather than the API: thirty alerts an hour is already a
 * channel nobody reads. */
export const ALERT_CHANNEL_HOURLY_LIMIT = 30

/**
 * The gap left after a message to one Telegram chat before the next is sent
 * there. Telegram's Bot FAQ: "avoid sending more than one message per second"
 * in a single chat, and in a group "bots are not be able to send more than 20
 * messages per minute" — three seconds apart. A chat whose type is unknown is
 * paced as a group, the stricter of the two.
 */
export const TELEGRAM_PRIVATE_CHAT_PACE_MS = 1_000
export const TELEGRAM_GROUP_CHAT_PACE_MS = 3_000

/** Delivery attempts before a delivery is marked failed. */
export const ALERT_DELIVERY_MAX_ATTEMPTS = 6

/** The wait before attempt `attempt + 1` (attempt is 1-based): 30s, 2m, 10m,
 * 30m, 2h. */
export function alertRetryDelayMs(attempt: number): number {
  const schedule = [30_000, 120_000, 600_000, 1_800_000, 7_200_000]
  return schedule[Math.min(Math.max(attempt, 1), schedule.length) - 1] as number
}

/** History older than this is pruned. */
export const ALERT_HISTORY_RETENTION_DAYS = 90

/** How long a Telegram connect code stays usable. */
export const TELEGRAM_LINK_TTL_MINUTES = 15

/**
 * The hash a Telegram connect code is stored under. The code itself is a
 * bearer secret for "attach a chat to this site" while it lives, so only its
 * hash is kept, the same rule as an invitation token.
 */
export function telegramLinkCodeHash(code: string): string {
  return createHash('sha256').update(`alert_telegram_link:${code}`).digest('hex')
}

/**
 * A deep-link payload is `A-Z, a-z, 0-9, _ and -`, up to 64 characters
 * (https://core.telegram.org/bots/features#deep-linking). The codes the API
 * mints are 32 base64url characters, inside both rules.
 */
export const TELEGRAM_LINK_CODE_PATTERN = /^[A-Za-z0-9_-]{16,64}$/u

/**
 * The code in a `/start` message, from a private chat (`/start CODE`) or a
 * group (`/start@bot_username CODE`), or null for anything else. A group
 * command addressed to a different bot is not ours.
 */
export function parseTelegramStartCommand(text: string, botUsername: string): string | null {
  const match = /^\/start(?:@([A-Za-z0-9_]+))?\s+(\S+)\s*$/u.exec(text.trim())
  if (match === null) return null
  const addressed = match[1]
  if (addressed !== undefined && addressed.toLowerCase() !== botUsername.toLowerCase()) return null
  const code = match[2] as string
  return TELEGRAM_LINK_CODE_PATTERN.test(code) ? code : null
}

/** The AAD a channel's ciphertext is bound to: this site, this channel. */
export function alertChannelAad(input: {
  readonly siteId: string
  readonly channelId: string
}): string {
  return `alert_channel:${input.siteId}:${input.channelId}`
}

// --- Messages ----------------------------------------------------------------

export interface AlertSiteRef {
  readonly id: string
  readonly name: string
  readonly slug: string
}

/** One alert, composed: what every renderer below starts from. */
export interface AlertMessage {
  readonly event: AlertEvent
  readonly siteName: string
  readonly siteId: string
  readonly title: string
  readonly lines: readonly string[]
  readonly link: string | null
}

/** The site's dashboard, or null when the deployment has no `APP_BASE_URL`. */
export function alertDashboardLink(appBaseUrl: string | undefined, slug: string): string | null {
  if (appBaseUrl === undefined || appBaseUrl === '') return null
  return `${appBaseUrl.replace(/\/+$/u, '')}/dashboard/${encodeURIComponent(slug)}`
}

/** Minor units in a currency, `$49.00` / `¥1,200`. Unknown codes fall back to
 * a plain number and the code. */
export function formatMinorAmount(minor: number, currency: string): string {
  const code = currency.toUpperCase()
  try {
    const format = new Intl.NumberFormat('en-US', { style: 'currency', currency: code })
    const digits = format.resolvedOptions().maximumFractionDigits ?? 2
    return format.format(minor / 10 ** digits)
  } catch {
    return `${(minor / 100).toFixed(2)} ${code}`
  }
}

function formatCount(value: number): string {
  return Math.round(value).toLocaleString('en-US')
}

/** `+20%`, `−35%`, or null where there is nothing to compare against. */
function formatChange(current: number, previous: number): string | null {
  if (previous <= 0) return null
  const pct = Math.round(((current - previous) / previous) * 100)
  return pct >= 0 ? `+${String(pct)}%` : `−${String(Math.abs(pct))}%`
}

function formatLocalTime(iso: unknown, timezone: unknown): string | null {
  if (typeof iso !== 'string') return null
  const instant = new Date(iso)
  if (Number.isNaN(instant.getTime())) return null
  const zone = typeof timezone === 'string' && timezone !== '' ? timezone : 'UTC'
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: zone,
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'short',
    }).format(instant)
  } catch {
    return instant.toISOString()
  }
}

const str = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null
const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null

const CHANNEL_LABELS: Readonly<Record<string, string>> = {
  paid: 'Paid',
  email: 'Email',
  affiliate: 'Affiliate',
  ai: 'AI',
  organic_search: 'Organic search',
  social: 'Social',
  referral: 'Referral',
  direct: 'Direct',
}

function sourceLine(payload: Record<string, unknown>): string | null {
  const source = str(payload['source'])
  const channel = str(payload['channel'])
  const channelLabel = channel === null ? null : (CHANNEL_LABELS[channel] ?? channel)
  if (source === null && channelLabel === null) return null
  if (source === null) return `Source: ${channelLabel ?? ''}`
  return channelLabel === null ? `Source: ${source}` : `Source: ${source} (${channelLabel})`
}

function rankedLine(label: string, value: unknown): string | null {
  if (!Array.isArray(value) || value.length === 0) return null
  const items = value
    .map((row) => {
      if (typeof row !== 'object' || row === null) return null
      const record = row as Record<string, unknown>
      const name = str(record['name'])
      const visitors = num(record['visitors'])
      if (name === null) return null
      return visitors === null ? name : `${name} (${formatCount(visitors)})`
    })
    .filter((item): item is string => item !== null)
  return items.length === 0 ? null : `${label}: ${items.join(', ')}`
}

const AMOUNT_TITLES: Partial<Record<AlertEvent, string>> = {
  sale: 'New sale',
  subscription_new: 'New subscription',
  renewal: 'Renewal',
  plan_change: 'Plan change',
}

/**
 * One alert's words, from its stored payload.
 *
 * `includeRevenue` is the channel's: a summary rendered for a channel no owner
 * allowed revenue on loses its revenue and MRR lines. Revenue *events* never
 * reach such a channel at all; the router drops them before this is called.
 */
export function composeAlertMessage(input: {
  readonly event: AlertEvent
  readonly payload: Record<string, unknown>
  readonly site: AlertSiteRef
  readonly appBaseUrl: string | undefined
  readonly includeRevenue: boolean
}): AlertMessage {
  const { event, payload } = input
  const lines: string[] = []
  let title: string
  const push = (line: string | null) => {
    if (line !== null) lines.push(line)
  }

  switch (event) {
    case 'sale':
    case 'subscription_new':
    case 'renewal':
    case 'plan_change': {
      const amount = num(payload['amount_minor'])
      const currency = str(payload['currency'])
      const formatted =
        amount !== null && currency !== null ? formatMinorAmount(amount, currency) : null
      title =
        formatted === null
          ? (AMOUNT_TITLES[event] ?? event)
          : `${AMOUNT_TITLES[event] ?? event}: ${formatted}`
      const product = str(payload['product'])
      push(product === null ? null : `Product: ${product}`)
      push(sourceLine(payload))
      break
    }
    case 'trial_started': {
      title = 'New trial'
      const product = str(payload['product'])
      push(product === null ? null : `Product: ${product}`)
      const ends = formatLocalTime(payload['trial_end'], payload['timezone'])
      push(ends === null ? null : `Trial ends: ${ends}`)
      break
    }
    case 'subscription_canceled': {
      title = 'Subscription canceled'
      const product = str(payload['product'])
      push(product === null ? null : `Product: ${product}`)
      const mrr = num(payload['mrr_minor'])
      const currency = str(payload['currency'])
      if (mrr !== null && mrr > 0 && currency !== null) {
        push(`MRR lost: −${formatMinorAmount(mrr, currency)}`)
      }
      const ends = formatLocalTime(payload['ends_at'], payload['timezone'])
      push(ends === null ? 'Ended immediately' : `Access ends: ${ends}`)
      break
    }
    case 'tracking_stopped': {
      const hours = num(payload['hours'])
      title =
        hours === null ? 'Tracking stopped' : `Tracking stopped: no events for ${String(hours)}h`
      const last = formatLocalTime(payload['last_event_at'], payload['timezone'])
      push(last === null ? null : `Last event: ${last}`)
      push('Check that the tracking script is still on your pages.')
      break
    }
    case 'tracking_resumed': {
      title = 'Tracking resumed'
      const gap = num(payload['gap_hours'])
      push(gap === null ? null : `Events are arriving again after ${String(gap)}h of silence.`)
      break
    }
    case 'traffic_spike':
    case 'traffic_drop': {
      const visitors = num(payload['visitors']) ?? 0
      const baseline = num(payload['baseline']) ?? 0
      title = `${event === 'traffic_spike' ? 'Traffic spike' : 'Traffic drop'}: ${formatCount(visitors)} visitors in an hour`
      const change = formatChange(visitors, baseline)
      push(
        `Usually about ${formatCount(baseline)} at this hour${change === null ? '' : ` (${change})`}`,
      )
      const hour = formatLocalTime(payload['hour_start'], payload['timezone'])
      push(hour === null ? null : `Hour: ${hour}`)
      const referrer = str(payload['top_referrer'])
      push(referrer === null ? null : `Top referrer: ${referrer}`)
      break
    }
    case 'goal_hit': {
      const counts = Array.isArray(payload['counts']) ? payload['counts'] : []
      const parts = counts
        .map((row) => {
          if (typeof row !== 'object' || row === null) return null
          const record = row as Record<string, unknown>
          const name = str(record['name'])
          const count = num(record['count'])
          return name === null || count === null ? null : { name, count }
        })
        .filter((row): row is { name: string; count: number } => row !== null)
      if (payload['mode'] === 'daily_count') {
        const first = parts[0]
        title =
          first === undefined
            ? 'Goal reached'
            : `Goal reached: ${first.name} hit ${formatCount(first.count)} today`
        const threshold = num(payload['threshold'])
        push(threshold === null ? null : `Threshold: ${formatCount(threshold)}`)
      } else {
        const total = parts.reduce((sum, row) => sum + row.count, 0)
        title =
          parts.length === 1
            ? `Goal: ${parts[0]?.name ?? ''} ×${formatCount(total)}`
            : `Goals hit ×${formatCount(total)}`
        for (const row of parts) push(`${row.name}: ${formatCount(row.count)}`)
      }
      break
    }
    case 'summary_daily':
    case 'summary_weekly': {
      const label = str(payload['period_label'])
      title = `${event === 'summary_weekly' ? 'Weekly' : 'Daily'} summary${label === null ? '' : ` · ${label}`}`
      const visitors = num(payload['visitors']) ?? 0
      const previous = num(payload['previous_visitors']) ?? 0
      const change = formatChange(visitors, previous)
      push(`Visitors: ${formatCount(visitors)}${change === null ? '' : ` (${change})`}`)
      push(rankedLine('Top sources', payload['top_sources']))
      push(rankedLine('Top pages', payload['top_pages']))
      if (input.includeRevenue) {
        const revenue = payload['revenue']
        if (typeof revenue === 'object' && revenue !== null) {
          const record = revenue as Record<string, unknown>
          const net = num(record['net_minor'])
          const prev = num(record['previous_net_minor'])
          const currency = str(record['currency'])
          if (net !== null && currency !== null) {
            const revenueChange = prev === null ? null : formatChange(net, prev)
            push(
              `Revenue: ${formatMinorAmount(net, currency)}${revenueChange === null ? '' : ` (${revenueChange})`}`,
            )
          }
        }
        const mrr = Array.isArray(payload['mrr']) ? payload['mrr'] : []
        for (const row of mrr) {
          if (typeof row !== 'object' || row === null) continue
          const record = row as Record<string, unknown>
          const currency = str(record['currency'])
          const gained = num(record['new_minor']) ?? 0
          const churned = num(record['churned_minor']) ?? 0
          if (currency === null || (gained === 0 && churned === 0)) continue
          push(
            `New MRR: +${formatMinorAmount(gained, currency)} · Churned MRR: −${formatMinorAmount(churned, currency)}`,
          )
        }
      }
      break
    }
    case 'test': {
      title = 'Test alert'
      push(`This channel is set up. Alerts for ${input.site.name} will arrive here.`)
      break
    }
  }

  return {
    event,
    siteName: input.site.name,
    siteId: input.site.id,
    title,
    lines,
    link: alertDashboardLink(input.appBaseUrl, input.site.slug),
  }
}

/**
 * The payload a channel may see: a summary for a channel without revenue loses
 * its money fields, so a webhook cannot read what the text would not say.
 */
export function alertPayloadForChannel(
  event: AlertEvent,
  payload: Record<string, unknown>,
  includeRevenue: boolean,
): Record<string, unknown> {
  if (includeRevenue || (event !== 'summary_daily' && event !== 'summary_weekly')) return payload
  const { revenue: _revenue, mrr: _mrr, ...rest } = payload
  return rest
}

/**
 * Telegram's HTML parse mode: "All <, > and & symbols that are not a part of a
 * tag or an HTML entity must be replaced with the corresponding HTML entities"
 * (https://core.telegram.org/bots/api#html-style). Those three, and nothing
 * else: `&quot;` is supported too, but escaping it in text is not required, and
 * an attribute value is escaped separately below.
 */
export function escapeTelegramHtml(value: string): string {
  return value.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;')
}

function escapeAttribute(value: string): string {
  return escapeTelegramHtml(value).replace(/"/gu, '&quot;')
}

/** `sendMessage`'s text limit: "1-4096 characters after entities parsing". */
export const TELEGRAM_MESSAGE_MAX = 4096

const TELEGRAM_SITE_NAME_MAX = 128
const TELEGRAM_TITLE_MAX = 512
const TELEGRAM_LINK_TEXT = 'Open dashboard'

/** `value` cut to `max` UTF-16 units (what Telegram counts), ending in an
 * ellipsis, and never between the two halves of a surrogate pair. */
function clipText(value: string, max: number): string {
  if (value.length <= max) return value
  let cut = value.slice(0, max - 1)
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return `${cut}…`
}

/**
 * What Telegram counts against the limit: the text left once the tags are
 * parsed away and the entities decoded. For tests and for nothing else — the
 * renderer below budgets the raw text and never has to measure its own output.
 */
export function telegramVisibleLength(html: string): number {
  return html.replace(/<[^>]*>/gu, '').replace(/&(?:amp|lt|gt|quot);/gu, 'x').length
}

/**
 * An alert in Telegram HTML. Every string from a site or a payload is escaped.
 *
 * The limit is on the text *after entity parsing*, so the budget is spent on
 * the raw strings and the escaping happens last: `&` costs one character, not
 * the five of `&amp;`. Whatever does not fit is dropped as whole lines from the
 * end, and a name too long for its own line is clipped before it is escaped —
 * the finished markup is never sliced, so no tag and no entity is ever cut.
 */
export function renderAlertTelegram(message: AlertMessage): string {
  const name = clipText(message.siteName, TELEGRAM_SITE_NAME_MAX)
  const title = clipText(message.title, TELEGRAM_TITLE_MAX)
  const tailLength = message.link === null ? 0 : 1 + TELEGRAM_LINK_TEXT.length
  let remaining = TELEGRAM_MESSAGE_MAX - (name.length + 3 + title.length) - tailLength
  const kept: string[] = []
  for (const line of message.lines) {
    const cost = 1 + line.length
    if (cost > remaining) break
    kept.push(line)
    remaining -= cost
  }
  const head = `<b>${escapeTelegramHtml(name)}</b> · ${escapeTelegramHtml(title)}`
  const tail =
    message.link === null
      ? []
      : [`<a href="${escapeAttribute(message.link)}">${TELEGRAM_LINK_TEXT}</a>`]
  return [head, ...kept.map(escapeTelegramHtml), ...tail].join('\n')
}

/** An alert as plain text. */
export function renderAlertText(message: AlertMessage): string {
  return [
    `${message.siteName} · ${message.title}`,
    ...message.lines,
    ...(message.link ? [message.link] : []),
  ].join('\n')
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
}

/** An alert as an email. The subject carries the site and the title. */
export function renderAlertEmail(message: AlertMessage): {
  readonly subject: string
  readonly html: string
  readonly text: string
} {
  const html =
    `<p><strong>${escapeHtml(message.siteName)}</strong> · ${escapeHtml(message.title)}</p>` +
    (message.lines.length === 0 ? '' : `<p>${message.lines.map(escapeHtml).join('<br>')}</p>`) +
    (message.link === null
      ? ''
      : `<p><a href="${escapeHtml(message.link)}">Open the dashboard</a></p>`) +
    `<p style="color:#888;font-size:12px">You receive this because you turned on email alerts for ${escapeHtml(message.siteName)}. Turn them off under Settings → Alerts.</p>`
  return {
    subject: `${message.siteName}: ${message.title}`.slice(0, 200),
    html,
    text:
      renderAlertText(message) +
      `\n\nYou receive this because you turned on email alerts for ${message.siteName}. Turn them off under Settings → Alerts.`,
  }
}

/** The JSON body a webhook receives. `data` is the stored payload, filtered by
 * `alertPayloadForChannel`; `text` is the plain-text rendering for receivers
 * that only forward a string (a chat bridge). `delivery_id` is what a receiver
 * deduplicates on: it is the same on every retry of one delivery and, being in
 * the body, it is covered by the signature (the `X-OpenAnalytics-Delivery`
 * header repeats it and is not). */
export function webhookPayloadFor(input: {
  readonly alertId: string
  /** This delivery of it: stable across retries, and inside the signed body. */
  readonly deliveryId: string
  readonly event: AlertEvent
  readonly occurredAt: Date
  readonly message: AlertMessage
  readonly payload: Record<string, unknown>
}): Record<string, unknown> {
  return {
    id: input.alertId,
    delivery_id: input.deliveryId,
    type: input.event,
    occurred_at: input.occurredAt.toISOString(),
    site: { id: input.message.siteId, name: input.message.siteName },
    title: input.message.title,
    text: renderAlertText(input.message),
    url: input.message.link,
    data: input.payload,
  }
}

/** The webhook signature header's name and value: `t=<unix seconds>,v1=<hex
 * HMAC-SHA256 of "<t>.<body>">`, the shape Stripe made familiar. */
export const ALERT_WEBHOOK_SIGNATURE_HEADER = 'x-openanalytics-signature'
