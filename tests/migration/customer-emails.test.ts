import { externalUserIdHash, revenueCustomerHash, type IdentityKey } from '@openanalytics/domain'
import { createCapturedLogger } from '@openanalytics/testkit'
import {
  CustomerEmailStoreError,
  countSiteIdentityEmails,
  createDatabase,
  createPool,
  createSiteWithOwner,
  deleteSiteIdentityEmails,
  findIdentityEmails,
  newId,
  purgeSitePostgres,
  queueRevenueCustomerContacts,
  queueRevenueCustomerEmail,
  readSiteIngestSettings,
  searchIdentityEmails,
  startSiteDeletion,
  upsertIdentityEmails,
  upsertSiteIngestSettings,
  type Database,
  type IdentityEmailInput,
} from '@openanalytics/postgres'
import type { IdentityEmailInbox, PendingIdentityEmail } from '@openanalytics/redis'
import { Client, type Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { drainCustomerEmails } from '../../apps/worker/src/customer-email-drain.ts'
import { applyPostgresStreams } from '../support/postgres-streams.ts'

/**
 * Migration 0064 (customer emails) against a real Postgres.
 *
 * 1. The setting is off by default, and the statement that writes checks it:
 *    off, nothing is stored whatever the caller hands over.
 * 2. identify() wins over a payment provider; an unchanged address is not
 *    rewritten.
 * 3. Search is literal, by site, and bounded.
 * 4. The worker files both inboxes, and a provider's address joins the person
 *    identify() named.
 * 5. Deletion: the owner's, the site's counted purge, the cascade, and no
 *    write behind a deletion that has started.
 * 6. A failed statement's error carries no address.
 */

const CONNECTION_STRING = process.env['TEST_POSTGRES_URL']
const describeIfPostgres = CONNECTION_STRING ? describe : describe.skip

const KEY: IdentityKey = { keyVersion: 1, secret: 'identity-secret-for-tests-0000' }
const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 12, minute, 0))

/** The collector's hand-off, in memory. `take` removes what it returns. */
function fakeInbox(entries: PendingIdentityEmail[]): IdentityEmailInbox {
  const pending = [...entries]
  return {
    async push(entry) {
      pending.push(entry)
      return true
    },
    async pendingSites() {
      return [...new Set(pending.map((entry) => entry.siteId))]
    },
    async take(siteId, limit) {
      const taken: PendingIdentityEmail[] = []
      for (let index = pending.length - 1; index >= 0 && taken.length < limit; index -= 1) {
        if (pending[index]!.siteId === siteId) taken.push(...pending.splice(index, 1))
      }
      return taken
    },
    async dropSite() {
      return 0
    },
  }
}

/** A database that counts the statements sent through it, transactions included. */
function countingDatabase(inner: Database): { db: Database; statements: () => number } {
  let statements = 0
  const counted = new Set(['execute', 'select', 'insert', 'update', 'delete'])
  const wrap = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(subject, property) {
        const value: unknown = Reflect.get(subject, property, subject)
        if (typeof value !== 'function') return value
        const call = value as (...args: unknown[]) => unknown
        if (property === 'transaction') {
          return (run: (tx: object) => unknown, ...rest: unknown[]) =>
            call.call(subject, (tx: object) => run(wrap(tx)), ...rest)
        }
        return (...args: unknown[]) => {
          if (typeof property === 'string' && counted.has(property)) statements += 1
          return call.apply(subject, args)
        }
      },
    })
  return { db: wrap(inner), statements: () => statements }
}

describeIfPostgres('customer emails (migration 0064)', () => {
  const connectionString = CONNECTION_STRING as string
  const schemaName = `customer_emails_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let pool: Pool
  let db: Database
  let ownerId: string

  const makeSite = async (customerEmails: boolean): Promise<string> => {
    const { siteId } = await createSiteWithOwner(db, {
      slug: `s-${newId()}`,
      name: 'S',
      ownerUserId: ownerId,
    })
    if (customerEmails) await upsertSiteIngestSettings(db, { siteId, customerEmails: true })
    return siteId
  }

  const userHash = (siteId: string, id: string) =>
    externalUserIdHash({ siteId, externalUserId: id, key: KEY }).userId

  const input = (
    siteId: string,
    overrides: Partial<IdentityEmailInput> = {},
  ): IdentityEmailInput => ({
    siteId,
    kind: 'user',
    identityHash: userHash(siteId, 'u_1'),
    email: 'a@example.com',
    source: 'identify',
    seenAt: at(0),
    ...overrides,
  })

  const stored = async (siteId: string) =>
    (
      await pool.query<{ kind: string; email: string; source: string }>(
        `SELECT kind, email, source FROM identity_emails WHERE site_id = $1 ORDER BY kind, email`,
        [siteId],
      )
    ).rows

  /** The provider inbox is one queue for every site; the drain takes it all. */
  const emptyProviderInbox = () => pool.query(`DELETE FROM revenue_customer_email_inbox`)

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
    ownerId = newId()
    await pool.query(
      `INSERT INTO users (id, name, email, email_verified) VALUES ($1, 'Olga Owner', $2, true)`,
      [ownerId, `${ownerId}@example.com`],
    )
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

  it('is off for a site until somebody turns it on', async () => {
    const siteId = await makeSite(false)
    expect((await readSiteIngestSettings(db, siteId))?.settings.customerEmails).toBe(false)

    const before = (await readSiteIngestSettings(db, siteId))!.configVersion
    await upsertSiteIngestSettings(db, { siteId, customerEmails: true })
    const after = await readSiteIngestSettings(db, siteId)
    expect(after?.settings.customerEmails).toBe(true)
    // The collector learns of it the way it learns of every setting.
    expect(after!.configVersion).toBeGreaterThan(before)
  })

  it('stores nothing for a site with the setting off, whatever it is handed', async () => {
    const off = await makeSite(false)
    const on = await makeSite(true)

    expect(await upsertIdentityEmails(db, [input(off), input(on)])).toBe(1)
    expect(await stored(off)).toEqual([])
    expect(await stored(on)).toEqual([{ kind: 'user', email: 'a@example.com', source: 'identify' }])

    expect(
      await queueRevenueCustomerEmail(db, {
        siteId: off,
        provider: 'polar',
        customerId: 'cus_1',
        externalId: 'u_1',
        email: 'a@example.com',
        observedAt: at(0),
      }),
    ).toBe(false)
    const waiting = await pool.query(
      `SELECT 1 FROM revenue_customer_email_inbox WHERE site_id = $1`,
      [off],
    )
    expect(waiting.rowCount).toBe(0)
  })

  it('stops storing the moment the setting goes off, and keeps what it had', async () => {
    const siteId = await makeSite(true)
    await upsertIdentityEmails(db, [input(siteId)])
    await upsertSiteIngestSettings(db, { siteId, customerEmails: false })

    expect(
      await upsertIdentityEmails(db, [
        input(siteId, { identityHash: userHash(siteId, 'u_2'), email: 'b@example.com' }),
      ]),
    ).toBe(0)
    // Turning it off is not a deletion: that is the owner's separate action.
    expect(await stored(siteId)).toEqual([
      { kind: 'user', email: 'a@example.com', source: 'identify' },
    ])
  })

  it('lets identify() replace a provider, and never a provider replace identify()', async () => {
    const siteId = await makeSite(true)

    await upsertIdentityEmails(db, [
      input(siteId, { source: 'polar', email: 'billing@example.com' }),
    ])
    expect(await stored(siteId)).toEqual([
      { kind: 'user', email: 'billing@example.com', source: 'polar' },
    ])

    await upsertIdentityEmails(db, [input(siteId, { email: 'ada@example.com', seenAt: at(1) })])
    expect(await stored(siteId)).toEqual([
      { kind: 'user', email: 'ada@example.com', source: 'identify' },
    ])

    expect(
      await upsertIdentityEmails(db, [
        input(siteId, { source: 'polar', email: 'billing@example.com', seenAt: at(2) }),
        input(siteId, { source: 'stripe', email: 'other@example.com', seenAt: at(3) }),
      ]),
    ).toBe(0)
    expect(await stored(siteId)).toEqual([
      { kind: 'user', email: 'ada@example.com', source: 'identify' },
    ])

    // identify() with a new address replaces its own.
    await upsertIdentityEmails(db, [input(siteId, { email: 'ada.new@example.com', seenAt: at(4) })])
    expect((await stored(siteId))[0]?.email).toBe('ada.new@example.com')
  })

  it('lets a later provider sighting replace an earlier provider', async () => {
    const siteId = await makeSite(true)
    const customer = { kind: 'customer' as const, identityHash: 'c'.repeat(64) }
    await upsertIdentityEmails(db, [
      input(siteId, { ...customer, source: 'polar', email: 'old@example.com' }),
    ])
    await upsertIdentityEmails(db, [
      input(siteId, { ...customer, source: 'polar', email: 'new@example.com', seenAt: at(1) }),
    ])
    expect(await stored(siteId)).toEqual([
      { kind: 'customer', email: 'new@example.com', source: 'polar' },
    ])
  })

  it('does not let an older provider sighting replace a newer one', async () => {
    const siteId = await makeSite(true)
    const customer = {
      kind: 'customer' as const,
      identityHash: 'c'.repeat(64),
      source: 'stripe' as const,
    }
    const sighting = (email: string, observedAt: Date, seenAt: Date) =>
      upsertIdentityEmails(db, [input(siteId, { ...customer, email, observedAt, seenAt })])

    // A backfill reads the newest charge first and an older page after it:
    // the older address arrives later and is the older observation.
    await sighting('new@example.com', at(30), at(40))
    expect(await sighting('old@example.com', at(1), at(41))).toBe(0)
    expect(await stored(siteId)).toEqual([
      { kind: 'customer', email: 'new@example.com', source: 'stripe' },
    ])

    // Inside one batch too, whichever comes first.
    const other = { ...customer, identityHash: 'd'.repeat(64) }
    await upsertIdentityEmails(db, [
      input(siteId, { ...other, email: 'new@example.com', observedAt: at(30), seenAt: at(40) }),
      input(siteId, { ...other, email: 'old@example.com', observedAt: at(1), seenAt: at(40) }),
    ])
    expect(
      await findIdentityEmails(db, { siteId, kind: 'customer', hashes: [other.identityHash] }),
    ).toEqual(new Map([[other.identityHash, 'new@example.com']]))

    // identify() still wins, however old its sighting is.
    const person = { kind: 'user' as const, identityHash: userHash(siteId, 'u_7') }
    await upsertIdentityEmails(db, [
      input(siteId, { ...person, source: 'stripe', email: 'billing@example.com', seenAt: at(30) }),
    ])
    expect(
      await upsertIdentityEmails(db, [
        input(siteId, { ...person, source: 'identify', email: 'me@example.com', seenAt: at(2) }),
      ]),
    ).toBe(1)
    expect(
      await findIdentityEmails(db, { siteId, kind: 'user', hashes: [person.identityHash] }),
    ).toEqual(new Map([[person.identityHash, 'me@example.com']]))
  })

  it('keeps the newest charge’s address when a backfill hands over an older page later', async () => {
    const siteId = await makeSite(true)
    await emptyProviderInbox()
    const { logger } = createCapturedLogger()
    const page = (email: string, observedAt: Date) =>
      queueRevenueCustomerContacts(db, {
        siteId,
        provider: 'stripe',
        contacts: [{ customerId: 'cus_1', externalId: '', email, observedAt }],
        now: new Date(),
      })
    const waitingEmail = async () =>
      (
        await pool.query<{ email: string }>(
          `SELECT email FROM revenue_customer_email_inbox WHERE site_id = $1`,
          [siteId],
        )
      ).rows.map((row) => row.email)

    // Both pages before the worker runs: the inbox keeps the newer.
    await page('new@example.com', at(30))
    await page('old@example.com', at(1))
    expect(await waitingEmail()).toEqual(['new@example.com'])
    await drainCustomerEmails({ db, identityKey: KEY, logger })
    expect(await stored(siteId)).toEqual([
      { kind: 'customer', email: 'new@example.com', source: 'stripe' },
    ])

    // And the older page after it: filed already, and not replaced.
    await page('old@example.com', at(1))
    await drainCustomerEmails({ db, identityKey: KEY, logger })
    expect(await stored(siteId)).toEqual([
      { kind: 'customer', email: 'new@example.com', source: 'stripe' },
    ])
  })

  it('queues a page of contacts in one statement, and files and clears a batch in three', async () => {
    const off = await makeSite(false)
    const on = await makeSite(true)
    await emptyProviderInbox()
    const contacts = Array.from({ length: 100 }, (_, index) => ({
      // One customer appears twice on the page: one row, the newer address.
      customerId: `cus_${index === 99 ? 0 : index}`,
      externalId: '',
      email: `buyer${index}@example.com`,
      observedAt: at(index % 60),
    }))

    const offCount = countingDatabase(db)
    expect(
      await queueRevenueCustomerContacts(offCount.db, {
        siteId: off,
        provider: 'stripe',
        contacts,
        now: new Date(),
      }),
    ).toBe(0)
    expect(offCount.statements()).toBeLessThanOrEqual(1)

    const onCount = countingDatabase(db)
    expect(
      await queueRevenueCustomerContacts(onCount.db, {
        siteId: on,
        provider: 'stripe',
        contacts,
        now: new Date(),
      }),
    ).toBe(99)
    expect(onCount.statements()).toBe(1)
    const first = await pool.query<{ email: string }>(
      `SELECT email FROM revenue_customer_email_inbox WHERE site_id = $1 AND customer_id = 'cus_0'`,
      [on],
    )
    expect(first.rows).toEqual([{ email: 'buyer99@example.com' }])

    const drainCount = countingDatabase(db)
    const { logger } = createCapturedLogger()
    const drained = await drainCustomerEmails({ db: drainCount.db, identityKey: KEY, logger })
    expect(drained.provider).toEqual({ taken: 99, written: 99 })
    // Take, file, clear.
    expect(drainCount.statements()).toBe(3)
    const waiting = await pool.query(`SELECT 1 FROM revenue_customer_email_inbox`)
    expect(waiting.rowCount).toBe(0)
  })

  it('applies the precedence inside one batch too', async () => {
    const siteId = await makeSite(true)
    expect(
      await upsertIdentityEmails(db, [
        input(siteId, { email: 'ada@example.com' }),
        input(siteId, { source: 'polar', email: 'billing@example.com', seenAt: at(5) }),
      ]),
    ).toBe(1)
    expect(await stored(siteId)).toEqual([
      { kind: 'user', email: 'ada@example.com', source: 'identify' },
    ])
  })

  it('does not rewrite an unchanged address on every page view', async () => {
    const siteId = await makeSite(true)
    expect(await upsertIdentityEmails(db, [input(siteId)])).toBe(1)
    expect(await upsertIdentityEmails(db, [input(siteId, { seenAt: at(10) })])).toBe(0)
    // Past the resolution the last-seen time moves.
    expect(await upsertIdentityEmails(db, [input(siteId, { seenAt: at(61) })])).toBe(1)
    const row = await pool.query<{ first_seen_at: Date; last_seen_at: Date }>(
      `SELECT first_seen_at, last_seen_at FROM identity_emails WHERE site_id = $1`,
      [siteId],
    )
    expect(row.rows[0]?.first_seen_at).toEqual(at(0))
    expect(row.rows[0]?.last_seen_at).toEqual(at(61))
  })

  it('finds addresses by hash, by kind and by site only', async () => {
    const siteId = await makeSite(true)
    const other = await makeSite(true)
    const hash = userHash(siteId, 'u_1')
    await upsertIdentityEmails(db, [
      input(siteId),
      input(siteId, {
        kind: 'customer',
        identityHash: hash,
        source: 'polar',
        email: 'c@example.com',
      }),
      input(other, { identityHash: hash, email: 'other-site@example.com' }),
    ])

    expect(
      await findIdentityEmails(db, { siteId, kind: 'user', hashes: [hash, 'f'.repeat(64), ''] }),
    ).toEqual(new Map([[hash, 'a@example.com']]))
    expect(await findIdentityEmails(db, { siteId, kind: 'customer', hashes: [hash] })).toEqual(
      new Map([[hash, 'c@example.com']]),
    )
    expect(await findIdentityEmails(db, { siteId, kind: 'user', hashes: [] })).toEqual(new Map())
  })

  it('searches any part of an address, literally, in one site, most recent first', async () => {
    const siteId = await makeSite(true)
    const other = await makeSite(true)
    const hashes = ['1', '2', '3', '4'].map((n) => n.repeat(64))
    await upsertIdentityEmails(db, [
      input(siteId, { identityHash: hashes[0]!, email: 'ada@example.com', seenAt: at(1) }),
      input(siteId, { identityHash: hashes[1]!, email: 'a_b@example.org', seenAt: at(2) }),
      input(siteId, { identityHash: hashes[2]!, email: 'axb@example.org', seenAt: at(3) }),
      input(siteId, {
        kind: 'customer',
        identityHash: hashes[3]!,
        source: 'polar',
        email: 'ada@example.com',
        seenAt: at(4),
      }),
      input(other, { identityHash: hashes[0]!, email: 'ada@example.com' }),
    ])

    const search = (term: string, limit = 10) => searchIdentityEmails(db, { siteId, term, limit })

    expect(await search('ada@')).toEqual([
      { kind: 'customer', identityHash: hashes[3] },
      { kind: 'user', identityHash: hashes[0] },
    ])
    expect(await search('example.org')).toEqual([
      { kind: 'user', identityHash: hashes[2] },
      { kind: 'user', identityHash: hashes[1] },
    ])
    // `_` and `%` are characters, not wildcards.
    expect(await search('a_b')).toEqual([{ kind: 'user', identityHash: hashes[1] }])
    expect(await search('%')).toEqual([])
    expect(await search('a!b')).toEqual([])
    expect(await search('nobody@')).toEqual([])
    // Narrowed to the people identify() named, when asked.
    expect(
      await searchIdentityEmails(db, { siteId, term: 'ada@', limit: 10, kind: 'user' }),
    ).toEqual([{ kind: 'user', identityHash: hashes[0] }])
    // One more than asked, so the caller can tell there is more.
    expect(await search('example', 2)).toHaveLength(3)
  })

  it('files what the collector and the api left waiting', async () => {
    const siteId = await makeSite(true)
    await emptyProviderInbox()
    const identified = userHash(siteId, 'u_1')

    for (const [customerId, externalId, email] of [
      // The provider knows the site's id for this customer: the same person
      // identify() named.
      ['cus_1', 'u_1', 'billing@example.com'],
      // And this one it knows by its own id alone.
      ['cus_2', '', 'guest@example.com'],
    ] as const) {
      expect(
        await queueRevenueCustomerEmail(db, {
          siteId,
          provider: 'polar',
          customerId,
          externalId,
          email,
          observedAt: at(1),
        }),
      ).toBe(true)
    }

    const { logger, lines } = createCapturedLogger()
    const result = await drainCustomerEmails({
      db,
      inbox: fakeInbox([
        { siteId, userHash: identified, email: 'ada@example.com', seenAt: at(2) },
        // Not what the collector writes; dropped rather than failing the batch.
        { siteId, userHash: 'not-a-hash', email: 'x@example.com', seenAt: at(2) },
        { siteId, userHash: userHash(siteId, 'u_9'), email: 'not an address', seenAt: at(2) },
      ]),
      identityKey: KEY,
      logger,
    })
    expect(result).toEqual({
      identify: { taken: 3, written: 1 },
      provider: { taken: 2, written: 2 },
    })

    // identify() ran first and wins the person; the provider's address is
    // still filed under the customer.
    expect(await findIdentityEmails(db, { siteId, kind: 'user', hashes: [identified] })).toEqual(
      new Map([[identified, 'ada@example.com']]),
    )
    const customer = (id: string) =>
      revenueCustomerHash({ siteId, customerId: id, key: KEY }).customerHash
    expect(
      await findIdentityEmails(db, {
        siteId,
        kind: 'customer',
        hashes: [customer('cus_1'), customer('cus_2')],
      }),
    ).toEqual(
      new Map([
        [customer('cus_1'), 'billing@example.com'],
        [customer('cus_2'), 'guest@example.com'],
      ]),
    )
    // The inbox is empty: a row lives until it is filed and no longer.
    const waiting = await pool.query(`SELECT 1 FROM revenue_customer_email_inbox`)
    expect(waiting.rowCount).toBe(0)
    expect(JSON.stringify(lines)).not.toContain('@example.com')
  })

  it('files a provider address under the identify() hash when nobody identified with one', async () => {
    const siteId = await makeSite(true)
    await emptyProviderInbox()
    await queueRevenueCustomerEmail(db, {
      siteId,
      provider: 'polar',
      customerId: 'cus_1',
      externalId: 'u_1',
      email: 'billing@example.com',
      observedAt: at(1),
    })
    const { logger } = createCapturedLogger()
    await drainCustomerEmails({ db, identityKey: KEY, logger })

    const hash = userHash(siteId, 'u_1')
    expect(await findIdentityEmails(db, { siteId, kind: 'user', hashes: [hash] })).toEqual(
      new Map([[hash, 'billing@example.com']]),
    )
  })

  it('keeps one queued address per customer, and the site id an earlier event named', async () => {
    const siteId = await makeSite(true)
    const queue = (externalId: string, email: string) =>
      queueRevenueCustomerEmail(db, {
        siteId,
        provider: 'polar',
        customerId: 'cus_1',
        externalId,
        email,
        observedAt: at(1),
      })
    await queue('u_1', 'old@example.com')
    await queue('', 'new@example.com')
    const rows = await pool.query(
      `SELECT external_id, email FROM revenue_customer_email_inbox WHERE site_id = $1`,
      [siteId],
    )
    expect(rows.rows).toEqual([{ external_id: 'u_1', email: 'new@example.com' }])
  })

  it('drops what was in flight when the owner turned the setting off', async () => {
    const siteId = await makeSite(true)
    await emptyProviderInbox()
    await queueRevenueCustomerEmail(db, {
      siteId,
      provider: 'polar',
      customerId: 'cus_1',
      externalId: '',
      email: 'late@example.com',
      observedAt: at(1),
    })
    await upsertSiteIngestSettings(db, { siteId, customerEmails: false })

    const { logger } = createCapturedLogger()
    const result = await drainCustomerEmails({
      db,
      inbox: fakeInbox([
        { siteId, userHash: userHash(siteId, 'u_1'), email: 'late@example.com', seenAt: at(1) },
      ]),
      identityKey: KEY,
      logger,
    })
    expect(result).toEqual({
      identify: { taken: 1, written: 0 },
      provider: { taken: 1, written: 0 },
    })
    expect(await stored(siteId)).toEqual([])
    const waiting = await pool.query(
      `SELECT 1 FROM revenue_customer_email_inbox WHERE site_id = $1`,
      [siteId],
    )
    expect(waiting.rowCount).toBe(0)
  })

  it('deletes a site’s addresses, stored and waiting, and no other site’s', async () => {
    const siteId = await makeSite(true)
    const other = await makeSite(true)
    await upsertIdentityEmails(db, [
      input(siteId),
      input(siteId, { identityHash: userHash(siteId, 'u_2'), email: 'b@example.com' }),
      input(other),
    ])
    await queueRevenueCustomerEmail(db, {
      siteId,
      provider: 'polar',
      customerId: 'cus_1',
      externalId: '',
      email: 'c@example.com',
      observedAt: at(1),
    })

    expect(await countSiteIdentityEmails(db, siteId)).toBe(2)
    expect(await deleteSiteIdentityEmails(db, siteId)).toEqual({ stored: 2, waiting: 1 })
    expect(await countSiteIdentityEmails(db, siteId)).toBe(0)
    expect(await countSiteIdentityEmails(db, other)).toBe(1)
    expect(await deleteSiteIdentityEmails(db, siteId)).toEqual({ stored: 0, waiting: 0 })
  })

  // The owner's delete against everything that can be in flight around it.
  // Times here are the database's own clock, because the fence the delete
  // leaves (`customer_emails_cleared_at`) is.
  const databaseNow = async (): Promise<Date> =>
    (await pool.query<{ now: Date }>(`SELECT clock_timestamp() AS now`)).rows[0]!.now
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  it('does not file an address that was waiting when the owner deleted', async () => {
    const siteId = await makeSite(true)
    await emptyProviderInbox()
    const { logger } = createCapturedLogger()

    // T1: the collector has handed alice@ over; the worker has not run yet.
    const inbox = fakeInbox([
      {
        siteId,
        userHash: userHash(siteId, 'u_1'),
        email: 'alice@example.com',
        seenAt: await databaseNow(),
      },
    ])
    // T2: the owner deletes. Nothing is filed yet, so nothing is counted.
    expect(await deleteSiteIdentityEmails(db, siteId)).toMatchObject({ stored: 0, waiting: 0 })
    // T3: the worker drains what was waiting. It must not come back.
    expect((await drainCustomerEmails({ db, inbox, identityKey: KEY, logger })).identify).toEqual({
      taken: 1,
      written: 0,
    })
    expect(await stored(siteId)).toEqual([])

    // The setting is still on: what the person says after the delete is kept.
    await inbox.push({
      siteId,
      userHash: userHash(siteId, 'u_1'),
      email: 'alice@example.com',
      seenAt: await databaseNow(),
    })
    expect((await drainCustomerEmails({ db, inbox, identityKey: KEY, logger })).identify).toEqual({
      taken: 1,
      written: 1,
    })
  })

  it('waits for a write that is in flight, and deletes what it wrote', async () => {
    const siteId = await makeSite(true)
    let commit!: () => void
    const held = new Promise<void>((resolve) => (commit = resolve))
    let wrote!: () => void
    const written = new Promise<void>((resolve) => (wrote = resolve))

    // The worker took a batch before the delete and has not committed it.
    const inFlight = db.transaction(async (tx) => {
      await upsertIdentityEmails(tx, [input(siteId, { seenAt: await databaseNow() })])
      wrote()
      await held
    })
    await written
    const deleting = deleteSiteIdentityEmails(db, siteId)
    await pause(300)
    commit()
    await inFlight
    expect(await deleting).toMatchObject({ stored: 1 })
    expect(await stored(siteId)).toEqual([])
  })

  it('refuses a write that started behind a delete still in progress', async () => {
    const siteId = await makeSite(true)
    await upsertIdentityEmails(db, [input(siteId, { seenAt: at(0) })])
    const before = await databaseNow()

    // Hold the delete open part-way: it cannot remove a row somebody has locked.
    const blocker = await pool.connect()
    try {
      await blocker.query('BEGIN')
      await blocker.query(`SELECT 1 FROM identity_emails WHERE site_id = $1 FOR UPDATE`, [siteId])
      const deleting = deleteSiteIdentityEmails(db, siteId)
      await pause(300)
      // An address seen before the delete, written while the delete is open.
      const late = upsertIdentityEmails(db, [
        input(siteId, {
          identityHash: userHash(siteId, 'u_2'),
          email: 'late@example.com',
          seenAt: before,
        }),
      ])
      await pause(300)
      await blocker.query('ROLLBACK')
      await deleting
      expect(await late).toBe(0)
    } finally {
      blocker.release()
    }
    expect(await stored(siteId)).toEqual([])
  })

  it('leaves nothing for a provider drain to file around it', async () => {
    const siteId = await makeSite(true)
    await emptyProviderInbox()
    for (const [customerId, email] of [
      ['cus_1', 'a@example.com'],
      ['cus_2', 'b@example.com'],
    ] as const) {
      await queueRevenueCustomerEmail(db, {
        siteId,
        provider: 'stripe',
        customerId,
        externalId: '',
        email,
        observedAt: at(1),
      })
    }
    const { logger } = createCapturedLogger()

    // Another worker holds the first waiting row, the way a drain mid-batch
    // does. A delete that waits for it has not reached the second row yet.
    const holder = await pool.connect()
    try {
      await holder.query('BEGIN')
      await holder.query(
        `SELECT 1 FROM revenue_customer_email_inbox
          WHERE site_id = $1 AND customer_id = 'cus_1' FOR UPDATE`,
        [siteId],
      )
      const deleting = deleteSiteIdentityEmails(db, siteId)
      await pause(300)
      // A drain that runs while the delete is anywhere between its statements.
      await drainCustomerEmails({ db, identityKey: KEY, logger })
      await holder.query('ROLLBACK')
      await deleting
    } finally {
      holder.release()
    }
    // And the row that was held is dropped by the next drain, not filed.
    await drainCustomerEmails({ db, identityKey: KEY, logger })

    expect(await stored(siteId)).toEqual([])
    const waiting = await pool.query(
      `SELECT 1 FROM revenue_customer_email_inbox WHERE site_id = $1`,
      [siteId],
    )
    expect(waiting.rowCount).toBe(0)
  })

  it('goes with the site: counted by the purge, and nothing lands behind it', async () => {
    const siteId = await makeSite(true)
    const sibling = await makeSite(true)
    for (const target of [siteId, sibling]) {
      await upsertIdentityEmails(db, [input(target)])
      await queueRevenueCustomerEmail(db, {
        siteId: target,
        provider: 'stripe',
        customerId: 'cus_1',
        externalId: '',
        email: 'c@example.com',
        observedAt: at(1),
      })
    }

    await startSiteDeletion(db, { siteId, requestedByUserId: ownerId })

    // A late address for a site that is being deleted is refused by the write.
    expect(
      await upsertIdentityEmails(db, [
        input(siteId, { identityHash: userHash(siteId, 'u_2'), email: 'late@example.com' }),
      ]),
    ).toBe(0)
    expect(
      await queueRevenueCustomerEmail(db, {
        siteId,
        provider: 'stripe',
        customerId: 'cus_2',
        externalId: '',
        email: 'late@example.com',
        observedAt: at(2),
      }),
    ).toBe(false)

    const purged = await purgeSitePostgres(db, { siteId })
    expect(purged.deleted['identity_emails']).toBe(1)
    expect(purged.deleted['revenue_customer_email_inbox']).toBe(1)
    expect(await countSiteIdentityEmails(db, siteId)).toBe(0)
    expect(await countSiteIdentityEmails(db, sibling)).toBe(1)
  })

  it('cascades with the site row', async () => {
    const siteId = await makeSite(true)
    await upsertIdentityEmails(db, [input(siteId)])
    await pool.query(`DELETE FROM site_members WHERE site_id = $1`, [siteId]).catch(() => undefined)
    const deleted = await pool
      .query(`DELETE FROM sites WHERE id = $1`, [siteId])
      .then(() => true)
      .catch(() => false)
    if (deleted) expect(await countSiteIdentityEmails(db, siteId)).toBe(0)
    const fk = await pool.query<{ confdeltype: string }>(
      `SELECT confdeltype FROM pg_constraint
        WHERE conrelid IN ('identity_emails'::regclass, 'revenue_customer_email_inbox'::regclass)
          AND contype = 'f'`,
    )
    expect(fk.rows.map((row) => row.confdeltype)).toEqual(['c', 'c'])
  })

  it('keeps no index over the addresses, and has the delete’s fence where writes look', async () => {
    // A search matches any part of an address, which no b-tree can seek to;
    // an index on `email` would be a second copy of every address for nothing.
    const indexes = await pool.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
        WHERE schemaname = current_schema() AND tablename = 'identity_emails'`,
    )
    expect(indexes.rows.map((row) => row.indexname)).toEqual(['identity_emails_pkey'])
    expect(JSON.stringify(indexes.rows)).not.toContain('email text_pattern_ops')

    const fence = await pool.query<{ data_type: string; is_nullable: string }>(
      `SELECT data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'site_ingest_settings'
          AND column_name = 'customer_emails_cleared_at'`,
    )
    expect(fence.rows).toEqual([{ data_type: 'timestamp with time zone', is_nullable: 'YES' }])
    // Never deleted: a site with no settings row has had nothing to clear.
    const siteId = await makeSite(false)
    expect(await deleteSiteIdentityEmails(db, siteId)).toEqual({ stored: 0, waiting: 0 })
  })

  it('refuses a row the domain would never write', async () => {
    const siteId = await makeSite(true)
    const insert = (kind: string, hash: string, email: string, source: string) =>
      pool.query(
        `INSERT INTO identity_emails (site_id, kind, identity_hash, email, source)
         VALUES ($1, $2, $3, $4, $5)`,
        [siteId, kind, hash, email, source],
      )
    const hash = 'a'.repeat(64)
    await expect(insert('visitor', hash, 'a@example.com', 'identify')).rejects.toThrow(
      /identity_emails_kind_check/,
    )
    await expect(insert('user', 'u_1', 'a@example.com', 'identify')).rejects.toThrow(
      /identity_emails_identity_hash_check/,
    )
    await expect(insert('user', hash, 'a@example.com', 'guess')).rejects.toThrow(
      /identity_emails_source_check/,
    )
    await expect(insert('user', hash, 'A@Example.com', 'identify')).rejects.toThrow(
      /identity_emails_email_normalized_check/,
    )
    await expect(insert('user', hash, 'no-at-sign', 'identify')).rejects.toThrow(
      /identity_emails_email_normalized_check/,
    )
    await expect(
      insert('user', hash, `${'a'.repeat(250)}@example.com`, 'identify'),
    ).rejects.toThrow(/identity_emails_email_length_check/)
  })

  it('reports a failed write without the address that was in it', async () => {
    const siteId = await makeSite(true)
    const failure = await upsertIdentityEmails(db, [
      input(siteId, { identityHash: 'not-a-hash', email: 'secret.person@example.com' }),
    ]).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(CustomerEmailStoreError)
    const error = failure as CustomerEmailStoreError
    expect(error.code).toBe('23514')
    expect(error.cause).toBeUndefined()
    expect(`${error.message}\n${error.stack ?? ''}\n${JSON.stringify(error)}`).not.toContain(
      'secret.person',
    )
  })
})
