import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { signRequest } from '@openanalytics/auth'
import { ApiError } from '@openanalytics/contracts'
import { loadServiceEnv } from '@openanalytics/domain'
import { createServiceMetadata } from '@openanalytics/observability'
import { createCapturedLogger, testEnv } from '@openanalytics/testkit'
import { describe, expect, it } from 'vitest'
import { createApp } from '../../apps/query-gateway/src/app.ts'
import type {
  ClickHouseQuery,
  ClickHouseQueryResult,
  ClickHouseReader,
} from '../../apps/query-gateway/src/clickhouse.ts'
import { createAdmission } from '../../apps/query-gateway/src/limits.ts'
import { QUERY_OPERATIONS } from '../../apps/query-gateway/src/operations.ts'
import { InMemoryNonceStore } from '../../apps/query-gateway/src/nonce-store.ts'

/**
 * Admission for the new-vs-returning reads.
 *
 * Each of them holds sets the size of a range's visitors and reads a second
 * table, and a dashboard filtered by visitor type asks for a dozen at once. On
 * a small host that burst is what exhausts ClickHouse — measured on a 1.5 GB
 * one — so only a few run at a time and the rest WAIT, inside the request's own
 * timeout, rather than being refused: nothing retries a 503, and a refused
 * card is a blank card.
 */

const tick = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

/** A unit of work that finishes when told to. */
function gate() {
  let open!: () => void
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, opened }
}

describe('createAdmission', () => {
  it('runs at most the limit at once and admits the rest in arrival order', async () => {
    const admission = createAdmission({ maxConcurrent: 2 })
    const started: number[] = []
    const gates = [gate(), gate(), gate(), gate()]
    const runs = gates.map(
      async ({ opened }, index) =>
        await admission.run(5_000, async () => {
          started.push(index)
          await opened
          return index
        }),
    )
    await tick()
    expect(started).toEqual([0, 1])
    expect(admission.depth()).toEqual({ running: 2, waiting: 2 })

    gates[1]!.open()
    await tick()
    expect(started).toEqual([0, 1, 2])
    expect(admission.depth()).toEqual({ running: 2, waiting: 1 })

    for (const each of gates) each.open()
    expect(await Promise.all(runs)).toEqual([0, 1, 2, 3])
    expect(admission.depth()).toEqual({ running: 0, waiting: 0 })
  })

  it('hands a freed slot to the waiter, not to a read arriving in the same tick', async () => {
    const admission = createAdmission({ maxConcurrent: 1 })
    let running = 0
    let most = 0
    const work = async (hold: Promise<void>) =>
      await admission.run(5_000, async () => {
        running += 1
        most = Math.max(most, running)
        await hold
        running -= 1
      })
    const first = gate()
    const rest = gate()
    const a = work(first.opened)
    const b = work(rest.opened)
    await tick()
    // The first finishes, and a third arrives before the waiter has resumed.
    first.open()
    const c = work(rest.opened)
    await tick()
    rest.open()
    await Promise.all([a, b, c])
    expect(most).toBe(1)
  })

  it('refuses a waiter that is not admitted inside its budget, and forgets it', async () => {
    const admission = createAdmission({ maxConcurrent: 1 })
    const holding = gate()
    const first = admission.run(5_000, async () => {
      await holding.opened
    })
    let ran = false
    const late = admission.run(20, async () => {
      ran = true
      await Promise.resolve()
    })
    await expect(late).rejects.toBeInstanceOf(ApiError)
    await expect(late).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    expect(admission.depth()).toEqual({ running: 1, waiting: 0 })

    // The slot it never took is still one slot: the next read gets it.
    holding.open()
    await first
    expect(await admission.run(20, async () => await Promise.resolve('next'))).toBe('next')
    expect(ran).toBe(false)
  })

  it('tells the work how long it waited, so the wait comes out of its deadline', async () => {
    const admission = createAdmission({ maxConcurrent: 1 })
    const holding = gate()
    const first = admission.run(5_000, async (waitedMs) => {
      await holding.opened
      return waitedMs
    })
    const second = admission.run(5_000, async (waitedMs) => await Promise.resolve(waitedMs))
    await new Promise((resolve) => setTimeout(resolve, 30))
    holding.open()
    expect(await first).toBeLessThan(5)
    expect(await second).toBeGreaterThanOrEqual(25)
  })
})

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const PUBLIC_KEY_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString()
const PRIVATE_KEY_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const AUDIENCE = 'query-gateway:test'
const KEY_ID = 'oa-query-2026-12'
const ORIGIN = 'https://gateway.test'
const SIGNED_AT = new Date('2026-07-28T12:00:00.000Z')
const SITE = '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77'

/** Holds every query until released, and remembers which statements ran. */
class HeldReader implements ClickHouseReader {
  readonly running: ClickHouseQuery[] = []
  readonly #release: (() => void)[] = []

  async query(input: ClickHouseQuery): Promise<ClickHouseQueryResult> {
    this.running.push(input)
    await new Promise<void>((resolve, reject) => {
      this.#release.push(resolve)
      input.signal.addEventListener('abort', () => {
        const error = new Error('aborted')
        error.name = 'AbortError'
        reject(error)
      })
    })
    return { rows: [{}] }
  }

  releaseOne(): void {
    this.#release.shift()?.()
  }

  releaseAll(): void {
    for (const release of this.#release.splice(0)) release()
  }
}

function buildApp(env: Record<string, string>) {
  const reader = new HeldReader()
  const app = createApp({
    service: createServiceMetadata({
      name: 'query-gateway',
      version: '1.0.0-test',
      environment: 'test',
    }),
    logger: createCapturedLogger().logger,
    env: loadServiceEnv(
      'query-gateway',
      testEnv({
        QUERY_SIGNING_PUBLIC_KEY: PUBLIC_KEY_PEM,
        QUERY_SIGNING_KEY_ID: KEY_ID,
        QUERY_GATEWAY_AUDIENCE: AUDIENCE,
        ...env,
      }),
    ),
    reader,
    nonceStore: new InMemoryNonceStore({ now: () => SIGNED_AT.getTime() }),
    now: () => SIGNED_AT,
  })
  const post = async (body: unknown, signal?: AbortSignal): Promise<Response> => {
    const signedBody = JSON.stringify(body)
    const headers = signRequest({
      privateKeyPem: PRIVATE_KEY_PEM,
      keyId: KEY_ID,
      audience: AUDIENCE,
      method: 'POST',
      url: `${ORIGIN}/v1/query`,
      body: signedBody,
      nonce: randomUUID(),
      issuedAt: SIGNED_AT,
      lifetimeMs: 30_000,
    })
    return await app.request(`${ORIGIN}/v1/query`, {
      method: 'POST',
      body: signedBody,
      headers: { 'content-type': 'application/json', ...headers },
      ...(signal ? { signal } : {}),
    })
  }
  return { post, reader }
}

/** A split over the week starting on `day` of July: distinct, so never a cache hit. */
const split = (day: number) => ({
  operation: 'analytics.visitor_types',
  params: {
    site_id: SITE,
    from: `2026-07-${String(day).padStart(2, '0')}T00:00:00.000Z`,
    to: `2026-07-${String(day + 7).padStart(2, '0')}T00:00:00.000Z`,
  },
})

const filtered = (filters: unknown[]) => ({
  operation: 'analytics.filtered_sessions_hour',
  params: {
    site_id: SITE,
    from: '2026-07-01T00:00:00.000Z',
    to: '2026-07-08T00:00:00.000Z',
    timezone: 'UTC',
    filters,
  },
})

describe('the gateway admits visitor lookups a few at a time', () => {
  it('holds the second lookup until the first is done, and lets other reads past', async () => {
    const { post, reader } = buildApp({ QUERY_VISITOR_LOOKUP_MAX_CONCURRENCY: '1' })
    const first = post(split(1))
    const second = post(
      filtered([{ dimension: 'visitor_type', operator: 'is', values: ['returning'] }]),
    )
    // Not a lookup: the same statement, with a filter that names no type.
    const other = post(filtered([{ dimension: 'country', operator: 'is', values: ['US'] }]))
    await new Promise((resolve) => setTimeout(resolve, 30))

    // One lookup is running. The other waits, and the ordinary read does not.
    expect(reader.running.map((query) => query.parameters['vt_on'] ?? 'split')).toEqual([
      'split',
      0,
    ])

    reader.releaseOne()
    expect((await first).status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(reader.running).toHaveLength(3)
    expect(reader.running[2]?.parameters['vt_on']).toBe(1)

    reader.releaseOne()
    reader.releaseOne()
    expect((await second).status).toBe(200)
    expect((await other).status).toBe(200)
  })

  it('never lets a waiting lookup outlive the one deadline a request has', async () => {
    const { post, reader } = buildApp({
      QUERY_VISITOR_LOOKUP_MAX_CONCURRENCY: '1',
      QUERY_TIMEOUT_MS: '100',
    })
    const startedAt = performance.now()
    const [a, b] = await Promise.all([post(split(1)), post(split(2))])
    // The first ran out of time in ClickHouse. The second spent its whole
    // deadline waiting for that slot, so it is refused -- as a wait that timed
    // out (503), or, when the slot came free with a moment left, as a read
    // that then ran out of it (504). Either way retryable, and either way it
    // did not get a fresh fifteen seconds for having queued.
    expect(a.status).toBe(504)
    expect([503, 504]).toContain(b.status)
    expect(((await b.json()) as { error: { code: string } }).error.code).toBe('SERVICE_UNAVAILABLE')
    expect(performance.now() - startedAt).toBeLessThan(1_000)
    expect(reader.running.length).toBeLessThanOrEqual(2)
  })
})

/**
 * The person-level reads and the funnels.
 *
 * A visitor search, a profile and a funnel aggregate `events_raw` over the
 * whole range, per visitor, and most of them are never cached. Behind the door
 * limit alone sixteen could run at once; on the single small host a self-hosted
 * install is, that is sixteen times a read whose memory is the range's
 * visitors. They have a class of their own and its own, smaller, limit.
 */
describe('the gateway admits heavy reads a few at a time', () => {
  const HEAVY = [
    'analytics.visitor_search',
    'analytics.visitor_search_filtered',
    'analytics.visitor_accounts',
    'analytics.visitor_identity',
    'analytics.visitor_profile',
    'analytics.visitor_timeline',
    'analytics.funnel_visitor',
    'analytics.funnel_session',
    'analytics.filtered_funnel_visitor',
    'analytics.filtered_funnel_session',
  ]

  it('classes every person-level read, every funnel and every filtered lifetime-value read', () => {
    const heavy = [...QUERY_OPERATIONS.values()]
      .filter((operation) => operation.admissionClass({}) === 'heavy')
      .map((operation) => operation.id)
    const lifetime = [...QUERY_OPERATIONS.keys()].filter((id) =>
      id.startsWith('analytics.filtered_lifetime_value_'),
    )
    expect(lifetime.length).toBeGreaterThan(0)
    expect(new Set(heavy)).toEqual(new Set([...HEAVY, ...lifetime]))
    // Whatever the filter set names: a filtered one that also asks for a
    // visitor type is still one read, in this class.
    for (const id of heavy) {
      expect(QUERY_OPERATIONS.get(id)!.admissionClass({ vt_on: 1 }), id).toBe('heavy')
    }
  })

  const search = (day: number) => ({
    operation: 'analytics.visitor_search',
    params: {
      site_id: SITE,
      from: `2026-07-${String(day).padStart(2, '0')}T00:00:00.000Z`,
      to: `2026-07-${String(day + 7).padStart(2, '0')}T00:00:00.000Z`,
    },
  })

  it('runs two at once by default and holds the third', async () => {
    const { post, reader } = buildApp({})
    const all = [post(search(1)), post(search(2)), post(search(3))]
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(reader.running).toHaveLength(2)
    reader.releaseOne()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(reader.running).toHaveLength(3)
    reader.releaseOne()
    reader.releaseOne()
    for (const response of await Promise.all(all)) expect(response.status).toBe(200)
  })

  it('has its own limit: a visitor lookup and an ordinary read go past a held one', async () => {
    const { post, reader } = buildApp({
      QUERY_HEAVY_MAX_CONCURRENCY: '1',
      QUERY_VISITOR_LOOKUP_MAX_CONCURRENCY: '1',
    })
    const first = post(search(1))
    const second = post(search(2))
    const lookup = post(split(1))
    const other = post(filtered([{ dimension: 'country', operator: 'is', values: ['US'] }]))
    await new Promise((resolve) => setTimeout(resolve, 30))
    // One search runs, the other waits; the split and the plain read do not.
    expect(reader.running).toHaveLength(3)
    expect(reader.running.filter((query) => 'visitor_prefix' in query.parameters)).toHaveLength(1)

    reader.releaseOne()
    expect((await first).status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(reader.running.filter((query) => 'visitor_prefix' in query.parameters)).toHaveLength(2)
    reader.releaseOne()
    reader.releaseOne()
    reader.releaseOne()
    for (const response of await Promise.all([second, lookup, other])) {
      expect(response.status).toBe(200)
    }
  })
})

/**
 * A dashboard page asks for its cards in one burst, and a filter change asks
 * again before the first burst has finished: the browser drops the old
 * requests and the api drops its calls here. Work nobody will read must give
 * its slot back at once, or the page's second burst finds the door full of
 * its own abandoned first one and is refused (the release-candidate check saw
 * exactly that on the Revenue page).
 */
describe('the door limit is spent on work somebody is waiting for', () => {
  const ordinary = (day: number) =>
    filtered([{ dimension: 'country', operator: 'is', values: [`C${day}`] }])

  const settle = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  }

  it('answers a burst whose predecessors were abandoned, and stops their ClickHouse reads', async () => {
    const { post, reader } = buildApp({ QUERY_MAX_CONCURRENCY: '8' })
    const callers = Array.from({ length: 8 }, () => new AbortController())
    const first = callers.map(async (caller, index) => {
      await post(ordinary(index), caller.signal).catch(() => undefined)
    })
    await settle()
    expect(reader.running).toHaveLength(8)

    for (const caller of callers) caller.abort()
    await settle()
    // The ClickHouse side of each abandoned read was told to stop.
    expect(reader.running.every((query) => query.signal.aborted)).toBe(true)

    const second = Array.from({ length: 8 }, (_, index) => post(ordinary(100 + index)))
    await settle()
    expect(reader.running).toHaveLength(16)
    reader.releaseAll()
    for (const response of await Promise.all(second)) expect(response.status).toBe(200)
    await Promise.all(first)
  })

  it("lets one Overview load's first wave through on the default door", async () => {
    // Counted from the api's routes: the Overview asks for about 33 reads at
    // once and up to 38 in all, a Revenue filter change for 24. The default
    // carries one of those with room for a second tab beside it.
    const { post, reader } = buildApp({})
    const burst = Array.from({ length: 40 }, (_, index) => post(ordinary(index)))
    await settle()
    expect(reader.running).toHaveLength(40)
    reader.releaseAll()
    for (const response of await Promise.all(burst)) expect(response.status).toBe(200)
  })

  it('asks ClickHouse to cancel a read whose connection the gateway closes', async () => {
    const { post, reader } = buildApp({})
    const response = post(ordinary(1))
    await settle()
    expect(reader.running[0]?.settings).toMatchObject({
      cancel_http_readonly_queries_on_client_close: 1,
    })
    reader.releaseAll()
    expect((await response).status).toBe(200)
  })

  it('does not count a read waiting for its admission class against the door', async () => {
    const { post, reader } = buildApp({
      QUERY_MAX_CONCURRENCY: '4',
      QUERY_HEAVY_MAX_CONCURRENCY: '1',
    })
    const searches = [1, 2, 3, 4].map(
      async (day) =>
        await post({
          operation: 'analytics.visitor_search',
          params: {
            site_id: SITE,
            from: `2026-07-${String(day).padStart(2, '0')}T00:00:00.000Z`,
            to: `2026-07-${String(day + 7).padStart(2, '0')}T00:00:00.000Z`,
          },
        }),
    )
    await settle()
    // One search runs and three wait: they hold no door slot while they do,
    // so the same page's ordinary reads go past them.
    const others = [1, 2, 3].map(async (day) => await post(ordinary(day)))
    await settle()
    expect(reader.running).toHaveLength(4)

    for (let round = 0; round < 8; round += 1) {
      reader.releaseAll()
      await settle()
    }
    for (const response of await Promise.all([...searches, ...others])) {
      expect(response.status).toBe(200)
    }
  })

  it('drops a waiter whose caller went away, so it never reaches ClickHouse', async () => {
    const { post, reader } = buildApp({ QUERY_HEAVY_MAX_CONCURRENCY: '1' })
    const search = (day: number) => ({
      operation: 'analytics.visitor_search',
      params: {
        site_id: SITE,
        from: `2026-07-${String(day).padStart(2, '0')}T00:00:00.000Z`,
        to: `2026-07-${String(day + 7).padStart(2, '0')}T00:00:00.000Z`,
      },
    })
    const first = post(search(1))
    const caller = new AbortController()
    const abandoned = post(search(2), caller.signal).catch(() => undefined)
    const third = post(search(3))
    await settle()
    expect(reader.running).toHaveLength(1)

    caller.abort()
    await settle()
    reader.releaseOne()
    await settle()
    // The third search took the slot; the abandoned one was never sent.
    expect(reader.running).toHaveLength(2)
    expect(reader.running[1]?.parameters['from']).toBe('2026-07-03 00:00:00.000')
    reader.releaseAll()
    expect((await first).status).toBe(200)
    expect((await third).status).toBe(200)
    await abandoned
  })
})
