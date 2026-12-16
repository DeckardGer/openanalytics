import { randomBytes } from 'node:crypto'
import type { AlertsReader } from '@openanalytics/clickhouse'
import { alertChannelAad, alertRuleDefaults, type AlertRuleKind } from '@openanalytics/domain'
import {
  createCredentialVault,
  type AlertWebhookSendInput,
  type EmailOutboxPayload,
  type TelegramBotClient,
} from '@openanalytics/integrations'
import type {
  AlertChannelRecord,
  AlertChargeFact,
  AlertDeliveryResult,
  AlertEvaluationSite,
  AlertRuleRecord,
  AlertSubscriptionFact,
  ClaimedAlertDelivery,
  RecordAlertInput,
} from '@openanalytics/postgres'
import { createCapturedLogger } from '@openanalytics/testkit'
import { describe, expect, it } from 'vitest'
import {
  deliverAlertsOnce,
  type AlertsDeliveryStore,
} from '../../apps/worker/src/alerts/deliver.ts'
import {
  evaluateAlertsOnce,
  routeChannels,
  type AlertsEvaluatorStore,
} from '../../apps/worker/src/alerts/evaluate.ts'
import {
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
    enabled: defaults.enabled,
    settings: { ...defaults.settings },
    channelIds: null,
    state: {},
    armedAt: new Date('2026-12-01T00:00:00Z'),
    evaluatedAt: null,
    updatedAt: NOW,
    ...overrides,
  }
}

function charge(overrides: Partial<AlertChargeFact> = {}): AlertChargeFact {
  return {
    provider: 'stripe',
    objectId: 'ch_1',
    status: 'succeeded',
    currency: 'usd',
    grossMinor: 4900,
    occurredAt: new Date(NOW.getTime() - 20 * MINUTE),
    productName: 'Pro',
    subscriptionId: '',
    orderId: 'pi_1',
    billingReason: '',
    invoiceSubscriptionId: '',
    hasInvoice: false,
    firstSeenAt: new Date(NOW.getTime() - 15 * MINUTE),
    ...overrides,
  }
}

function world(options: {
  rules: AlertRuleRecord[]
  channels?: AlertChannelRecord[]
  charges?: AlertChargeFact[]
  subscriptions?: AlertSubscriptionFact[]
}) {
  const recorded: RecordAlertInput[] = []
  const keys = new Set<string>()
  const states: { kind: AlertRuleKind; state: Record<string, unknown> }[] = []
  const store: AlertsEvaluatorStore = {
    listSites: async () => [site],
    ensureRules: async () => options.rules,
    listChannels: async () =>
      options.channels ?? [channel({ kind: 'telegram', includeRevenue: true })],
    saveState: async (_siteId, kind, state) => {
      states.push({ kind, state })
      const target = options.rules.find((r) => r.kind === kind)
      if (target) Object.assign(target, { state })
    },
    record: async (input) => {
      if (keys.has(input.dedupeKey)) return null
      keys.add(input.dedupeKey)
      recorded.push(input)
      return { alertId: `a${String(recorded.length)}` }
    },
    charges: async () => options.charges ?? [],
    subscriptions: async () => options.subscriptions ?? [],
    subscriptionsMoved: async () => [],
    hasRevenue: async () => false,
    prune: async () => 0,
  }
  return { store, recorded, states }
}

function reader(overrides: Partial<AlertsReader> = {}): AlertsReader {
  return {
    siteActivity: async (ids) =>
      ids.map((siteId) => ({ siteId, lastEventAt: NOW, eventsLastWeek: 5000 })),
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
    eventsReceivedBetween: async () => new Map(),
    chargeSources: async () => new Map(),
    close: async () => {},
    ...overrides,
  }
}

const evaluate = (store: AlertsEvaluatorStore, r: AlertsReader | undefined, now = NOW) =>
  evaluateAlertsOnce({
    store,
    reader: r,
    logger: createCapturedLogger().logger,
    appBaseUrl: 'https://app.example.com',
    now: () => now,
  })

describe('alerts evaluator — revenue', () => {
  it('announces a one-off sale once, with its source when attribution knows it', async () => {
    const w = world({ rules: [rule('revenue')], charges: [charge()] })
    const r = reader({
      chargeSources: async () =>
        new Map([
          ['ch_1', { referrerDomain: 'news.ycombinator.com', utmSource: '', utmMedium: '' }],
        ]),
    })
    await evaluate(w.store, r)
    await evaluate(w.store, r)
    expect(w.recorded).toHaveLength(1)
    expect(w.recorded[0]).toMatchObject({
      event: 'sale',
      dedupeKey: 'charge:stripe:ch_1',
      isRevenue: true,
      payload: { amount_minor: 4900, source: 'news.ycombinator.com', channel: 'social' },
    })
    expect(w.recorded[0]?.title).toBe('New sale: $49.00')
  })

  it('waits for the invoice that says new or renewal, then keeps renewals quiet by default', async () => {
    const waiting = world({
      rules: [rule('revenue')],
      charges: [charge({ subscriptionId: 'sub_1', firstSeenAt: new Date(NOW.getTime() - MINUTE) })],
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

  it('never sends a revenue alert to a channel no owner allowed revenue on', () => {
    const allowed = channel({ kind: 'telegram', id: 'c1', includeRevenue: true })
    const admins = channel({ kind: 'webhook', id: 'c2', includeRevenue: false })
    const email = channel({ kind: 'email', id: 'c3', includeRevenue: false })
    const routed = routeChannels({ channelIds: null }, [allowed, admins, email], 'sale')
    expect(routed.map((c) => c.id)).toEqual(['c1', 'c3'])
    expect(
      routeChannels({ channelIds: ['c2'] }, [allowed, admins, email], 'traffic_spike').map(
        (c) => c.id,
      ),
    ).toEqual(['c2'])
  })

  it('announces a scheduled cancellation once, not again when it takes effect', async () => {
    const sub = (normalized: Record<string, unknown>): AlertSubscriptionFact => ({
      provider: 'stripe',
      subscriptionId: 'sub_9',
      normalized,
      firstSeenAt: new Date('2026-10-01T00:00:00Z'),
      updatedAt: NOW,
      productName: 'Pro',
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
      canceled_at: new Date(NOW.getTime() - HOUR).toISOString(),
      cancel_at: '2027-01-01T00:00:00Z',
      cancel_at_period_end: true,
      ended_at: null,
    }
    const w = world({ rules: [rule('revenue')], subscriptions: [sub(base)] })
    await evaluate(w.store, undefined)
    expect(w.recorded).toHaveLength(1)
    expect(w.recorded[0]).toMatchObject({
      event: 'subscription_canceled',
      payload: { mrr_minor: 2000, ends_at: '2027-01-01T00:00:00Z' },
    })
    // The period ends: same canceled_at, same incident.
    const ended = { ...base, status: 'canceled', ended_at: NOW.toISOString() }
    const later = world({ rules: [rule('revenue')], subscriptions: [sub(ended)] })
    later.store.record = w.store.record
    await evaluate(later.store, undefined)
    expect(w.recorded).toHaveLength(1)
  })
})

describe('alerts evaluator — tracking stopped', () => {
  it('opens one incident and closes it with one recovery', async () => {
    const tracking = rule('tracking_stopped')
    const w = world({ rules: [tracking] })
    const silent = reader({
      siteActivity: async (ids) =>
        ids.map((siteId) => ({
          siteId,
          lastEventAt: new Date(NOW.getTime() - 8 * HOUR),
          eventsLastWeek: 5000,
        })),
    })
    await evaluate(w.store, silent)
    await evaluate(w.store, silent, new Date(NOW.getTime() + HOUR))
    expect(w.recorded.map((r) => r.event)).toEqual(['tracking_stopped'])
    expect(tracking.state).toMatchObject({ open: { last_event_at: expect.any(String) } })

    const back = reader({
      siteActivity: async (ids) =>
        ids.map((siteId) => ({
          siteId,
          lastEventAt: new Date(NOW.getTime() + 2 * HOUR),
          eventsLastWeek: 5000,
        })),
    })
    await evaluate(w.store, back, new Date(NOW.getTime() + 2 * HOUR))
    expect(w.recorded.map((r) => r.event)).toEqual(['tracking_stopped', 'tracking_resumed'])
    expect(w.recorded[1]?.payload).toMatchObject({ gap_hours: 10 })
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
    await evaluate(w.store, spiking, new Date(NOW.getTime() + HOUR))
    expect(w.recorded.map((r) => r.event)).toEqual(['traffic_spike'])
    expect(w.recorded[0]?.payload).toMatchObject({
      visitors: 200,
      baseline: 30,
      top_referrer: 'news.ycombinator.com',
      // At 12:00 the 11:00 hour is still settling (five minutes), so 10:00 is judged.
      hour_start: '2026-12-16T10:00:00.000Z',
    })
  })

  it('reads each local hour once', async () => {
    let reads = 0
    const w = world({ rules: [rule('traffic_anomaly')] })
    const counting = reader({
      hourlyVisitors: async (_s, starts) => {
        reads += 1
        return starts.map(() => 30)
      },
    })
    await evaluate(w.store, counting)
    await evaluate(w.store, counting, new Date(NOW.getTime() + 2 * MINUTE))
    expect(reads).toBe(1)
  })
})

describe('alerts evaluator — goals and summaries', () => {
  it('batches each new occurrence since the cursor into one alert', async () => {
    const goal = rule('goal', {
      enabled: true,
      settings: { events: ['signup'], mode: 'each', daily_threshold: 10 },
      state: { cursor: new Date(NOW.getTime() - 3 * MINUTE).toISOString() },
    })
    const w = world({ rules: [goal] })
    const seen: { after: Date; upTo: Date }[] = []
    const r = reader({
      eventsReceivedBetween: async (_s, _n, after, upTo) => {
        seen.push({ after, upTo })
        return new Map([['signup', 3]])
      },
    })
    await evaluate(w.store, r)
    expect(w.recorded[0]).toMatchObject({
      event: 'goal_hit',
      payload: { counts: [{ name: 'signup', count: 3 }] },
    })
    expect(seen[0]?.upTo.toISOString()).toBe(new Date(NOW.getTime() - 2 * MINUTE).toISOString())
    expect(goal.state['cursor']).toBe(new Date(NOW.getTime() - 2 * MINUTE).toISOString())
  })

  it('sends the weekly summary once on Monday morning', async () => {
    const monday = new Date('2026-12-14T09:00:00Z')
    const summary = rule('summary')
    const w = world({ rules: [summary] })
    await evaluate(w.store, reader(), monday)
    await evaluate(w.store, reader(), new Date(monday.getTime() + HOUR))
    expect(w.recorded.map((r) => r.dedupeKey)).toEqual(['summary_weekly:2026-W50'])
  })

  it('evaluates nothing that needs ClickHouse when there is no reader', async () => {
    const w = world({ rules: [rule('tracking_stopped'), rule('traffic_anomaly'), rule('summary')] })
    await evaluate(w.store, undefined, new Date('2026-12-14T09:00:00Z'))
    expect(w.recorded).toHaveLength(0)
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

function deliveryWorld(deliveries: ClaimedAlertDelivery[], options: { recent?: number } = {}) {
  const settled: { deliveryId: string; result: AlertDeliveryResult }[] = []
  const emails: { payload: EmailOutboxPayload; key: string }[] = []
  const secrets: { channelId: string }[] = []
  const store: AlertsDeliveryStore = {
    claim: async () => deliveries,
    settle: async (input) => {
      settled.push({ deliveryId: input.deliveryId, result: input.result })
    },
    recentDeliveries: async () => options.recent ?? 0,
    recipients: async () => [
      { memberId: 'm1', userId: 'u1', email: 'owner@example.com', role: 'owner' },
      { memberId: 'm2', userId: 'u2', email: 'admin@example.com', role: 'admin' },
    ],
    enqueueEmail: async (payload, key) => {
      emails.push({ payload, key })
    },
    replaceSecret: async (channelId) => {
      secrets.push({ channelId })
    },
  }
  return { store, settled, emails, secrets }
}

function fakeTelegram(outcome: Awaited<ReturnType<TelegramBotClient['sendMessage']>>) {
  const sent: { chatId: string; text: string }[] = []
  const client: TelegramBotClient = {
    getMe: async () => ({ ok: true, bot: { id: '1', username: 'oa_bot' } }),
    getUpdates: async () => ({ ok: true, updates: [] }),
    sendMessage: async (input) => {
      sent.push(input)
      return outcome
    },
  }
  return { sent, resolver: async () => ({ client, username: 'oa_bot' }) }
}

const noWebhook = async (_input: AlertWebhookSendInput) => ({ ok: true as const, status: 200 })

describe('alerts delivery', () => {
  it('sends Telegram HTML with the site name escaped, to the decrypted chat', async () => {
    const c = channel({ kind: 'telegram', id: 'ct', ...encrypted('ct', { chat_id: '-100123' }) })
    const w = deliveryWorld([claimed(c)])
    const tg = fakeTelegram({ ok: true })
    const captured = createCapturedLogger()
    await deliverAlertsOnce({
      store: w.store,
      vault,
      telegram: tg.resolver,
      webhook: noWebhook,
      logger: captured.logger,
      appBaseUrl: 'https://app.example.com',
      now: () => NOW,
    })
    expect(tg.sent[0]?.chatId).toBe('-100123')
    expect(tg.sent[0]?.text).toContain('Shop &lt;b&gt;')
    expect(w.settled[0]?.result).toEqual({ status: 'delivered' })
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
    await deliverAlertsOnce({
      store: w.store,
      vault,
      telegram: tg.resolver,
      webhook: noWebhook,
      logger: createCapturedLogger().logger,
      appBaseUrl: undefined,
      now: () => NOW,
    })
    expect(w.secrets).toEqual([{ channelId: 'ct' }])
    expect(w.settled[0]?.result).toMatchObject({ status: 'retry', nextAttemptAt: NOW })
  })

  it('waits out Telegram flood control rather than its own schedule', async () => {
    const c = channel({ kind: 'telegram', id: 'ct', ...encrypted('ct', { chat_id: '-1' }) })
    const w = deliveryWorld([claimed(c)])
    const tg = fakeTelegram({
      ok: false,
      reason: 'rate_limited',
      retryAfterSeconds: 600,
      detail: 'x',
    })
    await deliverAlertsOnce({
      store: w.store,
      vault,
      telegram: tg.resolver,
      webhook: noWebhook,
      logger: createCapturedLogger().logger,
      appBaseUrl: undefined,
      now: () => NOW,
    })
    expect(w.settled[0]?.result).toMatchObject({
      status: 'retry',
      error: 'rate_limited',
      nextAttemptAt: new Date(NOW.getTime() + 600_000),
    })
  })

  it('suppresses past the hourly ceiling, but never a test send', async () => {
    const c = channel({ kind: 'telegram', id: 'ct', ...encrypted('ct', { chat_id: '-1' }) })
    const w = deliveryWorld([claimed(c), claimed(c, { id: 'd2', event: 'test', payload: {} })], {
      recent: 30,
    })
    const tg = fakeTelegram({ ok: true })
    await deliverAlertsOnce({
      store: w.store,
      vault,
      telegram: tg.resolver,
      webhook: noWebhook,
      logger: createCapturedLogger().logger,
      appBaseUrl: undefined,
      now: () => NOW,
    })
    expect(w.settled.map((s) => s.result.status)).toEqual(['suppressed', 'delivered'])
  })

  it('emails a revenue alert to owners only, and queues each recipient once', async () => {
    const c = channel({ kind: 'email', id: 'ce' })
    const w = deliveryWorld([
      claimed(c, { event: 'sale', payload: { amount_minor: 100, currency: 'eur' } }),
      claimed(c, { id: 'd2' }),
    ])
    await deliverAlertsOnce({
      store: w.store,
      vault,
      telegram: async () => null,
      webhook: noWebhook,
      logger: createCapturedLogger().logger,
      appBaseUrl: undefined,
      now: () => NOW,
    })
    expect(w.emails.map((e) => [e.payload.to, e.key])).toEqual([
      ['owner@example.com', 'alert:d1:m1'],
      ['owner@example.com', 'alert:d2:m1'],
      ['admin@example.com', 'alert:d2:m2'],
    ])
    expect(w.emails[0]?.payload.kind).toBe('alert')
    expect(w.settled.map((s) => s.result)).toEqual([
      { status: 'delivered', recipients: 1 },
      { status: 'delivered', recipients: 2 },
    ])
  })

  it('signs a webhook with the stored secret and gives up on a 4xx', async () => {
    const c = channel({
      kind: 'webhook',
      id: 'cw',
      ...encrypted('cw', { url: 'https://hooks.example.com/x', secret: 's'.repeat(32) }),
    })
    const w = deliveryWorld([claimed(c)])
    const calls: AlertWebhookSendInput[] = []
    await deliverAlertsOnce({
      store: w.store,
      vault,
      telegram: async () => null,
      webhook: async (input) => {
        calls.push(input)
        return { ok: false, reason: 'rejected', retryable: false, status: 410, detail: 'x' }
      },
      logger: createCapturedLogger().logger,
      appBaseUrl: undefined,
      now: () => NOW,
    })
    expect(calls[0]?.url).toBe('https://hooks.example.com/x')
    expect(JSON.parse(calls[0]?.body ?? '{}')).toMatchObject({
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
    await deliverAlertsOnce({
      store: w.store,
      vault,
      telegram: tg.resolver,
      webhook: noWebhook,
      logger: captured.logger,
      appBaseUrl: undefined,
      now: () => NOW,
    })
    expect(w.settled[0]?.result).toEqual({ status: 'failed', error: 'telegram_unavailable' })
    expect(JSON.stringify(captured.lines)).not.toContain('-100999888')
  })
})

describe('telegram connect', () => {
  it('attaches the chat to the code’s site and answers in the chat', async () => {
    const completions: { codeHash: string; label: string }[] = []
    const store: TelegramLinkStore = {
      hasPending: async () => true,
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
        return { ok: true, siteId: SITE_ID, channelId: 'new-channel', reused: false }
      },
      siteName: async () => 'Shop & Co',
      telegramChannels: async () => [],
      replaceSecret: async () => {},
    }
    const replies: { chatId: string; text: string }[] = []
    const captured = createCapturedLogger()
    const result = await handleTelegramUpdates(
      { store, vault, telegram: async () => null, logger: captured.logger, now: () => NOW },
      {
        username: 'oa_bot',
        sendMessage: async (chatId, text) => void replies.push({ chatId, text }),
      },
      [
        {
          updateId: 1,
          chat: { id: '-100555', type: 'supergroup', label: 'Growth' },
          text: '/start@oa_bot AbCdEfGhIjKlMnOpQrStUvWxYz012345',
          migrateToChatId: null,
        },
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
})
