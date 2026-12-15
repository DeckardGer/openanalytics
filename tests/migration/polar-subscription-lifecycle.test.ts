import { randomBytes, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createClient } from '@clickhouse/client'
import {
  createRevenueEventsStore,
  createSubscriptionLifecycleStore,
  migrateClickHouse,
  type RevenueEventsStore,
  type SubscriptionLifecycleStore,
} from '@openanalytics/clickhouse'
import { createRevenueAdapterRegistry, revenueCredentialAad } from '@openanalytics/domain'
import { createCredentialVault, createPolarRevenueAdapter } from '@openanalytics/integrations'
import { NOOP_METRICS } from '@openanalytics/observability'
import {
  createDatabase,
  createPool,
  createRevenueCredential,
  createSiteWithOwner,
  mintWebhookToken,
  newId,
  readRevenueInvoice,
  readRevenueSubscription,
  readRevenueSubscriptionChanges,
  type Database,
} from '@openanalytics/postgres'
import { createCapturedLogger, signStandardWebhook } from '@openanalytics/testkit'
import { Client, type Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { processRevenueWebhook } from '../../apps/api/src/http/revenue-webhook.ts'
import { createHttpClickHouseReader } from '../../apps/query-gateway/src/clickhouse-http.ts'
import type { QueryParameterValue } from '../../apps/query-gateway/src/clickhouse.ts'
import { findOperation } from '../../apps/query-gateway/src/operations.ts'
import { projectLifecycleOnce } from '../../apps/worker/src/revenue/project-lifecycle.ts'
import { projectRevenueOnce } from '../../apps/worker/src/revenue/project.ts'
import { syncAllRevenueResources } from '../../apps/worker/src/revenue/sync.ts'
import { applyPostgresStreams } from '../support/postgres-streams.ts'
import {
  polarEvent,
  polarListPage,
  polarOrder,
  polarRefund,
  polarSubscription,
} from '../support/revenue-fixtures.ts'

/**
 * The Polar subscription lifecycle, end to end against real stores:
 *
 *   signed Polar webhook → `processRevenueWebhook` → Postgres heads, changes
 *   and invoice hints → the worker's two projections → ClickHouse → the
 *   query-gateway operations the dashboard and the MCP tools read.
 *
 * Nothing between the provider's bytes and the number on the card is faked:
 * the real adapter verifies a real Standard Webhooks signature, the real
 * repositories decide, the real projections write, the real operations read.
 * What IS a fixture is Polar itself — payloads follow its published OpenAPI
 * document (API version 2026-10), and the list endpoints are a `fetch` double.
 *
 * The properties this file exists for:
 *
 *   1. **A renewal is revenue, not a conversion.** A Polar order with
 *      `billing_reason: subscription_cycle` keeps its money in revenue by
 *      source and stops counting as an order.
 *   2. **MRR moves from snapshot diffs.** Polar sends no previous state, so an
 *      upgrade is expansion only because the head compared two snapshots.
 *   3. **An ended subscription nets to zero**, and a redelivery changes nothing.
 *   4. **The backfill reconciles**: it lists what the webhooks missed, a second
 *      pass writes nothing, and a subscription changed since its webhook is
 *      replaced by the listed row.
 */

const PG = process.env['TEST_POSTGRES_URL']
const CH = process.env['TEST_CLICKHOUSE_URL']
const CH_USER = process.env['TEST_CLICKHOUSE_USER'] ?? 'default'
const CH_PASSWORD = process.env['TEST_CLICKHOUSE_PASSWORD'] ?? ''
const describeIfBoth = PG && CH ? describe : describe.skip

const MIGRATIONS_DIR = fileURLToPath(
  new URL('../../packages/clickhouse/migrations/', import.meta.url),
)

const WEBHOOK_SECRET = 'polar_whs_test_secret'
const API_KEY = 'polar_oat_test_token'

const JULY = { from: '2026-07-01T00:00:00.000Z', to: '2026-08-01T00:00:00.000Z' }
const AUGUST = { from: '2026-08-01T00:00:00.000Z', to: '2026-09-01T00:00:00.000Z' }

const fixedPrice = (amount: number) => [
  {
    id: `price_${String(amount)}`,
    amount_type: 'fixed',
    price_currency: 'usd',
    price_amount: amount,
  },
]

describeIfBoth('Polar subscription lifecycle, webhook to dashboard read', () => {
  const schemaName = `polarlc_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  const database = `polarlc_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  const vault = createCredentialVault(
    JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
  )
  const adapters = createRevenueAdapterRegistry([createPolarRevenueAdapter()])
  const identityKey = { secret: 's'.repeat(32), keyVersion: 1 }

  let pool: Pool
  let db: Database
  let ownerId: string
  let ch: ReturnType<typeof createClient>
  let revenueStore: RevenueEventsStore
  let lifecycleStore: SubscriptionLifecycleStore
  const reader = createHttpClickHouseReader({
    url: CH as string,
    database,
    username: CH_USER,
    password: CH_PASSWORD,
  })

  const connectSite = async () => {
    const { siteId } = await createSiteWithOwner(db, {
      slug: `s-${newId()}`,
      name: 'S',
      ownerUserId: ownerId,
    })
    await pool.query(`UPDATE sites SET reporting_currency = 'USD' WHERE id = $1`, [siteId])
    const id = newId()
    const aad = revenueCredentialAad({ credentialId: id, siteId })
    const created = await createRevenueCredential(db, {
      id,
      siteId,
      provider: 'polar',
      encryptedApiKey: vault.encrypt(API_KEY, aad).stored,
      encryptedWebhookSecret: vault.encrypt(WEBHOOK_SECRET, aad).stored,
      keyVersion: 'k1',
      apiKeyLast4: 'oken',
      webhookToken: mintWebhookToken(),
      createdByUserId: ownerId,
      verifiedAt: new Date('2026-06-30T00:00:00.000Z'),
    })
    if (!created.ok) throw new Error('setup failed: already connected')
    return { siteId, credential: created.credential }
  }

  /** Deliver one signed Polar event the way Polar would. */
  const deliver = async (
    webhookToken: string,
    webhookId: string,
    type: string,
    at: string,
    data: Record<string, unknown>,
  ) => {
    const rawBody = JSON.stringify(polarEvent(type, data, { timestamp: at }))
    const now = new Date(at)
    const headers = signStandardWebhook({
      payload: rawBody,
      secret: WEBHOOK_SECRET,
      webhookId,
      timestamp: Math.floor(now.getTime() / 1000),
      secretEncoding: 'raw',
    })
    return await processRevenueWebhook(
      { db, vault, adapters },
      { provider: 'polar', webhookToken, rawBody, signatureHeader: undefined, headers, now },
    )
  }

  const project = async () => {
    const { logger } = createCapturedLogger()
    const money = await projectRevenueOnce({
      db,
      logger,
      metrics: NOOP_METRICS,
      store: revenueStore,
      identityKey,
    })
    const lifecycle = await projectLifecycleOnce({
      db,
      logger,
      metrics: NOOP_METRICS,
      store: lifecycleStore,
      identityKey,
    })
    expect(money.failed).toBe(0)
    expect(lifecycle.failed).toBe(0)
    return { money, lifecycle }
  }

  const run = async (
    operationId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>[]> => {
    const operation = findOperation(operationId)
    if (!operation) throw new Error(`no such operation ${operationId}`)
    const parameters = operation.bindParams(input) as Record<string, QueryParameterValue>
    const result = await reader.query({
      sql: operation.sql,
      parameters,
      signal: new AbortController().signal,
      queryId: randomUUID(),
      settings: { max_execution_time: 20, max_result_rows: 200_000, result_overflow_mode: 'throw' },
    })
    return [...result.rows]
  }

  const purchaseKinds = async (siteId: string, range: { from: string; to: string }) =>
    Object.fromEntries(
      (await run('analytics.revenue_purchase_kinds', { site_id: siteId, ...range })).map((r) => [
        r['purchase_kind'],
        [Number(r['charges']), Number(r['reporting_gross_minor'])],
      ]),
    )

  const lifecycleTotals = async (siteId: string, range: { from: string; to: string }) => {
    const [row] = await run('analytics.subscription_lifecycle_totals', {
      site_id: siteId,
      ...range,
    })
    return Object.fromEntries(Object.entries(row ?? {}).map(([k, v]) => [k, Number(v)]))
  }

  beforeAll(async () => {
    const admin = new Client({ connectionString: PG as string })
    await admin.connect()
    try {
      await admin.query(`CREATE SCHEMA ${schemaName}`)
    } finally {
      await admin.end()
    }
    const url = new URL(PG as string)
    url.searchParams.set('options', `-c search_path=${schemaName}`)
    const { logger } = createCapturedLogger()
    await applyPostgresStreams({ connectionString: url.toString(), logger })
    pool = createPool(url.toString())
    db = createDatabase(pool)
    ownerId = newId()
    await pool.query(
      `INSERT INTO users (id, name, email, email_verified) VALUES ($1, 'U', $2, true)`,
      [ownerId, `${ownerId}@example.com`],
    )

    await migrateClickHouse({
      url: CH as string,
      username: CH_USER,
      password: CH_PASSWORD,
      database,
      directory: MIGRATIONS_DIR,
      logger,
    })
    const chOptions = { url: CH as string, username: CH_USER, password: CH_PASSWORD, database }
    ch = createClient(chOptions)
    revenueStore = createRevenueEventsStore(chOptions)
    lifecycleStore = createSubscriptionLifecycleStore(chOptions)
  }, 180_000)

  afterAll(async () => {
    await revenueStore?.close()
    await lifecycleStore?.close()
    await ch?.command({ query: `DROP DATABASE IF EXISTS ${database}` })
    await ch?.close()
    await pool?.end()
    const admin = new Client({ connectionString: PG as string })
    await admin.connect()
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`)
    } finally {
      await admin.end()
    }
  })

  describe('live webhooks', () => {
    let siteId: string
    let token: string

    const subA = (overrides: Record<string, unknown> = {}) =>
      polarSubscription({ id: 'sub_a', customer_id: 'cust_a', ...overrides })
    const subC = (overrides: Record<string, unknown> = {}) =>
      polarSubscription({
        id: 'sub_c',
        customer_id: 'cust_c',
        customer: { id: 'cust_c' },
        amount: 1000,
        prices: fixedPrice(1000),
        created_at: '2026-07-10T09:00:00.000000Z',
        started_at: '2026-07-10T09:00:00.000000Z',
        ...overrides,
      })
    const order = (id: string, at: string, overrides: Record<string, unknown>) =>
      polarOrder({
        id,
        created_at: at,
        checkout_id: null,
        metadata: {},
        customer_id: 'cust_a',
        customer: { id: 'cust_a' },
        tax_amount: 0,
        ...overrides,
      })

    beforeAll(async () => {
      const connected = await connectSite()
      siteId = connected.siteId
      token = connected.credential.webhookToken

      const events: [string, string, string, Record<string, unknown>][] = [
        // --- Customer A: subscribes in July, renews, upgrades, wavers. -------
        // Polar sends `subscription.updated` and the specific event for one
        // change; both are delivered here, as they would be.
        ['e01', 'subscription.created', '2026-07-01T09:00:01.000Z', subA()],
        ['e02', 'subscription.active', '2026-07-01T09:00:02.000Z', subA()],
        [
          'e03',
          'order.paid',
          '2026-07-01T09:00:03.000Z',
          order('ord_a1', '2026-07-01T09:00:00.000Z', {
            billing_reason: 'subscription_create',
            subscription_id: 'sub_a',
            net_amount: 2900,
          }),
        ],
        // The August renewal: money, and not a new customer.
        [
          'e04',
          'order.paid',
          '2026-08-01T09:00:05.000Z',
          order('ord_a2', '2026-08-01T09:00:00.000Z', {
            billing_reason: 'subscription_cycle',
            subscription_id: 'sub_a',
            net_amount: 2900,
          }),
        ],
        // An upgrade on the 10th: the subscription changes, with no word about
        // what it was before, and a proration order follows.
        [
          'e05',
          'subscription.updated',
          '2026-08-10T12:00:00.000Z',
          subA({ amount: 4900, prices: fixedPrice(4900), product_id: 'prod_team' }),
        ],
        [
          'e06',
          'order.paid',
          '2026-08-10T12:00:05.000Z',
          order('ord_a3', '2026-08-10T12:00:00.000Z', {
            billing_reason: 'subscription_update',
            subscription_id: 'sub_a',
            net_amount: 1400,
          }),
        ],
        // Cancels at period end on the 15th, changes their mind on the 16th.
        [
          'e07',
          'subscription.updated',
          '2026-08-15T10:00:00.000Z',
          subA({
            amount: 4900,
            prices: fixedPrice(4900),
            cancel_at_period_end: true,
            canceled_at: '2026-08-15T09:59:59.000000Z',
            ends_at: '2026-09-01T09:00:00.000000Z',
          }),
        ],
        [
          'e08',
          'subscription.canceled',
          '2026-08-15T10:00:01.000Z',
          subA({
            amount: 4900,
            prices: fixedPrice(4900),
            cancel_at_period_end: true,
            canceled_at: '2026-08-15T09:59:59.000000Z',
            ends_at: '2026-09-01T09:00:00.000000Z',
          }),
        ],
        [
          'e09',
          'subscription.uncanceled',
          '2026-08-16T10:00:00.000Z',
          subA({ amount: 4900, prices: fixedPrice(4900) }),
        ],
        // --- Customer B: a one-time product in August. ----------------------
        [
          'e10',
          'order.paid',
          '2026-08-05T15:00:05.000Z',
          order('ord_b1', '2026-08-05T15:00:00.000Z', {
            billing_reason: 'purchase',
            subscription_id: null,
            customer_id: 'cust_b',
            customer: { id: 'cust_b' },
            net_amount: 1000,
          }),
        ],
        // --- Customer C: subscribes in July, cancels, and is gone in August. -
        ['e11', 'subscription.active', '2026-07-10T09:00:02.000Z', subC()],
        [
          'e12',
          'order.paid',
          '2026-07-10T09:00:03.000Z',
          order('ord_c1', '2026-07-10T09:00:00.000Z', {
            billing_reason: 'subscription_create',
            subscription_id: 'sub_c',
            customer_id: 'cust_c',
            customer: { id: 'cust_c' },
            net_amount: 1000,
          }),
        ],
        [
          'e13',
          'subscription.canceled',
          '2026-07-20T08:00:00.000Z',
          subC({
            cancel_at_period_end: true,
            canceled_at: '2026-07-20T07:59:59.000000Z',
            ends_at: '2026-08-10T09:00:00.000000Z',
          }),
        ],
        [
          'e14',
          'subscription.revoked',
          '2026-08-10T09:00:01.000Z',
          subC({
            status: 'canceled',
            cancel_at_period_end: true,
            canceled_at: '2026-07-20T07:59:59.000000Z',
            ends_at: '2026-08-10T09:00:00.000000Z',
            ended_at: '2026-08-10T09:00:00.000000Z',
          }),
        ],
        // --- A's renewal is refunded: its own money object, its own bucket. --
        [
          'e15',
          'refund.created',
          '2026-08-02T10:00:01.000Z',
          polarRefund({
            id: 'ref_a2',
            created_at: '2026-08-02T10:00:00.000Z',
            amount: 2900,
            tax_amount: 0,
            order_id: 'ord_a2',
            subscription_id: 'sub_a',
            customer_id: 'cust_a',
          }),
        ],
        [
          'e16',
          'order.refunded',
          '2026-08-02T10:00:02.000Z',
          order('ord_a2', '2026-08-01T09:00:00.000Z', {
            status: 'refunded',
            refunded_amount: 2900,
            billing_reason: 'subscription_cycle',
            subscription_id: 'sub_a',
            net_amount: 2900,
          }),
        ],
      ]
      for (const [id, type, at, data] of events) {
        const result = await deliver(token, id, type, at, data)
        expect([id, result]).toEqual([id, { status: 'ok', ledger: 'processed' }])
      }
      await project()
    }, 120_000)

    it('stores every paid order as an invoice hint keyed on the order', async () => {
      const hint = await readRevenueInvoice(db, { siteId, provider: 'polar', invoiceId: 'ord_a2' })
      expect(hint).toMatchObject({
        subscriptionId: 'sub_a',
        billingReason: 'subscription_cycle',
        orderId: 'ord_a2',
        chargeId: 'ord_a2',
        customerId: 'cust_a',
      })
      // `order.paid` and `order.refunded` both named it: one row, and the
      // second delivery changed nothing, so its version never moved.
      expect(hint?.version).toBe(1)
    })

    it('labels August: one renewal, one plan change, one one-off, and no new subscription', async () => {
      expect(await purchaseKinds(siteId, AUGUST)).toEqual({
        renewal: [1, 2900],
        plan_change: [1, 1400],
        one_off: [1, 1000],
      })
      expect(await purchaseKinds(siteId, JULY)).toEqual({ new: [2, 3900] })
    })

    it('keeps a renewal in revenue by source and out of the conversions', async () => {
      const rows = await run('analytics.revenue_attribution_first_referrer_domain', {
        site_id: siteId,
        ...AUGUST,
        limit: 10,
      })
      // Nothing is attributed to a visit here, so it is one NULL row. All three
      // charges are revenue; only the one-off purchase is an order. Before the
      // Polar adapter said what kind of payment an order was, the renewal and
      // the proration both counted as orders too and `recurring` was zero.
      expect(
        rows.map((r) => [
          r['value'],
          Number(r['revenue_minor']),
          Number(r['recurring_revenue_minor']),
          Number(r['orders']),
        ]),
      ).toEqual([[null, 5300, 4300, 1]])

      const july = await run('analytics.revenue_attribution_first_referrer_domain', {
        site_id: siteId,
        ...JULY,
        limit: 10,
      })
      expect(
        july.map((r) => [
          Number(r['revenue_minor']),
          Number(r['recurring_revenue_minor']),
          Number(r['orders']),
        ]),
      ).toEqual([[3900, 0, 2]])
    })

    it('derives the upgrade and the wavering cancellation from snapshot diffs', async () => {
      const changes = await readRevenueSubscriptionChanges(db, {
        siteId,
        provider: 'polar',
        subscriptionIds: ['sub_a', 'sub_c'],
      })
      expect(
        (changes.get('sub_a') ?? []).map((c) => [
          c.providerEventId,
          c.kind,
          c.fromMrrMinor,
          c.toMrrMinor,
        ]),
      ).toEqual([
        ['e05', 'plan_changed', 2900, 4900],
        // `updated` saw the change; `canceled`, a second later with the same
        // subscription, had nothing left to report.
        ['e07', 'cancel_scheduled', 0, 0],
        ['e09', 'cancel_undone', 0, 0],
      ])
      // The end of C's scheduled cancellation is its `ended` fact, not an
      // undone cancellation.
      expect((changes.get('sub_c') ?? []).map((c) => [c.providerEventId, c.kind])).toEqual([
        ['e13', 'cancel_scheduled'],
      ])
    })

    it('reads August MRR: expansion from the upgrade, churn from the ended subscription', async () => {
      expect(await lifecycleTotals(siteId, AUGUST)).toMatchObject({
        mrr_start_minor: 3900,
        mrr_end_minor: 4900,
        active_start: 2,
        active_end: 1,
        new_mrr_minor: 0,
        expansion_mrr_minor: 2000,
        contraction_mrr_minor: 0,
        churned_mrr_minor: 1000,
        new_subscriptions: 0,
        churned_subscriptions: 1,
        cancels_scheduled: 1,
        cancels_undone: 1,
        unconverted_subscriptions: 0,
      })
      expect(await lifecycleTotals(siteId, JULY)).toMatchObject({
        mrr_start_minor: 0,
        mrr_end_minor: 3900,
        new_mrr_minor: 3900,
        new_subscriptions: 2,
        cancels_scheduled: 1,
      })
    })

    it('nets the ended subscription to zero', async () => {
      const result = await ch.query({
        query: `
          SELECT sum(f.mrr) AS mrr, sum(f.active) AS active
            FROM (
              SELECT sl.seq AS seq,
                     argMax(sl.mrr_delta_minor, sl.generation) AS mrr,
                     argMax(sl.active_delta, sl.generation) AS active,
                     max(sl.generation) AS generation
                FROM subscription_lifecycle AS sl
               WHERE sl.site_id = {site:UUID} AND sl.subscription_id = 'sub_c'
               GROUP BY sl.seq
            ) AS f
           WHERE f.generation = (
             SELECT max(h.generation) FROM subscription_lifecycle AS h
              WHERE h.site_id = {site:UUID} AND h.subscription_id = 'sub_c'
           )`,
        query_params: { site: siteId },
        format: 'JSONEachRow',
      })
      const [row] = await result.json<Record<string, string | number>>()
      expect([Number(row?.['mrr']), Number(row?.['active'])]).toEqual([0, 0])
    })

    it('carries the customer pseudonym on money and lifecycle alike, for a customer-level read', async () => {
      const money = await ch.query({
        query: `SELECT DISTINCT re.customer_hash AS h FROM revenue_events AS re
                 WHERE re.site_id = {site:UUID} AND re.object_id IN ('ord_a1', 'ord_a2', 'ord_a3')`,
        query_params: { site: siteId },
        format: 'JSONEachRow',
      })
      const lifecycle = await ch.query({
        query: `SELECT DISTINCT sl.customer_hash AS h FROM subscription_lifecycle AS sl
                 WHERE sl.site_id = {site:UUID} AND sl.subscription_id = 'sub_a'`,
        query_params: { site: siteId },
        format: 'JSONEachRow',
      })
      const moneyHashes = (await money.json<{ h: string }>()).map((r) => r.h)
      const lifecycleHashes = (await lifecycle.json<{ h: string }>()).map((r) => r.h)
      expect(moneyHashes).toHaveLength(1)
      expect(moneyHashes[0]).not.toBe('')
      expect(lifecycleHashes).toEqual(moneyHashes)
    })

    it('changes nothing when Polar redelivers', async () => {
      const before = await readRevenueSubscription(db, {
        siteId,
        provider: 'polar',
        subscriptionId: 'sub_a',
      })
      // Same `webhook-id`, freshly signed — exactly what a Polar retry is.
      const upgrade = await deliver(
        token,
        'e05',
        'subscription.updated',
        '2026-08-10T12:00:00.000Z',
        subA({ amount: 4900, prices: fixedPrice(4900), product_id: 'prod_team' }),
      )
      expect(upgrade).toEqual({ status: 'ok', ledger: 'short_circuit' })

      // An OLD state arriving late under a new id is outranked by the head,
      // and so derives nothing: it must not read as a downgrade.
      const stale = await deliver(
        token,
        'e99',
        'subscription.updated',
        '2026-08-09T00:00:00.000Z',
        subA(),
      )
      expect(stale.status).toBe('ok')

      const after = await readRevenueSubscription(db, {
        siteId,
        provider: 'polar',
        subscriptionId: 'sub_a',
      })
      expect(after?.version).toBe(before?.version)
      const changes = await readRevenueSubscriptionChanges(db, {
        siteId,
        provider: 'polar',
        subscriptionIds: ['sub_a'],
      })
      expect(changes.get('sub_a')).toHaveLength(3)
      await project()
      expect((await lifecycleTotals(siteId, AUGUST))['mrr_end_minor']).toBe(4900)
    })
  })

  describe('backfill and reconcile', () => {
    /** A Polar account, as its list endpoints would answer. */
    const account = {
      orders: [] as Record<string, unknown>[],
      subscriptions: [] as Record<string, unknown>[],
      requests: [] as URL[],
    }
    const polar = createPolarRevenueAdapter(async (input, init) => {
      const url = new URL(String(input))
      account.requests.push(url)
      const headers = new Headers(init?.headers)
      if (headers.get('authorization') !== `Bearer ${API_KEY}`) {
        return new Response('{}', { status: 401 })
      }
      const page = (items: Record<string, unknown>[]) =>
        new Response(JSON.stringify(polarListPage(items)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      if (url.pathname === '/v1/orders/') return page(account.orders)
      if (url.pathname === '/v1/refunds/') return page([])
      if (url.pathname === '/v1/subscriptions/') {
        // The canceled-in-window pass of a reconcile sweep.
        if (url.searchParams.has('canceled_at_after')) {
          return page(account.subscriptions.filter((s) => s['canceled_at'] !== null))
        }
        return page(account.subscriptions)
      }
      return new Response('{}', { status: 404 })
    })

    const WINDOW_END = new Date('2026-09-01T00:00:00.000Z')
    const sync = async (
      target: { siteId: string; credentialId: string },
      mode: 'backfill' | 'reconcile',
      windowEnd = WINDOW_END,
    ) => {
      const outcome = await syncAllRevenueResources(
        { db, logger: createCapturedLogger().logger, metrics: NOOP_METRICS },
        {
          target: { ...target, provider: 'polar', apiKey: API_KEY },
          adapter: polar,
          mode,
          windowStart: new Date(windowEnd.getTime() - 90 * 86_400_000),
          windowEnd,
          pageSize: 100,
          maxPages: 20,
        },
      )
      if (!outcome.ok) throw new Error(`sync failed: ${outcome.reason}`)
      return outcome
    }

    it('lists subscriptions and order hints, is idempotent, and repairs a missed change', async () => {
      const { siteId, credential } = await connectSite()
      const target = { siteId, credentialId: credential.id }

      account.orders = [
        polarOrder({
          id: 'ord_bf_new',
          created_at: '2026-07-01T09:00:00.000Z',
          billing_reason: 'subscription_create',
          subscription_id: 'sub_bf',
          net_amount: 2900,
          tax_amount: 0,
        }),
        polarOrder({
          id: 'ord_bf_cycle',
          created_at: '2026-08-01T09:00:00.000Z',
          billing_reason: 'subscription_cycle',
          subscription_id: 'sub_bf',
          net_amount: 2900,
          tax_amount: 0,
        }),
      ]
      account.subscriptions = [
        polarSubscription({ id: 'sub_bf' }),
        // Started years before the money window and still paying: part of
        // today's MRR, and only a walk from the epoch finds it.
        polarSubscription({
          id: 'sub_old',
          created_at: '2024-01-01T00:00:00.000000Z',
          started_at: '2024-01-01T00:00:00.000000Z',
          modified_at: '2024-01-01T00:00:05.000000Z',
          amount: 1000,
          prices: fixedPrice(1000),
        }),
      ]

      const first = await sync(target, 'backfill')
      expect(first.completed).toBe(true)
      expect(first.counts).toMatchObject({ observations: 2, invoiceHints: 2, subscriptions: 2 })
      // Orders were listed once: the hints rode on the charges page.
      expect(account.requests.filter((u) => u.pathname === '/v1/orders/')).toHaveLength(1)
      // The subscriptions walk had no lower bound.
      const subscriptionsRequest = account.requests.find((u) => u.pathname === '/v1/subscriptions/')
      expect(subscriptionsRequest?.searchParams.has('started_after')).toBe(false)

      await project()
      expect(await purchaseKinds(siteId, AUGUST)).toEqual({ renewal: [1, 2900] })
      expect(await purchaseKinds(siteId, JULY)).toEqual({ new: [1, 2900] })
      expect(await lifecycleTotals(siteId, AUGUST)).toMatchObject({
        mrr_start_minor: 3900,
        mrr_end_minor: 3900,
        active_end: 2,
      })

      // A second backfill under a later window re-reads the same account and
      // writes nothing: same snapshot time, same hash, so no new version.
      const versions = async () =>
        Promise.all(
          ['sub_bf', 'sub_old'].map(
            async (subscriptionId) =>
              (await readRevenueSubscription(db, { siteId, provider: 'polar', subscriptionId }))
                ?.version,
          ),
        )
      const before = await versions()
      const again = await sync(target, 'backfill', new Date('2026-09-02T00:00:00.000Z'))
      expect(again.counts).toMatchObject({ applied: 0, subscriptions: 2 })
      expect(await versions()).toEqual(before)
      expect((await project()).lifecycle.lifecycleRows).toBe(0)

      // A webhook reports a scheduled cancellation...
      const canceled = polarSubscription({
        id: 'sub_bf',
        cancel_at_period_end: true,
        canceled_at: '2026-08-20T10:00:00.000000Z',
        ends_at: '2026-09-01T09:00:00.000000Z',
        modified_at: '2026-08-20T10:00:00.000000Z',
      })
      expect(
        await deliver(
          credential.webhookToken,
          'bf01',
          'subscription.canceled',
          '2026-08-20T10:00:01.000Z',
          canceled,
        ),
      ).toEqual({ status: 'ok', ledger: 'processed' })

      // ...and then the end itself is MISSED: no `subscription.revoked` ever
      // arrives. The reconcile sweep's canceled-in-window pass lists the
      // subscription with a later `modified_at`, and that replaces the head.
      account.subscriptions = [
        polarSubscription({
          id: 'sub_bf',
          status: 'canceled',
          cancel_at_period_end: true,
          canceled_at: '2026-08-20T10:00:00.000000Z',
          ends_at: '2026-09-01T09:00:00.000000Z',
          ended_at: '2026-09-01T09:00:00.000000Z',
          modified_at: '2026-09-01T09:00:00.000000Z',
        }),
        account.subscriptions[1] as Record<string, unknown>,
      ]
      const swept = await sync(target, 'reconcile', new Date('2026-09-03T00:00:00.000Z'))
      expect(swept.completed).toBe(true)
      const head = await readRevenueSubscription(db, {
        siteId,
        provider: 'polar',
        subscriptionId: 'sub_bf',
      })
      expect(head?.normalized).toMatchObject({
        status: 'canceled',
        ended_at: '2026-09-01T09:00:00.000Z',
      })

      await project()
      // The churn lands on 1 September: sub_bf's 2900 leaves, sub_old's 1000
      // stays.
      expect(
        await lifecycleTotals(siteId, {
          from: '2026-09-01T00:00:00.000Z',
          to: '2026-10-01T00:00:00.000Z',
        }),
      ).toMatchObject({
        mrr_start_minor: 3900,
        mrr_end_minor: 1000,
        churned_mrr_minor: 2900,
        churned_subscriptions: 1,
        active_end: 1,
      })
    }, 120_000)

    it('keeps money syncing when the token cannot read subscriptions', async () => {
      const { siteId, credential } = await connectSite()
      const denied = createPolarRevenueAdapter(async (input) => {
        const url = new URL(String(input))
        if (url.pathname === '/v1/subscriptions/') {
          // A token made before `subscriptions:read` was asked for.
          return new Response(JSON.stringify({ detail: 'insufficient_scope' }), { status: 403 })
        }
        const items =
          url.pathname === '/v1/orders/'
            ? [polarOrder({ id: 'ord_scope', created_at: '2026-08-03T09:00:00.000Z' })]
            : []
        return new Response(JSON.stringify(polarListPage(items)), { status: 200 })
      })
      const { logger, lines } = createCapturedLogger()
      const outcome = await syncAllRevenueResources(
        { db, logger, metrics: NOOP_METRICS },
        {
          target: { siteId, credentialId: credential.id, provider: 'polar', apiKey: API_KEY },
          adapter: denied,
          mode: 'backfill',
          windowStart: new Date('2026-06-01T00:00:00.000Z'),
          windowEnd: WINDOW_END,
          pageSize: 100,
          maxPages: 20,
        },
      )
      // Money is complete and labelled; the lifecycle failure is a warning,
      // and neither the token nor Polar's response body is in it.
      expect(outcome).toMatchObject({ ok: true, counts: { observations: 1, invoiceHints: 1 } })
      const logged = JSON.stringify(lines)
      expect(logged).toContain('revenue_lifecycle_sync_failed')
      expect(logged).not.toContain(API_KEY)
      expect(logged).not.toContain('insufficient_scope')
    })
  })
})
