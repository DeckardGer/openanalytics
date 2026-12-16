import { generateKeyPairSync } from 'node:crypto'
import { signRequest } from '@openanalytics/auth'
import { loadVerifyKey } from '@openanalytics/auth/service-signature'
import { externalUserIdHash, loadServiceEnv } from '@openanalytics/domain'
import { createServiceMetadata } from '@openanalytics/observability'
import { createCapturedLogger, testEnv } from '@openanalytics/testkit'
import { describe, expect, it } from 'vitest'
import { HttpIdentifyHasher } from '../../apps/api/src/identify-lookup.ts'
import { createApp } from '../../apps/collector/src/app.ts'
import {
  createIdentifyLookupApp,
  type IdentifyLookupOptions,
} from '../../apps/collector/src/identify-lookup.ts'

/**
 * The identify() lookup behind visitor search: the api asks the collector to
 * apply the one derivation it may not hold the key for.
 *
 * Proven end to end — the api's real client signing, the collector's real
 * route verifying — so a drift in either half fails here:
 *
 * - the answer is byte for byte the hash the collector stores on an identify
 *   event, so a search finds what ingest wrote;
 * - only a request the api signed, for this audience, is answered — a
 *   signature minted for the query gateway is refused, as is an unsigned or a
 *   tampered request;
 * - the raw user id appears in no log line and no error;
 * - it is never on the public listener: it has a listener of its own, which
 *   no ingress routes to, and the public app answers 404 for `/internal/*`;
 * - it reads nothing it has not been asked to by a signed request, no more
 *   than 2 KB of it, and only a few requests at a time.
 */

const SITE = '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77'
const RAW = 'ana@customer.example'
const IDENTITY_KEY = { secret: 's'.repeat(48), keyVersion: 1 }
const AUDIENCE = 'identify-lookup:test'

function keyPair() {
  const pair = generateKeyPairSync('ed25519')
  return {
    privateKeyPem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  }
}

const service = createServiceMetadata({ name: 'collector', version: '1.0.0', environment: 'test' })

/** The internal listener's app, as `main.ts` serves it on its own port. */
function collector(publicKeyPem: string, over: Partial<IdentifyLookupOptions> = {}) {
  const captured = createCapturedLogger()
  const app = createIdentifyLookupApp({
    service,
    logger: captured.logger,
    lookup: {
      identityKey: IDENTITY_KEY,
      verifyKey: loadVerifyKey(publicKeyPem),
      audience: AUDIENCE,
      keyId: 'k1',
      ...over,
    },
  })
  return { app, captured }
}

/** The public listener's app — what Caddy, Traefik or any ingress reaches. */
function publicCollector() {
  return createApp({
    service,
    logger: createCapturedLogger().logger,
    env: loadServiceEnv('collector', testEnv()),
  })
}

const LOOKUP_URL = 'http://collector.test/internal/identify-hash'

function signed(privateKeyPem: string, body: string, over: { audience?: string } = {}) {
  return signRequest({
    privateKeyPem,
    keyId: 'k1',
    audience: over.audience ?? AUDIENCE,
    method: 'POST',
    url: LOOKUP_URL,
    body,
    nonce: 'n-1',
    issuedAt: new Date(),
    lifetimeMs: 30_000,
  })
}

const hasherFor = (
  app: { fetch: (request: Request) => Response | Promise<Response> },
  privateKeyPem: string,
  audience = AUDIENCE,
) =>
  new HttpIdentifyHasher({
    collectorUrl: 'http://collector.test/',
    privateKeyPem,
    keyId: 'k1',
    audience,
    fetch: async (input, init) => app.fetch(new Request(input as string, init)),
  })

describe('the collector’s identify() lookup', () => {
  it('answers the api with exactly the hash an identify event stores', async () => {
    const keys = keyPair()
    const { app, captured } = collector(keys.publicKeyPem)
    const hash = await hasherFor(app, keys.privateKeyPem).hash(SITE, `  ${RAW}  `)
    expect(hash).toBe(
      externalUserIdHash({ siteId: SITE, externalUserId: RAW, key: IDENTITY_KEY }).userId,
    )
    expect(JSON.stringify(captured.lines)).not.toContain(RAW)
  })

  it('refuses a signature minted for another audience — the query gateway’s', async () => {
    const keys = keyPair()
    const { app, captured } = collector(keys.publicKeyPem)
    await expect(
      hasherFor(app, keys.privateKeyPem, 'query-gateway:test').hash(SITE, RAW),
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    expect(JSON.stringify(captured.lines)).not.toContain(RAW)
  })

  it('refuses a request signed by another key, unsigned, or with its body changed', async () => {
    const keys = keyPair()
    const { app } = collector(keys.publicKeyPem)
    await expect(hasherFor(app, keyPair().privateKeyPem).hash(SITE, RAW)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    })

    const body = JSON.stringify({ site_id: SITE, external_user_id: RAW })
    const unsigned = await app.fetch(new Request(LOOKUP_URL, { method: 'POST', body }))
    expect(unsigned.status).toBe(401)
    expect(await unsigned.text()).not.toContain(RAW)

    const headers = signed(keys.privateKeyPem, body)
    const tampered = await app.fetch(
      new Request(LOOKUP_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify({ site_id: SITE, external_user_id: 'somebody-else' }),
      }),
    )
    expect(tampered.status).toBe(401)
  })

  it('logs a refused signature as one short warning with its reason, never a stack', async () => {
    const keys = keyPair()
    const { app, captured } = collector(keys.publicKeyPem)
    const body = JSON.stringify({ site_id: SITE, external_user_id: RAW })
    const unsigned = await app.fetch(new Request(LOOKUP_URL, { method: 'POST', body }))
    expect(unsigned.status).toBe(401)
    expect(((await unsigned.json()) as { error: { code: string } }).error.code).toBe(
      'UNAUTHENTICATED',
    )

    const refused = captured.find('identify_lookup_refused')
    expect(refused).toHaveLength(1)
    expect(refused[0]).toMatchObject({
      level: 'warn',
      code: 'UNAUTHENTICATED',
      reason: 'MISSING_SIGNATURE',
      retryable: false,
    })
    // Not the generic failure line, which carries the whole error object.
    expect(captured.find('request_failed')).toEqual([])
    expect(JSON.stringify(captured.lines)).not.toContain('stack')
    expect(JSON.stringify(captured.lines)).not.toContain(RAW)
  })

  it('is never served on the public listener', async () => {
    const keys = keyPair()
    const app = publicCollector()
    const body = JSON.stringify({ site_id: SITE, external_user_id: RAW })
    for (const path of ['/internal/identify-hash', '/internal/identify-hash/', '/internal/x']) {
      const res = await app.fetch(
        new Request(`http://collector.test${path}`, {
          method: 'POST',
          headers: signed(keys.privateKeyPem, body),
          body,
        }),
      )
      expect(res.status, path).toBe(404)
    }
    await expect(hasherFor(app, keys.privateKeyPem).hash(SITE, RAW)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      details: { reason: 'identify_lookup_unavailable', collector_status: 404 },
    })
  })

  it('refuses an unsigned request without reading its body', async () => {
    const keys = keyPair()
    const { app } = collector(keys.publicKeyPem)
    let pulled = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1
        controller.enqueue(new TextEncoder().encode('x'.repeat(1024)))
        if (pulled > 1000) controller.close()
      },
    })
    const res = await app.fetch(
      new Request(LOOKUP_URL, { method: 'POST', body: stream, duplex: 'half' } as RequestInit),
    )
    expect(res.status).toBe(401)
    // At most what the runtime prefetched: never the stream to its end.
    expect(pulled).toBeLessThan(5)
  })

  it('stops reading at 2 KB, whatever Content-Length claims, and cancels the stream', async () => {
    const keys = keyPair()
    const { app } = collector(keys.publicKeyPem)
    let pulled = 0
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1
        controller.enqueue(new TextEncoder().encode('x'.repeat(512)))
        if (pulled > 1000) controller.close()
      },
      cancel() {
        cancelled = true
      },
    })
    const res = await app.fetch(
      new Request(LOOKUP_URL, {
        method: 'POST',
        headers: signed(keys.privateKeyPem, '{}'),
        body: stream,
        duplex: 'half',
      } as RequestInit),
    )
    expect(res.status).toBe(413)
    expect(pulled).toBeLessThan(10)
    expect(cancelled).toBe(true)

    const declared = await app.fetch(
      new Request(LOOKUP_URL, {
        method: 'POST',
        headers: { ...signed(keys.privateKeyPem, '{}'), 'content-length': '100000' },
        body: '{}',
      }),
    )
    expect(declared.status).toBe(413)
  })

  it('answers only a few requests at a time', async () => {
    const keys = keyPair()
    const { app } = collector(keys.publicKeyPem, { maxInFlight: 2 })
    const body = JSON.stringify({ site_id: SITE, external_user_id: RAW })
    const releases: (() => void)[] = []
    const held = () =>
      app.fetch(
        new Request(LOOKUP_URL, {
          method: 'POST',
          headers: signed(keys.privateKeyPem, body),
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              releases.push(() => {
                controller.enqueue(new TextEncoder().encode(body))
                controller.close()
              })
            },
          }),
          duplex: 'half',
        } as RequestInit),
      )
    const first = held()
    const second = held()
    await new Promise((resolve) => setTimeout(resolve, 10))
    const third = await app.fetch(
      new Request(LOOKUP_URL, { method: 'POST', headers: signed(keys.privateKeyPem, body), body }),
    )
    expect(third.status).toBe(503)
    for (const release of releases) release()
    expect((await first).status).toBe(200)
    expect((await second).status).toBe(200)
    const after = await app.fetch(
      new Request(LOOKUP_URL, { method: 'POST', headers: signed(keys.privateKeyPem, body), body }),
    )
    expect(after.status).toBe(200)
  })

  it('takes a user id as long as the tracker sends, and no longer', async () => {
    const keys = keyPair()
    const { app } = collector(keys.publicKeyPem)
    for (const [length, status] of [
      [128, 200],
      [129, 400],
    ] as const) {
      const body = JSON.stringify({ site_id: SITE, external_user_id: 'u'.repeat(length) })
      const res = await app.fetch(
        new Request(LOOKUP_URL, {
          method: 'POST',
          headers: signed(keys.privateKeyPem, body),
          body,
        }),
      )
      expect(res.status, String(length)).toBe(status)
    }
  })
})
