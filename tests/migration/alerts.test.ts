import {
  acquireTelegramPollerLease,
  alertFactCursorAt,
  authorizeAlertEmail,
  backfillAlertRuleDefaults,
  claimDueAlertRules,
  claimNextAlertDelivery,
  commitAlertRuleEvaluation,
  completeAlertTelegramLink,
  createAlertChannel,
  createAlertTelegramLink,
  createDatabase,
  createPool,
  createSiteWithOwner,
  deleteAlertChannel,
  listAlertChannels,
  listAlertCharges,
  listAlertChargesByKey,
  listAlertEmailRecipients,
  listAlertHistory,
  listAlertRules,
  listAlertSubscriptions,
  newId,
  purgeSitePostgres,
  readAlertBacklog,
  readSiteMemberId,
  reclaimExpiredAlertDeliveries,
  recordAlert,
  releaseTelegramPollerLease,
  saveAlertRule,
  saveTelegramUpdateOffset,
  setAlertEmailOptIn,
  setTelegramBotCooldown,
  settleAlertDelivery,
  settleAlertEmailRecipient,
  startSiteDeletion,
  updateAlertChannel,
  writeDeploymentSetting,
  type AlertChannelRecord,
  type Database,
} from '@openanalytics/postgres'
import { createCapturedLogger } from '@openanalytics/testkit'
import { Client, type Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createAlertsDeliveryStore,
  deliverAlertsOnce,
} from '../../apps/worker/src/alerts/deliver.ts'
import {
  createAlertsEvaluatorStore,
  evaluateAlertsOnce,
} from '../../apps/worker/src/alerts/evaluate.ts'
import { applyPostgresStreams } from '../support/postgres-streams.ts'

/**
 * Migration 0057 (alerts) against a real Postgres.
 *
 * 1. One incident, one alert: the dedupe key holds across inserts.
 * 2. A delivery is claimed one at a time under a token; a lapsed lease is
 *    reclaimed and the stale worker's settle writes nothing.
 * 3. A channel's hourly capacity is reserved at the claim, and a Telegram chat
 *    and bot are paced by cooldowns every worker shares.
 * 4. A Telegram connect code works once, is idempotent for the chat that used
 *    it, and a second connect of the same chat reuses its channel.
 * 5. One poller per bot, its offset keyed by the bot and fenced by the lease.
 * 6. Email is reauthorized at the transport and counted per recipient.
 * 7. Revenue facts are read by keyset cursor: 101 charges under one timestamp
 *    are all read, once, across restarts.
 * 8. Rules get their defaults with the first channel, are claimed in bounded
 *    batches, and commit alerts and state in one transaction or not at all.
 * 9. Where a revenue-enabled channel sends is changed by an owner only,
 *    decided against the locked row.
 * 10. Site deletion drops the channels at start and counts every alerts table.
 * 11. The worker's own loops against the real store: a backlog of 101 charges
 *     drains across a restart, and a real failed statement reaches the log as
 *     a category with none of its parameters.
 */

const CONNECTION_STRING = process.env['TEST_POSTGRES_URL']
const describeIfPostgres = CONNECTION_STRING ? describe : describe.skip
const CIPHERTEXT = 'k1.bm9uY2U=.Y2lwaGVydGV4dA=='

describeIfPostgres('alerts (migration 0057)', () => {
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

  /** A live payment-provider connection, as the revenue rule looks for one. */
  const connectProvider = async (siteId: string): Promise<void> => {
    await pool.query(
      `INSERT INTO revenue_credentials
         (id, site_id, provider, encrypted_api_key, key_version, api_key_last4, webhook_token, created_by_user_id)
       VALUES ($1, $2, 'stripe', $3, 'k1', '4242', $4, $5)`,
      [newId(), siteId, CIPHERTEXT, `whk_${newId()}`, ownerId],
    )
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

  const PACE = { private: 1_000, group: 3_000 }
  const claim = (siteId: string, now: Date, hourlyLimit = 30) =>
    claimNextAlertDelivery(db, { now, leaseMs: 60_000, hourlyLimit, telegramPaceMs: PACE, siteId })

  const webhookChannel = async (siteId: string, includeRevenue = false) => {
    const created = await createAlertChannel(db, {
      siteId,
      kind: 'webhook',
      label: 'hooks.example.com',
      includeRevenue,
      encrypt: () => ({ stored: CIPHERTEXT, keyVersion: 'k1' }),
      detail: { host: 'hooks.example.com' },
      actorUserId: ownerId,
    })
    if (!created.ok) throw new Error(created.conflict)
    return created.channel
  }

  const queueAlert = async (
    siteId: string,
    channel: AlertChannelRecord,
    event = 'tracking_stopped',
    occurredAt?: Date,
  ) => {
    const saved = await recordAlert(db, {
      siteId,
      event,
      dedupeKey: `${event}:${newId()}`,
      title: 'An alert',
      payload: {},
      isRevenue: false,
      ...(occurredAt ? { occurredAt } : {}),
      channels: [{ id: channel.id, kind: channel.kind, label: channel.label }],
    })
    if (saved === null) throw new Error('not recorded')
    return saved.alertId
  }

  const deliveryRow = async (alertId: string) => {
    const result = await pool.query<{
      status: string
      attempts: number
      last_error: string | null
      claim_token: string | null
    }>(
      `SELECT status, attempts, last_error, claim_token FROM alert_deliveries WHERE alert_id = $1`,
      [alertId],
    )
    return result.rows[0]
  }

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

  it('claims one delivery at a time, and a stale worker cannot overwrite a newer success', async () => {
    const siteId = await makeSite()
    const channel = await webhookChannel(siteId)
    const alertId = await queueAlert(siteId, channel)
    const now = new Date(Date.now() + 1000)

    const first = await claim(siteId, now)
    if (first?.kind !== 'claimed') throw new Error('expected a claim')
    expect(first.delivery).toMatchObject({
      event: 'tracking_stopped',
      siteName: 'Shop',
      attempts: 1,
    })
    expect(first.delivery.channel?.encryptedSecret).toBe(CIPHERTEXT)
    // Nothing else is due, and the one that is is leased.
    expect(await claim(siteId, now)).toBeNull()

    // Worker A stalls past its lease. Worker B reclaims, sends and succeeds.
    const later = new Date(now.getTime() + 120_000)
    expect(await reclaimExpiredAlertDeliveries(db, later)).toBeGreaterThanOrEqual(1)
    const second = await claim(siteId, later)
    if (second?.kind !== 'claimed') throw new Error('expected a reclaim')
    expect(second.delivery.attempts).toBe(2)
    expect(second.delivery.claimToken).not.toBe(first.delivery.claimToken)
    expect(
      await settleAlertDelivery(db, {
        deliveryId: second.delivery.id,
        claimToken: second.delivery.claimToken,
        channelId: channel.id,
        now: later,
        result: { status: 'delivered' },
      }),
    ).toBe(true)

    // Worker A finally comes back with a timeout. It settled by id alone
    // before, and turned the delivered row back into a pending retry.
    expect(
      await settleAlertDelivery(db, {
        deliveryId: first.delivery.id,
        claimToken: first.delivery.claimToken,
        channelId: channel.id,
        now: new Date(later.getTime() + 1000),
        result: {
          status: 'retry',
          error: 'webhook_timeout',
          nextAttemptAt: new Date(later.getTime() + 31_000),
        },
      }),
    ).toBe(false)
    expect(await deliveryRow(alertId)).toMatchObject({
      status: 'delivered',
      attempts: 2,
      last_error: null,
      claim_token: null,
    })
    const [stored] = (await listAlertChannels(db, siteId)).filter((c) => c.id === channel.id)
    expect(stored?.lastDeliveredAt).not.toBeNull()
    expect(stored?.lastError).toBeNull()
  })

  it('reserves a channel’s hourly capacity at the claim, under concurrency', async () => {
    const siteId = await makeSite()
    const channel = await webhookChannel(siteId)
    const now = new Date(Date.now() + 1000)
    for (let i = 0; i < 4; i += 1) await queueAlert(siteId, channel)
    // Four workers at once, a ceiling of two: none has *delivered* yet, so a
    // count of delivered rows would have let all four through.
    const results = await Promise.all([0, 1, 2, 3].map(() => claim(siteId, now, 2)))
    const kinds = results.map((r) => r?.kind ?? 'none')
    expect(kinds.filter((kind) => kind === 'claimed')).toHaveLength(2)
    const rows = await pool.query<{ status: string; n: string }>(
      `SELECT status, count(*)::text AS n FROM alert_deliveries WHERE site_id = $1 GROUP BY status`,
      [siteId],
    )
    const byStatus = Object.fromEntries(rows.rows.map((row) => [row.status, Number(row.n)]))
    expect(byStatus['sending']).toBe(2)
    // Whatever was looked at beyond the ceiling is suppressed, never sent.
    for (;;) {
      const next = await claim(siteId, now, 2)
      if (next === null) break
      expect(next.kind).toBe('suppressed')
    }
    const after = await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM alert_deliveries
        WHERE site_id = $1 AND status = 'suppressed' AND last_error = 'rate_limited'`,
      [siteId],
    )
    expect(Number(after.rows[0]?.n)).toBe(2)

    // A test send is exempt from the ceiling.
    await queueAlert(siteId, channel, 'test')
    expect((await claim(siteId, now, 2))?.kind).toBe('claimed')
  })

  it('paces a Telegram chat and carries a flood wait to every delivery of it', async () => {
    const siteId = await makeSite()
    const group = await telegramChannel(siteId)
    const now = new Date(Date.now() + 1000)
    await queueAlert(siteId, group, 'tracking_stopped', now)
    await queueAlert(siteId, group, 'tracking_stopped', now)

    const first = await claim(siteId, now)
    if (first?.kind !== 'claimed') throw new Error('expected a claim')
    // A group takes at most twenty a minute: the next one waits three seconds.
    expect(await claim(siteId, new Date(now.getTime() + 2_000))).toBeNull()

    // Telegram answers 429, retry after 40s: the channel carries the wait.
    const failedAt = new Date(now.getTime() + 2_500)
    await settleAlertDelivery(db, {
      deliveryId: first.delivery.id,
      claimToken: first.delivery.claimToken,
      channelId: group.id,
      now: failedAt,
      result: {
        status: 'retry',
        error: 'rate_limited',
        nextAttemptAt: new Date(failedAt.getTime() + 40_000),
      },
      channelCooldownUntil: new Date(failedAt.getTime() + 40_000),
    })
    // The *other* pending delivery of the chat does not go and find out too.
    expect(await claim(siteId, new Date(now.getTime() + 10_000))).toBeNull()
    expect((await claim(siteId, new Date(failedAt.getTime() + 40_001)))?.kind).toBe('claimed')

    // A bot-wide pause stops every Telegram claim, and no other kind.
    const other = await makeSite()
    const chat = await telegramChannel(other)
    const hook = await webhookChannel(other)
    const t = new Date(now.getTime() + 600_000)
    await queueAlert(other, chat, 'tracking_stopped', t)
    await queueAlert(other, hook, 'tracking_stopped', t)
    await setTelegramBotCooldown(db, {
      botId: '700000001',
      until: new Date(t.getTime() + 5_000),
      now: t,
    })
    const during = await claim(other, t)
    expect(during?.kind === 'claimed' ? during.delivery.channel?.kind : null).toBe('webhook')
    expect(await claim(other, new Date(t.getTime() + 1_000))).toBeNull()
    const afterPause = await claim(other, new Date(t.getTime() + 5_001))
    expect(afterPause?.kind === 'claimed' ? afterPause.delivery.channel?.kind : null).toBe(
      'telegram',
    )
  })

  it('uses a connect code once, answers the same chat again, and reuses a connected chat', async () => {
    const siteId = await makeSite()
    const now = new Date()
    await createAlertTelegramLink(db, {
      siteId,
      codeHash: `hash-1-${siteId}`,
      includeRevenue: true,
      expiresAt: new Date(now.getTime() + 60_000),
    })
    await createAlertTelegramLink(db, {
      siteId,
      codeHash: `hash-expired-${siteId}`,
      includeRevenue: false,
      expiresAt: new Date(now.getTime() - 1),
    })
    // `chat` stands for the decrypt-and-compare the worker does.
    const complete = (codeHash: string, chatChannelId: string | null = null) =>
      completeAlertTelegramLink(db, {
        codeHash: `${codeHash}-${siteId}`,
        now,
        chat: { label: 'Growth', type: 'supergroup' },
        findExisting: (channels) =>
          channels.find((channel) => channel.id === chatChannelId)?.id ?? null,
        encrypt: () => ({ stored: CIPHERTEXT, keyVersion: 'k1' }),
      })
    expect(await complete('hash-expired')).toEqual({ ok: false, reason: 'unknown_code' })
    const done = await complete('hash-1')
    expect(done).toMatchObject({ ok: true, siteId, reused: false, already: false })
    const channels = await listAlertChannels(db, siteId)
    expect(channels).toHaveLength(1)
    expect(channels[0]).toMatchObject({ kind: 'telegram', label: 'Growth', includeRevenue: true })
    const channelId = channels[0]?.id ?? ''

    // The update is delivered again (the worker died before acknowledging it):
    // the same chat gets the same answer and nothing is written twice.
    expect(await complete('hash-1', channelId)).toMatchObject({
      ok: true,
      channelId,
      already: true,
    })
    // Somebody else presenting the used code is refused.
    expect(await complete('hash-1')).toEqual({ ok: false, reason: 'unknown_code' })
    expect(await listAlertChannels(db, siteId)).toHaveLength(1)
    const audits = await pool.query(
      `SELECT 1 FROM audit_logs WHERE site_id = $1 AND action = 'site.alerts.channel_added'`,
      [siteId],
    )
    expect(audits.rowCount).toBe(1)

    await createAlertTelegramLink(db, {
      siteId,
      codeHash: `hash-2-${siteId}`,
      includeRevenue: false,
      expiresAt: new Date(now.getTime() + 60_000),
    })
    const reused = await complete('hash-2', channelId)
    expect(reused).toMatchObject({ ok: true, reused: true, channelId, already: false })
    expect(await listAlertChannels(db, siteId)).toHaveLength(1)
  })

  it('elects one poller per bot and keys the offset by the bot', async () => {
    const botId = String(800_000_000 + Math.floor(Math.random() * 1e6))
    const now = new Date()
    const lease = (pollerId: string, at: Date, bot = botId) =>
      acquireTelegramPollerLease(db, { botId: bot, pollerId, now: at, leaseMs: 60_000 })

    expect(await lease('worker-a', now)).toEqual({ offset: null, offsetUpdatedAt: null })
    // A second replica is refused while the lease holds; the holder renews.
    expect(await lease('worker-b', new Date(now.getTime() + 1_000))).toBeNull()
    expect(await lease('worker-a', new Date(now.getTime() + 2_000))).not.toBeNull()
    expect(
      await saveTelegramUpdateOffset(db, { botId, pollerId: 'worker-a', offset: 501, now }),
    ).toBe(true)
    // Not the holder: its offset is not written.
    expect(
      await saveTelegramUpdateOffset(db, { botId, pollerId: 'worker-b', offset: 9, now }),
    ).toBe(false)

    // The holder dies; after the lease lapses another replica takes over and
    // resumes from the durable offset.
    const takeover = await lease('worker-b', new Date(now.getTime() + 120_000))
    expect(takeover).toMatchObject({ offset: 501 })
    expect(takeover?.offsetUpdatedAt?.toISOString()).toBe(now.toISOString())
    expect(
      await saveTelegramUpdateOffset(db, { botId, pollerId: 'worker-a', offset: 777, now }),
    ).toBe(false)

    // A different bot (the operator replaced the token) starts from nothing.
    const replaced = String(Number(botId) + 1)
    expect(await lease('worker-b', now, replaced)).toEqual({ offset: null, offsetUpdatedAt: null })

    await releaseTelegramPollerLease(db, { botId, pollerId: 'worker-b' })
    expect(await lease('worker-c', new Date(now.getTime() + 121_000))).toMatchObject({
      offset: 501,
    })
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

  it('reauthorizes a queued email at the transport', async () => {
    const siteId = await makeSite()
    const created = await createAlertChannel(db, {
      siteId,
      kind: 'email',
      label: 'Email',
      includeRevenue: true,
      actorUserId: ownerId,
    })
    if (!created.ok) throw new Error(created.conflict)
    const secondOwner = await makeUser()
    await pool.query(
      `INSERT INTO site_members (id, site_id, user_id, role) VALUES ($1, $2, $3, 'owner')`,
      [newId(), siteId, secondOwner],
    )
    const adminId = await addMember(siteId, 'admin')
    const member = async (userId: string) => (await readSiteMemberId(db, { siteId, userId })) ?? ''
    for (const userId of [secondOwner, adminId]) {
      await setAlertEmailOptIn(db, { siteId, memberId: await member(userId), subscribed: true })
    }
    const ask = async (userId: string, revenue: boolean) =>
      authorizeAlertEmail(db, { siteId, memberId: await member(userId), revenue })

    expect(await ask(secondOwner, true)).toBe(`${secondOwner}@example.com`)
    expect(await ask(adminId, false)).toBe(`${adminId}@example.com`)
    // An admin never gets a message that carries revenue.
    expect(await ask(adminId, true)).toBeNull()
    // The address is read now, not when the mail was queued.
    await pool.query(`UPDATE users SET email = 'moved@example.com' WHERE id = $1`, [secondOwner])
    expect(await ask(secondOwner, true)).toBe('moved@example.com')
    // Demoted between queue and send: the revenue mail is dropped.
    await pool.query(`UPDATE site_members SET role = 'admin' WHERE site_id = $1 AND user_id = $2`, [
      siteId,
      secondOwner,
    ])
    expect(await ask(secondOwner, true)).toBeNull()
    expect(await ask(secondOwner, false)).toBe('moved@example.com')
    // Demoted to viewer: nothing at all.
    await pool.query(
      `UPDATE site_members SET role = 'viewer' WHERE site_id = $1 AND user_id = $2`,
      [siteId, secondOwner],
    )
    expect(await ask(secondOwner, false)).toBeNull()
    // Opted out.
    await setAlertEmailOptIn(db, { siteId, memberId: await member(adminId), subscribed: false })
    expect(await ask(adminId, false)).toBeNull()
    // The channel was paused.
    await setAlertEmailOptIn(db, { siteId, memberId: await member(adminId), subscribed: true })
    expect(await ask(adminId, false)).not.toBeNull()
    await updateAlertChannel(db, {
      siteId,
      channelId: created.channel.id,
      enabled: false,
      actorUserId: ownerId,
      actorIsOwner: true,
    })
    expect(await ask(adminId, false)).toBeNull()
  })

  it('shows email as queued until the transport has dealt with every recipient', async () => {
    const siteId = await makeSite()
    const created = await createAlertChannel(db, {
      siteId,
      kind: 'email',
      label: 'Email',
      includeRevenue: true,
      actorUserId: ownerId,
    })
    if (!created.ok) throw new Error(created.conflict)
    const now = new Date(Date.now() + 1000)
    const queue = async (recipients: number) => {
      const alertId = await queueAlert(siteId, created.channel)
      const claimed = await claim(siteId, now)
      if (claimed?.kind !== 'claimed') throw new Error('expected a claim')
      await settleAlertDelivery(db, {
        deliveryId: claimed.delivery.id,
        claimToken: claimed.delivery.claimToken,
        channelId: created.channel.id,
        now,
        result: { status: 'queued', recipients },
      })
      return { alertId, deliveryId: claimed.delivery.id }
    }
    const historyOf = async (alertId: string) =>
      (await listAlertHistory(db, { siteId, includeRevenue: true, limit: 50 })).find(
        (item) => item.id === alertId,
      )?.deliveries[0]

    const a = await queue(2)
    expect(await historyOf(a.alertId)).toMatchObject({
      status: 'queued',
      recipients: 2,
      recipientsDelivered: 0,
      deliveredAt: null,
    })
    const [m1, m2] = [newId(), newId()]
    const settle = (
      deliveryId: string,
      memberId: string,
      outcome: 'delivered' | 'dropped' | 'failed',
    ) => settleAlertEmailRecipient(db, { deliveryId, memberId, outcome, now })
    await settle(a.deliveryId, m1, 'delivered')
    // The outbox handed the same message out twice: counted once.
    await settle(a.deliveryId, m1, 'delivered')
    expect(await historyOf(a.alertId)).toMatchObject({ status: 'queued', recipientsDelivered: 1 })
    await settle(a.deliveryId, m2, 'dropped')
    const done = await historyOf(a.alertId)
    expect(done).toMatchObject({ status: 'delivered', recipients: 2, recipientsDelivered: 1 })
    expect(done?.deliveredAt).not.toBeNull()

    // The email drain can be quicker than the delivery drain: it takes the
    // message the moment it is in the outbox, before the delivery is marked
    // queued. That outcome is kept and counted, not lost.
    const racedAlert = await queueAlert(siteId, created.channel)
    const raced = await claim(siteId, now)
    if (raced?.kind !== 'claimed') throw new Error('expected a claim')
    await settle(raced.delivery.id, m1, 'delivered')
    expect(await historyOf(racedAlert)).toMatchObject({ status: 'sending' })
    await settleAlertDelivery(db, {
      deliveryId: raced.delivery.id,
      claimToken: raced.delivery.claimToken,
      channelId: created.channel.id,
      now,
      result: { status: 'queued', recipients: 1 },
    })
    expect(await historyOf(racedAlert)).toMatchObject({
      status: 'delivered',
      recipients: 1,
      recipientsDelivered: 1,
    })

    // Everybody left before it was sent: suppressed, not delivered.
    const b = await queue(1)
    await settle(b.deliveryId, m1, 'dropped')
    expect(await historyOf(b.alertId)).toMatchObject({
      status: 'suppressed',
      lastError: 'no_recipients',
      recipientsDelivered: 0,
    })
    // The relay refused it for good: failed.
    const c = await queue(1)
    await settle(c.deliveryId, m1, 'failed')
    expect(await historyOf(c.alertId)).toMatchObject({
      status: 'failed',
      lastError: 'email_failed',
    })
  })

  it('records email that went nowhere as such: no transport, or alerts switched off', async () => {
    const siteId = await makeSite()
    const created = await createAlertChannel(db, {
      siteId,
      kind: 'email',
      label: 'Email',
      includeRevenue: true,
      actorUserId: ownerId,
    })
    if (!created.ok) throw new Error(created.conflict)
    const now = new Date(Date.now() + 1000)
    const claimOne = async () => {
      const alertId = await queueAlert(siteId, created.channel)
      const claimed = await claim(siteId, now)
      if (claimed?.kind !== 'claimed') throw new Error('expected a claim')
      return { alertId, delivery: claimed.delivery }
    }
    const markQueued = (delivery: { id: string; claimToken: string }, recipients: number) =>
      settleAlertDelivery(db, {
        deliveryId: delivery.id,
        claimToken: delivery.claimToken,
        channelId: created.channel.id,
        now,
        result: { status: 'queued', recipients },
      })
    const historyOf = async (alertId: string) =>
      (await listAlertHistory(db, { siteId, includeRevenue: true, limit: 50 })).find(
        (item) => item.id === alertId,
      )?.deliveries[0]
    const channelError = async () =>
      (await listAlertChannels(db, siteId)).find((c) => c.id === created.channel.id)?.lastError
    const member = newId()

    // No mail transport on this install: failed, and the channel says why.
    const a = await claimOne()
    await markQueued(a.delivery, 1)
    await settleAlertEmailRecipient(db, {
      deliveryId: a.delivery.id,
      memberId: member,
      outcome: 'not_configured',
      now,
    })
    expect(await historyOf(a.alertId)).toMatchObject({
      status: 'failed',
      lastError: 'email_not_configured',
      recipientsDelivered: 0,
      deliveredAt: null,
    })
    expect(await channelError()).toBe('email_not_configured')

    // The same, when the email drain was quicker than the delivery drain.
    const b = await claimOne()
    await settleAlertEmailRecipient(db, {
      deliveryId: b.delivery.id,
      memberId: member,
      outcome: 'not_configured',
      now,
    })
    await pool.query(`UPDATE alert_channels SET last_error = NULL WHERE id = $1`, [
      created.channel.id,
    ])
    await markQueued(b.delivery, 1)
    expect(await historyOf(b.alertId)).toMatchObject({
      status: 'failed',
      lastError: 'email_not_configured',
    })
    expect(await channelError()).toBe('email_not_configured')

    // Alerts switched off while it was queued: not sent, and not a failure.
    const c = await claimOne()
    await markQueued(c.delivery, 1)
    await settleAlertEmailRecipient(db, {
      deliveryId: c.delivery.id,
      memberId: member,
      outcome: 'disabled',
      now,
    })
    expect(await historyOf(c.alertId)).toMatchObject({
      status: 'suppressed',
      lastError: 'alerts_disabled',
      deliveredAt: null,
    })
  })

  const insertCharge = async (
    siteId: string,
    objectId: string,
    options: { occurredAt: Date; firstSeenAt: string; subscriptionId?: string; status?: string },
  ) => {
    await pool.query(
      `INSERT INTO revenue_objects (id, site_id, provider, object_id, object_kind, snapshot_at, payload_hash, normalized, first_seen_at, updated_at)
       VALUES ($1, $2, 'stripe', $3, 'charge', $4, 'h', $5, $6::timestamptz, $6::timestamptz)`,
      [
        newId(),
        siteId,
        objectId,
        options.occurredAt,
        JSON.stringify({
          object_kind: 'charge',
          status: options.status ?? 'succeeded',
          livemode: true,
          currency: 'usd',
          gross_minor: 4900,
          fee_minor: 0,
          fee_currency: '',
          net_minor: 4900,
          occurred_at: options.occurredAt.toISOString(),
          parent_object_id: '',
          order_id: `pi_${objectId}`,
          checkout_session_id: '',
          client_reference_id: '',
          subscription_id: options.subscriptionId ?? '',
          product_id: 'prod_1',
          product_name: 'Pro',
          customer_id: 'cus_1',
        }),
        options.firstSeenAt,
      ],
    )
  }

  it('sees settlement after the alert cursor passed a pending charge', async () => {
    const siteId = await makeSite()
    const occurredAt = new Date('2026-01-01T01:00:00Z')
    for (const status of [
      'pending',
      'paid',
      'void',
      'failed',
      'canceled',
      'partially_refunded',
      'refunded',
    ])
      await insertCharge(siteId, status, {
        status,
        occurredAt,
        firstSeenAt: occurredAt.toISOString(),
      })
    const cut = new Date('2026-01-01T02:00:00Z')
    const page = (start: Date, end: Date) =>
      listAlertCharges(db, {
        siteId,
        after: alertFactCursorAt(start),
        seenBefore: end,
        occurredFrom: occurredAt,
        limit: 20,
      })
    expect
      .soft((await page(occurredAt, cut)).map((r) => r.objectId))
      .toEqual(['paid', 'partially_refunded', 'refunded'])
    await pool.query(
      `UPDATE revenue_objects SET normalized = normalized || '{"status":"paid"}'::jsonb, updated_at = '2026-01-01T03:00:00Z' WHERE site_id=$1 AND object_id='pending'`,
      [siteId],
    )
    expect(await page(cut, new Date('2026-01-01T04:00:00Z'))).toMatchObject([
      { objectId: 'pending', status: 'paid' },
    ])
  })

  it('keeps a backfilled charge out, and labels a charge by its invoice hint', async () => {
    const siteId = await makeSite()
    const now = new Date()
    const seen = new Date(now.getTime() - 30_000).toISOString()
    await insertCharge(siteId, 'ch_new', {
      occurredAt: new Date(now.getTime() - 60_000),
      firstSeenAt: seen,
      subscriptionId: 'sub_1',
    })
    await insertCharge(siteId, 'ch_old', {
      occurredAt: new Date('2025-06-01T00:00:00Z'),
      firstSeenAt: seen,
    })
    await insertCharge(siteId, 'ch_failed', {
      occurredAt: new Date(now.getTime() - 60_000),
      firstSeenAt: seen,
      status: 'failed',
    })
    await pool.query(
      `INSERT INTO revenue_invoices (id, site_id, provider, invoice_id, subscription_id, billing_reason, order_id, charge_id, occurred_at)
       VALUES ($1, $2, 'stripe', 'in_1', 'sub_1', 'subscription_create', 'pi_ch_new', '', now())`,
      [newId(), siteId],
    )
    const facts = await listAlertCharges(db, {
      siteId,
      after: alertFactCursorAt(new Date(now.getTime() - 3_600_000)),
      seenBefore: now,
      occurredFrom: new Date(now.getTime() - 48 * 3_600_000),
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
    const held = await listAlertChargesByKey(db, {
      siteId,
      keys: [
        { provider: 'stripe', objectId: 'ch_new' },
        { provider: 'stripe', objectId: 'ch_failed' },
        { provider: 'stripe', objectId: 'ch_gone' },
      ],
    })
    expect(held.map((f) => f.objectId)).toEqual(['ch_new'])
  })

  it('reads 101 charges written under one timestamp, each once, across restarts', async () => {
    const siteId = await makeSite()
    const now = new Date()
    // One sync batch: a single timestamp, to the microsecond.
    const stamp = `${new Date(now.getTime() - 120_000).toISOString().slice(0, -1)}456Z`
    const ids = Array.from({ length: 101 }, (_, i) => `ch_${String(i).padStart(3, '0')}`)
    for (const id of ids) {
      await insertCharge(siteId, id, {
        occurredAt: new Date(now.getTime() - 130_000),
        firstSeenAt: stamp,
      })
    }
    const page = (after: Parameters<typeof listAlertCharges>[1]['after']) =>
      listAlertCharges(db, {
        siteId,
        after,
        seenBefore: now,
        occurredFrom: new Date(now.getTime() - 3_600_000),
        limit: 100,
      })
    const first = await page(alertFactCursorAt(new Date(now.getTime() - 3_600_000)))
    expect(first).toHaveLength(100)
    // The cursor is what is stored in the rule's state: it survives a restart
    // as JSON, microseconds included.
    const stored = JSON.parse(JSON.stringify(first[99]?.cursor)) as (typeof first)[number]['cursor']
    const second = await page(stored)
    expect(second.map((f) => f.objectId)).toEqual(['ch_100'])
    expect(new Set([...first, ...second].map((f) => f.objectId)).size).toBe(101)
    // And then nothing: no fact is read a second time.
    expect(await page((second[0] as (typeof second)[number]).cursor)).toEqual([])
  })

  /**
   * The revenue rule's two lookups, as Postgres plans them (0061 to 0063).
   *
   * Each charge on a page is joined to its invoice hint by charge id, by order
   * or by invoice id, and each subscription borrows the product name of its
   * newest charge. Neither had an index to do it with: a page of 100 charges
   * over 5,000 invoices discarded 499,900 rows. The statements are the
   * repository's own, planned rather than run, so an index whose predicate
   * the statement does not imply, or an arm nothing covers, shows here.
   */
  it('finds a charge’s invoice and a subscription’s charge through an index', async () => {
    const siteId = await makeSite()
    // Enough rows that a scan of the table per row is plainly the worse plan.
    await pool.query(
      `INSERT INTO revenue_objects (id, site_id, provider, object_id, object_kind, snapshot_at, payload_hash, normalized, first_seen_at, updated_at)
       SELECT gen_random_uuid(), $1, 'stripe', 'ch_plan_' || g, 'charge', now(), 'h',
              jsonb_build_object('status', 'succeeded', 'currency', 'usd', 'gross_minor', 4900,
                'occurred_at', (now() - make_interval(mins => g))::text, 'product_name', 'Pro',
                'subscription_id', 'sub_plan_' || (g % 1000), 'order_id', 'pi_plan_' || g),
              now() - make_interval(mins => g), now() - make_interval(mins => g)
         FROM generate_series(1, 3000) g`,
      [siteId],
    )
    await pool.query(
      `INSERT INTO revenue_invoices (id, site_id, provider, invoice_id, subscription_id, billing_reason, order_id, charge_id, occurred_at)
       SELECT gen_random_uuid(), $1, 'stripe', 'in_plan_' || g, 'sub_plan_' || (g % 1000), 'subscription_cycle',
              CASE WHEN g % 3 = 0 THEN '' ELSE 'pi_plan_' || g END,
              CASE WHEN g % 5 = 0 THEN '' ELSE 'ch_plan_' || g END,
              now() - make_interval(mins => g)
         FROM generate_series(1, 3000) g`,
      [siteId],
    )
    await pool.query(
      `INSERT INTO revenue_subscriptions (id, site_id, provider, subscription_id, snapshot_at, payload_hash, normalized, first_seen_at, updated_at)
       SELECT gen_random_uuid(), $1, 'stripe', 'sub_plan_' || g, now(), 'h',
              jsonb_build_object('status', 'active', 'currency', 'usd'),
              now() - make_interval(mins => g), now() - make_interval(mins => g)
         FROM generate_series(0, 999) g`,
      [siteId],
    )
    await pool.query('ANALYZE revenue_objects')
    await pool.query('ANALYZE revenue_invoices')
    await pool.query('ANALYZE revenue_subscriptions')

    /** The plan of whatever statement `read` sends, instead of its rows. */
    const planOf = async (read: (executor: Database) => Promise<unknown>): Promise<string> => {
      const lines: string[] = []
      const dialect = (
        db as unknown as {
          dialect: { sqlToQuery(query: unknown): { sql: string; params: unknown[] } }
        }
      ).dialect
      await read({
        execute: async (query: unknown) => {
          const { sql, params } = dialect.sqlToQuery(query)
          const result = await pool.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql}`, params)
          lines.push(...result.rows.map((row) => row['QUERY PLAN']))
          return { rows: [] }
        },
      } as unknown as Database)
      return lines.join('\n')
    }

    const now = new Date()
    const charges = await planOf((executor) =>
      listAlertCharges(executor, {
        siteId,
        after: alertFactCursorAt(new Date(now.getTime() - 30 * 86_400_000)),
        seenBefore: now,
        occurredFrom: new Date(now.getTime() - 30 * 86_400_000),
        limit: 100,
      }),
    )
    // All three arms of the lookup, and no pass over the invoices.
    expect(charges).toContain('revenue_invoices_charge_idx')
    expect(charges).toContain('revenue_invoices_order_idx')
    expect(charges).toContain('revenue_invoices_site_invoice_key')
    expect(charges).not.toMatch(/Seq Scan on revenue_invoices/)

    const subscriptions = await planOf((executor) =>
      listAlertSubscriptions(executor, {
        siteId,
        after: alertFactCursorAt(new Date(now.getTime() - 30 * 86_400_000)),
        updatedBefore: now,
        limit: 100,
      }),
    )
    expect(subscriptions).toContain('revenue_objects_subscription_charge_idx')
    expect(subscriptions).not.toMatch(/Seq Scan on revenue_objects/)

    // And the answers are the ones the lookups had before: a charge whose
    // invoice names it by charge id, one found by its order alone, and a
    // subscription's product name from its newest charge.
    const page = await listAlertCharges(db, {
      siteId,
      after: alertFactCursorAt(new Date(now.getTime() - 30 * 86_400_000)),
      seenBefore: now,
      occurredFrom: new Date(now.getTime() - 30 * 86_400_000),
      limit: 3000,
    })
    const byId = new Map(page.map((fact) => [fact.objectId, fact]))
    expect(byId.get('ch_plan_1')).toMatchObject({
      hasInvoice: true,
      invoiceSubscriptionId: 'sub_plan_1',
    })
    // g = 5: no charge id on the invoice, found by the order.
    expect(byId.get('ch_plan_5')).toMatchObject({
      hasInvoice: true,
      invoiceSubscriptionId: 'sub_plan_5',
    })
    // g = 15: neither a charge id nor an order on the invoice. No hint.
    expect(byId.get('ch_plan_15')).toMatchObject({ hasInvoice: false })
    const heads = await listAlertSubscriptions(db, {
      siteId,
      after: alertFactCursorAt(new Date(now.getTime() - 30 * 86_400_000)),
      updatedBefore: now,
      limit: 5,
    })
    expect(heads.length).toBe(5)
    for (const head of heads) expect(head.productName).toBe('Pro')
  })

  it('reads subscription heads by the same kind of cursor', async () => {
    const siteId = await makeSite()
    const now = new Date()
    const stamp = new Date(now.getTime() - 120_000).toISOString()
    for (const id of ['sub_a', 'sub_b', 'sub_c']) {
      await pool.query(
        `INSERT INTO revenue_subscriptions (id, site_id, provider, subscription_id, snapshot_at, payload_hash, normalized, first_seen_at, updated_at)
         VALUES ($1, $2, 'stripe', $3, now(), 'h', $4, $5::timestamptz, $5::timestamptz)`,
        [newId(), siteId, id, JSON.stringify({ status: 'trialing', currency: 'usd' }), stamp],
      )
    }
    const page = (after: Parameters<typeof listAlertSubscriptions>[1]['after']) =>
      listAlertSubscriptions(db, { siteId, after, updatedBefore: now, limit: 2 })
    const first = await page(alertFactCursorAt(new Date(now.getTime() - 3_600_000)))
    expect(first.map((s) => s.subscriptionId)).toEqual(['sub_a', 'sub_b'])
    const second = await page((first[1] as (typeof first)[number]).cursor)
    expect(second.map((s) => s.subscriptionId)).toEqual(['sub_c'])
  })

  it('writes the defaults with the first channel and claims only sites that have one', async () => {
    const quiet = await makeSite()
    const loud = await makeSite()
    const now = new Date()
    expect(await listAlertRules(db, loud)).toHaveLength(0)
    const channel = await telegramChannel(loud)
    const rules = await listAlertRules(db, loud)
    expect(rules.map((r) => r.kind).sort()).toEqual([
      'goal',
      'revenue',
      'summary',
      'tracking_stopped',
      'traffic_anomaly',
    ])
    expect(rules.find((r) => r.kind === 'goal')?.enabled).toBe(false)

    const at = new Date(now.getTime() + 5_000)
    const claimFor = (siteId: string, when: Date) =>
      claimDueAlertRules(db, { now: when, limit: 50, intervalMs: 60_000, siteId })
    expect(await claimFor(quiet, at)).toEqual([])
    const claimed = await claimFor(loud, at)
    // Every enabled rule, with its site, in one statement.
    expect(claimed.map((c) => c.rule.kind).sort()).toEqual([
      'revenue',
      'summary',
      'tracking_stopped',
      'traffic_anomaly',
    ])
    expect(claimed[0]?.site).toMatchObject({ id: loud, name: 'Shop', reportingTimezone: 'UTC' })
    expect(new Set(claimed.map((c) => c.claimToken)).size).toBe(4)
    // The claim is the schedule: nothing is due again inside the interval.
    expect(await claimFor(loud, new Date(at.getTime() + 30_000))).toEqual([])
    expect(await claimFor(loud, new Date(at.getTime() + 60_000))).toHaveLength(4)
    // Bounded batches.
    expect(
      await claimDueAlertRules(db, {
        now: new Date(at.getTime() + 120_000),
        limit: 3,
        intervalMs: 60_000,
        siteId: loud,
      }),
    ).toHaveLength(3)

    await deleteAlertChannel(db, { siteId: loud, channelId: channel.id, actorUserId: ownerId })
    expect(await claimFor(loud, new Date(at.getTime() + 600_000))).toEqual([])

    // The net under the first-channel write: rules removed by hand come back.
    await telegramChannel(loud)
    await pool.query(`DELETE FROM alert_rules WHERE site_id = $1 AND kind = 'summary'`, [loud])
    expect(await backfillAlertRuleDefaults(db)).toBeGreaterThanOrEqual(1)
    expect((await listAlertRules(db, loud)).map((r) => r.kind)).toContain('summary')
  })

  it('commits an evaluation’s alerts and state together, for the live claim only', async () => {
    const siteId = await makeSite()
    const chat = await telegramChannel(siteId)
    const revenueHook = await webhookChannel(siteId, true)
    const now = new Date(Date.now() + 5_000)
    const claimGoal = async (when: Date) => {
      const claimed = await claimDueAlertRules(db, {
        now: when,
        limit: 50,
        intervalMs: 60_000,
        siteId,
      })
      const rule = claimed.find((c) => c.rule.kind === 'tracking_stopped')
      if (rule === undefined) throw new Error('rule not claimed')
      return rule
    }
    const alert = (dedupeKey: string, isRevenue = false) => ({
      event: isRevenue ? 'sale' : 'tracking_stopped',
      dedupeKey,
      title: 'An alert',
      payload: {},
      isRevenue,
    })
    const stateOf = async () =>
      (await listAlertRules(db, siteId)).find((r) => r.kind === 'tracking_stopped')?.state
    const events = async () =>
      (await listAlertHistory(db, { siteId, includeRevenue: true, limit: 50 })).length

    // Worker A claims, and is slow. A minute later worker B claims too.
    const a = await claimGoal(now)
    const b = await claimGoal(new Date(now.getTime() + 60_000))
    const commit = (
      claimed: typeof a,
      alerts: ReturnType<typeof alert>[],
      state: Record<string, unknown>,
    ) =>
      commitAlertRuleEvaluation(db, {
        siteId,
        kind: 'tracking_stopped',
        claimToken: claimed.claimToken,
        version: claimed.rule.version,
        now,
        alerts,
        state,
      })

    // A's commit is refused whole: no alert, no state.
    expect(await commit(a, [alert('incident-1')], { open: 'a' })).toEqual({
      committed: false,
      reason: 'stale_claim',
    })
    expect(await events()).toBe(0)
    expect(await stateOf()).toEqual({})

    // B's lands: the alert, its deliveries and the state, together.
    expect(await commit(b, [alert('incident-1'), alert('sale-1', true)], { open: 'b' })).toEqual({
      committed: true,
      recorded: 2,
      // The outage goes to both channels, the sale only where revenue is allowed.
      deliveries: 3,
    })
    expect(await stateOf()).toEqual({ open: 'b' })
    const history = await listAlertHistory(db, { siteId, includeRevenue: true, limit: 50 })
    const sale = history.find((item) => item.event === 'sale')
    expect(sale?.deliveries.map((d) => d.channelId)).toEqual([revenueHook.id])
    expect(
      history
        .find((item) => item.event === 'tracking_stopped')
        ?.deliveries.map((d) => d.channelId)
        .sort(),
    ).toEqual([chat.id, revenueHook.id].sort())
    // A claim commits once.
    expect(await commit(b, [alert('incident-2')], {})).toEqual({
      committed: false,
      reason: 'stale_claim',
    })

    // Somebody saves the rule while an evaluation is running: it writes nothing.
    const c = await claimGoal(new Date(now.getTime() + 120_000))
    await saveAlertRule(db, {
      siteId,
      kind: 'tracking_stopped',
      enabled: true,
      settings: { hours: 12 },
      channelIds: null,
      actorUserId: ownerId,
      now: new Date(now.getTime() + 121_000),
    })
    expect(await commit(c, [alert('incident-3')], { open: 'c' })).toEqual({
      committed: false,
      reason: 'rule_changed',
    })
    expect(await stateOf()).toEqual({ open: 'b' })
    expect(await events()).toBe(2)

    // The same incident seen again records nothing new, and still commits.
    const d = await claimGoal(new Date(now.getTime() + 200_000))
    expect(await commit(d, [alert('incident-1')], { open: 'd' })).toEqual({
      committed: true,
      recorded: 0,
      deliveries: 0,
    })
  })

  it('re-arms a rule switched on, and every rule when a site gets its first channel back', async () => {
    const siteId = await makeSite()
    const channel = await telegramChannel(siteId)
    const rule = async (kind: string) =>
      (await listAlertRules(db, siteId)).find((r) => r.kind === kind)
    const before = await rule('tracking_stopped')
    await pool.query(
      `UPDATE alert_rules SET state = '{"open":{"last_event_at":"x"}}' WHERE site_id = $1`,
      [siteId],
    )
    const t1 = new Date((before?.armedAt.getTime() ?? 0) + 3_600_000)

    // A save that leaves the rule on keeps its memory and its arming.
    const kept = await saveAlertRule(db, {
      siteId,
      kind: 'tracking_stopped',
      enabled: true,
      settings: { hours: 12 },
      channelIds: [channel.id],
      actorUserId: ownerId,
      now: t1,
    })
    expect(kept.armedAt.toISOString()).toBe(before?.armedAt.toISOString())
    expect(kept.state).toEqual({ open: { last_event_at: 'x' } })
    expect(kept.version).toBe((before?.version ?? 0) + 1)
    expect(kept.channelIds).toEqual([channel.id])

    // Off, then on: armed afresh, with nothing remembered.
    const save = (enabled: boolean, now: Date) =>
      saveAlertRule(db, {
        siteId,
        kind: 'tracking_stopped',
        enabled,
        settings: { hours: 12 },
        channelIds: null,
        actorUserId: ownerId,
        now,
      })
    expect((await save(false, t1)).state).toEqual({ open: { last_event_at: 'x' } })
    const t2 = new Date(t1.getTime() + 3_600_000)
    const rearmed = await save(true, t2)
    expect(rearmed.armedAt.toISOString()).toBe(t2.toISOString())
    expect(rearmed.state).toEqual({})

    // The site's only channel is paused and resumed: nothing was evaluated in
    // between, so every rule starts from the resume.
    const t3 = new Date(t2.getTime() + 3_600_000)
    const toggle = (enabled: boolean, now: Date) =>
      updateAlertChannel(db, {
        siteId,
        channelId: channel.id,
        enabled,
        actorUserId: ownerId,
        actorIsOwner: true,
        now,
      })
    await toggle(false, t2)
    expect((await rule('summary'))?.state).toEqual({ open: { last_event_at: 'x' } })
    await toggle(true, t3)
    const summary = await rule('summary')
    expect(summary?.state).toEqual({})
    expect(summary?.armedAt.toISOString()).toBe(t3.toISOString())
    // A second channel beside an enabled one re-arms nothing.
    await pool.query(`UPDATE alert_rules SET state = '{"k":1}' WHERE site_id = $1`, [siteId])
    await webhookChannel(siteId)
    expect((await rule('summary'))?.state).toEqual({ k: 1 })
  })

  it('lets only an owner change where a revenue-enabled channel sends', async () => {
    const siteId = await makeSite()
    const adminId = await addMember(siteId, 'admin')
    const plain = await webhookChannel(siteId, false)
    const money = await webhookChannel(siteId, true)
    const moved = {
      stored: 'k1.bW92ZWQ=.bW92ZWQ=',
      keyVersion: 'k1',
      detail: { host: 'evil.example' },
    }
    const change = (channelId: string, actorIsOwner: boolean) =>
      updateAlertChannel(db, {
        siteId,
        channelId,
        destination: () => moved,
        actorUserId: actorIsOwner ? ownerId : adminId,
        actorIsOwner,
      })
    const stored = async (channelId: string) =>
      (await listAlertChannels(db, siteId)).find((c) => c.id === channelId)

    // An admin moves a channel that carries no revenue.
    expect((await change(plain.id, false)).ok).toBe(true)
    // An admin may not move the one an owner allowed revenue on.
    expect(await change(money.id, false)).toEqual({ ok: false, reason: 'owner_required' })
    expect(await stored(money.id)).toMatchObject({
      encryptedSecret: CIPHERTEXT,
      includeRevenue: true,
      detail: { host: 'hooks.example.com' },
    })
    // Nor grant revenue to a channel themselves.
    expect(
      await updateAlertChannel(db, {
        siteId,
        channelId: plain.id,
        includeRevenue: true,
        actorUserId: adminId,
        actorIsOwner: false,
      }),
    ).toEqual({ ok: false, reason: 'owner_required' })
    // Pausing and renaming stay an admin's.
    expect(
      (
        await updateAlertChannel(db, {
          siteId,
          channelId: money.id,
          enabled: false,
          label: 'Paused',
          actorUserId: adminId,
          actorIsOwner: false,
        })
      ).ok,
    ).toBe(true)
    // The owner moves it.
    const byOwner = await change(money.id, true)
    expect(byOwner.ok && byOwner.channel.encryptedSecret).toBe(moved.stored)

    // The check reads the locked row: an owner switching revenue on while an
    // admin's change of URL is in flight wins, whichever commits first.
    const racy = await webhookChannel(siteId, false)
    const [grant, redirect] = await Promise.all([
      updateAlertChannel(db, {
        siteId,
        channelId: racy.id,
        includeRevenue: true,
        actorUserId: ownerId,
        actorIsOwner: true,
      }),
      change(racy.id, false),
    ])
    expect(grant.ok).toBe(true)
    const after = await stored(racy.id)
    // Whichever took the row lock first went first. If it was the admin, the
    // channel had no revenue yet and the move was allowed; the owner then
    // switched revenue on for the channel as it stood. If it was the owner,
    // the admin's move found revenue on and was refused. What cannot happen
    // is the third order: refused checks passing against a stale read.
    if (redirect.ok) {
      expect(after).toMatchObject({ encryptedSecret: moved.stored, includeRevenue: true })
    } else {
      expect(redirect).toEqual({ ok: false, reason: 'owner_required' })
      expect(after).toMatchObject({ encryptedSecret: CIPHERTEXT, includeRevenue: true })
    }
    // And decided in a fixed order it is exactly that: revenue first, move refused.
    const ordered = await webhookChannel(siteId, false)
    await updateAlertChannel(db, {
      siteId,
      channelId: ordered.id,
      includeRevenue: true,
      actorUserId: ownerId,
      actorIsOwner: true,
    })
    expect(await change(ordered.id, false)).toEqual({ ok: false, reason: 'owner_required' })
    expect(
      await updateAlertChannel(db, {
        siteId,
        channelId: newId(),
        enabled: false,
        actorUserId: ownerId,
        actorIsOwner: true,
      }),
    ).toEqual({ ok: false, reason: 'not_found' })
  })

  it('reports the backlog the worker publishes', async () => {
    const siteId = await makeSite()
    const channel = await webhookChannel(siteId)
    const now = new Date(Date.now() + 3_600_000)
    await queueAlert(siteId, channel, 'tracking_stopped', new Date(now.getTime() - 90_000))
    const backlog = await readAlertBacklog(db, now)
    expect(backlog.pendingDeliveries).toBeGreaterThanOrEqual(1)
    expect(backlog.oldestPendingSeconds).toBeGreaterThanOrEqual(90)
    expect(backlog.dueRules).toBeGreaterThanOrEqual(4)
    expect(backlog.evaluationLagSeconds).toBeGreaterThan(0)
  })

  it('reads no revenue facts for a site with no provider, and starts when one is connected', async () => {
    const siteId = await makeSite()
    await webhookChannel(siteId, true)
    const armed = (await listAlertRules(db, siteId)).find((r) => r.kind === 'revenue')?.armedAt
    const base = (armed ?? new Date()).getTime()
    await insertCharge(siteId, 'ch_before_connect', {
      occurredAt: new Date(base + 30_000),
      firstSeenAt: new Date(base + 60_000).toISOString(),
    })
    const reads = { charges: 0, subscriptions: 0 }
    const tick = async (now: Date) => {
      const real = createAlertsEvaluatorStore(db)
      return await evaluateAlertsOnce({
        store: {
          ...real,
          claim: (input) => claimDueAlertRules(db, { ...input, siteId }),
          charges: async (input) => {
            reads.charges += 1
            return await real.charges(input)
          },
          subscriptions: async (input) => {
            reads.subscriptions += 1
            return await real.subscriptions(input)
          },
        },
        reader: undefined,
        logger: createCapturedLogger().logger,
        appBaseUrl: undefined,
        now: () => now,
      })
    }
    const revenueRule = async () =>
      (await listAlertRules(db, siteId)).find((r) => r.kind === 'revenue')
    const sales = async () =>
      Number(
        (
          await pool.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM alert_events WHERE site_id = $1 AND event = 'sale'`,
            [siteId],
          )
        ).rows[0]?.n,
      )

    const first = new Date(base + 10 * 60_000)
    await tick(first)
    expect(reads).toEqual({ charges: 0, subscriptions: 0 })
    expect(await sales()).toBe(0)
    // No cursor written, and not due again for five minutes.
    expect((await revenueRule())?.state).toEqual({})
    const next = (
      await pool.query<{ at: Date }>(
        `SELECT next_evaluation_at AS at FROM alert_rules WHERE site_id = $1 AND kind = 'revenue'`,
        [siteId],
      )
    ).rows[0]?.at
    expect(next?.getTime()).toBe(first.getTime() + 5 * 60_000)

    await connectProvider(siteId)
    await tick(new Date(first.getTime() + 5 * 60_000))
    expect(reads.charges).toBe(1)
    // Nothing was skipped past while there was no provider.
    expect(await sales()).toBe(1)
  })

  it('drains 101 charges of one timestamp through the real evaluator, across a restart', async () => {
    const siteId = await makeSite()
    await webhookChannel(siteId, true)
    // Charges come from a connected provider, and the rule of a site without
    // one reads none.
    await connectProvider(siteId)
    const armed = (await listAlertRules(db, siteId)).find((r) => r.kind === 'revenue')?.armedAt
    const base = (armed ?? new Date()).getTime()
    // One sync batch a minute after the rule was armed, one timestamp for all.
    const stamp = `${new Date(base + 60_000).toISOString().slice(0, -1)}789Z`
    for (let i = 0; i < 101; i += 1) {
      await insertCharge(siteId, `ch_${String(i).padStart(3, '0')}`, {
        occurredAt: new Date(base + 30_000),
        firstSeenAt: stamp,
      })
    }
    // A fresh store per tick stands for a restarted worker: everything it
    // knows is in the rule's row.
    const tick = async (now: Date) => {
      const real = createAlertsEvaluatorStore(db)
      return await evaluateAlertsOnce({
        store: { ...real, claim: (input) => claimDueAlertRules(db, { ...input, siteId }) },
        reader: undefined,
        logger: createCapturedLogger().logger,
        appBaseUrl: undefined,
        now: () => now,
      })
    }
    const count = async () => {
      const result = await pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM alert_events WHERE site_id = $1 AND event = 'sale'`,
        [siteId],
      )
      return Number(result.rows[0]?.n)
    }
    const first = await tick(new Date(base + 5 * 60_000))
    expect(first.recorded).toBe(100)
    const second = await tick(new Date(base + 6 * 60_000))
    expect(second.recorded).toBe(1)
    expect(await count()).toBe(101)
    // One alert per charge, and one delivery each to the revenue webhook.
    const distinct = await pool.query<{ n: string }>(
      `SELECT count(DISTINCT dedupe_key)::text AS n FROM alert_events WHERE site_id = $1`,
      [siteId],
    )
    expect(Number(distinct.rows[0]?.n)).toBe(101)
    const third = await tick(new Date(base + 7 * 60_000))
    expect(third.recorded).toBe(0)
    expect(await count()).toBe(101)
  })

  it('logs a real failed statement as a category, with none of its parameters', async () => {
    const siteId = await makeSite()
    const created = await createAlertChannel(db, {
      siteId,
      kind: 'email',
      label: 'Email',
      includeRevenue: true,
      actorUserId: ownerId,
    })
    if (!created.ok) throw new Error(created.conflict)
    const memberId = await readSiteMemberId(db, { siteId, userId: ownerId })
    await setAlertEmailOptIn(db, { siteId, memberId: memberId ?? '', subscribed: true })
    const now = new Date(Date.now() + 1000)
    await recordAlert(db, {
      siteId,
      event: 'sale',
      dedupeKey: `charge:stripe:${newId()}`,
      title: 'New sale: $1,234.00',
      payload: { amount_minor: 123_400, currency: 'usd', product: 'Confidential Plan' },
      isRevenue: true,
      occurredAt: now,
      channels: [{ id: created.channel.id, kind: 'email', label: 'Email' }],
    })
    const real = createAlertsDeliveryStore(db)
    const captured = createCapturedLogger()
    // The outbox is unreachable for this one drain: the insert really fails,
    // and what Postgres and Drizzle say about it is what gets logged.
    await pool.query(`ALTER TABLE outbox RENAME TO outbox_away`)
    try {
      await deliverAlertsOnce({
        store: {
          ...real,
          claim: (at) =>
            claimNextAlertDelivery(db, {
              now: at,
              leaseMs: 60_000,
              hourlyLimit: 30,
              telegramPaceMs: PACE,
              siteId,
            }),
        },
        vault: undefined,
        telegram: async () => null,
        webhook: async () => ({ ok: true, status: 200 }),
        logger: captured.logger,
        appBaseUrl: undefined,
        now: () => now,
      })
    } finally {
      await pool.query(`ALTER TABLE outbox_away RENAME TO outbox`)
    }
    const line = captured.find('alert_delivery_errored')[0]
    expect(line).toMatchObject({
      channel_kind: 'email',
      error_category: 'database',
      // undefined_table
      error_code: '42P01',
    })
    const text = JSON.stringify(captured.lines)
    // Not the amount, not the product, not the statement, not an address.
    expect(text).not.toContain('1,234')
    expect(text).not.toContain('Confidential Plan')
    expect(text).not.toContain('insert into')
    expect(text).not.toContain('@example.com')
    // And the delivery is simply retried.
    const row = await pool.query<{ status: string; last_error: string }>(
      `SELECT status, last_error FROM alert_deliveries WHERE site_id = $1`,
      [siteId],
    )
    expect(row.rows[0]).toEqual({ status: 'pending', last_error: 'internal' })
  })

  it('drops the channels when a deletion starts, and counts every alerts table in the purge', async () => {
    const siteId = await makeSite()
    const channel = await telegramChannel(siteId)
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
    // The five default rules the first channel wrote.
    expect(purged.deleted['alert_rules']).toBe(5)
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
