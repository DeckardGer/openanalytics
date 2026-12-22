import { signRequest } from '@openanalytics/auth'
import { loadServiceEnv } from '@openanalytics/domain'
import { createServiceMetadata } from '@openanalytics/observability'
import { createCapturedLogger, testEnv } from '@openanalytics/testkit'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createApp } from '../../apps/query-gateway/src/app.ts'
import type {
  ClickHouseQuery,
  ClickHouseQueryResult,
} from '../../apps/query-gateway/src/clickhouse.ts'
import { InMemoryNonceStore } from '../../apps/query-gateway/src/nonce-store.ts'

/**
 * A dashboard's cards ask for the same thing at the same moment, before any
 * answer exists for the cache to hold. One read runs and all of them get it.
 */

const keys = generateKeyPairSync('ed25519')
const PRIVATE = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const PUBLIC = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString()
const NOW = new Date('2026-08-01T10:00:00.000Z')
const URL_ = 'http://gateway.test/v1/query'
const SITE_A = '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77'
const SITE_B = '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c78'

interface Held {
  readonly query: ClickHouseQuery
  readonly answer: (buckets: number) => void
  readonly fail: (error: Error) => void
}

function harness(env: Record<string, string> = {}) {
  /** Every read that reached ClickHouse, answered by hand. */
  const reads: Held[] = []
  const app = createApp({
    service: createServiceMetadata({ name: 'query-gateway', version: '1', environment: 'test' }),
    logger: createCapturedLogger().logger,
    env: loadServiceEnv(
      'query-gateway',
      testEnv({
        QUERY_SIGNING_PUBLIC_KEY: PUBLIC,
        QUERY_SIGNING_KEY_ID: 'k1',
        QUERY_GATEWAY_AUDIENCE: 'query-gateway',
        ...env,
      }),
    ),
    reader: {
      query: (query) =>
        new Promise<ClickHouseQueryResult>((resolve, reject) => {
          query.signal.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          )
          reads.push({
            query,
            answer: (buckets) => resolve({ rows: [{ buckets }] }),
            fail: reject,
          })
        }),
    },
    nonceStore: new InMemoryNonceStore({ now: () => NOW.getTime() }),
    now: () => NOW,
  })

  const ask = async (site = SITE_A, options: { signal?: AbortSignal; epoch?: number } = {}) => {
    const body = JSON.stringify({
      operation: 'analytics.freshness',
      params: { site_id: site },
      cache_epoch: options.epoch ?? 0,
    })
    const response = await app.request(
      new Request(URL_, {
        method: 'POST',
        body,
        ...(options.signal ? { signal: options.signal } : {}),
        headers: {
          'content-type': 'application/json',
          ...signRequest({
            privateKeyPem: PRIVATE,
            keyId: 'k1',
            audience: 'query-gateway',
            method: 'POST',
            url: URL_,
            body,
            nonce: randomUUID(),
            issuedAt: NOW,
            lifetimeMs: 30_000,
          }),
        },
      }),
    )
    const json = (await response.json()) as { rows?: { buckets: number }[] }
    return { status: response.status, buckets: json.rows?.[0]?.buckets }
  }
  /** Lets every request in flight get as far as it can. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
  return { ask, reads, settle }
}

describe('identical reads in flight together', () => {
  it('runs one and gives every caller its answer', async () => {
    const { ask, reads, settle } = harness()
    const cards = [ask(), ask(), ask(), ask()]
    await settle()
    expect(reads).toHaveLength(1)

    reads[0]?.answer(7)

    expect(await Promise.all(cards)).toEqual(Array(4).fill({ status: 200, buckets: 7 }))
  })

  it('never shares across sites or cache epochs', async () => {
    const { ask, reads, settle } = harness()
    const asked = [ask(SITE_A), ask(SITE_B), ask(SITE_A, { epoch: 1 })]
    await settle()
    expect(reads.map((read) => read.query.parameters['site_id'])).toEqual([SITE_A, SITE_B, SITE_A])

    reads.forEach((read, index) => read.answer(index + 1))

    expect((await Promise.all(asked)).map((answer) => answer.buckets)).toEqual([1, 2, 3])
  })

  it('holds nothing afterwards: an uncacheable read asked again runs again', async () => {
    const { ask, reads, settle } = harness()
    const first = ask()
    await settle()
    reads[0]?.answer(1)
    expect((await first).buckets).toBe(1)

    const second = ask()
    await settle()
    reads[1]?.answer(2)
    expect((await second).buckets).toBe(2)
  })

  it('starts the read again when the caller that started it hangs up', async () => {
    const { ask, reads, settle } = harness()
    const leaving = new AbortController()
    const starter = ask(SITE_A, { signal: leaving.signal })
    await settle()
    const waiting = [ask(), ask()]
    await settle()
    expect(reads).toHaveLength(1)

    leaving.abort()
    await vi.waitFor(() => expect(reads).toHaveLength(2))
    reads[1]?.answer(9)

    expect(await Promise.all(waiting)).toEqual(Array(2).fill({ status: 200, buckets: 9 }))
    expect((await starter).status).not.toBe(200)
  })

  it('leaves the read running when a caller that was waiting hangs up', async () => {
    const { ask, reads, settle } = harness()
    const starter = ask()
    await settle()
    const leaving = new AbortController()
    const waiting = ask(SITE_A, { signal: leaving.signal })
    await settle()

    leaving.abort()
    expect((await waiting).status).not.toBe(200)
    expect(reads[0]?.query.signal.aborted).toBe(false)
    reads[0]?.answer(3)

    expect((await starter).buckets).toBe(3)
  })

  it('gives every caller the failure, and does not keep it', async () => {
    const { ask, reads, settle } = harness()
    const cards = [ask(), ask()]
    await settle()
    reads[0]?.fail(new Error('clickhouse is gone'))
    expect((await Promise.all(cards)).map((answer) => answer.status)).toEqual([503, 503])

    const retry = ask()
    await settle()
    reads[1]?.answer(5)
    expect((await retry).buckets).toBe(5)
  })

  it('leaves room at the door for other cards while they wait', async () => {
    const { ask, reads, settle } = harness({ QUERY_MAX_CONCURRENCY: '2' })
    const cards: Promise<{ status: number }>[] = []
    // One at a time, as separate requests arrive: each waits without a slot.
    for (let card = 0; card < 5; card += 1) {
      cards.push(ask())
      await settle()
    }
    const other = ask(SITE_B)
    await settle()
    expect(reads.map((read) => read.query.parameters['site_id'])).toEqual([SITE_A, SITE_B])

    for (const read of reads) read.answer(1)
    expect((await Promise.all([...cards, other])).map((answer) => answer.status)).toEqual(
      Array(6).fill(200),
    )
  })
})
