import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { HttpIdentifyHasher, resolveIdentifyLookupUrl } from '../../apps/api/src/identify-lookup.ts'

/**
 * The api's half of the identify() lookup, as an HTTP client: the request
 * carries a raw user id, so where it goes and how long it may take are the
 * security properties, not tuning.
 */

const SITE = '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77'
const RAW = 'ana@customer.example'
const HASH = 'a'.repeat(64)

const privateKeyPem = generateKeyPairSync('ed25519')
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString()

function hasher(fetch: typeof globalThis.fetch, timeoutMs = 200) {
  return new HttpIdentifyHasher({
    collectorUrl: 'http://collector:8086',
    privateKeyPem,
    keyId: 'k1',
    audience: 'identify-lookup:test',
    timeoutMs,
    fetch,
  })
}

describe('HttpIdentifyHasher', () => {
  it('never follows a redirect: the body would go wherever it points', async () => {
    const inits: RequestInit[] = []
    const fetch = (async (_url: string, init: RequestInit) => {
      inits.push(init)
      return new Response(null, {
        status: 307,
        headers: { location: 'https://elsewhere.example/steal' },
      })
    }) as unknown as typeof globalThis.fetch
    await expect(hasher(fetch).hash(SITE, RAW)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      details: { reason: 'identify_lookup_unavailable', collector_status: 307 },
    })
    expect(inits[0]!.redirect).toBe('manual')
  })

  it('bounds the whole exchange, the response body included', async () => {
    const fetch = (async (_url: string, init: RequestInit) => {
      const signal = init.signal!
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"user_id":'))
            // …and never the rest, until the caller gives up.
            signal.addEventListener('abort', () => controller.error(signal.reason))
          },
        }),
        { status: 200 },
      )
    }) as unknown as typeof globalThis.fetch
    const started = Date.now()
    await expect(hasher(fetch, 100).hash(SITE, RAW)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    })
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('stops reading a response past a small ceiling', async () => {
    let cancelled = false
    let pulled = 0
    const fetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1
            controller.enqueue(new TextEncoder().encode(' '.repeat(1024)))
          },
          cancel() {
            cancelled = true
          },
        }),
        { status: 200 },
      )) as unknown as typeof globalThis.fetch
    await expect(hasher(fetch).hash(SITE, RAW)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    })
    expect(cancelled).toBe(true)
    expect(pulled).toBeLessThan(10)
  })

  it('answers the hash from a well-formed response', async () => {
    const fetch = (async () =>
      Response.json({ user_id: HASH, key_version: 1 })) as unknown as typeof globalThis.fetch
    await expect(hasher(fetch).hash(SITE, RAW)).resolves.toBe(HASH)
  })
})

describe('resolveIdentifyLookupUrl', () => {
  const base = { COLLECTOR_BASE_URL: 'https://c.analytics.example' }

  it('never falls back to the public collector', () => {
    expect(resolveIdentifyLookupUrl({ ...base, IDENTIFY_LOOKUP_ALLOW_PUBLIC_URL: false })).toEqual({
      url: null,
      reason: 'not_configured',
    })
  })

  it('takes an internal address as stated', () => {
    expect(
      resolveIdentifyLookupUrl({
        ...base,
        COLLECTOR_INTERNAL_URL: 'http://collector:8086',
        IDENTIFY_LOOKUP_ALLOW_PUBLIC_URL: false,
      }),
    ).toEqual({ url: 'http://collector:8086' })
  })

  it('refuses the public collector unless an operator opted in, over https only', () => {
    expect(
      resolveIdentifyLookupUrl({
        ...base,
        COLLECTOR_INTERNAL_URL: 'https://c.analytics.example/',
        IDENTIFY_LOOKUP_ALLOW_PUBLIC_URL: false,
      }),
    ).toEqual({ url: null, reason: 'public_url_not_allowed' })
    expect(
      resolveIdentifyLookupUrl({
        ...base,
        COLLECTOR_INTERNAL_URL: 'https://c.analytics.example',
        IDENTIFY_LOOKUP_ALLOW_PUBLIC_URL: true,
      }),
    ).toEqual({ url: 'https://c.analytics.example' })
    expect(
      resolveIdentifyLookupUrl({
        COLLECTOR_BASE_URL: 'http://c.analytics.example',
        COLLECTOR_INTERNAL_URL: 'http://c.analytics.example',
        IDENTIFY_LOOKUP_ALLOW_PUBLIC_URL: true,
      }),
    ).toEqual({ url: null, reason: 'public_url_not_https' })
  })

  it('treats an opt-in as "this is public", so it must be https whatever the host', () => {
    expect(
      resolveIdentifyLookupUrl({
        ...base,
        COLLECTOR_INTERNAL_URL: 'http://lookup.analytics.example',
        IDENTIFY_LOOKUP_ALLOW_PUBLIC_URL: true,
      }),
    ).toEqual({ url: null, reason: 'public_url_not_https' })
  })
})
