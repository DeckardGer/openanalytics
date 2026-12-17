import { randomUUID } from 'node:crypto'
import {
  IDENTITY_EMAIL_INBOX_SITES_KEY,
  createIdentityEmailInbox,
  createQueueClient,
  identityEmailInboxKey,
} from '@openanalytics/redis'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

/**
 * The identify() email hand-off against a real Valkey
 * (`packages/redis/src/identity-email-inbox.ts`).
 *
 * The two scripts are the whole module, and a double would only prove the
 * TypeScript around them: what is in question is that `take` removes exactly
 * what it returns in one step, and that the pending-sites set and the per-site
 * hash never disagree.
 */

const VALKEY_URL = process.env['TEST_VALKEY_URL']
const describeIfValkey = VALKEY_URL ? describe : describe.skip

describeIfValkey('identify() email inbox against a live Valkey', () => {
  let client: ReturnType<typeof createQueueClient>
  const sites: string[] = []
  const site = (): string => {
    const id = randomUUID()
    sites.push(id)
    return id
  }
  const hash = (n: number) => n.toString(16).padStart(64, '0')
  const seenAt = new Date('2026-12-01T12:00:00.000Z')

  beforeAll(() => {
    client = createQueueClient({ mode: 'worker', url: VALKEY_URL as string })
  })

  afterEach(async () => {
    for (const id of sites.splice(0)) {
      await client.del(identityEmailInboxKey(id))
      await client.srem(IDENTITY_EMAIL_INBOX_SITES_KEY, id)
    }
  })

  afterAll(async () => {
    await client.quit()
  })

  it('holds one pending address per person, the latest', async () => {
    const inbox = createIdentityEmailInbox({ client })
    const siteId = site()

    expect(await inbox.push({ siteId, userHash: hash(1), email: 'a@example.com', seenAt })).toBe(
      true,
    )
    // The same person on the next page view, and then with a new address.
    await inbox.push({ siteId, userHash: hash(1), email: 'a@example.com', seenAt })
    const later = new Date(seenAt.getTime() + 60_000)
    await inbox.push({ siteId, userHash: hash(1), email: 'a.new@example.com', seenAt: later })
    await inbox.push({ siteId, userHash: hash(2), email: 'b@example.com', seenAt })

    expect(await inbox.pendingSites()).toContain(siteId)
    const taken = await inbox.take(siteId, 10)
    expect(taken.sort((a, b) => a.userHash.localeCompare(b.userHash))).toEqual([
      { siteId, userHash: hash(1), email: 'a.new@example.com', seenAt: later },
      { siteId, userHash: hash(2), email: 'b@example.com', seenAt },
    ])
  })

  it('removes what it returns, and forgets the site once it is empty', async () => {
    const inbox = createIdentityEmailInbox({ client })
    const siteId = site()
    for (let n = 1; n <= 5; n += 1) {
      await inbox.push({ siteId, userHash: hash(n), email: `u${String(n)}@example.com`, seenAt })
    }

    const first = await inbox.take(siteId, 3)
    expect(first).toHaveLength(3)
    expect(await client.hlen(identityEmailInboxKey(siteId))).toBe(2)
    expect(await inbox.pendingSites()).toContain(siteId)

    const second = await inbox.take(siteId, 3)
    expect(second).toHaveLength(2)
    expect(new Set([...first, ...second].map((entry) => entry.userHash)).size).toBe(5)
    expect(await client.exists(identityEmailInboxKey(siteId))).toBe(0)
    expect(await inbox.pendingSites()).not.toContain(siteId)
    expect(await inbox.take(siteId, 3)).toEqual([])
  })

  it('never hands one address to two workers', async () => {
    const inbox = createIdentityEmailInbox({ client })
    const siteId = site()
    for (let n = 1; n <= 40; n += 1) {
      await inbox.push({ siteId, userHash: hash(n), email: `u${String(n)}@example.com`, seenAt })
    }
    const batches = await Promise.all(Array.from({ length: 8 }, () => inbox.take(siteId, 10)))
    const taken = batches.flat().map((entry) => entry.userHash)
    expect(taken).toHaveLength(40)
    expect(new Set(taken).size).toBe(40)
  })

  it('refuses a new person past the cap, and still updates one it holds', async () => {
    const inbox = createIdentityEmailInbox({ client, maxPerSite: 2 })
    const siteId = site()
    const push = (n: number, email: string) =>
      inbox.push({ siteId, userHash: hash(n), email, seenAt })

    expect(await push(1, 'a@example.com')).toBe(true)
    expect(await push(2, 'b@example.com')).toBe(true)
    expect(await push(3, 'c@example.com')).toBe(false)
    expect(await push(1, 'a.new@example.com')).toBe(true)
    expect(await client.hlen(identityEmailInboxKey(siteId))).toBe(2)
  })

  it('keeps sites apart, and drops one site whole', async () => {
    const inbox = createIdentityEmailInbox({ client })
    const one = site()
    const two = site()
    await inbox.push({ siteId: one, userHash: hash(1), email: 'a@example.com', seenAt })
    await inbox.push({ siteId: one, userHash: hash(2), email: 'b@example.com', seenAt })
    await inbox.push({ siteId: two, userHash: hash(1), email: 'c@example.com', seenAt })

    expect(await inbox.dropSite(one)).toBe(2)
    expect(await inbox.pendingSites()).not.toContain(one)
    expect(await inbox.take(one, 10)).toEqual([])
    expect(await inbox.take(two, 10)).toEqual([
      { siteId: two, userHash: hash(1), email: 'c@example.com', seenAt },
    ])
  })
})
