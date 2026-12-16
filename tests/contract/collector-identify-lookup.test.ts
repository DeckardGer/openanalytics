import { generateKeyPairSync } from 'node:crypto'
import { signRequest } from '@openanalytics/auth'
import { loadVerifyKey } from '@openanalytics/auth/service-signature'
import { externalUserIdHash, loadServiceEnv } from '@openanalytics/domain'
import { createServiceMetadata } from '@openanalytics/observability'
import { createCapturedLogger, testEnv } from '@openanalytics/testkit'
import { describe, expect, it } from 'vitest'
import { HttpIdentifyHasher } from '../../apps/api/src/identify-lookup.ts'
import { createApp } from '../../apps/collector/src/app.ts'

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
 * - the raw user id appears in no log line and no error.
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

function collector(publicKeyPem: string | null) {
  const captured = createCapturedLogger()
  const app = createApp({
    service: createServiceMetadata({ name: 'collector', version: '1.0.0', environment: 'test' }),
    logger: captured.logger,
    env: loadServiceEnv('collector', testEnv()),
    ...(publicKeyPem === null
      ? {}
      : {
          identifyLookup: {
            identityKey: IDENTITY_KEY,
            verifyKey: loadVerifyKey(publicKeyPem),
            audience: AUDIENCE,
            keyId: 'k1',
          },
        }),
  })
  return { app, captured }
}

const hasherFor = (
  app: ReturnType<typeof collector>['app'],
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
    const unsigned = await app.fetch(
      new Request('http://collector.test/internal/identify-hash', { method: 'POST', body }),
    )
    expect(unsigned.status).toBe(401)
    expect(await unsigned.text()).not.toContain(RAW)

    const headers = signRequest({
      privateKeyPem: keys.privateKeyPem,
      keyId: 'k1',
      audience: AUDIENCE,
      method: 'POST',
      url: 'http://collector.test/internal/identify-hash',
      body,
      nonce: 'n-1',
      issuedAt: new Date(),
      lifetimeMs: 30_000,
    })
    const tampered = await app.fetch(
      new Request('http://collector.test/internal/identify-hash', {
        method: 'POST',
        headers,
        body: JSON.stringify({ site_id: SITE, external_user_id: 'somebody-else' }),
      }),
    )
    expect(tampered.status).toBe(401)
  })

  it('is not mounted without the verify key, and the api reports it unavailable', async () => {
    const keys = keyPair()
    const { app } = collector(null)
    const res = await app.fetch(
      new Request('http://collector.test/internal/identify-hash', { method: 'POST', body: '{}' }),
    )
    expect(res.status).toBe(404)
    await expect(hasherFor(app, keys.privateKeyPem).hash(SITE, RAW)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      details: { reason: 'identify_lookup_unavailable', collector_status: 404 },
    })
  })
})
