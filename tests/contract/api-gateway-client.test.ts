import { generateKeyPairSync } from 'node:crypto'
import { ApiError } from '@openanalytics/contracts'
import { EPOCH_IMPORT_CUTOVER, loadServiceEnv, NIL_IMPORT_RUN_ID } from '@openanalytics/domain'
import { createServiceMetadata } from '@openanalytics/observability'
import { createCapturedLogger, testEnv } from '@openanalytics/testkit'
import { describe, expect, it } from 'vitest'
import { createApp as createGatewayApp } from '../../apps/query-gateway/src/app.ts'
import type {
  ClickHouseQuery,
  ClickHouseQueryResult,
  ClickHouseReader,
} from '../../apps/query-gateway/src/clickhouse.ts'
import { InMemoryNonceStore } from '../../apps/query-gateway/src/nonce-store.ts'
import {
  bindCallerSignal,
  bindPublishedImport,
  HttpAnalyticsGateway,
  withCallerSignal,
} from '../../apps/api/src/gateway-client.ts'

/**
 * Milestone 7 item 5: the API's signed service client and the gateway's
 * verification are two halves of one scheme, and a signer that drifts from its
 * verifier is the way this breaks. This proves the halves agree by pointing the
 * real `HttpAnalyticsGateway` at a real query-gateway app through a fetch shim —
 * the same signature the API mints in production is verified by the same
 * middleware, with no shared code between signer and verifier beyond
 * `@openanalytics/auth`.
 */

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const PUBLIC_KEY_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString()
const PRIVATE_KEY_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

const AUDIENCE = 'query-gateway:test'
const KEY_ID = 'oa-query-2026-07'
const GATEWAY_URL = 'https://gateway.test'

class RecordingReader implements ClickHouseReader {
  readonly calls: ClickHouseQuery[] = []
  query(input: ClickHouseQuery): Promise<ClickHouseQueryResult> {
    this.calls.push(input)
    return Promise.resolve({ rows: [{ events: 42, pageviews: 30, visitors: 12 }] })
  }
}

function buildGateway() {
  const reader = new RecordingReader()
  const app = createGatewayApp({
    service: createServiceMetadata({ name: 'query-gateway', version: 't', environment: 'test' }),
    logger: createCapturedLogger().logger,
    env: loadServiceEnv(
      'query-gateway',
      testEnv({
        QUERY_SIGNING_PUBLIC_KEY: PUBLIC_KEY_PEM,
        QUERY_SIGNING_KEY_ID: KEY_ID,
        QUERY_GATEWAY_AUDIENCE: AUDIENCE,
      }),
    ),
    reader,
    nonceStore: new InMemoryNonceStore(),
    cache: null,
  })
  // Route the client's fetch straight into the app instance.
  const fetchShim: typeof globalThis.fetch = (input, init) =>
    Promise.resolve(app.request(input as string, init as RequestInit))
  return { app, reader, fetchShim }
}

function clientFor(fetchImpl: typeof globalThis.fetch, extra: { retryBackoffMs?: number } = {}) {
  return new HttpAnalyticsGateway({
    ...extra,
    gatewayUrl: GATEWAY_URL,
    privateKeyPem: PRIVATE_KEY_PEM,
    keyId: KEY_ID,
    audience: AUDIENCE,
    signatureLifetimeMs: 30_000,
    timeoutMs: 5_000,
    fetch: fetchImpl,
  })
}

describe('HttpAnalyticsGateway (D-208 signing half)', () => {
  it('signs a request the real gateway accepts, and passes rows and meta through', async () => {
    const { reader, fetchShim } = buildGateway()
    const client = clientFor(fetchShim)

    const result = await client.query('analytics.overview_hour', {
      site_id: '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77',
      from: '2026-07-01T00:00:00.000Z',
      to: '2026-07-21T00:00:00.000Z',
      import_run_id: NIL_IMPORT_RUN_ID,
      import_cutover: EPOCH_IMPORT_CUTOVER,
      timezone: 'UTC',
    })

    expect(result.operation).toBe('analytics.overview_hour')
    expect(result.rows).toEqual([{ events: 42, pageviews: 30, visitors: 12 }])
    expect(result.meta.cached).toBe(false)
    // The typed params reached ClickHouse as bound values via the gateway.
    expect(reader.calls).toHaveLength(1)
  })

  it('turns an unreachable gateway into a typed error, never empty rows', async () => {
    const dead: typeof globalThis.fetch = () => Promise.reject(new Error('ECONNREFUSED'))
    const client = clientFor(dead)

    await expect(
      client.query('analytics.overview_hour', {
        site_id: '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77',
        from: '2026-07-01T00:00:00.000Z',
        to: '2026-07-21T00:00:00.000Z',
      }),
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
  })

  it('preserves a gateway validation fault instead of laundering it to 503', async () => {
    const { fetchShim } = buildGateway()
    const client = clientFor(fetchShim)

    // A UUID the operation schema rejects: the gateway answers VALIDATION_FAILED.
    const error = await client
      .query('analytics.overview_hour', {
        site_id: 'not-a-uuid',
        from: '2026-07-01T00:00:00.000Z',
        to: '2026-07-21T00:00:00.000Z',
      })
      .catch((e: unknown) => e)

    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).code).toBe('VALIDATION_FAILED')
  })
})

const OVERVIEW = {
  site_id: '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77',
  from: '2026-07-01T00:00:00.000Z',
  to: '2026-07-21T00:00:00.000Z',
  import_run_id: NIL_IMPORT_RUN_ID,
  import_cutover: EPOCH_IMPORT_CUTOVER,
  timezone: 'UTC',
}

const shed = (): Response =>
  Response.json(
    {
      error: {
        code: 'SERVICE_UNAVAILABLE',
        message: 'Gateway is at capacity',
        request_id: 'req_1',
        details: { max_concurrent: 16 },
      },
    },
    { status: 503 },
  )

const answered = (): Response =>
  Response.json({
    operation: 'analytics.overview_hour',
    rows: [{ events: 1 }],
    meta: { row_count: 1, truncated: false, elapsed_ms: 1, cached: false },
  })

/**
 * A dashboard that changes a filter drops the requests it no longer wants.
 * The api's calls for them must stop too: a gateway read nobody will receive
 * still holds one of the gateway's slots, and enough of them refuse the
 * page's next burst.
 */
describe('HttpAnalyticsGateway and its caller', () => {
  it("stops the gateway call when the api request's caller hangs up", async () => {
    const seen: AbortSignal[] = []
    const hanging: typeof globalThis.fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal as AbortSignal
        seen.push(signal)
        signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        })
      })
    const client = clientFor(hanging)
    const caller = new AbortController()

    const pending = withCallerSignal(caller.signal, () =>
      client.query('analytics.overview_hour', OVERVIEW),
    ).catch((error: unknown) => error)
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(seen).toHaveLength(1)
    expect(seen[0]?.aborted).toBe(false)

    caller.abort()
    const error = await pending
    expect(seen[0]?.aborted).toBe(true)
    expect(error).toBeInstanceOf(ApiError)
    // Not a timeout: nobody waited for this answer, so it is not one.
    expect((error as ApiError).details).toMatchObject({ abandoned: true })
  })

  it('retries a gateway that shed the call, with a fresh signature', async () => {
    const nonces: (string | null)[] = []
    let calls = 0
    const busyOnce: typeof globalThis.fetch = (_input, init) => {
      calls += 1
      nonces.push(new Headers(init?.headers).get('x-oa-nonce'))
      return Promise.resolve(calls === 1 ? shed() : answered())
    }
    const client = clientFor(busyOnce, { retryBackoffMs: 1 })

    const result = await client.query('analytics.overview_hour', OVERVIEW)
    expect(result.rows).toEqual([{ events: 1 }])
    expect(calls).toBe(2)
    // The gateway refuses a replayed nonce, so a retry is a new signature.
    expect(new Set(nonces).size).toBe(2)
  })

  it('gives up after two retries, and does not retry what was not a shed', async () => {
    let calls = 0
    const alwaysBusy: typeof globalThis.fetch = () => {
      calls += 1
      return Promise.resolve(shed())
    }
    await expect(
      clientFor(alwaysBusy, { retryBackoffMs: 1 }).query('analytics.overview_hour', OVERVIEW),
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    expect(calls).toBe(3)

    calls = 0
    const failed: typeof globalThis.fetch = () => {
      calls += 1
      return Promise.resolve(
        Response.json(
          {
            error: {
              code: 'SERVICE_UNAVAILABLE',
              message: 'Analytics query could not be completed',
              request_id: 'req_2',
              details: { operation: 'analytics.overview_hour' },
            },
          },
          { status: 503 },
        ),
      )
    }
    await expect(
      clientFor(failed, { retryBackoffMs: 1 }).query('analytics.overview_hour', OVERVIEW),
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    expect(calls).toBe(1)
  })
})

it('signs only reads that need history and binds only used parameters', async () => {
  const { reader, fetchShim } = buildGateway()
  const attached: boolean[] = []
  const client = clientFor((input, init) => {
    attached.push(Boolean(JSON.parse(String(init?.body)).history))
    return fetchShim(input, init)
  })
  await bindCallerSignal()(
    { req: { raw: new Request('https://example.org') } } as Parameters<
      ReturnType<typeof bindCallerSignal>
    >[0],
    async () => {
      const site_id = OVERVIEW.site_id
      bindPublishedImport({
        siteId: site_id,
        publishedImportRunId: '9f0f6f2e-6b32-4f0b-9e0a-6d1f0f6c2b41',
        importCutoverDate: '2026-07-01',
        historyTimezone: 'UTC',
      })
      const range = { site_id, from: OVERVIEW.from, to: OVERVIEW.to }
      await client.query('analytics.overview_day', OVERVIEW)
      await client.query('analytics.visitor_types', range)
      await client.query('analytics.visitor_identity', { ...range, visitor: 'v1' })
      await client.query('analytics.funnel_session', {
        ...range,
        steps: ['/a', '/b'],
        window_ms: 1000,
      })
      for (const [dimension, value] of [
        ['country', 'US'],
        ['visitor_type', 'new'],
      ]) {
        await client.query('analytics.filtered_overview_day', {
          ...range,
          filters: [{ dimension, operator: 'is', values: [value] }],
        })
      }
      await client.query('analytics.outbound_links_day', {
        ...range,
        from: '2026-06-30T00:00:00.000Z',
      })
      await client.query('analytics.revenue_events_before_purchase', {
        ...range,
        window_ms: 86400000,
      })
      for (const crawlerHistory of [false, true]) {
        bindPublishedImport({
          siteId: site_id,
          publishedImportRunId: '9f0f6f2e-6b32-4f0b-9e0a-6d1f0f6c2b41',
          importCutoverDate: '2026-07-01',
          historyTimezone: 'UTC',
          crawlerHistory,
        })
        await client.query('analytics.crawler_summary', {
          ...range,
          from: '2026-06-30T00:00:00.000Z',
          verdicts: ['verified'],
        })
      }
    },
  )
  expect.soft(attached).toEqual([false, true, true, true, false, true, true, true, false, true])
  expect.soft(reader.calls[0]?.sql).toContain('FROM metrics_1d')
  expect(reader.calls[6]?.parameters).not.toHaveProperty('history_run')
})
