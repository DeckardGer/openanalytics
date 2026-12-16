import { randomBytes, randomUUID } from 'node:crypto'
import { getEventListeners } from 'node:events'
import type { AlertsReader } from '@openanalytics/clickhouse'
import {
  alertChannelAad,
  alertRuleDefaults,
  TRIAL_CONVERSION_BILLING_REASON,
  TRIAL_START_BILLING_REASON,
  type AlertRuleKind,
} from '@openanalytics/domain'
import {
  createCredentialVault,
  type AlertWebhookSendInput,
  type TelegramBotClient,
  type TelegramUpdate,
} from '@openanalytics/integrations'
import type {
  AlertChannelRecord,
  AlertChargeFact,
  AlertDeliveryResult,
  AlertEvaluationSite,
  AlertFactCursor,
  AlertRuleRecord,
  AlertSubscriptionFact,
  ClaimAlertDeliveryResult,
  ClaimedAlertDelivery,
  CommitAlertRuleEvaluationInput,
  TelegramPollerLease,
} from '@openanalytics/postgres'
import { createCapturedLogger } from '@openanalytics/testkit'
import { describe, expect, it, vi } from 'vitest'
import {
  deliverAlertsOnce,
  type AlertEmailToQueue,
  type AlertsDeliveryStore,
} from '../../apps/worker/src/alerts/deliver.ts'
import { alertErrorFields } from '../../apps/worker/src/alerts/errors.ts'
import {
  evaluateAlertsOnce,
  routeChannels,
  type AlertsEvaluatorStore,
} from '../../apps/worker/src/alerts/evaluate.ts'
import {
  abortableSleep,
  createTelegramPoller,
  handleTelegramUpdates,
  type TelegramLinkStore,
} from '../../apps/worker/src/alerts/telegram-link.ts'

const vault = createCredentialVault(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
)
const SITE_ID = '00000000-0000-4000-8000-0000000000a1'
const NOW = new Date('2026-12-16T12:00:00Z')
const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 24 * HOUR
const at = (ms: number): Date => new Date(NOW.getTime() + ms)

const site: AlertEvaluationSite = {
  id: SITE_ID,
  name: 'Shop',
  slug: 'shop',
  reportingTimezone: 'UTC',
  reportingCurrency: 'EUR',
  firstEventAt: new Date('2026-01-01T00:00:00Z'),
}

function channel(
  overrides: Partial<AlertChannelRecord> & { kind: AlertChannelRecord['kind'] },
): AlertChannelRecord {
  const id = overrides.id ?? `c-${overrides.kind}`
  return {
    id,
    siteId: SITE_ID,
    label: overrides.kind,
    enabled: true,
    includeRevenue: false,
    encryptedSecret: null,
    keyVersion: null,
    detail: {},
    lastDeliveredAt: null,
    lastError: null,
    cooldownUntil: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

function rule(kind: AlertRuleKind, overrides: Partial<AlertRuleRecord> = {}): AlertRuleRecord {
  const defaults = alertRuleDefaults(kind)
  return {
    siteId: SITE_ID,
    kind,
    enabled: true,
    settings: { ...defaults.settings },
    channelIds: null,
    state: {},
    armedAt: new Date('2026-12-01T00:00:00Z'),
    evaluatedAt: null,
    version: 1,
    nextEvaluationAt: new Date(0),
    updatedAt: NOW,
    ...overrides,
  }
}

function charge(overrides: Partial<Omit<AlertChargeFact, 'cursor'>> = {}): AlertChargeFact {
  const fact = {
    provider: 'stripe',
    objectId: 'ch_1',
    status: 'succeeded',
    currency: 'usd',
    grossMinor: 4900,
    occurredAt: at(-20 * MINUTE),
    productName: 'Pro',
    subscriptionId: '',
    orderId: 'pi_1',
    billingReason: '',
    invoiceSubscriptionId: '',
    hasInvoice: false,
    firstSeenAt: at(-15 * MINUTE),
    ...overrides,
  }
  return {
    ...fact,
    cursor: { at: fact.firstSeenAt.toISOString(), provider: fact.provider, id: fact.objectId },
  }
}

const afterCursor = (cursor: AlertFactCursor, after: AlertFactCursor): boolean =>
  cursor.at !== after.at
    ? cursor.at > after.at
    : cursor.provider !== after.provider
      ? cursor.provider > after.provider
      : cursor.id > after.id
const byCursor = (a: { cursor: AlertFactCursor }, b: { cursor: AlertFactCursor }): number =>
  afterCursor(a.cursor, b.cursor) ? 1 : -1

interface Recorded {
  readonly event: string
  readonly dedupeKey: string
  readonly title: string
  readonly payload: Record<string, unknown>
  readonly isRevenue: boolean
  readonly occurredAt?: Date
  readonly channels: readonly string[]
}

/**
 * An in-memory store that keeps the real one's contract: a claim moves the
 * schedule and mints a token, a commit is refused for a stale token or a
 * changed rule, and what a commit writes it writes together.
 */
function world(options: {
  rules: AlertRuleRecord[]
  channels?: AlertChannelRecord[]
  charges?: AlertChargeFact[]
  subscriptions?: AlertSubscriptionFact[]
  /** Whether the site has a payment provider connected. Default true. */
  hasRevenue?: boolean
}) {
  const recorded: Recorded[] = []
  const keys = new Set<string>()
  const tokens = new Map<AlertRuleKind, string>()
  const calls = {
    claim: 0,
    commit: 0,
    charges: 0,
    chargesByKey: 0,
    subscriptions: 0,
    hasRevenue: 0,
  }
  const pages: number[] = []
  const charges = options.charges ?? []
  const subscriptions = options.subscriptions ?? []
  let failCommit: Error | null = null
  const store: AlertsEvaluatorStore = {
    claim: async ({ now, limit, intervalMs }) => {
      calls.claim += 1
      const due = options.rules
        .filter((r) => r.enabled && r.nextEvaluationAt <= now)
        .slice(0, limit)
      return due.map((r) => {
        const claimToken = randomUUID()
        tokens.set(r.kind, claimToken)
        Object.assign(r, { nextEvaluationAt: new Date(now.getTime() + intervalMs) })
        // What a worker holds is a snapshot, as a row read from Postgres is.
        return { site, rule: JSON.parse(JSON.stringify(r), revive) as AlertRuleRecord, claimToken }
      })
    },
    commit: async (input: CommitAlertRuleEvaluationInput) => {
      calls.commit += 1
      if (failCommit !== null) throw failCommit
      const target = options.rules.find((r) => r.kind === input.kind)
      if (target === undefined || tokens.get(input.kind) !== input.claimToken) {
        return { committed: false, reason: 'stale_claim' }
      }
      if (target.version !== input.version) return { committed: false, reason: 'rule_changed' }
      let count = 0
      let deliveries = 0
      const enabled = (
        options.channels ?? [channel({ kind: 'telegram', includeRevenue: true })]
      ).filter((c) => c.enabled)
      for (const alert of input.alerts) {
        if (keys.has(alert.dedupeKey)) continue
        keys.add(alert.dedupeKey)
        const routed = routeChannels(target.channelIds, enabled, alert.isRevenue)
        deliveries += routed.length
        count += 1
        recorded.push({ ...alert, channels: routed.map((c) => c.id) })
      }
      tokens.delete(input.kind)
      if (input.state !== undefined) {
        // Stored as jsonb: what comes back is what JSON keeps.
        Object.assign(target, { state: JSON.parse(JSON.stringify(input.state)) })
      }
      if (input.nextEvaluationAt)
        Object.assign(target, { nextEvaluationAt: input.nextEvaluationAt })
      return { committed: true, recorded: count, deliveries }
    },
    charges: async ({ after, seenBefore, occurredFrom, limit }) => {
      calls.charges += 1
      const page = charges
        .filter(
          (c) =>
            afterCursor(c.cursor, after) &&
            c.firstSeenAt < seenBefore &&
            c.occurredAt >= occurredFrom &&
            (c.status === 'succeeded' || c.status === 'paid'),
        )
        .sort(byCursor)
        .slice(0, limit)
      pages.push(page.length)
      return page
    },
    chargesByKey: async ({ keys: wanted }) => {
      calls.chargesByKey += 1
      return charges.filter(
        (c) =>
          (c.status === 'succeeded' || c.status === 'paid') &&
          wanted.some((k) => k.provider === c.provider && k.objectId === c.objectId),
      )
    },
    subscriptions: async ({ after, updatedBefore, limit }) => {
      calls.subscriptions += 1
      return subscriptions
        .filter((s) => afterCursor(s.cursor, after) && s.updatedAt < updatedBefore)
        .sort(byCursor)
        .slice(0, limit)
    },
    subscriptionsMoved: async () => [],
    hasRevenue: async () => {
      calls.hasRevenue += 1
      return options.hasRevenue ?? true
    },
    prune: async () => 0,
    backfillDefaults: async () => 0,
    backlog: async () => ({
      pendingDeliveries: 0,
      oldestPendingSeconds: 0,
      retryingDeliveries: 0,
      sendingDeliveries: 0,
      queuedDeliveries: 0,
      dueRules: 0,
      evaluationLagSeconds: 0,
    }),
  }
  return {
    store,
    recorded,
    calls,
    pages,
    tokens,
    failCommits: (error: Error | null) => {
      failCommit = error
    },
  }
}

function revive(_key: string, value: unknown): unknown {
  return typeof value === 'string' &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value) &&
    (_key === 'armedAt' ||
      _key === 'nextEvaluationAt' ||
      _key === 'updatedAt' ||
      _key === 'evaluatedAt')
    ? new Date(value)
    : value
}

function reader(overrides: Partial<AlertsReader> = {}): AlertsReader {
  return {
    siteActivity: async (ids) => ids.map((siteId) => ({ siteId, lastEventAt: NOW })),
    eventsInWindows: async (_site, windows) => windows.map(() => 5000),
    hourlyVisitors: async (_site, starts) => starts.map(() => 30),
    topReferrer: async () => null,
    summary: async () => ({
      visitors: 0,
      previousVisitors: 0,
      topSources: [],
      topPages: [],
      netRevenueMinor: null,
      previousNetRevenueMinor: null,
    }),
    eventCounts: async () => new Map(),
    eventsReceived: async () => ({ fresh: new Map(), earlier: new Map() }),
    chargeSources: async () => new Map(),
    close: async () => {},
    ...overrides,
  }
}

const evaluate = (
  store: AlertsEvaluatorStore,
  r: AlertsReader | undefined,
  now = NOW,
  logger = createCapturedLogger().logger,
) =>
  evaluateAlertsOnce({
    store,
    reader: r,
    logger,
    appBaseUrl: 'https://app.example.com',
    now: () => now,
  })

const hnSource = async () =>
  new Map([['ch_1', { referrerDomain: 'news.ycombinator.com', utmSource: '', utmMedium: '' }]])

describe('alerts evaluator — revenue', () => {
  it('announces a one-off sale once, with its source when attribution knows it', async () => {
    const w = world({ rules: [rule('revenue')], charges: [charge()] })
    const r = reader({ chargeSources: hnSource })
    await evaluate(w.store, r)
    await evaluate(w.store, r, at(MINUTE))
    expect(w.recorded).toHaveLength(1)
    expect(w.recorded[0]).toMatchObject({
      event: 'sale',
      dedupeKey: 'charge:stripe:ch_1',
      isRevenue: true,
      payload: { amount_minor: 4900, source: 'news.ycombinator.com', channel: 'social' },
    })
    expect(w.recorded[0]?.title).toBe('New sale: $49.00')
  })

  it('dates a sale, a trial and a cancellation by when they happened, not when they were read', async () => {
    const paidAt = at(-20 * MINUTE)
    const sub = (normalized: Record<string, unknown>): AlertSubscriptionFact => ({
      provider: 'stripe',
      subscriptionId: `sub_${String(normalized['status'])}`,
      normalized,
      firstSeenAt: at(-30 * MINUTE),
      updatedAt: at(-10 * MINUTE),
      productName: 'Pro',
      cursor: {
        at: at(-10 * MINUTE).toISOString(),
        provider: 'stripe',
        id: `sub_${String(normalized['status'])}`,
      },
    })
    const w = world({
      rules: [
        rule('revenue', {
          settings: { ...alertRuleDefaults('revenue').settings, trials: true, cancellations: true },
        }),
      ],
      charges: [charge({ occurredAt: paidAt })],
      subscriptions: [
        sub({
          status: 'trialing',
          currency: 'eur',
          items: [],
          created_at: at(-25 * MINUTE).toISOString(),
          trial_end: '2027-01-01T00:00:00Z',
        }),
        sub({
          status: 'canceled',
          currency: 'eur',
          items: [],
          created_at: '2026-10-01T00:00:00Z',
          canceled_at: at(-40 * MINUTE).toISOString(),
          ended_at: at(-40 * MINUTE).toISOString(),
        }),
      ],
    })
    await evaluate(w.store, undefined)
    const occurred = Object.fromEntries(
      w.recorded.map((alert) => [alert.event, alert.occurredAt?.toISOString()]),
    )
    expect(occurred).toEqual({
      sale: paidAt.toISOString(),
      trial_started: at(-25 * MINUTE).toISOString(),
      subscription_canceled: at(-40 * MINUTE).toISOString(),
    })
  })

  it('holds a sale for its source, sends the moment one exists, and at the deadline without', async () => {
    // First seen 70 seconds ago: past the settle edge, inside the three-minute
    // enrichment window. Attribution has not reached it.
    const seen = at(-70_000)
    const waitingRule = rule('revenue')
    const early = world({
      rules: [waitingRule],
      charges: [charge({ firstSeenAt: seen, occurredAt: at(-80_000) })],
    })
    await evaluate(early.store, reader())
    expect(early.recorded).toHaveLength(0)
    // Held by key, apart from the cursor, which has moved on past it.
    expect(waitingRule.state['held']).toEqual([{ p: 'stripe', id: 'ch_1' }])
    expect(waitingRule.state['charges']).toEqual({
      at: at(-MINUTE).toISOString(),
      provider: '',
      id: '',
    })
    // A minute later attribution has explained it: sent at once, with the source.
    await evaluate(early.store, reader({ chargeSources: hnSource }), at(MINUTE))
    expect(early.recorded.map((r) => r.payload['source'])).toEqual(['news.ycombinator.com'])

    // No source ever arrives: sent at the deadline, without one.
    const never = world({
      rules: [rule('revenue')],
      charges: [charge({ firstSeenAt: seen, occurredAt: at(-80_000) })],
    })
    await evaluate(never.store, reader())
    await evaluate(never.store, reader(), at(MINUTE))
    expect(never.recorded).toHaveLength(0)
    await evaluate(never.store, reader(), at(2 * MINUTE))
    expect(never.recorded).toHaveLength(1)
    expect(never.recorded[0]?.payload['source']).toBeNull()

    // Without ClickHouse there is nothing to wait for.
    const noReader = world({
      rules: [rule('revenue')],
      charges: [charge({ firstSeenAt: seen, occurredAt: at(-80_000) })],
    })
    await evaluate(noReader.store, undefined)
    expect(noReader.recorded).toHaveLength(1)
  })

  it('waits for the invoice that says new or renewal, then keeps renewals quiet by default', async () => {
    const waiting = world({
      rules: [rule('revenue')],
      charges: [charge({ subscriptionId: 'sub_1', firstSeenAt: at(-2 * MINUTE) })],
    })
    await evaluate(waiting.store, undefined)
    expect(waiting.recorded).toHaveLength(0)

    const renewal = world({
      rules: [rule('revenue')],
      charges: [
        charge({
          subscriptionId: 'sub_1',
          hasInvoice: true,
          billingReason: 'subscription_cycle',
          invoiceSubscriptionId: 'sub_1',
        }),
      ],
    })
    await evaluate(renewal.store, undefined)
    expect(renewal.recorded).toHaveLength(0)

    const created = world({
      rules: [rule('revenue')],
      charges: [
        charge({
          subscriptionId: 'sub_1',
          hasInvoice: true,
          billingReason: 'subscription_create',
          invoiceSubscriptionId: 'sub_1',
        }),
      ],
    })
    await evaluate(created.store, undefined)
    expect(created.recorded[0]?.event).toBe('subscription_new')
  })

  it('leaves a trial’s zero-value start order to the trial alert, and announces its first paid cycle as new', async () => {
    // Polar bills a trial's start as a paid order of zero; the adapter marks it
    // `subscription_trial_start` (purchase kind `trial`). The trial itself is
    // announced from the subscription (`trial_started`), so the order is not a
    // second alert, and certainly not a zero-value "new subscription".
    const polar = { provider: 'polar', subscriptionId: 'sub_t', hasInvoice: true }
    const started = world({
      rules: [rule('revenue')],
      charges: [
        charge({
          ...polar,
          objectId: 'ord_start',
          grossMinor: 0,
          billingReason: TRIAL_START_BILLING_REASON,
          invoiceSubscriptionId: 'sub_t',
        }),
      ],
    })
    await evaluate(started.store, undefined)
    expect(started.recorded).toHaveLength(0)

    const converted = world({
      rules: [rule('revenue')],
      charges: [
        charge({
          ...polar,
          objectId: 'ord_paid',
          billingReason: TRIAL_CONVERSION_BILLING_REASON,
          invoiceSubscriptionId: 'sub_t',
        }),
      ],
    })
    await evaluate(converted.store, undefined)
    expect(converted.recorded.map((r) => r.event)).toEqual(['subscription_new'])
  })

  it('announces all 101 charges written under one timestamp, each once, across a restart', async () => {
    const seen = at(-10 * MINUTE)
    const charges = Array.from({ length: 101 }, (_, i) =>
      charge({ objectId: `ch_${String(i).padStart(3, '0')}`, firstSeenAt: seen }),
    )
    const revenue = rule('revenue')
    const w = world({ rules: [revenue], charges })
    await evaluate(w.store, undefined)
    expect(w.recorded).toHaveLength(100)
    // The worker restarts: all it has is the state in the row.
    const restarted = world({ rules: [revenue], charges })
    await evaluate(restarted.store, undefined, at(MINUTE))
    expect(restarted.recorded.map((r) => r.dedupeKey)).toEqual(['charge:stripe:ch_100'])
    // The oldest-hundred scan read the same hundred again, and never the last.
    expect(restarted.pages).toEqual([1])
    await evaluate(restarted.store, undefined, at(2 * MINUTE))
    expect(restarted.recorded).toHaveLength(1)
  })

  it('moves the cursor past facts it will not announce', async () => {
    // 150 renewals (off by default) ahead of one sale.
    const renewals = Array.from({ length: 150 }, (_, i) =>
      charge({
        objectId: `ch_r${String(i).padStart(3, '0')}`,
        firstSeenAt: at(-10 * MINUTE),
        subscriptionId: 'sub_1',
        hasInvoice: true,
        billingReason: 'subscription_cycle',
        invoiceSubscriptionId: 'sub_1',
      }),
    )
    const sale = charge({ objectId: 'ch_sale', firstSeenAt: at(-9 * MINUTE) })
    const w = world({ rules: [rule('revenue')], charges: [...renewals, sale] })
    await evaluate(w.store, undefined)
    expect(w.recorded).toHaveLength(0)
    await evaluate(w.store, undefined, at(MINUTE))
    expect(w.recorded.map((r) => r.dedupeKey)).toEqual(['charge:stripe:ch_sale'])
  })

  it('never announces what occurred before the rule was armed, however late it was seen', async () => {
    const armedAt = at(-30 * MINUTE)
    const w = world({
      rules: [rule('revenue', { armedAt })],
      charges: [
        // Paid five minutes before the switch, ingested after it. The old
        // ten-minute allowance on the occurrence bound let this through.
        charge({
          objectId: 'ch_before',
          occurredAt: at(-35 * MINUTE),
          firstSeenAt: at(-20 * MINUTE),
        }),
        charge({
          objectId: 'ch_after',
          occurredAt: at(-25 * MINUTE),
          firstSeenAt: at(-20 * MINUTE),
        }),
      ],
    })
    await evaluate(w.store, undefined)
    expect(w.recorded.map((r) => r.dedupeKey)).toEqual(['charge:stripe:ch_after'])
  })

  it('never sends a revenue alert to a channel no owner allowed revenue on', () => {
    const allowed = channel({ kind: 'telegram', id: 'c1', includeRevenue: true })
    const admins = channel({ kind: 'webhook', id: 'c2', includeRevenue: false })
    const email = channel({ kind: 'email', id: 'c3', includeRevenue: false })
    const routed = routeChannels(null, [allowed, admins, email], true)
    expect(routed.map((c) => c.id)).toEqual(['c1', 'c3'])
    expect(routeChannels(['c2'], [allowed, admins, email], false).map((c) => c.id)).toEqual(['c2'])
  })

  it('announces a scheduled cancellation once, not again when it takes effect', async () => {
    const sub = (normalized: Record<string, unknown>, updatedAt: Date): AlertSubscriptionFact => ({
      provider: 'stripe',
      subscriptionId: 'sub_9',
      normalized,
      firstSeenAt: new Date('2026-10-01T00:00:00Z'),
      updatedAt,
      productName: 'Pro',
      cursor: { at: updatedAt.toISOString(), provider: 'stripe', id: 'sub_9' },
    })
    const base = {
      status: 'active',
      currency: 'eur',
      items: [
        {
          price_id: 'p',
          product_id: 'x',
          unit_amount_minor: 2000,
          quantity: 1,
          interval: 'month',
          interval_count: 1,
        },
      ],
      created_at: '2026-10-01T00:00:00Z',
      canceled_at: at(-HOUR).toISOString(),
      cancel_at: '2027-01-01T00:00:00Z',
      cancel_at_period_end: true,
      ended_at: null,
    }
    const subscriptions = [sub(base, at(-10 * MINUTE))]
    const w = world({ rules: [rule('revenue')], subscriptions })
    await evaluate(w.store, undefined)
    expect(w.recorded).toHaveLength(1)
    expect(w.recorded[0]).toMatchObject({
      event: 'subscription_canceled',
      payload: { mrr_minor: 2000, ends_at: '2027-01-01T00:00:00Z' },
    })
    // The period ends: the head moves forward in the scan and is read again,
    // with the same canceled_at — the same incident.
    subscriptions[0] = sub(
      { ...base, status: 'canceled', ended_at: at(2 * MINUTE).toISOString() },
      at(2 * MINUTE),
    )
    await evaluate(w.store, undefined, at(5 * MINUTE))
    expect(w.recorded).toHaveLength(1)
  })

  it('writes nothing more than the claim for a rule with nothing new', async () => {
    const w = world({ rules: [rule('revenue')] })
    await evaluate(w.store, undefined)
    // The first run stores the cursors it starts from.
    expect(w.calls.commit).toBe(1)
    for (let i = 1; i <= 4; i += 1) await evaluate(w.store, undefined, at(i * MINUTE))
    expect(w.calls.claim).toBeGreaterThanOrEqual(5)
    expect(w.calls.commit).toBe(1)
    // An idle cursor is moved up once it trails by five minutes: one write.
    for (let i = 5; i <= 7; i += 1) await evaluate(w.store, undefined, at(i * MINUTE))
    expect(w.calls.commit).toBe(2)
  })
})

describe('alerts evaluator — revenue on a site with no payment provider', () => {
  // The revenue rule is on by default, so every site with a channel has one.
  // Without a provider there is no charge and no subscription to find, and
  // the rule used to look for them every minute and write its cursors every
  // five, for as long as the site existed.
  it('reads no facts and writes no state, and looks again in five minutes', async () => {
    const r = rule('revenue')
    const w = world({ rules: [r], hasRevenue: false })
    await evaluate(w.store, undefined)
    expect(w.calls).toMatchObject({ hasRevenue: 1, charges: 0, chargesByKey: 0, subscriptions: 0 })
    expect(r.state).toEqual({})
    expect(r.nextEvaluationAt).toEqual(at(5 * MINUTE))
    // Not due again until then: four more minutes ask nothing at all.
    for (let i = 1; i <= 4; i += 1) await evaluate(w.store, undefined, at(i * MINUTE))
    expect(w.calls).toMatchObject({ hasRevenue: 1, charges: 0, subscriptions: 0, commit: 1 })
    await evaluate(w.store, undefined, at(5 * MINUTE))
    expect(w.calls).toMatchObject({ hasRevenue: 2, charges: 0, subscriptions: 0, commit: 2 })
  })

  it('announces a sale made before the provider was connected long enough to be seen', async () => {
    // Connected between two looks: nothing was skipped past, because nothing
    // was written while there was no provider.
    const options = {
      rules: [rule('revenue')],
      charges: [charge({ occurredAt: at(2 * MINUTE), firstSeenAt: at(2 * MINUTE) })],
      hasRevenue: false,
    }
    const w = world(options)
    await evaluate(w.store, reader({ chargeSources: hnSource }))
    expect(w.recorded).toHaveLength(0)
    options.hasRevenue = true
    await evaluate(w.store, reader({ chargeSources: hnSource }), at(5 * MINUTE))
    expect(w.recorded.map((alert) => alert.event)).toEqual(['sale'])
  })

  it('keeps reading for charges it is already holding after the provider is disconnected', async () => {
    const options = {
      rules: [rule('revenue')],
      charges: [charge({ occurredAt: at(-2 * MINUTE), firstSeenAt: at(-2 * MINUTE) })],
      hasRevenue: true,
    }
    const w = world(options)
    // Held: attribution has not explained it yet.
    await evaluate(w.store, reader())
    expect(w.recorded).toHaveLength(0)
    expect(w.calls.hasRevenue).toBe(1)
    options.hasRevenue = false
    await evaluate(w.store, reader({ chargeSources: hnSource }), at(MINUTE))
    expect(w.recorded.map((alert) => alert.event)).toEqual(['sale'])
    // Nothing held any more, and no provider: back to asking every five minutes.
    await evaluate(w.store, reader({ chargeSources: hnSource }), at(2 * MINUTE))
    expect(w.calls.hasRevenue).toBe(2)
    expect(options.rules[0]?.nextEvaluationAt).toEqual(at(7 * MINUTE))
  })
})

describe('alerts evaluator — one commit', () => {
  it('records nothing when the commit fails, and each alert once when it is retried', async () => {
    const goal = rule('goal', {
      settings: { events: ['signup'], mode: 'each', daily_threshold: 10 },
      state: { cursor: at(-3 * MINUTE).toISOString() },
    })
    const w = world({ rules: [goal] })
    const windows: { from: string; upTo: string }[] = []
    const r = reader({
      eventsReceived: async (_s, _n, input) => {
        windows.push({ from: input.from.toISOString(), upTo: input.upTo.toISOString() })
        return { fresh: new Map([['signup', 3]]), earlier: new Map() }
      },
    })
    // The worker dies at the commit: the alert and the cursor go together, so
    // neither is written.
    w.failCommits(new Error('connection terminated'))
    await evaluate(w.store, r)
    expect(w.recorded).toHaveLength(0)
    expect(goal.state).toEqual({ cursor: at(-3 * MINUTE).toISOString() })

    w.failCommits(null)
    await evaluate(w.store, r, at(MINUTE))
    await evaluate(w.store, r, at(2 * MINUTE))
    // The retry starts where the failed run started (the window only grew),
    // under a key that names that start; the run after it starts where the
    // retry ended.
    expect(windows).toEqual([
      { from: at(-3 * MINUTE).toISOString(), upTo: at(-2 * MINUTE).toISOString() },
      { from: at(-3 * MINUTE).toISOString(), upTo: at(-MINUTE).toISOString() },
      { from: at(-MINUTE).toISOString(), upTo: NOW.toISOString() },
    ])
    expect(w.recorded.map((r) => r.dedupeKey)).toEqual([
      `goal:${at(-3 * MINUTE).toISOString()}`,
      `goal:${at(-MINUTE).toISOString()}`,
    ])
  })

  it('discards an evaluation whose rule another worker has claimed since', async () => {
    const goal = rule('goal', {
      settings: { events: ['signup'], mode: 'each', daily_threshold: 10 },
      state: { cursor: at(-3 * MINUTE).toISOString() },
    })
    const w = world({ rules: [goal] })
    const captured = createCapturedLogger()
    const r = reader({
      eventsReceived: async () => {
        // While this worker reads ClickHouse, another one claims the rule.
        w.tokens.set('goal', 'another-workers-claim')
        return { fresh: new Map([['signup', 3]]), earlier: new Map() }
      },
    })
    const result = await evaluate(w.store, r, NOW, captured.logger)
    expect(result).toMatchObject({ rules: 1, recorded: 0, commits: 0 })
    expect(w.recorded).toHaveLength(0)
    expect(goal.state).toEqual({ cursor: at(-3 * MINUTE).toISOString() })
    expect(captured.find('alert_evaluation_commit_refused')[0]).toMatchObject({
      reason: 'stale_claim',
    })
  })

  it('logs a database failure as a category, never the statement or its parameters', async () => {
    const w = world({ rules: [rule('revenue')], charges: [charge()] })
    // What Drizzle throws: the statement, and every parameter after it.
    const failure = Object.assign(
      new Error(
        'Failed query: insert into "alert_events" ("payload") values ($1)\nparams: {"amount_minor":4900,"product":"Pro"},owner@example.com',
      ),
      { name: 'DrizzleQueryError', cause: Object.assign(new Error('boom'), { code: '57014' }) },
    )
    w.failCommits(failure)
    const captured = createCapturedLogger()
    await evaluate(w.store, undefined, NOW, captured.logger)
    const text = JSON.stringify(captured.lines)
    expect(text).not.toContain('amount_minor')
    expect(text).not.toContain('owner@example.com')
    expect(text).not.toContain('insert into')
    expect(captured.find('alert_rule_evaluation_failed')[0]).toMatchObject({
      kind: 'revenue',
      error_category: 'database',
      error_code: '57014',
    })
  })
})

describe('alerts evaluator — tracking stopped', () => {
  const silentSince = (last: Date) => ({
    siteActivity: async (ids: readonly string[]) =>
      ids.map((siteId) => ({ siteId, lastEventAt: last })),
  })

  it('opens one incident and closes it with one recovery', async () => {
    const tracking = rule('tracking_stopped')
    const w = world({ rules: [tracking] })
    const silent = reader(silentSince(at(-8 * HOUR)))
    await evaluate(w.store, silent)
    await evaluate(w.store, silent, at(HOUR))
    expect(w.recorded.map((r) => r.event)).toEqual(['tracking_stopped'])
    expect(tracking.state).toMatchObject({ open: { last_event_at: expect.any(String) } })

    const back = reader(silentSince(at(2 * HOUR)))
    await evaluate(w.store, back, at(2 * HOUR))
    expect(w.recorded.map((r) => r.event)).toEqual(['tracking_stopped', 'tracking_resumed'])
    expect(w.recorded[1]?.payload).toMatchObject({ gap_hours: 10 })
  })

  it('fires at a 168-hour threshold, reading weeks that ended before the silence', async () => {
    const last = at(-169 * HOUR)
    const w = world({ rules: [rule('tracking_stopped', { settings: { hours: 168 } })] })
    const asked: { from: Date; to: Date }[] = []
    const r = reader({
      ...silentSince(last),
      eventsInWindows: async (_s, windows) => {
        asked.push(...windows)
        return windows.map(() => 40_000)
      },
    })
    await evaluate(w.store, r)
    // Estimated from the seven days ending now, the silence itself said
    // "this site has no traffic" and the rule could never fire.
    expect(w.recorded.map((r) => r.event)).toEqual(['tracking_stopped'])
    expect(w.recorded[0]?.payload).toMatchObject({ hours: 169 })
    expect(asked.length).toBeGreaterThanOrEqual(1)
    for (const window of asked) expect(window.to.getTime()).toBeLessThanOrEqual(last.getTime())
  })

  it('leaves an office-hours site alone at night, and does not ask again every minute', async () => {
    const w = world({ rules: [rule('tracking_stopped')] })
    let reads = 0
    const r = reader({
      ...silentSince(at(-8 * HOUR)),
      // The same hours of the weeks before were just as silent.
      eventsInWindows: async (_s, windows) => {
        reads += 1
        return windows.map(() => 0)
      },
    })
    for (let i = 0; i < 10; i += 1) await evaluate(w.store, r, at(i * MINUTE))
    expect(w.recorded).toHaveLength(0)
    expect(reads).toBe(1)
    await evaluate(w.store, r, at(31 * MINUTE))
    expect(reads).toBe(2)
  })

  it('times the silence from the arming, not from before it', async () => {
    // Already silent for twenty hours when the rule is switched on.
    const tracking = rule('tracking_stopped', { armedAt: at(-2 * HOUR) })
    const w = world({ rules: [tracking] })
    const r = reader(silentSince(at(-20 * HOUR)))
    await evaluate(w.store, r)
    expect(w.recorded).toHaveLength(0)
    // Six hours under the rule's own watch: now it is an incident.
    await evaluate(w.store, r, at(4 * HOUR + MINUTE))
    expect(w.recorded.map((r) => r.event)).toEqual(['tracking_stopped'])
  })
})

describe('alerts evaluator — traffic', () => {
  it('sends one alert for a spike that lasts two hours, naming the top referrer', async () => {
    const traffic = rule('traffic_anomaly')
    const w = world({ rules: [traffic] })
    const spiking = reader({
      hourlyVisitors: async (_s, starts) => starts.map((_, i) => (i === 0 ? 200 : 30)),
      topReferrer: async () => 'news.ycombinator.com',
    })
    await evaluate(w.store, spiking)
    await evaluate(w.store, spiking, at(HOUR + 6 * MINUTE))
    expect(w.recorded.map((r) => r.event)).toEqual(['traffic_spike'])
    expect(w.recorded[0]?.payload).toMatchObject({
      visitors: 200,
      baseline: 30,
      top_referrer: 'news.ycombinator.com',
      // At 12:00 the 11:00 hour is still settling (five minutes), so 10:00 is judged.
      hour_start: '2026-12-16T10:00:00.000Z',
    })
  })

  it('reads each local hour once, and sleeps until the next one has settled', async () => {
    let reads = 0
    const traffic = rule('traffic_anomaly')
    const w = world({ rules: [traffic] })
    const counting = reader({
      hourlyVisitors: async (_s, starts) => {
        reads += 1
        return starts.map(() => 30)
      },
    })
    await evaluate(w.store, counting)
    expect(traffic.nextEvaluationAt.toISOString()).toBe('2026-12-16T12:05:00.000Z')
    for (let i = 1; i <= 4; i += 1) await evaluate(w.store, counting, at(i * MINUTE))
    expect(reads).toBe(1)
    expect(w.calls.claim).toBe(5)
    expect(w.calls.commit).toBe(1)
    await evaluate(w.store, counting, at(5 * MINUTE))
    expect(reads).toBe(2)
  })
})

describe('alerts evaluator — goals and summaries', () => {
  const goalRule = (overrides: Partial<AlertRuleRecord> = {}) =>
    rule('goal', {
      settings: { events: ['signup'], mode: 'each', daily_threshold: 10 },
      state: { cursor: at(-3 * MINUTE).toISOString() },
      ...overrides,
    })

  it('batches each new occurrence since the cursor into one alert, on minute edges', async () => {
    const goal = goalRule()
    const w = world({ rules: [goal] })
    const seen: { from: Date; upTo: Date }[] = []
    const r = reader({
      eventsReceived: async (_s, _n, input) => {
        seen.push({ from: input.from, upTo: input.upTo })
        return { fresh: new Map([['signup', 3]]), earlier: new Map() }
      },
    })
    // Seventeen seconds past the minute: the window still ends on the minute.
    await evaluate(w.store, r, at(17_000))
    expect(w.recorded[0]).toMatchObject({
      event: 'goal_hit',
      payload: { counts: [{ name: 'signup', count: 3 }] },
    })
    expect(seen[0]?.upTo.toISOString()).toBe(at(-2 * MINUTE).toISOString())
    expect(goal.state['cursor']).toBe(at(-2 * MINUTE).toISOString())
  })

  it('announces an event that reached ClickHouse after its window was counted', async () => {
    const goal = goalRule()
    const w = world({ rules: [goal] })
    // Tick 1 counts 3. By tick 2 a fourth has landed in that same window.
    const answers = [
      { fresh: new Map([['signup', 3]]), earlier: new Map<string, number>() },
      { fresh: new Map<string, number>(), earlier: new Map([['signup', 4]]) },
      { fresh: new Map<string, number>(), earlier: new Map([['signup', 4]]) },
    ]
    let call = 0
    const asked: { earlierFrom: string; from: string }[] = []
    const r = reader({
      eventsReceived: async (_s, _n, input) => {
        asked.push({ earlierFrom: input.earlierFrom.toISOString(), from: input.from.toISOString() })
        const answer = answers[Math.min(call, answers.length - 1)]
        call += 1
        return answer as (typeof answers)[number]
      },
    })
    await evaluate(w.store, r)
    await evaluate(w.store, r, at(MINUTE))
    await evaluate(w.store, r, at(2 * MINUTE))
    expect(w.recorded.map((r) => [r.dedupeKey.split(':')[0], r.payload['counts']])).toEqual([
      ['goal', [{ name: 'signup', count: 3 }]],
      // The one that arrived late, once: not again on the third tick.
      ['goal_late', [{ name: 'signup', count: 1 }]],
    ])
    // The second look re-reads the first window.
    expect(asked[1]).toEqual({
      earlierFrom: at(-3 * MINUTE).toISOString(),
      from: at(-2 * MINUTE).toISOString(),
    })
  })

  it('counts a daily goal from the arming, not from midnight, on the day it is armed', async () => {
    const goal = rule('goal', {
      settings: { events: ['signup'], mode: 'daily_count', daily_threshold: 10 },
      armedAt: new Date('2026-12-16T09:07:00Z'),
    })
    const w = world({ rules: [goal] })
    const froms: string[] = []
    const r = reader({
      eventCounts: async (_s, _n, from) => {
        froms.push(from.toISOString())
        return new Map([['signup', 12]])
      },
    })
    await evaluate(w.store, r)
    // The rollup's next quarter-hour edge after the arming.
    expect(froms).toEqual(['2026-12-16T09:15:00.000Z'])
    expect(w.recorded[0]?.dedupeKey).toBe('goal_daily:signup:2026-12-16')
    // The next day counts from local midnight.
    await evaluate(w.store, r, new Date('2026-12-17T12:00:00Z'))
    expect(froms[1]).toBe('2026-12-17T00:00:00.000Z')
  })

  it('sends the weekly summary once on Monday morning', async () => {
    const monday = new Date('2026-12-14T09:00:00Z')
    const summary = rule('summary')
    const w = world({ rules: [summary] })
    await evaluate(w.store, reader(), monday)
    await evaluate(w.store, reader(), new Date(monday.getTime() + HOUR))
    expect(w.recorded.map((r) => r.dedupeKey)).toEqual(['summary_weekly:2026-W50'])
    // It is only ever due from the top of a local hour.
    expect(summary.nextEvaluationAt.toISOString()).toBe('2026-12-14T11:00:00.000Z')
  })

  it('does not send a summary whose hour had passed when the rule was armed', async () => {
    const monday = new Date('2026-12-14T10:00:00Z')
    // Switched on at 09:30, an hour and a half after the 08:00 send time.
    const late = rule('summary', { armedAt: new Date('2026-12-14T09:30:00Z') })
    const w = world({ rules: [late] })
    await evaluate(w.store, reader(), monday)
    expect(w.recorded).toHaveLength(0)
    expect(late.state).toEqual({ last_weekly: '2026-W50' })
    // Switched on at 07:00, before it: sent at its hour.
    const early = rule('summary', { armedAt: new Date('2026-12-14T07:00:00Z') })
    const w2 = world({ rules: [early] })
    await evaluate(w2.store, reader(), monday)
    expect(w2.recorded.map((r) => r.dedupeKey)).toEqual(['summary_weekly:2026-W50'])
  })

  it('evaluates nothing that needs ClickHouse when there is no reader', async () => {
    const w = world({ rules: [rule('tracking_stopped'), rule('traffic_anomaly'), rule('summary')] })
    await evaluate(w.store, undefined, new Date('2026-12-14T09:00:00Z'))
    expect(w.recorded).toHaveLength(0)
    expect(w.calls.commit).toBe(0)
  })
})

describe('error categories', () => {
  it('names the store and the code, and nothing a driver wrote', () => {
    const drizzle = Object.assign(new Error('Failed query: select … params: secret'), {
      name: 'DrizzleQueryError',
      cause: Object.assign(new Error('duplicate key'), { code: '23505' }),
    })
    expect(alertErrorFields(drizzle)).toEqual({ error_category: 'database', error_code: '23505' })
    expect(alertErrorFields(Object.assign(new Error('x'), { code: 'ECONNRESET' }))).toEqual({
      error_category: 'network',
      error_code: 'ECONNRESET',
    })
    expect(alertErrorFields(new Error('anything at all'))).toEqual({ error_category: 'internal' })
    expect(alertErrorFields('a string')).toEqual({ error_category: 'internal' })
    // A code that is not one (free text) is not passed through.
    expect(alertErrorFields(Object.assign(new Error('x'), { code: 'user a@b.c failed' }))).toEqual({
      error_category: 'internal',
    })
  })
})

// --- Delivery ------------------------------------------------------------------

function encrypted(channelId: string, value: Record<string, unknown>) {
  const out = vault.encrypt(JSON.stringify(value), alertChannelAad({ siteId: SITE_ID, channelId }))
  return { encryptedSecret: out.stored, keyVersion: out.keyVersion }
}

function claimed(
  c: AlertChannelRecord | null,
  overrides: Partial<ClaimedAlertDelivery> = {},
): ClaimedAlertDelivery {
  return {
    id: 'd1',
    claimToken: `token-${overrides.id ?? 'd1'}`,
    alertId: 'a1',
    siteId: SITE_ID,
    siteName: 'Shop <b>',
    siteSlug: 'shop',
    event: 'traffic_spike',
    payload: { visitors: 200, baseline: 30, hour_start: NOW.toISOString(), timezone: 'UTC' },
    occurredAt: NOW,
    attempts: 1,
    channel: c,
    ...overrides,
  }
}

interface Settled {
  readonly deliveryId: string
  readonly claimToken: string
  readonly now: Date
  readonly result: AlertDeliveryResult
  readonly channelCooldownUntil?: Date
}

function deliveryWorld(
  queue: (ClaimedAlertDelivery | ClaimAlertDeliveryResult)[],
  options: { settleApplies?: boolean; enqueueFails?: Error } = {},
) {
  const settled: Settled[] = []
  const emails: { email: AlertEmailToQueue; key: string }[] = []
  const secrets: { channelId: string }[] = []
  const botCooldowns: { botId: string; until: Date }[] = []
  const order: string[] = []
  const pending = [...queue]
  const store: AlertsDeliveryStore = {
    reclaim: async () => 0,
    claim: async () => {
      const next = pending.shift()
      if (next === undefined) return null
      const result: ClaimAlertDeliveryResult =
        'kind' in next ? next : { kind: 'claimed', delivery: next }
      order.push(`claim:${result.kind === 'claimed' ? result.delivery.id : result.kind}`)
      return result
    },
    settle: async (input) => {
      order.push(`settle:${input.deliveryId}`)
      settled.push(input)
      return options.settleApplies ?? true
    },
    recipients: async () => [
      { memberId: 'm1', userId: 'u1', email: 'owner@example.com', role: 'owner' },
      { memberId: 'm2', userId: 'u2', email: 'admin@example.com', role: 'admin' },
    ],
    enqueueEmail: async (email, key) => {
      if (options.enqueueFails) throw options.enqueueFails
      emails.push({ email, key })
      return true
    },
    replaceSecret: async (channelId) => {
      secrets.push({ channelId })
    },
    coolBotDown: async (botId, until) => {
      botCooldowns.push({ botId, until })
    },
  }
  return { store, settled, emails, secrets, botCooldowns, order }
}

function fakeTelegram(
  outcome: Awaited<ReturnType<TelegramBotClient['sendMessage']>>,
  onSend?: () => void,
) {
  const sent: { chatId: string; text: string }[] = []
  const client: TelegramBotClient = {
    getMe: async () => ({ ok: true, bot: { id: '1', username: 'oa_bot' } }),
    getUpdates: async () => ({ ok: true, updates: [] }),
    sendMessage: async (input) => {
      sent.push(input)
      onSend?.()
      return outcome
    },
  }
  return {
    sent,
    resolver: async () => ({
      client,
      username: 'oa_bot',
      botId: '700000001',
      source: 'stored' as const,
    }),
  }
}

const noWebhook = async (_input: AlertWebhookSendInput) => ({ ok: true as const, status: 200 })

function deliver(
  w: ReturnType<typeof deliveryWorld>,
  options: {
    telegram?: ReturnType<typeof fakeTelegram>['resolver']
    webhook?: (input: AlertWebhookSendInput) => ReturnType<typeof noWebhook> | Promise<unknown>
    logger?: ReturnType<typeof createCapturedLogger>['logger']
    now?: () => Date
  } = {},
) {
  return deliverAlertsOnce({
    store: w.store,
    vault,
    telegram: options.telegram ?? (async () => null),
    webhook: (options.webhook ?? noWebhook) as never,
    logger: options.logger ?? createCapturedLogger().logger,
    appBaseUrl: 'https://app.example.com',
    now: options.now ?? (() => NOW),
  })
}

describe('alerts delivery', () => {
  it('sends Telegram HTML with the site name escaped, to the decrypted chat', async () => {
    const c = channel({ kind: 'telegram', id: 'ct', ...encrypted('ct', { chat_id: '-100123' }) })
    const w = deliveryWorld([claimed(c)])
    const tg = fakeTelegram({ ok: true })
    await deliver(w, { telegram: tg.resolver })
    expect(tg.sent[0]?.chatId).toBe('-100123')
    expect(tg.sent[0]?.text).toContain('Shop &lt;b&gt;')
    expect(w.settled[0]?.result).toEqual({ status: 'delivered' })
    expect(w.settled[0]?.claimToken).toBe('token-d1')
  })

  it('claims each delivery just before its own send, never a batch under one lease', async () => {
    const c = channel({ kind: 'telegram', id: 'ct', ...encrypted('ct', { chat_id: '-1' }) })
    const w = deliveryWorld([claimed(c), claimed(c, { id: 'd2' }), claimed(c, { id: 'd3' })])
    const tg = fakeTelegram({ ok: true }, () => w.order.push('send'))
    const result = await deliver(w, { telegram: tg.resolver })
    expect(w.order).toEqual([
      'claim:d1',
      'send',
      'settle:d1',
      'claim:d2',
      'send',
      'settle:d2',
      'claim:d3',
      'send',
      'settle:d3',
    ])
    expect(result).toMatchObject({ claimed: 3, delivered: 3 })
  })

  it('drops its result when the claim is no longer its own', async () => {
    const c = channel({ kind: 'telegram', id: 'ct', ...encrypted('ct', { chat_id: '-1' }) })
    // The lease lapsed mid-send; another worker took the delivery and settled it.
    const w = deliveryWorld([claimed(c)], { settleApplies: false })
    const captured = createCapturedLogger()
    const result = await deliver(w, {
      telegram: fakeTelegram({ ok: false, reason: 'unavailable', detail: 'x' }).resolver,
      logger: captured.logger,
    })
    expect(result).toMatchObject({ claimed: 1, delivered: 0 })
    expect(captured.find('alert_delivery_claim_lost')[0]).toMatchObject({ delivery_id: 'd1' })
    expect(captured.find('alert_delivery_not_delivered')).toHaveLength(0)
  })

  it('follows a group that became a supergroup and retries at once', async () => {
    const c = channel({ kind: 'telegram', id: 'ct', ...encrypted('ct', { chat_id: '-1' }) })
    const w = deliveryWorld([claimed(c)])
    const tg = fakeTelegram({
      ok: false,
      reason: 'migrated',
      migrateToChatId: '-1002',
      detail: 'x',
    })
    await deliver(w, { telegram: tg.resolver })
    expect(w.secrets).toEqual([{ channelId: 'ct' }])
    expect(w.settled[0]?.result).toMatchObject({ status: 'retry', nextAttemptAt: NOW })
  })

  it('counts a flood wait from when Telegram said it, and carries it to the chat and the bot', async () => {
    const c = channel({ kind: 'telegram', id: 'ct', ...encrypted('ct', { chat_id: '-1' }) })
    const w = deliveryWorld([claimed(c)])
    // The send takes fourteen seconds before Telegram answers 429.
    let clock = NOW
    const tg = fakeTelegram(
      { ok: false, reason: 'rate_limited', retryAfterSeconds: 600, detail: 'x' },
      () => {
        clock = at(14_000)
      },
    )
    await deliver(w, { telegram: tg.resolver, now: () => clock })
    const done = at(14_000)
    expect(w.settled[0]).toMatchObject({
      now: done,
      result: {
        status: 'retry',
        error: 'rate_limited',
        // From completion, not from the start of the tick.
        nextAttemptAt: new Date(done.getTime() + 600_000),
      },
      channelCooldownUntil: new Date(done.getTime() + 600_000),
    })
    expect(w.botCooldowns).toEqual([
      { botId: '700000001', until: new Date(done.getTime() + 1_000) },
    ])
  })

  it('schedules an ordinary retry from when the attempt ended', async () => {
    const c = channel({
      kind: 'webhook',
      id: 'cw',
      ...encrypted('cw', { url: 'https://hooks.example.com/x', secret: 's'.repeat(32) }),
    })
    const w = deliveryWorld([claimed(c)])
    let clock = NOW
    await deliver(w, {
      now: () => clock,
      webhook: async () => {
        clock = at(10_000)
        return { ok: false, reason: 'timeout', retryable: true, detail: 'x' }
      },
    })
    expect(w.settled[0]?.result).toEqual({
      status: 'retry',
      error: 'webhook_timeout',
      nextAttemptAt: at(10_000 + 30_000),
    })
  })

  it('passes on a suppression the claim decided, and sends what it claimed', async () => {
    const c = channel({ kind: 'telegram', id: 'ct', ...encrypted('ct', { chat_id: '-1' }) })
    const w = deliveryWorld([
      { kind: 'suppressed', deliveryId: 'd0', channelKind: 'telegram', error: 'rate_limited' },
      { kind: 'skipped' },
      claimed(c, { id: 'd2', event: 'test', payload: {} }),
    ])
    const tg = fakeTelegram({ ok: true })
    const result = await deliver(w, { telegram: tg.resolver })
    expect(result).toEqual({ claimed: 1, delivered: 1, queued: 0, suppressed: 1 })
    expect(w.settled.map((s) => s.deliveryId)).toEqual(['d2'])
  })

  it('checks the channel as it is at the claim, not as it was when the alert was recorded', async () => {
    const paused = channel({ kind: 'telegram', id: 'ct', enabled: false })
    const noRevenue = channel({
      kind: 'webhook',
      id: 'cw',
      includeRevenue: false,
      ...encrypted('cw', { url: 'https://hooks.example.com/x', secret: 's'.repeat(32) }),
    })
    const w = deliveryWorld([
      claimed(paused),
      claimed(noRevenue, {
        id: 'd2',
        event: 'sale',
        payload: { amount_minor: 1, currency: 'eur' },
      }),
      claimed(null, { id: 'd3' }),
    ])
    const calls: AlertWebhookSendInput[] = []
    await deliver(w, {
      webhook: async (input) => {
        calls.push(input)
        return { ok: true, status: 200 }
      },
    })
    expect(calls).toHaveLength(0)
    expect(w.settled.map((s) => s.result)).toEqual([
      { status: 'suppressed', error: 'channel_disabled' },
      { status: 'suppressed', error: 'revenue_not_allowed' },
      { status: 'failed', error: 'channel_removed' },
    ])
  })

  it('queues email without an address, owners only for revenue, and reports it as queued', async () => {
    const c = channel({ kind: 'email', id: 'ce' })
    const w = deliveryWorld([
      claimed(c, { event: 'sale', payload: { amount_minor: 100, currency: 'eur' } }),
      claimed(c, { id: 'd2' }),
      claimed(c, { id: 'd3', event: 'summary_weekly', payload: { visitors: 3 } }),
    ])
    const result = await deliver(w)
    expect(w.emails.map((e) => [e.key, e.email.ref.memberId, e.email.ref.revenue])).toEqual([
      // The sale: the owner only, and it must still be an owner at the send.
      ['alert:d1:m1', 'm1', true],
      // A traffic spike: both, and no money in it.
      ['alert:d2:m1', 'm1', false],
      ['alert:d2:m2', 'm2', false],
      // A summary: the owner's copy has the revenue lines, the admin's does not.
      ['alert:d3:m1', 'm1', true],
      ['alert:d3:m2', 'm2', false],
    ])
    // The queued message names a member, never an address.
    expect(JSON.stringify(w.emails)).not.toContain('@example.com')
    expect(w.emails[0]?.email.ref).toEqual({
      deliveryId: 'd1',
      siteId: SITE_ID,
      memberId: 'm1',
      revenue: true,
    })
    expect(w.settled.map((s) => s.result)).toEqual([
      { status: 'queued', recipients: 1 },
      { status: 'queued', recipients: 2 },
      { status: 'queued', recipients: 2 },
    ])
    expect(result).toMatchObject({ claimed: 3, delivered: 0, queued: 3 })
  })

  it('logs a failed email enqueue as a category and the delivery id, never its contents', async () => {
    const c = channel({ kind: 'email', id: 'ce' })
    // What Drizzle throws when the insert fails: the statement and its
    // parameters, which are the message and (before) the recipient.
    const failure = Object.assign(
      new Error(
        'Failed query: insert into "outbox" ("id", "topic", "payload") values ($1, $2, $3)\nparams: 0199,email.send,{"kind":"alert","to":"owner@example.com","subject":"Shop: New sale: €1.00"}',
      ),
      { name: 'DrizzleQueryError', cause: Object.assign(new Error('nope'), { code: '53300' }) },
    )
    const w = deliveryWorld(
      [claimed(c, { event: 'sale', payload: { amount_minor: 100, currency: 'eur' } })],
      { enqueueFails: failure },
    )
    const captured = createCapturedLogger()
    await deliver(w, { logger: captured.logger })
    const text = JSON.stringify(captured.lines)
    expect(text).not.toContain('owner@example.com')
    expect(text).not.toContain('New sale')
    expect(text).not.toContain('insert into')
    expect(captured.find('alert_delivery_errored')[0]).toMatchObject({
      delivery_id: 'd1',
      channel_kind: 'email',
      error_category: 'database',
      error_code: '53300',
    })
    expect(w.settled[0]?.result).toMatchObject({ status: 'retry', error: 'internal' })
  })

  it('signs a webhook body that carries the delivery id, and gives up on a 4xx', async () => {
    const c = channel({
      kind: 'webhook',
      id: 'cw',
      ...encrypted('cw', { url: 'https://hooks.example.com/x', secret: 's'.repeat(32) }),
    })
    const w = deliveryWorld([claimed(c)])
    const calls: AlertWebhookSendInput[] = []
    await deliver(w, {
      webhook: async (input) => {
        calls.push(input)
        return { ok: false, reason: 'rejected', retryable: false, status: 410, detail: 'x' }
      },
    })
    expect(calls[0]?.url).toBe('https://hooks.example.com/x')
    expect(JSON.parse(calls[0]?.body ?? '{}')).toMatchObject({
      id: 'a1',
      // In the body, so under the signature: what a receiver deduplicates on.
      delivery_id: 'd1',
      type: 'traffic_spike',
      site: { id: SITE_ID },
    })
    expect(w.settled[0]?.result).toEqual({ status: 'failed', error: 'webhook_410' })
  })

  it('gives up after the last attempt and never logs a chat id', async () => {
    const c = channel({ kind: 'telegram', id: 'ct', ...encrypted('ct', { chat_id: '-100999888' }) })
    const w = deliveryWorld([claimed(c, { attempts: 6 })])
    const tg = fakeTelegram({ ok: false, reason: 'unavailable', detail: 'x' })
    const captured = createCapturedLogger()
    await deliver(w, { telegram: tg.resolver, logger: captured.logger })
    expect(w.settled[0]?.result).toEqual({ status: 'failed', error: 'telegram_unavailable' })
    expect(JSON.stringify(captured.lines)).not.toContain('-100999888')
  })
})

// --- Telegram connect ------------------------------------------------------------

const CODE = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345'
const startUpdate = (updateId: number, chatId = '-100555'): TelegramUpdate => ({
  updateId,
  chat: { id: chatId, type: 'supergroup', label: 'Growth' },
  text: `/start@oa_bot ${CODE}`,
  migrateToChatId: null,
})

function linkWorld(
  options: {
    complete?: TelegramLinkStore['complete']
    lease?: TelegramPollerLease | null
    pending?: boolean
  } = {},
) {
  const offsets: (number | null)[] = []
  const leases: string[] = []
  const released: string[] = []
  const completions: string[] = []
  const store: TelegramLinkStore = {
    hasPending: async () => options.pending ?? true,
    complete:
      options.complete ??
      (async (input) => {
        completions.push(input.chat.label)
        return { ok: true, siteId: SITE_ID, channelId: 'c1', reused: false, already: false }
      }),
    siteName: async () => 'Shop & Co',
    telegramChannels: async () => [],
    replaceSecret: async () => {},
    acquireLease: async ({ botId }) => {
      leases.push(botId)
      return options.lease === undefined ? { offset: null, offsetUpdatedAt: null } : options.lease
    },
    saveOffset: async ({ offset }) => {
      offsets.push(offset)
      return true
    },
    releaseLease: async ({ botId }) => {
      released.push(botId)
    },
  }
  return { store, offsets, leases, released, completions }
}

function pollingBot(batches: (readonly TelegramUpdate[])[], botId = '700000001') {
  const polls: { offset: number | undefined }[] = []
  const replies: { chatId: string; text: string }[] = []
  const client: TelegramBotClient = {
    getMe: async () => ({ ok: true, bot: { id: botId, username: 'oa_bot' } }),
    getUpdates: async (input) => {
      polls.push({ offset: input.offset })
      return { ok: true, updates: batches[Math.min(polls.length - 1, batches.length - 1)] ?? [] }
    },
    sendMessage: async (input) => {
      replies.push(input)
      return { ok: true }
    },
  }
  return {
    polls,
    replies,
    resolver: async () => ({ client, username: 'oa_bot', botId, source: 'stored' as const }),
  }
}

describe('telegram connect', () => {
  it('attaches the chat to the code’s site and answers in the chat', async () => {
    const completions: { codeHash: string; label: string }[] = []
    const w = linkWorld({
      complete: async (input) => {
        completions.push({ codeHash: input.codeHash, label: input.chat.label })
        const secret = input.encrypt(SITE_ID, 'new-channel')
        expect(
          vault.decrypt(
            secret.stored,
            alertChannelAad({ siteId: SITE_ID, channelId: 'new-channel' }),
          ),
        ).toEqual({
          ok: true,
          plaintext: JSON.stringify({ chat_id: '-100555' }),
        })
        return {
          ok: true,
          siteId: SITE_ID,
          channelId: 'new-channel',
          reused: false,
          already: false,
        }
      },
    })
    const replies: { chatId: string; text: string }[] = []
    const captured = createCapturedLogger()
    const result = await handleTelegramUpdates(
      {
        store: w.store,
        vault,
        telegram: async () => null,
        logger: captured.logger,
        now: () => NOW,
      },
      {
        username: 'oa_bot',
        sendMessage: async (chatId, text) => void replies.push({ chatId, text }),
      },
      [
        startUpdate(1),
        {
          updateId: 2,
          chat: { id: '7', type: 'private', label: 'Ada' },
          text: 'hello',
          migrateToChatId: null,
        },
      ],
    )
    expect(result.connected).toBe(1)
    expect(completions).toHaveLength(1)
    expect(completions[0]?.label).toBe('Growth')
    expect(replies).toEqual([{ chatId: '-100555', text: expect.stringContaining('Shop &amp; Co') }])
    expect(JSON.stringify(captured.lines)).not.toContain('-100555')
  })

  it('moves the offset past an update only after that update was handled', async () => {
    let failing = true
    const handled: number[] = []
    let updateBeingHandled = 0
    const w = linkWorld({
      complete: async () => {
        if (updateBeingHandled === 11 && failing) throw new Error('database is down')
        handled.push(updateBeingHandled)
        return { ok: true, siteId: SITE_ID, channelId: 'c1', reused: false, already: false }
      },
    })
    const batch = [startUpdate(10, '-1'), startUpdate(11, '-2'), startUpdate(12, '-3')]
    const bot = pollingBot([batch])
    // The store's `complete` cannot see the update id; the chat id stands in.
    const original = w.store.complete
    const deps = {
      store: {
        ...w.store,
        complete: async (input: Parameters<TelegramLinkStore['complete']>[0]) => {
          const plain = vault.decrypt(
            input.encrypt(SITE_ID, 'probe').stored,
            alertChannelAad({ siteId: SITE_ID, channelId: 'probe' }),
          )
          const chatId = plain.ok
            ? (JSON.parse(plain.plaintext) as { chat_id: string }).chat_id
            : ''
          updateBeingHandled = { '-1': 10, '-2': 11, '-3': 12 }[chatId] ?? 0
          return await original(input)
        },
      },
      vault,
      telegram: bot.resolver,
      logger: createCapturedLogger().logger,
      now: () => NOW,
      pollerId: 'w1',
    }
    const poller = createTelegramPoller(deps)

    const first = await poller.turn()
    expect(first.outcome).toBe('update_failed')
    // Update 10 was handled and acknowledged. 11 failed: it is not, and
    // neither is 12 behind it. The old loop had already moved the offset to 13.
    expect(w.offsets).toEqual([11])
    expect(handled).toEqual([10])

    // The store recovers: the next poll is handed 11 and 12 again.
    failing = false
    w.offsets.length = 0
    const second = await poller.turn()
    expect(second).toMatchObject({ outcome: 'polled' })
    expect(handled).toEqual([10, 10, 11, 12])
    expect(w.offsets).toEqual([11, 12, 13])
  })

  it('answers a completed link’s update again as a success, without connecting twice', async () => {
    const w = linkWorld({
      complete: async () => ({
        ok: true,
        siteId: SITE_ID,
        channelId: 'c1',
        reused: true,
        already: true,
      }),
    })
    const bot = pollingBot([[startUpdate(5)]])
    const poller = createTelegramPoller({
      store: w.store,
      vault,
      telegram: bot.resolver,
      logger: createCapturedLogger().logger,
      now: () => NOW,
    })
    const turn = await poller.turn()
    expect(turn).toMatchObject({ outcome: 'polled', connected: 0 })
    expect(bot.replies[0]?.text).toContain('Connected')
    expect(w.offsets).toEqual([6])
  })

  it('polls only on the replica that holds the bot’s lease', async () => {
    const w = linkWorld({ lease: null })
    const bot = pollingBot([[startUpdate(1)]])
    const poller = createTelegramPoller({
      store: w.store,
      vault,
      telegram: bot.resolver,
      logger: createCapturedLogger().logger,
      now: () => NOW,
    })
    expect(await poller.turn()).toMatchObject({ outcome: 'not_leader' })
    expect(bot.polls).toHaveLength(0)
  })

  it('resumes from the bot’s own stored offset, and drops one a week old', async () => {
    const resumed = linkWorld({ lease: { offset: 501, offsetUpdatedAt: at(-HOUR) } })
    const bot = pollingBot([[]], '700000001')
    await createTelegramPoller({
      store: resumed.store,
      vault,
      telegram: bot.resolver,
      logger: createCapturedLogger().logger,
      now: () => NOW,
    }).turn()
    expect(bot.polls).toEqual([{ offset: 501 }])
    expect(resumed.leases).toEqual(['700000001'])

    // Nothing for seven days: Telegram may have restarted its ids below 501.
    const stale = linkWorld({ lease: { offset: 501, offsetUpdatedAt: at(-7 * DAY) } })
    const idle = pollingBot([[]])
    await createTelegramPoller({
      store: stale.store,
      vault,
      telegram: idle.resolver,
      logger: createCapturedLogger().logger,
      now: () => NOW,
    }).turn()
    expect(idle.polls).toEqual([{ offset: undefined }])
    expect(stale.offsets).toEqual([null])

    // The operator replaced the bot: the lease, and so the offset, is the new bot's.
    const replaced = linkWorld()
    const other = pollingBot([[]], '700000002')
    await createTelegramPoller({
      store: replaced.store,
      vault,
      telegram: other.resolver,
      logger: createCapturedLogger().logger,
      now: () => NOW,
    }).turn()
    expect(replaced.leases).toEqual(['700000002'])
    expect(other.polls).toEqual([{ offset: undefined }])
  })

  it('holds no lease and no request while no code is waiting', async () => {
    let pending = true
    const w = linkWorld()
    w.store.hasPending = async () => pending
    const bot = pollingBot([[]])
    const poller = createTelegramPoller({
      store: w.store,
      vault,
      telegram: bot.resolver,
      logger: createCapturedLogger().logger,
      now: () => NOW,
    })
    await poller.turn()
    pending = false
    expect(await poller.turn()).toMatchObject({ outcome: 'idle' })
    expect(w.released).toEqual(['700000001'])
    expect(bot.polls).toHaveLength(1)
  })

  it('skips, loudly, an update that can never be handled', async () => {
    const w = linkWorld({
      complete: async () => {
        throw new Error('always')
      },
    })
    const bot = pollingBot([[startUpdate(9)]])
    const captured = createCapturedLogger()
    const poller = createTelegramPoller({
      store: w.store,
      vault,
      telegram: bot.resolver,
      logger: captured.logger,
      now: () => NOW,
    })
    for (let i = 0; i < 4; i += 1) expect((await poller.turn()).outcome).toBe('update_failed')
    expect(w.offsets).toEqual([])
    expect((await poller.turn()).outcome).toBe('polled')
    expect(w.offsets).toEqual([10])
    expect(captured.find('alert_telegram_update_skipped')).toHaveLength(1)
  })

  it('leaves no abort listener behind, however long it idles', async () => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      // Two minutes of idle checks, five seconds apart.
      for (let i = 0; i < 24; i += 1) {
        const slept = abortableSleep(5_000, controller.signal)
        await vi.advanceTimersByTimeAsync(5_000)
        await slept
      }
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
      // And a sleep cut short by the abort resolves at once.
      const cut = abortableSleep(60_000, controller.signal)
      controller.abort()
      await cut
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
