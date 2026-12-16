import {
  claimDueAlertDeliveries,
  completeAlertTelegramLink,
  countRecentChannelDeliveries,
  createAlertChannel,
  createAlertTelegramLink,
  createDatabase,
  createPool,
  createSiteWithOwner,
  deleteAlertChannel,
  ensureAlertRules,
  listAlertChannels,
  listAlertCharges,
  listAlertEmailRecipients,
  listAlertEvaluationSites,
  listAlertHistory,
  newId,
  purgeSitePostgres,
  readSiteMemberId,
  recordAlert,
  saveAlertRule,
  setAlertEmailOptIn,
  settleAlertDelivery,
  startSiteDeletion,
  writeDeploymentSetting,
  type Database,
} from '@openanalytics/postgres'
import { createCapturedLogger } from '@openanalytics/testkit'
import { Client, type Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { applyPostgresStreams } from '../support/postgres-streams.ts'

/**
 * Migration 0056 (alerts) against a real Postgres.
 *
 * 1. One incident, one alert: the dedupe key holds across inserts.
 * 2. Deliveries are leased once, a lapsed lease is reclaimed, and settling
 *    updates the channel.
 * 3. A Telegram connect code works once, only before it expires, and a second
 *    connect of the same chat reuses its channel.
 * 4. Email goes to opted-in owners and admins only, and an opt-in leaves with
 *    its membership.
 * 5. A charge first seen today but paid a year ago (a provider backfill) is
 *    not news; the invoice hint labels the purchase.
 * 6. Only sites with an enabled channel are evaluated; switching a rule on
 *    re-arms it.
 * 7. Site deletion drops the channels at start and counts every alerts table.
 * 8. The deployment settings accept the Telegram scope.
 */

const CONNECTION_STRING = process.env['TEST_POSTGRES_URL']
const describeIfPostgres = CONNECTION_STRING ? describe : describe.skip
const CIPHERTEXT = 'k1.bm9uY2U=.Y2lwaGVydGV4dA=='

describeIfPostgres('alerts (migration 0056)', () => {
  const connectionString = CONNECTION_STRING as string
  const schemaName = `alerts_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let pool: Pool
  let db: Database
  let ownerId: string

  const makeUser = async (): Promise<string> => {
    const id = newId()
    await pool.query(
      `INSERT INTO users (id, name, email, email_verified) VALUES ($1, 'U', $2, true)`,
      [id, `${id}@example.com`],
    )
    return id
  }

  const makeSite = async (): Promise<string> => {
    const { siteId } = await createSiteWithOwner(db, {
      slug: `s-${newId()}`,
      name: 'Shop',
      ownerUserId: ownerId,
    })
    return siteId
  }

  const addMember = async (siteId: string, role: 'admin' | 'viewer'): Promise<string> => {
    const userId = await makeUser()
    await pool.query(
      `INSERT INTO site_members (id, site_id, user_id, role) VALUES ($1, $2, $3, $4)`,
      [newId(), siteId, userId, role],
    )
    return userId
  }

  const telegramChannel = async (siteId: string, includeRevenue = false) => {
    const created = await createAlertChannel(db, {
      siteId,
      kind: 'telegram',
      label: 'Growth',
      includeRevenue,
      encrypt: () => ({ stored: CIPHERTEXT, keyVersion: 'k1' }),
      detail: { chat_type: 'supergroup' },
      actorUserId: ownerId,
    })
    if (!created.ok) throw new Error(created.conflict)
    return created.channel
  }

  beforeAll(async () => {
    const admin = new Client({ connectionString })
    await admin.connect()
    try {
      await admin.query(`CREATE SCHEMA ${schemaName}`)
    } finally {
      await admin.end()
    }
    const url = new URL(connectionString)
    url.searchParams.set('options', `-c search_path=${schemaName}`)
    const scoped = url.toString()
    const { logger } = createCapturedLogger()
    await applyPostgresStreams({ connectionString: scoped, logger })
    pool = createPool(scoped)
    db = createDatabase(pool)
    ownerId = await makeUser()
  }, 120_000)

  afterAll(async () => {
    await pool?.end()
    const admin = new Client({ connectionString })
    await admin.connect()
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`)
    } finally {
      await admin.end()
    }
  })

  it('records one alert per incident, with a pending delivery per channel', async () => {
    const siteId = await makeSite()
    const channel = await telegramChannel(siteId)
    const input = {
      siteId,
      event: 'tracking_stopped',
      dedupeKey: 'tracking_stopped:2026-12-16T05:00:00.000Z',
      title: 'Tracking stopped',
      payload: { hours: 7 },
      isRevenue: false,
      channels: [{ id: channel.id, kind: channel.kind, label: channel.label }],
    }
    const first = await recordAlert(db, input)
    const second = await recordAlert(db, input)
    expect(first).not.toBeNull()
    expect(second).toBeNull()
    const history = await listAlertHistory(db, { siteId, includeRevenue: true, limit: 10 })
    expect(history).toHaveLength(1)
    expect(history[0]?.deliveries).toMatchObject([
      { status: 'pending', channelKind: 'telegram', channelLabel: 'Growth' },
    ])
  })

  it('leases a delivery once, reclaims a lapsed lease, and settles onto the channel', async () => {
    const siteId = await makeSite()
    const channel = await telegramChannel(siteId)
    await recordAlert(db, {
      siteId,
      event: 'test',
      dedupeKey: `test:${newId()}`,
      title: 'Test alert',
      payload: {},
      isRevenue: false,
      channels: [{ id: channel.id, kind: channel.kind, label: channel.label }],
    })
    const now = new Date(Date.now() + 1000)
    const claimed = (await claimDueAlertDeliveries(db, { now, limit: 50, leaseMs: 60_000 })).filter(
      (d) => d.siteId === siteId,
    )
    expect(claimed).toHaveLength(1)
    expect(claimed[0]).toMatchObject({ event: 'test', siteName: 'Shop', attempts: 1 })
    expect(claimed[0]?.channel?.encryptedSecret).toBe(CIPHERTEXT)
    const again = (await claimDueAlertDeliveries(db, { now, limit: 50, leaseMs: 60_000 })).filter(
      (d) => d.siteId === siteId,
    )
    expect(again).toHaveLength(0)
    // The worker died: two minutes later the lease has lapsed.
    const later = new Date(now.getTime() + 120_000)
    const reclaimed = (
      await claimDueAlertDeliveries(db, { now: later, limit: 50, leaseMs: 60_000 })
    ).filter((d) => d.siteId === siteId)
    expect(reclaimed).toHaveLength(1)
    expect(reclaimed[0]?.attempts).toBe(2)

    await settleAlertDelivery(db, {
      deliveryId: reclaimed[0]?.id ?? '',
      channelId: channel.id,
      now: later,
      result: { status: 'delivered' },
    })
    expect(
      await countRecentChannelDeliveries(db, channel.id, new Date(later.getTime() - 1000)),
    ).toBe(1)
    const [stored] = (await listAlertChannels(db, siteId)).filter((c) => c.id === channel.id)
    expect(stored?.lastDeliveredAt).not.toBeNull()
  })

  it('uses a connect code once, before it expires, and reuses the channel of a chat already connected', async () => {
    const siteId = await makeSite()
    const now = new Date()
    await createAlertTelegramLink(db, {
      siteId,
      codeHash: 'hash-1',
      includeRevenue: true,
      expiresAt: new Date(now.getTime() + 60_000),
    })
    await createAlertTelegramLink(db, {
      siteId,
      codeHash: 'hash-expired',
      includeRevenue: false,
      expiresAt: new Date(now.getTime() - 1),
    })
    const complete = (codeHash: string, existing: string | null = null) =>
      completeAlertTelegramLink(db, {
        codeHash,
        now,
        chat: { label: 'Growth', type: 'supergroup' },
        findExisting: () => existing,
        encrypt: () => ({ stored: CIPHERTEXT, keyVersion: 'k1' }),
      })
    expect(await complete('hash-expired')).toEqual({ ok: false, reason: 'unknown_code' })
    const done = await complete('hash-1')
    expect(done).toMatchObject({ ok: true, siteId, reused: false })
    expect(await complete('hash-1')).toEqual({ ok: false, reason: 'unknown_code' })
    const channels = await listAlertChannels(db, siteId)
    expect(channels).toHaveLength(1)
    expect(channels[0]).toMatchObject({ kind: 'telegram', label: 'Growth', includeRevenue: true })

    await createAlertTelegramLink(db, {
      siteId,
      codeHash: 'hash-2',
      includeRevenue: false,
      expiresAt: new Date(now.getTime() + 60_000),
    })
    const reused = await complete('hash-2', channels[0]?.id ?? null)
    expect(reused).toMatchObject({ ok: true, reused: true, channelId: channels[0]?.id })
    expect(await listAlertChannels(db, siteId)).toHaveLength(1)
  })

  it('emails opted-in owners and admins only, and drops an opt-in with its membership', async () => {
    const siteId = await makeSite()
    const adminId = await addMember(siteId, 'admin')
    const viewerId = await addMember(siteId, 'viewer')
    for (const userId of [ownerId, adminId, viewerId]) {
      const memberId = await readSiteMemberId(db, { siteId, userId })
      await setAlertEmailOptIn(db, { siteId, memberId: memberId ?? '', subscribed: true })
    }
    const recipients = await listAlertEmailRecipients(db, siteId)
    expect(recipients.map((r) => r.role).sort()).toEqual(['admin', 'owner'])
    await pool.query(`DELETE FROM site_members WHERE site_id = $1 AND user_id = $2`, [
      siteId,
      adminId,
    ])
    expect((await listAlertEmailRecipients(db, siteId)).map((r) => r.role)).toEqual(['owner'])
  })

  it('keeps a backfilled charge out, and labels a charge by its invoice hint', async () => {
    const siteId = await makeSite()
    const now = new Date()
    const insertCharge = async (objectId: string, occurredAt: Date, subscriptionId = '') => {
      await pool.query(
        `INSERT INTO revenue_objects (id, site_id, provider, object_id, object_kind, snapshot_at, payload_hash, normalized, first_seen_at)
         VALUES ($1, $2, 'stripe', $3, 'charge', $4, 'h', $5, now())`,
        [
          newId(),
          siteId,
          objectId,
          occurredAt,
          JSON.stringify({
            object_kind: 'charge',
            status: 'succeeded',
            livemode: true,
            currency: 'usd',
            gross_minor: 4900,
            fee_minor: 0,
            fee_currency: '',
            net_minor: 4900,
            occurred_at: occurredAt.toISOString(),
            parent_object_id: '',
            order_id: `pi_${objectId}`,
            checkout_session_id: '',
            client_reference_id: '',
            subscription_id: subscriptionId,
            product_id: 'prod_1',
            product_name: 'Pro',
            customer_id: 'cus_1',
          }),
        ],
      )
    }
    await insertCharge('ch_new', new Date(now.getTime() - 60_000), 'sub_1')
    await insertCharge('ch_old', new Date('2025-06-01T00:00:00Z'))
    await pool.query(
      `INSERT INTO revenue_invoices (id, site_id, provider, invoice_id, subscription_id, billing_reason, order_id, charge_id, occurred_at)
       VALUES ($1, $2, 'stripe', 'in_1', 'sub_1', 'subscription_create', 'pi_ch_new', '', now())`,
      [newId(), siteId],
    )
    const facts = await listAlertCharges(db, {
      siteId,
      since: new Date(now.getTime() - 3_600_000),
      seenBefore: new Date(now.getTime() + 60_000),
      occurredAfter: new Date(now.getTime() - 48 * 3_600_000),
      limit: 10,
    })
    expect(facts.map((f) => f.objectId)).toEqual(['ch_new'])
    expect(facts[0]).toMatchObject({
      hasInvoice: true,
      billingReason: 'subscription_create',
      invoiceSubscriptionId: 'sub_1',
      grossMinor: 4900,
      productName: 'Pro',
    })
  })

  it('evaluates only sites with an enabled channel, and re-arms a rule switched on', async () => {
    const quiet = await makeSite()
    const loud = await makeSite()
    const channel = await telegramChannel(loud)
    const ids = (await listAlertEvaluationSites(db)).map((s) => s.id)
    expect(ids).toContain(loud)
    expect(ids).not.toContain(quiet)

    const rules = await ensureAlertRules(db, loud, [
      { kind: 'goal', enabled: false, settings: { events: [] } },
    ])
    const armed = rules.find((r) => r.kind === 'goal')?.armedAt
    const later = new Date((armed?.getTime() ?? 0) + 3_600_000)
    const saved = await saveAlertRule(db, {
      siteId: loud,
      kind: 'goal',
      enabled: true,
      settings: { events: ['signup'] },
      channelIds: [channel.id],
      actorUserId: ownerId,
      now: later,
    })
    expect(saved.armedAt.toISOString()).toBe(later.toISOString())
    expect(saved.channelIds).toEqual([channel.id])
    // A default written later never overwrites a rule somebody saved.
    const again = await ensureAlertRules(db, loud, [{ kind: 'goal', enabled: false, settings: {} }])
    expect(again.find((r) => r.kind === 'goal')?.enabled).toBe(true)

    await deleteAlertChannel(db, { siteId: loud, channelId: channel.id, actorUserId: ownerId })
    expect((await listAlertEvaluationSites(db)).map((s) => s.id)).not.toContain(loud)
  })

  it('drops the channels when a deletion starts, and counts every alerts table in the purge', async () => {
    const siteId = await makeSite()
    const channel = await telegramChannel(siteId)
    await ensureAlertRules(db, siteId, [{ kind: 'summary', enabled: true, settings: {} }])
    const memberId = await readSiteMemberId(db, { siteId, userId: ownerId })
    await setAlertEmailOptIn(db, { siteId, memberId: memberId ?? '', subscribed: true })
    await createAlertTelegramLink(db, {
      siteId,
      codeHash: `h-${newId()}`,
      includeRevenue: false,
      expiresAt: new Date(Date.now() + 60_000),
    })
    await recordAlert(db, {
      siteId,
      event: 'test',
      dedupeKey: 'test:1',
      title: 'Test alert',
      payload: {},
      isRevenue: false,
      channels: [{ id: channel.id, kind: channel.kind, label: channel.label }],
    })

    await startSiteDeletion(db, { siteId, requestedByUserId: ownerId })
    expect(await listAlertChannels(db, siteId)).toHaveLength(0)
    const refused = await createAlertChannel(db, {
      siteId,
      kind: 'email',
      label: 'Email',
      includeRevenue: true,
      actorUserId: ownerId,
    })
    expect(refused).toEqual({ ok: false, conflict: 'site_unavailable' })

    const purged = await purgeSitePostgres(db, { siteId })
    expect(purged.deleted['alert_channels']).toBe(0)
    expect(purged.deleted['alert_telegram_links']).toBe(0)
    expect(purged.deleted['alert_rules']).toBe(1)
    expect(purged.deleted['alert_email_recipients']).toBe(1)
    expect(purged.deleted['alert_events']).toBe(1)
    expect(purged.deleted['alert_deliveries']).toBe(1)
  })

  it('stores a Telegram bot in the deployment settings', async () => {
    const stored = await writeDeploymentSetting(db, {
      scope: 'telegram',
      settings: { bot_username: 'oa_alerts_bot' },
      encryptedSecret: CIPHERTEXT,
      keyVersion: 'k1',
      secretLast4: 'abcd',
      updatedByUserId: ownerId,
    })
    expect(stored.settings).toEqual({ bot_username: 'oa_alerts_bot' })
  })

  it('refuses a channel with no secret, unless it is email, and a second email channel', async () => {
    const siteId = await makeSite()
    await expect(
      pool.query(
        `INSERT INTO alert_channels (id, site_id, kind, label) VALUES ($1, $2, 'webhook', 'x')`,
        [newId(), siteId],
      ),
    ).rejects.toThrow(/alert_channels_secret_check/)
    const first = await createAlertChannel(db, {
      siteId,
      kind: 'email',
      label: 'Email',
      includeRevenue: true,
      actorUserId: ownerId,
    })
    expect(first.ok).toBe(true)
    const second = await createAlertChannel(db, {
      siteId,
      kind: 'email',
      label: 'Email',
      includeRevenue: true,
      actorUserId: ownerId,
    })
    expect(second).toEqual({ ok: false, conflict: 'email_exists' })
  })
})
