import { randomUUID } from 'node:crypto'
import { hashAddress } from '../../apps/collector/src/client-identity.ts'
import {
  createApp,
  createFallbackLimiter,
  type CollectorDeps,
} from '../../apps/collector/src/index.ts'
import { persistedEventSchema, type PersistedEvent } from '@openanalytics/contracts'
import {
  DEFAULT_TRACKER_SETTINGS,
  EMPTY_INGEST_EXCLUSIONS,
  compileIngestExclusions,
  deriveVisitorContext,
  loadPolicy,
  utcCalendarDate,
  type IngestExclusions,
  type SiteIngestConfig,
} from '@openanalytics/domain'
import {
  createLogger,
  createRecordingMetrics,
  createServiceMetadata,
  type Metrics,
} from '@openanalytics/observability'
import type {
  EnqueueBatchResult,
  EnqueueInput,
  EventStreamQueue,
  ExcludedEnqueueInput,
  PresenceTouchInput,
  RealtimeCache,
} from '@openanalytics/redis'
import { describe, expect, it } from 'vitest'

/**
 * The first-party proxy: a site serves the tracker and forwards its requests
 * through its own origin, so the collector's connection is the *proxy's*. The
 * proxy says who the visitor was in `X-OA-Client-IP`, and proves it is the
 * site's own by sending a `server_ingest` key in `X-OA-Proxy-Key`.
 *
 * Every question here is "which address did the collector use?", and each one
 * is answered from what the address decides — the visitor id, the rate-limit
 * bucket, the country, the exclusion — rather than from the address itself,
 * which by design leaves the process in none of those.
 */

const POLICY = loadPolicy({})
const NOW = new Date('2026-12-15T12:00:00.000Z')
const TRACKING_KEY = 'oa_pk_testkey_000000'
const PROXY_KEY = 'oa_ik_proxykey_0000000000000000000000000000000000'
const OTHER_SITE_KEY = 'oa_ik_othersite_000000000000000000000000000000000'
/** A key minted for the proxy alone: `ingest:proxy`, not `ingest:write`. */
const PROXY_ONLY_KEY = 'oa_ik_proxyonly_000000000000000000000000000000000'
/** A server key whose row grants nothing a proxy can use. */
const NO_GRANT_KEY = 'oa_ik_nogrant_00000000000000000000000000000000000'
const IDENTITY_KEY = { keyVersion: 1, secret: 'identity-secret-for-tests-0000' }

/** The address the proxy connects from, as the fronting Caddy asserts it. */
const PROXY_IP = '192.0.2.10'
const VISITOR_IP = '203.0.113.77'
const OTHER_VISITOR_IP = '198.51.100.23'

const CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'

const siteConfig = (overrides: Partial<SiteIngestConfig> = {}): SiteIngestConfig => ({
  siteId: 'site-1',
  status: 'active',
  ingestGeneration: 3,
  configVersion: 1,
  billingUserId: 'user-1',
  billingAssignmentVersion: 2,
  keyExpiresAt: null,
  allowedDomains: ['shop.example.com'],
  ...overrides,
})

function uuidV7(): string {
  const base = randomUUID()
  return `${base.slice(0, 14)}7${base.slice(15, 19)}${base.slice(19)}`.replace(
    /^(.{19})(.)/,
    (_all, head: string, variant: string) => `${head}${'89ab'.includes(variant) ? variant : '8'}`,
  )
}

class FakeQueue implements EventStreamQueue {
  readonly batches: (EnqueueInput | ExcludedEnqueueInput)[][] = []
  readonly stream: EnqueueInput[] = []

  async enqueueBatch(
    inputs: readonly (EnqueueInput | ExcludedEnqueueInput)[],
  ): Promise<EnqueueBatchResult> {
    this.batches.push([...inputs])
    const results = inputs.map((input) => {
      if (input.excluded === true) {
        return {
          outcome: 'excluded' as const,
          enqueued: false as const,
          streamId: '',
          firstAcceptedAt: input.acceptedAt,
        }
      }
      this.stream.push(input)
      return {
        outcome: 'enqueued' as const,
        enqueued: true as const,
        streamId: `${this.stream.length}-0`,
        firstAcceptedAt: input.acceptedAt,
      }
    })
    return { outcome: 'accepted', results }
  }

  async enqueue(): Promise<never> {
    throw new Error('the browser route enqueues whole batches')
  }
}

class FakeRealtime {
  readonly charges: { ipHash: string; identityHash: string; cost: number }[] = []
  readonly touches: PresenceTouchInput[] = []
  /** Per-address counts, so the per-address ceiling can actually trip. */
  private readonly perAddress = new Map<string, number>()
  private site = 0

  async chargeRateLimits(input: { ipHash: string; identityHash: string; cost: number }) {
    this.charges.push({ ...input })
    const count = (this.perAddress.get(input.ipHash) ?? 0) + input.cost
    this.perAddress.set(input.ipHash, count)
    this.site += input.cost
    return { ipSite: count, identity: count, site: this.site, siteDaily: this.site }
  }

  async touchVisitor(input: PresenceTouchInput) {
    this.touches.push(input)
  }

  async recordPresencePage(): Promise<void> {}
  async touchVisitorPage(): Promise<void> {}
  async recordLiveEvent(): Promise<void> {}
  async incrementUsage(): Promise<void> {}
  async countBot(): Promise<void> {}
  async markGeoResolved(): Promise<void> {}
}

interface Harness {
  readonly app: ReturnType<typeof createApp>
  readonly queue: FakeQueue
  readonly realtime: FakeRealtime
  readonly metrics: ReturnType<typeof createRecordingMetrics>
  readonly logs: string[]
  post(path: string, body: unknown, headers?: Record<string, string>): Promise<Response>
  events(): PersistedEvent[]
}

function harness(
  options: {
    exclusions?: IngestExclusions
    geo?: CollectorDeps['geo']
    /** As a config-only deployment: no `server_ingest` key can be resolved. */
    withoutServer?: boolean
    /** Overrides for the config the proxy key resolves to. */
    keyConfig?: Partial<SiteIngestConfig>
  } = {},
): Harness {
  const queue = new FakeQueue()
  const realtime = new FakeRealtime()
  const metrics = createRecordingMetrics()
  const logs: string[] = []
  const resolved = {
    config: siteConfig(),
    settings: DEFAULT_TRACKER_SETTINGS,
    slug: 'shop',
    noCodeRules: [],
    exclusions: compileIngestExclusions(options.exclusions ?? EMPTY_INGEST_EXCLUSIONS),
  }

  const ingest: CollectorDeps = {
    configStore: {
      resolve: async (key: string) => (key === TRACKING_KEY ? resolved : null),
      invalidate: () => undefined,
    },
    queue,
    realtime: realtime as unknown as RealtimeCache,
    policy: POLICY,
    identityKey: IDENTITY_KEY,
    metrics: metrics as Metrics,
    fallbackLimiter: createFallbackLimiter({ perMinute: 120, maxEntries: 100 }),
    now: () => NOW,
    ...(options.geo ? { geo: options.geo } : {}),
    ...(options.withoutServer
      ? {}
      : {
          server: {
            keyStore: {
              resolve: async (key: string) => {
                if (key === PROXY_KEY) {
                  return {
                    ...resolved,
                    config: siteConfig(options.keyConfig),
                    keyId: 'key-proxy',
                    keyScopes: ['ingest:write'],
                  }
                }
                if (key === PROXY_ONLY_KEY) {
                  return { ...resolved, keyId: 'key-proxy-only', keyScopes: ['ingest:proxy'] }
                }
                if (key === NO_GRANT_KEY) {
                  return { ...resolved, keyId: 'key-none', keyScopes: [] }
                }
                if (key === OTHER_SITE_KEY) {
                  return {
                    ...resolved,
                    config: siteConfig({ siteId: 'site-2' }),
                    keyId: 'key-2',
                    keyScopes: ['ingest:proxy'],
                  }
                }
                return null
              },
              invalidate: () => undefined,
            },
            crawlerRanges: {
              current: async () => {
                throw new Error('the browser route never reads crawler ranges')
              },
            },
          },
        }),
  }

  const service = createServiceMetadata({
    name: 'collector',
    version: '0.0.0',
    commit: 'test',
    environment: 'test',
  })
  const app = createApp({
    service,
    logger: createLogger({ service, sink: (line) => logs.push(line) }),
    env: { ...POLICY, PORT: 0 } as never,
    ingest,
  })

  return {
    app,
    queue,
    realtime,
    metrics,
    logs,
    post: async (path, body, headers = {}) =>
      app.request(path, {
        method: 'POST',
        headers: {
          'content-type': 'text/plain;charset=UTF-8',
          'user-agent': CHROME,
          origin: 'https://shop.example.com',
          // What the fronting proxy asserts from the connection: the site's
          // proxy, not the visitor behind it.
          'x-real-ip': PROXY_IP,
          ...headers,
        },
        body: JSON.stringify(body),
      }),
    events: () =>
      queue.stream.map((input) => persistedEventSchema.parse(JSON.parse(input.payload))),
  }
}

const batch = () => ({
  schema_version: 1,
  tracking_key: TRACKING_KEY,
  sent_at: NOW.toISOString(),
  context: { sdk: 'web', sdk_version: '2.0.0' },
  events: [
    {
      event_id: uuidV7(),
      type: 'page_view',
      occurred_at: NOW.toISOString(),
      page: { url: 'https://shop.example.com/pricing' },
    },
  ],
})

const heartbeat = () => ({
  schema_version: 1,
  tracking_key: TRACKING_KEY,
  sent_at: NOW.toISOString(),
  context: { sdk: 'web', sdk_version: '2.0.0' },
})

const proxied = (ip = VISITOR_IP, key = PROXY_KEY) => ({
  'x-oa-proxy-key': key,
  'x-oa-client-ip': ip,
})

const visitorOf = (ip: string) =>
  deriveVisitorContext({
    ip,
    userAgent: CHROME,
    siteId: 'site-1',
    occurredAt: NOW,
    key: IDENTITY_KEY,
  }).anonymousId

const bucketOf = (ip: string) =>
  hashAddress(ip, {
    secret: IDENTITY_KEY.secret,
    keyVersion: IDENTITY_KEY.keyVersion,
    utcDate: utcCalendarDate(NOW),
  })

const proxyOutcomes = (h: Harness) =>
  h.metrics.recorded
    .filter((entry) => entry.name === 'collector_proxy_forwarded')
    .map((entry) => entry.labels?.['outcome'])

/** Everything that left the process, as one string to search. */
function everythingWritten(h: Harness, responseBody: string): string {
  return [
    responseBody,
    ...h.logs,
    JSON.stringify(h.queue.batches),
    JSON.stringify(h.metrics.recorded),
    JSON.stringify(h.realtime.touches),
    JSON.stringify(h.realtime.charges),
  ].join('\n')
}

describe('first-party proxy — a forwarded address the site vouches for', () => {
  it('derives the visitor from the forwarded address', async () => {
    const h = harness()
    const response = await h.post('/v1/events', batch(), proxied())
    expect(response.status).toBe(202)
    expect(h.events()[0]?.anonymous_id).toBe(visitorOf(VISITOR_IP))
    expect(proxyOutcomes(h)).toEqual(['trusted'])
  })

  it('buckets the rate limit by the forwarded address, not the proxy', async () => {
    const h = harness()
    await h.post('/v1/events', batch(), proxied(VISITOR_IP))
    await h.post('/v1/events', batch(), proxied(OTHER_VISITOR_IP))
    expect(h.realtime.charges.map((charge) => charge.ipHash)).toEqual([
      bucketOf(VISITOR_IP),
      bucketOf(OTHER_VISITOR_IP),
    ])
  })

  it('resolves geo from the forwarded address and ignores the proxy hop’s platform country', async () => {
    const seen: string[] = []
    const h = harness({
      geo: (address) => {
        seen.push(address)
        return address === VISITOR_IP
          ? { country: 'NL', city: 'Utrecht', lat: 52.1, lng: 5.1 }
          : null
      },
    })
    // `CF-IPCountry` here describes the proxy's connection to us — it is the
    // worker's location, not the visitor's.
    await h.post('/v1/events', batch(), { ...proxied(), 'cf-ipcountry': 'US' })
    expect(seen).toEqual([VISITOR_IP])
    expect(h.events()[0]?.context).toMatchObject({ country: 'NL', city: 'Utrecht' })
    expect(h.realtime.touches[0]).toMatchObject({ city: 'Utrecht', lat: 52.1, lng: 5.1 })
  })

  it('matches the site’s IP exclusions against the forwarded address', async () => {
    const h = harness({
      exclusions: { ...EMPTY_INGEST_EXCLUSIONS, ipRanges: [`${VISITOR_IP}/32`] },
    })
    const response = await h.post('/v1/events', batch(), proxied())
    expect(response.status).toBe(202)
    expect(h.queue.stream).toHaveLength(0)

    const counted = await h.post('/v1/events', batch(), proxied(OTHER_VISITOR_IP))
    expect(counted.status).toBe(202)
    expect(h.queue.stream).toHaveLength(1)
  })

  it('keeps a heartbeat’s visitor the same as the events’ visitor', async () => {
    const h = harness()
    const response = await h.post('/v1/realtime/heartbeat', heartbeat(), proxied())
    expect(response.status).toBe(204)
    expect(h.realtime.touches[0]?.visitorId).toBe(visitorOf(VISITOR_IP))
  })

  it('takes a proxy-only key, the least a proxy needs', async () => {
    const h = harness()
    await h.post('/v1/events', batch(), proxied(VISITOR_IP, PROXY_ONLY_KEY))
    expect(h.events()[0]?.anonymous_id).toBe(visitorOf(VISITOR_IP))
    expect(proxyOutcomes(h)).toEqual(['trusted'])
  })

  it('accepts an IPv6 visitor', async () => {
    const h = harness()
    await h.post('/v1/events', batch(), proxied('2001:db8::7'))
    expect(h.events()[0]?.anonymous_id).toBe(visitorOf('2001:db8::7'))
  })
})

describe('first-party proxy — one visitor, however the address is spelled', () => {
  // Proxies spell the same address differently: a dual-stack socket reports
  // an IPv4 visitor as `::ffff:a.b.c.d`, and IPv6 has many textual forms. Each
  // spelling of one address must be one visitor, one bucket, one geo lookup.
  it.each([
    ['an IPv4-mapped IPv6 address', `::ffff:${VISITOR_IP}`, VISITOR_IP],
    ['the mapped form in hex', '::ffff:cb00:714d', VISITOR_IP],
    ['IPv6 in upper case, uncompressed', '2001:DB8:0:0:0:0:0:7', '2001:db8::7'],
  ])('reads %s as its canonical form', async (_label, sent, canonical) => {
    const seen: string[] = []
    const h = harness({
      geo: (address) => {
        seen.push(address)
        return null
      },
    })
    await h.post('/v1/events', batch(), proxied(sent))
    expect(proxyOutcomes(h)).toEqual(['trusted'])
    expect(h.events()[0]?.anonymous_id).toBe(visitorOf(canonical))
    expect(h.realtime.charges.map((charge) => charge.ipHash)).toEqual([bucketOf(canonical)])
    expect(seen).toEqual([canonical])
  })

  it('matches an IPv4 exclusion against a mapped spelling of the address', async () => {
    const h = harness({
      exclusions: { ...EMPTY_INGEST_EXCLUSIONS, ipRanges: [`${VISITOR_IP}/32`] },
    })
    await h.post('/v1/events', batch(), proxied(`::ffff:${VISITOR_IP}`))
    expect(h.queue.stream).toHaveLength(0)
  })

  it.each([
    ['an IPv4 address with a port', `${VISITOR_IP}:5555`],
    ['a bracketed IPv6 address with a port', '[2001:db8::7]:443'],
    ['a bracketed IPv6 address', '[2001:db8::7]'],
    ['an address with a zone id', 'fe80::1%eth0'],
    ['an IPv4 address with leading zeros', '203.000.113.077'],
  ])('refuses %s: the contract is one bare address', async (_label, sent) => {
    const h = harness()
    await h.post('/v1/events', batch(), proxied(sent))
    expect(proxyOutcomes(h)).toEqual(['invalid_address'])
    expect(h.events()[0]?.anonymous_id).toBe(visitorOf(PROXY_IP))
  })
})

describe('first-party proxy — anything less is the connecting address', () => {
  it('ignores a forwarded address that comes without a key', async () => {
    const h = harness()
    await h.post('/v1/events', batch(), { 'x-oa-client-ip': VISITOR_IP })
    expect(h.events()[0]?.anonymous_id).toBe(visitorOf(PROXY_IP))
    expect(proxyOutcomes(h)).toEqual(['rejected'])
  })

  it('ignores it under a key that does not resolve', async () => {
    const h = harness()
    await h.post(
      '/v1/events',
      batch(),
      proxied(VISITOR_IP, 'oa_ik_not_a_real_key_000000000000000000000'),
    )
    expect(h.events()[0]?.anonymous_id).toBe(visitorOf(PROXY_IP))
    expect(proxyOutcomes(h)).toEqual(['rejected'])
  })

  it('ignores it under another site’s key', async () => {
    const h = harness()
    await h.post('/v1/events', batch(), proxied(VISITOR_IP, OTHER_SITE_KEY))
    expect(h.events()[0]?.anonymous_id).toBe(visitorOf(PROXY_IP))
    expect(proxyOutcomes(h)).toEqual(['rejected'])
  })

  it('ignores it under a key past its expiry, even while a cache holds it', async () => {
    const h = harness({ keyConfig: { keyExpiresAt: new Date(NOW.getTime() - 1_000) } })
    await h.post('/v1/events', batch(), proxied())
    expect(h.events()[0]?.anonymous_id).toBe(visitorOf(PROXY_IP))
    expect(proxyOutcomes(h)).toEqual(['rejected'])
  })

  it('ignores it under a server key whose row grants neither ingest scope', async () => {
    const h = harness()
    await h.post('/v1/events', batch(), proxied(VISITOR_IP, NO_GRANT_KEY))
    expect(h.events()[0]?.anonymous_id).toBe(visitorOf(PROXY_IP))
    expect(proxyOutcomes(h)).toEqual(['rejected'])
  })

  it('does not take the public tracking key as a proxy key', async () => {
    const h = harness()
    await h.post('/v1/events', batch(), proxied(VISITOR_IP, TRACKING_KEY))
    expect(h.events()[0]?.anonymous_id).toBe(visitorOf(PROXY_IP))
  })

  it('ignores a forwarded address that does not parse', async () => {
    const h = harness()
    await h.post('/v1/events', batch(), proxied('203.0.113.77, 10.0.0.1'))
    expect(h.events()[0]?.anonymous_id).toBe(visitorOf(PROXY_IP))
    expect(proxyOutcomes(h)).toEqual(['invalid_address'])
  })

  it('cannot vouch for anything when no server key can be resolved', async () => {
    const h = harness({ withoutServer: true })
    await h.post('/v1/events', batch(), proxied())
    expect(h.events()[0]?.anonymous_id).toBe(visitorOf(PROXY_IP))
    expect(proxyOutcomes(h)).toEqual(['unverifiable'])
  })

  it('records nothing for an ordinary browser request', async () => {
    const h = harness()
    await h.post('/v1/events', batch())
    expect(h.events()[0]?.anonymous_id).toBe(visitorOf(PROXY_IP))
    expect(proxyOutcomes(h)).toEqual([])
  })
})

describe('first-party proxy — rate limiting still holds', () => {
  it('puts every visitor behind a proxy without a valid key in the proxy’s one bucket', async () => {
    const h = harness()
    await h.post(
      '/v1/events',
      batch(),
      proxied(VISITOR_IP, 'oa_ik_wrong_0000000000000000000000000000'),
    )
    await h.post(
      '/v1/events',
      batch(),
      proxied(OTHER_VISITOR_IP, 'oa_ik_wrong_0000000000000000000000000000'),
    )
    expect(h.realtime.charges.map((charge) => charge.ipHash)).toEqual([
      bucketOf(PROXY_IP),
      bucketOf(PROXY_IP),
    ])
  })

  it('throttles a misconfigured proxy at the per-address ceiling instead of letting it flood', async () => {
    const h = harness()
    // Whichever per-browser ceiling is lower trips first; both are keyed on
    // the proxy's own address here, so either one is the proxy being held.
    const ceiling = Math.min(POLICY.RATE_LIMIT_IP_SITE_BURST, POLICY.RATE_LIMIT_IDENTITY_PER_MINUTE)
    let lastStatus = 0
    for (let sent = 0; sent <= ceiling; sent += 1) {
      const response = await h.post('/v1/events', batch(), {
        'x-oa-client-ip': `203.0.113.${sent % 250}`,
      })
      lastStatus = response.status
    }
    expect(lastStatus).toBe(429)
  })
})

describe('first-party proxy — what never leaves the request', () => {
  it('writes neither the key nor the forwarded address anywhere', async () => {
    const h = harness()
    const accepted = await h.post('/v1/events', batch(), proxied())
    const refused = await h.post('/v1/events', { ...batch(), events: 'nope' }, proxied())
    const wrongKey = await h.post(
      '/v1/events',
      batch(),
      proxied(VISITOR_IP, 'oa_ik_leaky_0000000000000000000000000000000'),
    )
    const written = everythingWritten(
      h,
      [await accepted.text(), await refused.text(), await wrongKey.text()].join('\n'),
    )
    expect(written).not.toContain(PROXY_KEY)
    expect(written).not.toContain('oa_ik_leaky')
    expect(written).not.toContain(VISITOR_IP)
  })
})
