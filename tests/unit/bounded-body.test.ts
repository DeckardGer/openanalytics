import { EVENT_LIMITS, errorEnvelopeSchema } from '@openanalytics/contracts'
import { createServiceMetadata } from '@openanalytics/observability'
import { createServiceApp, limitRequestBody } from '@openanalytics/observability/hono'
import { createCapturedLogger, testEnv } from '@openanalytics/testkit'
import { loadServiceEnv } from '@openanalytics/domain'
import { describe, expect, it } from 'vitest'
import { createApp } from '../../apps/api/src/app.ts'
import { readIngestBody } from '../../apps/collector/src/body.ts'
import { boundedBody } from '../../apps/query-gateway/src/auth.ts'

/**
 * A body over the limit is refused without being held.
 *
 * Asserted on how much was *pulled*, not on the 413: every one of these paths
 * already answered 413, after buffering the whole upload to find out.
 */

const CHUNK = 64 * 1024
const OFFERED = 64 * 1_048_576

function endlessUpload(url: string): { request: Request; pulled: () => number } {
  let sent = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= OFFERED) return controller.close()
      sent += CHUNK
      controller.enqueue(new Uint8Array(CHUNK).fill(32))
    },
  })
  return {
    request: new Request(url, {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json' },
      duplex: 'half',
    } as RequestInit),
    pulled: () => sent,
  }
}

const service = createServiceMetadata({ name: 'api', version: '1.0.0', environment: 'test' })

describe('request body limits', () => {
  it('stops reading an anonymous upload to the api', async () => {
    const app = createApp({
      service,
      logger: createCapturedLogger().logger,
      env: loadServiceEnv('api', testEnv()),
    })
    const upload = endlessUpload('http://api.test/v1/oauth/register')

    const response = await app.fetch(upload.request)

    expect(response.status).toBe(413)
    const { error } = errorEnvelopeSchema.parse(await response.json())
    expect(error.code).toBe('PAYLOAD_TOO_LARGE')
    expect(upload.pulled()).toBeLessThan(4 * 1_048_576)
  })

  it('stops reading an ingest upload at the wire limit', async () => {
    const app = createServiceApp({ service, logger: createCapturedLogger().logger })
    app.post('/', async (c) => c.json(await readIngestBody(c)))
    const upload = endlessUpload('http://collector.test/')

    const response = await app.fetch(upload.request)

    expect(response.status).toBe(413)
    const { error } = errorEnvelopeSchema.parse(await response.json())
    expect(error.details).toEqual({ reason: 'body_too_large', limit: EVENT_LIMITS.maxBatchBytes })
    expect(upload.pulled()).toBeLessThan(EVENT_LIMITS.maxBatchBytes + 4 * CHUNK)
  })

  it('stops reading a gateway request before its signature is checked', async () => {
    const app = createServiceApp({ service, logger: createCapturedLogger().logger })
    app.use('*', boundedBody({ maxBytes: 65_536 }) as never)
    const upload = endlessUpload('http://gateway.test/')

    const response = await app.fetch(upload.request)

    expect(response.status).toBe(413)
    expect(upload.pulled()).toBeLessThan(5 * CHUNK)
  })

  it('hands a chunked body within the limit on unchanged', async () => {
    const app = createServiceApp({ service, logger: createCapturedLogger().logger })
    app.use('*', limitRequestBody(1024))
    app.post('/', async (c) => c.json({ body: await c.req.text(), type: c.req.header('x-kept') }))
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"a":'))
        controller.enqueue(new TextEncoder().encode('"é"}'))
        controller.close()
      },
    })

    const response = await app.request('/', {
      method: 'POST',
      body,
      headers: { 'x-kept': 'yes' },
      duplex: 'half',
    } as RequestInit)

    expect(await response.json()).toEqual({ body: '{"a":"é"}', type: 'yes' })
  })

  it('refuses a declared length over the limit without reading it', async () => {
    const app = createServiceApp({ service, logger: createCapturedLogger().logger })
    app.use('*', limitRequestBody(1024))
    app.post('/', (c) => c.text('read'))

    const response = await app.request('/', {
      method: 'POST',
      body: 'x',
      headers: { 'content-length': '4096' },
    })

    expect(response.status).toBe(413)
  })
})
