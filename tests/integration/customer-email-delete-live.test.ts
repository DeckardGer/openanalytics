import { externalUserIdHash, type IdentityKey } from '@openanalytics/domain'
import { createCapturedLogger } from '@openanalytics/testkit'
import {
  createDatabase,
  createPool,
  createSiteWithOwner,
  deleteSiteIdentityEmails,
  newId,
  upsertSiteIngestSettings,
  type Database,
} from '@openanalytics/postgres'
import {
  IDENTITY_EMAIL_INBOX_SITES_KEY,
  createIdentityEmailInbox,
  createQueueClient,
  identityEmailInboxKey,
} from '@openanalytics/redis'
import { Client, type Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { drainCustomerEmails } from '../../apps/worker/src/customer-email-drain.ts'
import { applyPostgresStreams } from '../support/postgres-streams.ts'

/**
 * "Delete stored emails" against the real queue store and a real Postgres.
 *
 * The api that runs the delete has no connection to the queue store, where
 * the collector leaves `identify()` addresses for the worker. So the delete
 * cannot empty that inbox itself, and what makes it a delete anyway is the
 * fence it leaves in Postgres: the worker takes what was waiting and the
 * write refuses it. This is that sequence end to end, T1, T2, T3, with the
 * collector's own push and the worker's own drain.
 */

const VALKEY_URL = process.env['TEST_VALKEY_URL']
const POSTGRES_URL = process.env['TEST_POSTGRES_URL']
const describeIfStores = VALKEY_URL && POSTGRES_URL ? describe : describe.skip

const KEY: IdentityKey = { keyVersion: 1, secret: 'identity-secret-for-tests-0000' }

describeIfStores('deleting stored emails with addresses still in the queue store', () => {
  const schemaName = `customer_email_delete_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let client: ReturnType<typeof createQueueClient>
  let pool: Pool
  let db: Database
  let siteId: string

  beforeAll(async () => {
    const admin = new Client({ connectionString: POSTGRES_URL as string })
    await admin.connect()
    try {
      await admin.query(`CREATE SCHEMA ${schemaName}`)
    } finally {
      await admin.end()
    }
    const url = new URL(POSTGRES_URL as string)
    url.searchParams.set('options', `-c search_path=${schemaName}`)
    const { logger } = createCapturedLogger()
    await applyPostgresStreams({ connectionString: url.toString(), logger })
    pool = createPool(url.toString())
    db = createDatabase(pool)
    const ownerId = newId()
    await pool.query(
      `INSERT INTO users (id, name, email, email_verified) VALUES ($1, 'Olga Owner', $2, true)`,
      [ownerId, `${ownerId}@example.com`],
    )
    siteId = (
      await createSiteWithOwner(db, { slug: `s-${newId()}`, name: 'S', ownerUserId: ownerId })
    ).siteId
    await upsertSiteIngestSettings(db, { siteId, customerEmails: true })
    client = createQueueClient({ mode: 'worker', url: VALKEY_URL as string })
  }, 120_000)

  afterAll(async () => {
    await client?.del(identityEmailInboxKey(siteId))
    await client?.srem(IDENTITY_EMAIL_INBOX_SITES_KEY, siteId)
    await client?.quit()
    await pool?.end()
    const admin = new Client({ connectionString: POSTGRES_URL as string })
    await admin.connect()
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`)
    } finally {
      await admin.end()
    }
  })

  it('does not bring back an address the collector queued before the delete', async () => {
    const inbox = createIdentityEmailInbox({ client })
    const { logger, lines } = createCapturedLogger()
    const userHash = externalUserIdHash({ siteId, externalUserId: 'u_1', key: KEY }).userId
    const databaseNow = async (): Promise<Date> =>
      (await pool.query<{ now: Date }>(`SELECT clock_timestamp() AS now`)).rows[0]!.now
    const storedEmails = async () =>
      (await pool.query(`SELECT email FROM identity_emails WHERE site_id = $1`, [siteId])).rows

    // T1: the collector accepted an identify() and queued its address.
    await inbox.push({ siteId, userHash, email: 'alice@example.com', seenAt: await databaseNow() })
    expect(await client.hlen(identityEmailInboxKey(siteId))).toBe(1)

    // T2: the owner deletes. Nothing was filed yet.
    expect(await deleteSiteIdentityEmails(db, siteId)).toMatchObject({ stored: 0 })

    // T3: the worker's next pass empties the inbox and files none of it.
    const drained = await drainCustomerEmails({ db, inbox, identityKey: KEY, logger })
    expect(drained.identify).toEqual({ taken: 1, written: 0 })
    expect(await storedEmails()).toEqual([])
    expect(await client.hlen(identityEmailInboxKey(siteId))).toBe(0)
    expect(await client.sismember(IDENTITY_EMAIL_INBOX_SITES_KEY, siteId)).toBe(0)

    // The setting is still on, so the person's next identify() is kept.
    await inbox.push({ siteId, userHash, email: 'alice@example.com', seenAt: await databaseNow() })
    const again = await drainCustomerEmails({ db, inbox, identityKey: KEY, logger })
    expect(again.identify).toEqual({ taken: 1, written: 1 })
    expect(await storedEmails()).toEqual([{ email: 'alice@example.com' }])
    expect(JSON.stringify(lines)).not.toContain('alice@')
  })
})
