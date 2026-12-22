import {
  createApp,
  createFallbackLimiter,
  storedIdFor,
  type CollectorDeps,
} from '../../apps/collector/src/index.ts'
import {
  eventIdSchema,
  persistedCrawlerHitSchema,
  persistedEventSchema,
  type PersistedCrawlerHit,
  type PersistedEvent,
} from '@openanalytics/contracts'
import {
  BOT_RULESET_VERSION,
  DEFAULT_TRACKER_SETTINGS,
  EMPTY_INGEST_EXCLUSIONS,
  compileIngestExclusions,
  createCrawlerVerifier,
  deriveVisitorContext,
  loadPolicy,
  type IngestExclusions,
  type SiteIngestConfig,
  type SiteTrackerSettings,
  type StoredCrawlerRanges,
} from '@openanalytics/domain'
import {
  combineMetrics,
  createLogger,
  createLoggingMetrics,
  createRecordingMetrics,
  createServiceMetadata,
} from '@openanalytics/observability'
import type {
  EnqueueBatchResult,
  EnqueueInput,
  EventStreamQueue,
  ExcludedEnqueueInput,
  LiveAction,
  PresenceTouchInput,
  RecordActionsInput,
  RealtimeCache,
} from '@openanalytics/redis'
import { describe, expect, it } from 'vitest'
import { createDatacenterStore } from '../../apps/collector/src/datacenters.ts'
import { crawlerHitFrom } from '../../docs/crawlers/openanalytics-crawlers.ts'

/**
 * `POST /v1/server/events` and `POST /v1/server/crawler-hits`, against fakes.
 *
 * The questions a second ingest surface raises are mostly about what it must
 * *not* do: accept the public tracking key, keep a forwarded address, let a
 * crawler become a visitor, or answer 202 for something it did not queue. The
 * doubles record every call, so each of those is checked as an absence in what
 * reached the queue, the logs, the metrics and the response.
 */

const POLICY = loadPolicy({})
const NOW = new Date('2026-12-15T12:00:00.000Z')
const INGEST_KEY = 'oa_ik_test_key_0000000000000000000000000000000000'
/** A key minted for a first-party proxy only (`ingest:proxy`). */
const PROXY_ONLY_KEY = 'oa_ik_proxyonly_000000000000000000000000000000000'
const TRACKING_KEY = 'oa_pk_testkey_000000'
const IDENTITY_KEY = { keyVersion: 1, secret: 'identity-secret-for-tests-0000' }

/** Documentation addresses and one real published range, for the verifier. */
const VISITOR_IP = '203.0.113.77'
const CLOUD_IP = '198.51.100.80'
const datacenters = {
  matches: (address: string): string | false =>
    address === CLOUD_IP || address === GENUINE_GPTBOT_IP ? 'dbip' : false,
}
const OTHER_VISITOR_IP = '198.51.100.23'
const GPTBOT_RANGE = '132.196.86.0/24'
const GENUINE_GPTBOT_IP = '132.196.86.17'

const CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'
const GPTBOT =
  'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.4; +https://openai.com/gptbot'
const CLAUDE_USER =
  'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)'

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

class FakeQueue implements EventStreamQueue {
  /** Every batch handed over, retries and excluded records included. */
  readonly batches: (EnqueueInput | ExcludedEnqueueInput)[][] = []
  /** What actually became a stream entry: a duplicate adds nothing here. */
  readonly stream: EnqueueInput[] = []
  private readonly accepted = new Map<string, { hash: string; streamId: string; at: string }>()
  failWith: Error | null = null
  private sequence = 0

  get enqueued(): EnqueueInput[] {
    return this.stream
  }

  get excludedRecords(): ExcludedEnqueueInput[] {
    return this.batches
      .flat()
      .filter((input): input is ExcludedEnqueueInput => input.excluded === true)
  }

  async enqueueBatch(
    inputs: readonly (EnqueueInput | ExcludedEnqueueInput)[],
  ): Promise<EnqueueBatchResult> {
    if (this.failWith) throw this.failWith
    for (const [index, input] of inputs.entries()) {
      const prior = this.accepted.get(`${input.siteId}:${input.eventId}`)
      if (prior && prior.hash !== input.payloadHash) {
        return {
          outcome: 'idempotency_conflict',
          index,
          conflictingStreamId: prior.streamId,
          firstAcceptedAt: prior.at,
        }
      }
    }
    const results = inputs.map((input) => {
      const key = `${input.siteId}:${input.eventId}`
      const prior = this.accepted.get(key)
      if (prior) {
        return {
          outcome: 'duplicate' as const,
          enqueued: false as const,
          streamId: prior.streamId,
          firstAcceptedAt: prior.at,
        }
      }
      if (input.excluded === true) {
        this.accepted.set(key, { hash: input.payloadHash, streamId: '', at: input.acceptedAt })
        return {
          outcome: 'excluded' as const,
          enqueued: false as const,
          streamId: '',
          firstAcceptedAt: input.acceptedAt,
        }
      }
      this.sequence += 1
      const streamId = `${this.sequence}-0`
      this.stream.push(input)
      this.accepted.set(key, { hash: input.payloadHash, streamId, at: input.acceptedAt })
      return {
        outcome: 'enqueued' as const,
        enqueued: true as const,
        streamId,
        firstAcceptedAt: input.acceptedAt,
      }
    })
    this.batches.push([...inputs])
    return { outcome: 'accepted', results }
  }

  async enqueue(): Promise<never> {
    throw new Error('the server routes enqueue whole batches')
  }
}

/**
 * Only the four calls the server routes make. Anything else on the port is
 * absent, so a route that reached for it would throw rather than pass.
 */
class FakeRealtime {
  site = 0
  siteDaily = 0
  readonly charges: { ipHash: string; identityHash: string; cost: number }[] = []
  readonly touches: PresenceTouchInput[] = []
  readonly bots: { siteId: string; signature: string; cost: number }[] = []
  failTouch: Error | null = null
  /** Over the ceilings unless a test posts to the browser route too. */
  addressCount = 1_000_000

  async chargeRateLimits(input: { ipHash: string; identityHash: string; cost: number }) {
    this.charges.push({
      ipHash: input.ipHash,
      identityHash: input.identityHash,
      cost: input.cost,
    })
    this.site += input.cost
    this.siteDaily += input.cost
    // The per-address and per-identity counters are reported far over their
    // ceilings on purpose: the server path must not be judged by them.
    return {
      ipSite: this.addressCount,
      identity: this.addressCount,
      site: this.site,
      siteDaily: this.siteDaily,
    }
  }

  async touchVisitor(input: PresenceTouchInput) {
    if (this.failTouch) throw this.failTouch
    this.touches.push(input)
  }

  readonly actions: LiveAction[] = []
  async recordActions(input: RecordActionsInput) {
    this.actions.push(...input.actions)
  }

  marked = 0
  async countDatacenter({ cost }: { cost: number }) {
    this.marked += cost
  }
  async countBot(input: { siteId: string; signature: string; cost: number }) {
    this.bots.push(input)
  }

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
  hits(): PersistedCrawlerHit[]
}

function harness(
  options: {
    config?: SiteIngestConfig
    exclusions?: IngestExclusions
    ranges?: readonly StoredCrawlerRanges[]
    datacenters?: CollectorDeps['datacenters']
    geo?: CollectorDeps['geo']
    /** Leave `/v1/server/*` unwired, as a config-only deployment does. */
    withoutServer?: boolean
    settings?: SiteTrackerSettings
  } = {},
): Harness {
  const queue = new FakeQueue()
  const realtime = new FakeRealtime()
  const metrics = createRecordingMetrics()
  const logs: string[] = []
  const service = createServiceMetadata({
    name: 'collector',
    version: '0.0.0',
    commit: 'test',
    environment: 'test',
  })
  const logger = createLogger({ service, sink: (line) => logs.push(line) })
  const resolved = {
    config: options.config ?? siteConfig(),
    settings: options.settings ?? DEFAULT_TRACKER_SETTINGS,
    slug: 'shop',
    noCodeRules: [],
    exclusions: compileIngestExclusions(options.exclusions ?? EMPTY_INGEST_EXCLUSIONS),
  }
  const verifier = createCrawlerVerifier(
    options.ranges ?? [{ source: 'openai-gptbot', prefixes: [GPTBOT_RANGE], fetchedAt: NOW }],
    { now: NOW },
  )

  const ingest: CollectorDeps = {
    // The browser path's store knows the public key and nothing else.
    configStore: {
      resolve: async (key: string) => (key === TRACKING_KEY ? resolved : null),
      invalidate: () => undefined,
    },
    queue,
    realtime: realtime as unknown as RealtimeCache,
    policy: POLICY,
    identityKey: IDENTITY_KEY,
    metrics: combineMetrics(metrics, createLoggingMetrics(logger)),
    ...(options.datacenters ? { datacenters: options.datacenters } : {}),
    fallbackLimiter: createFallbackLimiter({ perMinute: 120, maxEntries: 100 }),
    now: () => NOW,
    ...(options.geo ? { geo: options.geo } : {}),
    ...(options.withoutServer
      ? {}
      : {
          server: {
            // And the server path's store knows the secret key and nothing else.
            keyStore: {
              resolve: async (key: string) =>
                key === INGEST_KEY
                  ? { ...resolved, keyId: 'key-1', keyScopes: ['ingest:write'] }
                  : key === PROXY_ONLY_KEY
                    ? { ...resolved, keyId: 'key-proxy', keyScopes: ['ingest:proxy'] }
                    : null,
              invalidate: () => undefined,
            },
            crawlerRanges: { current: async () => verifier },
          },
        }),
  }

  const app = createApp({
    service,
    logger,
    env: { ...POLICY, PORT: 0 } as never,
    ingest,
  })

  const payloads = () => queue.enqueued.map((input) => JSON.parse(input.payload) as unknown)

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
          'content-type': 'application/json',
          authorization: `Bearer ${INGEST_KEY}`,
          // The backend's own client. It is the *forwarded* user agent that is
          // judged, never this one, which the bot ruleset would call a bot.
          'user-agent': 'node-fetch/3.3',
          ...headers,
        },
        body: JSON.stringify(body),
      }),
    events: () =>
      payloads()
        .filter((payload) => (payload as { kind?: unknown }).kind === undefined)
        .map((payload) => persistedEventSchema.parse(payload)),
    hits: () =>
      payloads()
        .filter((payload) => (payload as { kind?: unknown }).kind === 'crawler_hit')
        .map((payload) => persistedCrawlerHitSchema.parse(payload)),
  }
}

const pageView = (overrides: Record<string, unknown> = {}) => ({
  event_id: 'req-1001',
  type: 'page_view',
  url: 'https://shop.example.com/pricing?plan=pro',
  user_agent: CHROME,
  ip: VISITOR_IP,
  ...overrides,
})

function expectDatacenterMark(h: Harness, endpoint: string) {
  expect(h.realtime.marked).toBe(1)
  const name = 'collector_datacenter_marked'
  const labels = { site_id: 'site-1', endpoint, source: 'dbip' }
  expect(h.metrics.countOf(name)).toBe(1)
  expect(h.metrics.recorded).toContainEqual(expect.objectContaining({ name, labels }))
  expect(h.logs.map((line) => JSON.parse(line))).toContainEqual(
    expect.objectContaining({ msg: name, ...labels, count: 1 }),
  )
}

/** Everything that left the process, as one string to search. */
function everythingWritten(h: Harness, responseBody: string): string {
  return [
    responseBody,
    ...h.logs,
    JSON.stringify(h.queue.batches),
    JSON.stringify(h.metrics.recorded),
    JSON.stringify(h.realtime.touches),
    JSON.stringify(h.realtime.charges),
    JSON.stringify(h.realtime.bots),
  ].join('\n')
}

describe('POST /v1/server/events — who may call it', () => {
  it('accepts a batch under a server ingest key', async () => {
    const h = harness()
    const response = await h.post('/v1/server/events', { events: [pageView()] })
    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ accepted: 1, duplicate: 0, bot: 0 })
    expect(h.events()).toHaveLength(1)
  })

  it.each([
    ['no Authorization header', {}],
    ['the public tracking key', { authorization: `Bearer ${TRACKING_KEY}` }],
    ['an unknown key', { authorization: 'Bearer oa_ik_nobody' }],
    ['a scheme that is not Bearer', { authorization: `Basic ${INGEST_KEY}` }],
    ['an empty bearer', { authorization: 'Bearer ' }],
  ])('answers 401 for %s, and queues nothing', async (_label, headers) => {
    const h = harness()
    const response = await h.app.request('/v1/server/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ events: [pageView()] }),
    })
    expect(response.status).toBe(401)
    expect(response.headers.get('www-authenticate')).toBe('Bearer')
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      'UNAUTHENTICATED',
    )
    expect(h.queue.batches).toHaveLength(0)
  })

  it('answers 403 for a proxy-only key: it vouches for a browser request, and posts nothing', async () => {
    const h = harness()
    const response = await h.post(
      '/v1/server/events',
      { events: [pageView()] },
      { authorization: `Bearer ${PROXY_ONLY_KEY}` },
    )
    expect(response.status).toBe(403)
    expect(
      ((await response.json()) as { error: { details: { reason: string } } }).error.details,
    ).toEqual({ reason: 'proxy_only_key' })
    expect(h.queue.batches).toHaveLength(0)
    expect(h.realtime.charges).toHaveLength(0)
  })

  it('does not let a tracking key in the body stand in for the header', async () => {
    const h = harness()
    const response = await h.app.request('/v1/server/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tracking_key: TRACKING_KEY, events: [pageView()] }),
    })
    expect(response.status).toBe(401)
  })

  it('does not accept the secret key on the browser route either', async () => {
    const h = harness()
    const response = await h.app.request('/v1/events', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'user-agent': CHROME },
      body: JSON.stringify({
        schema_version: 1,
        tracking_key: INGEST_KEY,
        sent_at: NOW.toISOString(),
        context: { sdk: 'web', sdk_version: '1.0.0' },
        events: [
          {
            event_id: '01938e9c-0000-7000-8000-000000000001',
            type: 'page_view',
            occurred_at: NOW.toISOString(),
            page: { url: 'https://shop.example.com/' },
          },
        ],
      }),
    })
    expect(response.status).toBe(404)
    expect(h.queue.batches).toHaveLength(0)
  })

  it('is not mounted at all when the key store is not wired', async () => {
    const h = harness({ withoutServer: true })
    const response = await h.post('/v1/server/events', { events: [pageView()] })
    expect(response.status).toBe(404)
  })

  it('refuses a deleting site exactly as the browser route does', async () => {
    const h = harness({ config: siteConfig({ status: 'deleting' }) })
    const response = await h.post('/v1/server/events', { events: [pageView()] })
    expect(response.status).toBe(404)
    expect(h.queue.batches).toHaveLength(0)
  })

  it('refuses a key past its expiry even when a cache still holds it', async () => {
    const h = harness({
      config: siteConfig({ keyExpiresAt: new Date(NOW.getTime() - 1_000) }),
    })
    const response = await h.post('/v1/server/events', { events: [pageView()] })
    expect(response.status).toBe(404)
  })
})

describe('POST /v1/server/events — what is stored', () => {
  it('builds the same envelope the browser route builds', async () => {
    const h = harness()
    await h.post('/v1/server/events', {
      events: [
        pageView({
          title: 'Pricing',
          referrer: 'https://www.chatgpt.com/c/abc',
          occurred_at: '2026-12-15T11:59:00.000Z',
        }),
      ],
    })
    const [event] = h.events()
    expect(event).toMatchObject({
      site_id: 'site-1',
      type: 'page_view',
      occurred_at: '2026-12-15T11:59:00.000Z',
      accepted_at: NOW.toISOString(),
      ingest_generation: 3,
      billable: true,
      page: { path: '/pricing', title: 'Pricing' },
      source: { referrer_domain: 'chatgpt.com' },
      context: { sdk: 'server', device_type: 'desktop', browser: 'chrome', os: 'windows' },
    })
    expect(eventIdSchema.safeParse(event?.event_id).success).toBe(true)
  })

  it('stamps the acceptance time when the caller gives none', async () => {
    const h = harness()
    await h.post('/v1/server/events', { events: [pageView()] })
    expect(h.events()[0]?.occurred_at).toBe(NOW.toISOString())
  })

  it('takes a custom event with properties and no page', async () => {
    const h = harness()
    const response = await h.post('/v1/server/events', {
      events: [
        {
          event_id: 'order-88',
          type: 'custom_event',
          name: 'purchase',
          properties: { plan: 'pro', seats: 3, annual: true },
        },
      ],
    })
    expect(response.status).toBe(202)
    expect(h.events()[0]).toMatchObject({
      type: 'custom_event',
      name: 'purchase',
      page: null,
      properties: { plan: 'pro', seats: 3, annual: true },
      context: { device_type: 'unknown' },
    })
  })

  it('takes a conversion: an outcome a backend records, counted as a goal', async () => {
    const h = harness()
    const response = await h.post('/v1/server/events', {
      events: [
        { event_id: 'signup-7', type: 'conversion', name: 'signup', properties: { plan: 'free' } },
      ],
    })
    expect(response.status).toBe(202)
    expect(h.events()[0]).toMatchObject({
      type: 'conversion',
      name: 'signup',
      page: null,
      properties: { plan: 'free' },
    })
  })

  it('never keeps the forwarded address or the raw user agent, anywhere', async () => {
    const h = harness()
    const response = await h.post('/v1/server/events', {
      events: [pageView(), pageView({ event_id: 'req-1002', ip: OTHER_VISITOR_IP })],
    })
    const written = everythingWritten(h, await response.text())
    expect(written).not.toContain(VISITOR_IP)
    expect(written).not.toContain(OTHER_VISITOR_IP)
    expect(written).not.toContain(CHROME)
    expect(written).not.toContain(INGEST_KEY)
  })

  it('never echoes a forwarded value in a validation error', async () => {
    const h = harness()
    const response = await h.post('/v1/server/events', {
      events: [pageView({ ip: VISITOR_IP, user_agent: CHROME, surprise: true })],
    })
    expect(response.status).toBe(400)
    const body = await response.text()
    expect(body).toContain('VALIDATION_FAILED')
    expect(everythingWritten(h, body)).not.toContain(VISITOR_IP)
    expect(everythingWritten(h, body)).not.toContain(CHROME)
  })

  it('resolves the country from the forwarded address, not the caller’s', async () => {
    const seen: string[] = []
    const h = harness({
      geo: (address) => {
        seen.push(address)
        return address === VISITOR_IP
          ? { country: 'NL', city: 'Utrecht', lat: 52.1, lng: 5.1 }
          : null
      },
    })
    await h.post(
      '/v1/server/events',
      { events: [pageView()] },
      // The backend's own address and its platform's guess, both ignored.
      { 'x-real-ip': '192.0.2.1', 'cf-ipcountry': 'US' },
    )
    expect(seen).toEqual([VISITOR_IP])
    expect(h.realtime.touches[0]).toMatchObject({ city: 'Utrecht', lat: 52.1, lng: 5.1 })
    expect(h.events()[0]?.context).not.toHaveProperty('lat')
    expect(h.events()[0]?.context).not.toHaveProperty('lng')
    expect(h.events()[0]?.context).toMatchObject({ country: 'NL', city: 'Utrecht' })
  })

  it('keeps an event whose forwarded address does not parse, without geo', async () => {
    const h = harness({ geo: () => ({ country: 'NL', city: null, lat: null, lng: null }) })
    const response = await h.post('/v1/server/events', {
      events: [pageView({ ip: '999.999.1.1' })],
    })
    expect(response.status).toBe(202)
    expect(h.events()[0]?.context.country).toBeNull()
  })
})

describe('POST /v1/server/events — identity', () => {
  const visitorOf = (ip: string, userAgent: string | null) =>
    deriveVisitorContext({
      ip,
      userAgent,
      siteId: 'site-1',
      occurredAt: NOW,
      key: IDENTITY_KEY,
    }).anonymousId

  it('gives a forwarded address and user agent the browser path’s visitor', async () => {
    const h = harness()
    await h.post('/v1/server/events', { events: [pageView()] })
    // The same person seen by the tracker on the same day is this id.
    expect(h.events()[0]?.anonymous_id).toBe(visitorOf(VISITOR_IP, CHROME))
  })

  it('does not read visitor_id when an address is present', async () => {
    const h = harness()
    await h.post('/v1/server/events', {
      events: [
        pageView({ visitor_id: 'cookie-a' }),
        pageView({ event_id: 'req-1002', visitor_id: 'cookie-b' }),
      ],
    })
    const [first, second] = h.events()
    expect(first?.anonymous_id).toBe(second?.anonymous_id)
    expect(first?.anonymous_id).toBe(visitorOf(VISITOR_IP, CHROME))
  })

  it('lets visitor_id tell address-less events apart, inside the same derivation', async () => {
    const h = harness()
    const event = (id: string, visitorId?: string) => ({
      event_id: id,
      type: 'custom_event',
      name: 'job_done',
      ...(visitorId === undefined ? {} : { visitor_id: visitorId }),
    })
    await h.post('/v1/server/events', {
      events: [event('a', 'cookie-a'), event('b', 'cookie-b'), event('c', 'cookie-a'), event('d')],
    })
    const [a, b, c, d] = h.events().map((persisted) => persisted.anonymous_id)
    expect(a).toBe(c)
    expect(a).not.toBe(b)
    // With neither, the shared bucket an address-less browser event lands in.
    expect(d).toBe(visitorOf('unknown', null))
    expect(a).not.toBe(d)
  })

  it('never stores the forwarded visitor_id itself', async () => {
    const h = harness()
    const response = await h.post('/v1/server/events', {
      events: [
        { event_id: 'a', type: 'custom_event', name: 'job_done', visitor_id: 'cookie-secret-42' },
      ],
    })
    expect(everythingWritten(h, await response.text())).not.toContain('cookie-secret-42')
  })
})

describe('POST /v1/server/events — cookie-mode identity', () => {
  // The tracker's cookie-mode token: 128 random bits as 32 lowercase hex, in
  // the `oa_v_<tracking key>` cookie. A site's backend forwards it as
  // `visitor_id`; it must land on the visitor the browser's own events have.
  const TOKEN = '0f1e2d3c4b5a69788796a5b4c3d2e1f0'
  const COOKIE = { ...DEFAULT_TRACKER_SETTINGS, visitorIdentity: 'cookie' as const }
  const visitorOf = (ip: string, userAgent: string | null) =>
    deriveVisitorContext({
      ip,
      userAgent,
      siteId: 'site-1',
      occurredAt: NOW,
      key: IDENTITY_KEY,
    }).anonymousId

  /** The tracker's own batch, posted to the browser route of the same app. */
  const browser = (h: Harness, event: Record<string, unknown>, ip = VISITOR_IP, headers = {}) =>
    h.app.request('/v1/events', {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
        origin: 'https://shop.example.com',
        'user-agent': CHROME,
        'x-real-ip': ip,
        ...headers,
      },
      body: JSON.stringify({
        schema_version: 1,
        tracking_key: TRACKING_KEY,
        sent_at: NOW.toISOString(),
        context: { sdk: 'web', sdk_version: '2.0.0' },
        client_visitor_id: TOKEN,
        events: [
          {
            event_id: '018f3a2b-7c4d-7e5f-8a9b-0c1d2e3f4a5b',
            type: 'page_view',
            occurred_at: NOW.toISOString(),
            page: { url: 'https://shop.example.com/pricing' },
            ...event,
          },
        ],
      }),
    })

  it('checks EC2 in a browser batch while counting residential, WARP and overlapping Apple relay traffic', async () => {
    const store = createDatacenterStore({
      now: () => NOW.getTime(),
      load: async () => [
        { source: 'dc-aws', fetchedAt: NOW, prefixes: ['3.5.140.0/22', '172.224.226.0/24'] },
        { source: 'dc-aws-exempt', fetchedAt: NOW, prefixes: ['192.0.2.0/24'] },
        { source: 'dc-apple', fetchedAt: NOW, prefixes: ['172.224.226.0/27'] },
      ],
    })
    await store.refresh()
    for (const ip of ['3.5.140.1', VISITOR_IP, '104.28.0.1', '172.224.226.1']) {
      const h = harness({ datacenters: store })
      h.realtime.addressCount = 1
      const response = await browser(h, {}, ip)
      expect(response.status).toBe(202)
      expect(h.events()).toHaveLength(1)
      expect(h.events()[0]?.source.datacenter_source).toBe(ip === '3.5.140.1' ? 'aws' : undefined)
      expect(everythingWritten(h, await response.text())).not.toContain(ip)
    }
  })

  it('rejects a stored catch-all even if divided into plausible-looking ranges', async () => {
    const store = createDatacenterStore({
      now: () => NOW.getTime(),
      load: async () => [
        {
          source: 'dc-aws',
          fetchedAt: NOW,
          prefixes: Array.from({ length: 1024 }, (_, i) => `${i >> 2}.${(i % 4) * 64}.0.0/10`),
        },
        { source: 'dc-aws-exempt', fetchedAt: NOW, prefixes: ['192.0.2.0/24'] },
        { source: 'dc-apple', fetchedAt: NOW, prefixes: ['172.224.226.0/27'] },
      ],
    })
    await store.refresh()
    expect(store.matches(VISITOR_IP)).toBeNull()
  })

  it('counts an install-wide disable once while continuing to accept traffic', async () => {
    const metrics = createRecordingMetrics()
    const store = createDatacenterStore({
      metrics,
      now: () => NOW.getTime(),
      load: async () => [{ source: 'dc-disabled', fetchedAt: NOW, prefixes: [] }],
    })
    await store.refresh()
    const h = harness({ datacenters: store })
    await browser(h, {}, CLOUD_IP)
    await browser(h, {}, CLOUD_IP)
    expect(h.metrics.countOf('collector_datacenter_ranges_degraded')).toBe(0)
    expect(metrics.countOf('collector_datacenter_disabled')).toBe(1)
  })

  it('marks a cloud browser while keeping the visit and presence', async () => {
    const h = harness({ datacenters })
    h.realtime.addressCount = 1
    const response = await browser(h, {}, CLOUD_IP)
    expect(response.status).toBe(202)
    const body = await response.text()
    expect(JSON.parse(body)).toEqual({ accepted: 1, duplicate: 0 })
    expect(h.events()[0]?.source.datacenter_source).toBe('dbip')
    expect(h.realtime.touches).toHaveLength(1)
    expectDatacenterMark(h, 'events')
    expect(everythingWritten(h, body)).not.toContain(CLOUD_IP)
  })

  it('counts matching heartbeats in realtime presence', async () => {
    const h = harness({ datacenters })
    h.realtime.addressCount = 1
    const response = await h.post(
      '/v1/realtime/heartbeat',
      {
        schema_version: 1,
        tracking_key: TRACKING_KEY,
        sent_at: NOW.toISOString(),
        context: { sdk: 'web', sdk_version: '2.0.0' },
      },
      { origin: 'https://shop.example.com', 'user-agent': CHROME, 'x-real-ip': CLOUD_IP },
    )
    expect(response.status).toBe(204)
    expect(h.realtime.touches).toHaveLength(1)
    expectDatacenterMark(h, 'heartbeat')
  })

  it('uses the address vouched for by a first-party proxy', async () => {
    const h = harness({ datacenters })
    h.realtime.addressCount = 1
    const response = await browser(h, {}, CLOUD_IP, {
      'x-oa-client-ip': VISITOR_IP,
      'x-oa-proxy-key': PROXY_ONLY_KEY,
    })
    expect(response.status).toBe(202)
    expect(h.events()).toHaveLength(1)
  })

  it('counts cloud browsers when disabled and fails open when no data is loaded', async () => {
    for (const enabled of [true, false]) {
      const h = harness({
        settings: { ...DEFAULT_TRACKER_SETTINGS, filterDatacenters: enabled },
        datacenters: enabled ? { matches: () => null } : datacenters,
      })
      h.realtime.addressCount = 1
      await browser(h, {}, CLOUD_IP)
      expect(h.events()).toHaveLength(1)
      expect(h.metrics.countOf('collector_datacenter_ranges_degraded')).toBe(Number(enabled))
    }
  })

  it('resolves a forwarded cookie token to the stored visitor of its browser events', async () => {
    const h = harness({ settings: COOKIE })
    // The browser route is judged by the per-address ceilings; let it through.
    h.realtime.addressCount = 1
    expect((await browser(h, { client_session_id: 'tab-1' })).status).toBe(202)
    h.realtime.addressCount = 1_000_000
    // Another address, another device class and the previous UTC day: a
    // daily, address-keyed derivation would give three different answers.
    const response = await h.post('/v1/server/events', {
      events: [
        {
          event_id: 'order-77',
          type: 'custom_event',
          name: 'purchase',
          occurred_at: '2026-12-14T16:00:00.000Z',
          ip: OTHER_VISITOR_IP,
          user_agent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148',
          visitor_id: TOKEN,
          session_id: 'tab-1',
        },
      ],
    })
    expect(response.status).toBe(202)
    const [fromBrowser, fromServer] = h.events()
    expect(fromBrowser?.anonymous_id).toMatch(/^v_[a-f0-9]{64}$/)
    expect(fromServer?.anonymous_id).toBe(fromBrowser?.anonymous_id)
    // The tab's session hint bridges the same way on both routes.
    expect(fromServer?.session_id).toBe(fromBrowser?.session_id)
    // The token itself is stored, logged and echoed nowhere.
    expect(everythingWritten(h, await response.text())).not.toContain(TOKEN)
  })

  it('keeps the address derivation for a cookieless site, even for a token', async () => {
    const h = harness()
    await h.post('/v1/server/events', { events: [pageView({ visitor_id: TOKEN })] })
    expect(h.events()[0]?.anonymous_id).toBe(visitorOf(VISITOR_IP, CHROME))
  })

  it('does not make any other visitor_id stable in cookie mode', async () => {
    const h = harness({ settings: COOKIE })
    await h.post('/v1/server/events', {
      events: [
        // Not the shape the tracker mints: an id of the site's own choosing
        // (an account number, an email) never becomes a persistent pseudonym.
        pageView({ visitor_id: 'customer-42' }),
        pageView({ event_id: 'req-1002', visitor_id: TOKEN.toUpperCase() }),
        // And no visitor_id at all is today's behaviour.
        pageView({ event_id: 'req-1003' }),
      ],
    })
    const ids = h.events().map((event) => event.anonymous_id)
    expect(ids).toEqual([
      visitorOf(VISITOR_IP, CHROME),
      visitorOf(VISITOR_IP, CHROME),
      visitorOf(VISITOR_IP, CHROME),
    ])
  })
})

describe('POST /v1/server/events — idempotency', () => {
  it('maps a caller id to one stored id per site', () => {
    const stored = storedIdFor('site-1', 'order-1001')
    expect(eventIdSchema.safeParse(stored).success).toBe(true)
    expect(storedIdFor('site-1', 'order-1001')).toBe(stored)
    expect(storedIdFor('site-2', 'order-1001')).not.toBe(stored)
    expect(storedIdFor('site-1', 'order-1002')).not.toBe(stored)
    // An event and a crawler hit numbered alike are two different units.
    expect(storedIdFor('site-1', 'order-1001', 'crawler_hit')).not.toBe(stored)
    // A caller that already mints UUIDv7s keeps them.
    const own = '01938e9c-0000-7000-8000-000000000001'
    expect(storedIdFor('site-1', own)).toBe(own)
  })

  it('answers duplicate for a retry and stores it once', async () => {
    const h = harness()
    const first = await h.post('/v1/server/events', { events: [pageView()] })
    const retry = await h.post('/v1/server/events', { events: [pageView()] })
    expect(await first.json()).toEqual({ accepted: 1, duplicate: 0, bot: 0 })
    expect(retry.status).toBe(202)
    expect(await retry.json()).toEqual({ accepted: 0, duplicate: 1, bot: 0 })
    expect(h.events()).toHaveLength(1)
  })

  it('answers 409 for the same id with different content, and queues none of the batch', async () => {
    const h = harness()
    await h.post('/v1/server/events', { events: [pageView()] })
    const response = await h.post('/v1/server/events', {
      events: [
        pageView({ event_id: 'req-2000' }),
        pageView({ url: 'https://shop.example.com/changed' }),
      ],
    })
    expect(response.status).toBe(409)
    const body = (await response.json()) as { error: { code: string; details: { index: number } } }
    expect(body.error.code).toBe('IDEMPOTENCY_CONFLICT')
    expect(body.error.details.index).toBe(1)
    expect(h.events()).toHaveLength(1)
  })

  it('refuses a batch that repeats an id', async () => {
    const h = harness()
    const response = await h.post('/v1/server/events', { events: [pageView(), pageView()] })
    expect(response.status).toBe(400)
    expect(h.queue.batches).toHaveLength(0)
  })

  it('refuses the whole batch when one event is older than 24 hours', async () => {
    const h = harness()
    const response = await h.post('/v1/server/events', {
      events: [pageView(), pageView({ event_id: 'old', occurred_at: '2026-12-13T00:00:00.000Z' })],
    })
    expect(response.status).toBe(400)
    expect(((await response.json()) as { error: { details: unknown } }).error.details).toEqual({
      reason: 'too_old',
      index: 1,
    })
    expect(h.queue.batches).toHaveLength(0)
  })

  it('answers 503 with Retry-After when the queue write fails, never 202', async () => {
    const h = harness()
    h.queue.failWith = new Error('valkey is down')
    const response = await h.post('/v1/server/events', { events: [pageView()] })
    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).not.toBeNull()
  })
})

describe('POST /v1/server/events — bots, exclusions and limits', () => {
  it('checks only each forwarded visitor address, never the cloud sender, and preserves UA precedence', async () => {
    const h = harness({ datacenters })
    const response = await h.post(
      '/v1/server/events',
      {
        events: [
          pageView(),
          pageView({ event_id: 'no-address', ip: undefined }),
          pageView({ event_id: 'hosting', ip: CLOUD_IP, user_agent: undefined }),
          pageView({ event_id: 'bot', ip: CLOUD_IP, user_agent: GPTBOT }),
        ],
      },
      { 'x-real-ip': CLOUD_IP },
    )
    expect(await response.json()).toEqual({ accepted: 3, duplicate: 0, bot: 1 })
    expect(h.events().map((e) => e.source.datacenter_source)).toEqual([
      undefined,
      undefined,
      'dbip',
    ])
    expectDatacenterMark(h, 'server_events')
    expect(h.realtime.bots.map((b) => b.signature)).toEqual(['gptbot'])
    expect(everythingWritten(h, '')).not.toContain(CLOUD_IP)
  })

  it('drops an event whose forwarded user agent is a crawler, and says so', async () => {
    const h = harness()
    const response = await h.post('/v1/server/events', {
      events: [
        pageView(),
        pageView({ event_id: 'bot-1', user_agent: GPTBOT }),
        // A user-triggered fetcher: not a visitor either (bot ruleset v2).
        pageView({ event_id: 'bot-2', user_agent: CLAUDE_USER }),
      ],
    })
    expect(await response.json()).toEqual({ accepted: 1, duplicate: 0, bot: 2 })
    expect(h.events()).toHaveLength(1)
    expect(h.realtime.bots.map((bot) => bot.signature).sort()).toEqual(['claude-user', 'gptbot'])
    const name = 'collector_bot_filtered'
    const lines = h.logs.map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(h.metrics.countOf(name)).toBe(2)
    for (const rule of ['gptbot', 'claude-user']) {
      const labels = {
        site_id: 'site-1',
        endpoint: 'server_events',
        rule_id: rule,
        ruleset_version: BOT_RULESET_VERSION,
      }
      expect(h.metrics.recorded).toContainEqual(
        expect.objectContaining({ name, labels: { ...labels, signature: rule } }),
      )
      expect(lines).toContainEqual(
        expect.objectContaining({ metric: name, ...labels, signature: '[redacted]' }),
      )
    }
    expect(JSON.stringify([h.metrics.recorded, h.logs])).not.toContain('Mozilla')
    expect(JSON.stringify([h.metrics.recorded, h.logs])).not.toContain(VISITOR_IP)
  })

  it('does not judge the backend’s own user agent', async () => {
    // `node-fetch` is a bot signature; the request header is not the visitor.
    const h = harness()
    const response = await h.post('/v1/server/events', { events: [pageView()] })
    expect(await response.json()).toEqual({ accepted: 1, duplicate: 0, bot: 0 })
  })

  it('keeps an event with no user agent: a backend has no browser to quote', async () => {
    const h = harness()
    const response = await h.post('/v1/server/events', {
      events: [{ event_id: 'hook-1', type: 'custom_event', name: 'invoice_paid' }],
    })
    expect(await response.json()).toEqual({ accepted: 1, duplicate: 0, bot: 0 })
  })

  it('answers 202 and queues nothing when every event is a bot', async () => {
    const h = harness()
    const response = await h.post('/v1/server/events', {
      events: [pageView({ user_agent: GPTBOT })],
    })
    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ accepted: 0, duplicate: 0, bot: 1 })
    expect(h.queue.batches).toHaveLength(0)
  })

  it('applies the site’s exclusions to the forwarded address and page', async () => {
    const h = harness({
      exclusions: {
        ...EMPTY_INGEST_EXCLUSIONS,
        ipRanges: ['203.0.113.0/24'],
        paths: ['/admin/*'],
      },
    })
    const response = await h.post('/v1/server/events', {
      events: [
        pageView(),
        pageView({
          event_id: 'admin',
          ip: OTHER_VISITOR_IP,
          url: 'https://shop.example.com/admin/users',
        }),
        pageView({ event_id: 'counted', ip: OTHER_VISITOR_IP }),
      ],
    })
    // Excluded events answer as accepted and are remembered as hashes only.
    expect(await response.json()).toEqual({ accepted: 3, duplicate: 0, bot: 0 })
    expect(h.events()).toHaveLength(1)
    expect(h.queue.excludedRecords).toHaveLength(2)
    expect(JSON.stringify(h.queue.excludedRecords)).not.toContain('admin/users')
  })

  it('is not throttled by the per-address ceilings, only the site’s', async () => {
    const h = harness()
    // The double reports a million events already charged to this "address".
    const response = await h.post('/v1/server/events', { events: [pageView()] })
    expect(response.status).toBe(202)
    expect(h.realtime.charges).toHaveLength(1)
    expect(h.realtime.charges[0]?.cost).toBe(1)
  })

  it('answers 429 with Retry-After at the site’s per-minute ceiling', async () => {
    const h = harness()
    h.realtime.site = POLICY.RATE_LIMIT_SITE_PER_MINUTE
    const response = await h.post('/v1/server/events', { events: [pageView()] })
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).not.toBeNull()
    expect(h.queue.batches).toHaveLength(0)
  })

  it('refuses a body over the batch limit', async () => {
    const h = harness()
    const response = await h.post('/v1/server/events', {
      events: Array.from({ length: 101 }, (_, index) => pageView({ event_id: `e-${index}` })),
    })
    expect(response.status).toBe(400)
  })

  it('refreshes presence for a page view and survives a realtime outage', async () => {
    const h = harness()
    await h.post('/v1/server/events', { events: [pageView()] })
    expect(h.realtime.touches).toHaveLength(1)
    expect(h.realtime.touches[0]?.page).toEqual({ path: '/pricing' })

    const down = harness()
    down.realtime.failTouch = new Error('realtime is down')
    const response = await down.post('/v1/server/events', { events: [pageView()] })
    expect(response.status).toBe(202)
    expect(down.events()).toHaveLength(1)
  })
})

describe('POST /v1/server/crawler-hits', () => {
  const hit = (overrides: Record<string, unknown> = {}) => ({
    hit_id: 'hit-1',
    path: '/pricing',
    user_agent: GPTBOT,
    ip: GENUINE_GPTBOT_IP,
    status: 200,
    ...overrides,
  })

  it('answers 403 for a proxy-only key, and queues nothing', async () => {
    const h = harness()
    const response = await h.post(
      '/v1/server/crawler-hits',
      { hits: [hit()] },
      { authorization: `Bearer ${PROXY_ONLY_KEY}` },
    )
    expect(response.status).toBe(403)
    expect(h.queue.batches).toHaveLength(0)
  })

  it('classifies, verifies and queues a hit even inside a hosting network', async () => {
    const h = harness({ datacenters })
    const response = await h.post('/v1/server/crawler-hits', { hits: [hit()] })
    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ accepted: 1, duplicate: 0, ignored: 0 })
    expect(h.hits()).toEqual([
      {
        kind: 'crawler_hit',
        schema_version: 1,
        event_id: storedIdFor('site-1', 'hit-1', 'crawler_hit'),
        site_id: 'site-1',
        ingest_generation: 3,
        occurred_at: NOW.toISOString(),
        accepted_at: NOW.toISOString(),
        path: '/pricing',
        crawler: 'gptbot',
        company: 'openai',
        purpose: 'train',
        verdict: 'verified',
        status: 200,
        directory_version: 2,
      },
    ])
  })

  it('marks a hit from outside the published range unverified', async () => {
    const h = harness()
    await h.post('/v1/server/crawler-hits', { hits: [hit({ ip: VISITOR_IP })] })
    expect(h.hits()[0]?.verdict).toBe('unverified')
  })

  it('marks a hit unknown with no address, or for a vendor with no loaded list', async () => {
    const h = harness()
    await h.post('/v1/server/crawler-hits', {
      hits: [
        hit({ hit_id: 'no-ip', ip: undefined }),
        // Anthropic publishes a list; this harness never loaded it.
        hit({ hit_id: 'claude', user_agent: CLAUDE_USER, ip: VISITOR_IP }),
      ],
    })
    expect(h.hits().map((stored) => [stored.crawler, stored.purpose, stored.verdict])).toEqual([
      ['gptbot', 'train', 'unknown'],
      ['claude-user', 'answer', 'unknown'],
    ])
  })

  it('stores the verdict and nothing it was computed from', async () => {
    const h = harness()
    const response = await h.post('/v1/server/crawler-hits', {
      hits: [hit(), hit({ hit_id: 'spoof', ip: VISITOR_IP })],
    })
    const written = everythingWritten(h, await response.text())
    expect(written).not.toContain(GENUINE_GPTBOT_IP)
    expect(written).not.toContain(VISITOR_IP)
    // The user agent is reduced to its directory key.
    expect(written).not.toContain('AppleWebKit')
    expect(Object.keys(h.hits()[0] ?? {}).sort()).toEqual([
      'accepted_at',
      'company',
      'crawler',
      'directory_version',
      'event_id',
      'ingest_generation',
      'kind',
      'occurred_at',
      'path',
      'purpose',
      'schema_version',
      'site_id',
      'status',
      'verdict',
    ])
  })

  it('ignores a user agent the directory does not name, without storing it', async () => {
    const h = harness()
    const response = await h.post('/v1/server/crawler-hits', {
      hits: [
        hit(),
        hit({ hit_id: 'browser', user_agent: CHROME }),
        hit({ hit_id: 'seo', user_agent: 'Mozilla/5.0 (compatible; AhrefsBot/7.0)' }),
      ],
    })
    expect(await response.json()).toEqual({ accepted: 1, duplicate: 0, ignored: 2 })
    expect(h.hits()).toHaveLength(1)
    expect(JSON.stringify(h.queue.batches)).not.toContain('Ahrefs')
  })

  it('answers 202 and queues nothing when no hit is from a known crawler', async () => {
    const h = harness()
    const response = await h.post('/v1/server/crawler-hits', {
      hits: [hit({ user_agent: CHROME })],
    })
    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ accepted: 0, duplicate: 0, ignored: 1 })
    expect(h.queue.batches).toHaveLength(0)
  })

  it('redacts both page fields and crawler hits sent by url or path', async () => {
    const h = harness()
    const url = 'https://shop.example.com/u/jane@example.com'
    await h.post('/v1/server/events', { events: [pageView({ url })] })
    await h.post('/v1/server/crawler-hits', {
      hits: [
        hit({ path: '/reset/abc123def456ghi789jkl012mno345' }),
        hit({ hit_id: 'url', path: undefined, url }),
      ],
    })
    expect
      .soft(h.events()[0]?.page)
      .toMatchObject({ path: '/u/[redacted]', url: 'https://shop.example.com/u/[redacted]' })
    expect(h.hits().map((r) => r.path)).toEqual(['/reset/[redacted]', '/u/[redacted]'])
  })

  it('keeps the path and drops the query string', async () => {
    const h = harness()
    await h.post('/v1/server/crawler-hits', {
      hits: [
        hit({ path: '/reset?token=abc123' }),
        hit({
          hit_id: 'by-url',
          path: undefined,
          url: 'https://shop.example.com/docs/setup?utm_source=x#top',
        }),
      ],
    })
    expect(h.hits().map((stored) => stored.path)).toEqual(['/reset', '/docs/setup'])
    expect(JSON.stringify(h.queue.enqueued.map((input) => input.payload))).not.toContain('abc123')
  })

  it('records 0 for a hit with no status', async () => {
    const h = harness()
    await h.post('/v1/server/crawler-hits', { hits: [hit({ status: undefined })] })
    expect(h.hits()[0]?.status).toBe(0)
  })

  it('deduplicates on hit_id and stores an id-less hit every time', async () => {
    const h = harness()
    await h.post('/v1/server/crawler-hits', { hits: [hit()] })
    const retry = await h.post('/v1/server/crawler-hits', { hits: [hit()] })
    expect(await retry.json()).toEqual({ accepted: 0, duplicate: 1, ignored: 0 })

    const anonymous = { hits: [hit({ hit_id: undefined })] }
    await h.post('/v1/server/crawler-hits', anonymous)
    await h.post('/v1/server/crawler-hits', anonymous)
    expect(h.hits()).toHaveLength(3)
  })

  it('applies the site’s path and address exclusions', async () => {
    const h = harness({
      exclusions: {
        ...EMPTY_INGEST_EXCLUSIONS,
        paths: ['/internal/*'],
        ipRanges: ['198.51.100.0/24'],
      },
    })
    const response = await h.post('/v1/server/crawler-hits', {
      hits: [
        hit(),
        hit({ hit_id: 'internal', path: '/internal/health' }),
        hit({ hit_id: 'office', ip: OTHER_VISITOR_IP }),
      ],
    })
    expect(await response.json()).toEqual({ accepted: 1, duplicate: 0, ignored: 2 })
  })

  it('applies a hostname exclusion to what the recommended sender builds', async () => {
    // The drop-in sender is the documented way to report crawlers, so what
    // it builds is what has to be excluded: a staging host the owner said
    // not to count contributes no crawler traffic either.
    const h = harness({
      exclusions: { ...EMPTY_INGEST_EXCLUSIONS, hostnames: ['staging.example.com'] },
    })
    const fromHost = (host: string, hitId: string) => {
      const built = crawlerHitFrom(
        new Request(`https://${host}/pricing`, { headers: { 'user-agent': GPTBOT } }),
      )
      return { ...built, hit_id: hitId }
    }
    const response = await h.post('/v1/server/crawler-hits', {
      hits: [fromHost('shop.example.com', 'live'), fromHost('staging.example.com', 'staging')],
    })
    expect(await response.json()).toEqual({ accepted: 1, duplicate: 0, ignored: 1 })
    expect(h.hits().map((stored) => stored.path)).toEqual(['/pricing'])
  })

  it('never makes a crawler hit a visitor event, a presence touch or a bot count', async () => {
    const h = harness()
    await h.post('/v1/server/crawler-hits', { hits: [hit()] })
    expect(h.events()).toHaveLength(0)
    expect(h.realtime.touches).toHaveLength(0)
    expect(h.realtime.bots).toHaveLength(0)
    // And the payload cannot be read as an event envelope by the worker.
    const payload = JSON.parse(h.queue.enqueued[0]?.payload ?? '{}') as unknown
    expect(persistedEventSchema.safeParse(payload).success).toBe(false)
  })

  it('requires the server ingest key, like the events route', async () => {
    const h = harness()
    const response = await h.app.request('/v1/server/crawler-hits', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TRACKING_KEY}` },
      body: JSON.stringify({ hits: [hit()] }),
    })
    expect(response.status).toBe(401)
  })

  it.each([
    ['neither path nor url', { path: undefined }],
    ['a path that is not absolute', { path: 'pricing' }],
    ['no user agent', { user_agent: undefined }],
    ['a status that is not one', { status: 42 }],
    ['an unknown field', { country: 'NL' }],
  ])('refuses a hit with %s', async (_label, overrides) => {
    const h = harness()
    const response = await h.post('/v1/server/crawler-hits', { hits: [hit(overrides)] })
    expect(response.status).toBe(400)
    expect(h.queue.batches).toHaveLength(0)
  })

  it('takes up to 500 hits and refuses 501', async () => {
    const h = harness()
    const many = (count: number) => ({
      hits: Array.from({ length: count }, (_, index) => ({
        hit_id: `h-${index}`,
        path: `/p/${index}`,
        user_agent: 'GPTBot/1.4',
      })),
    })
    expect((await h.post('/v1/server/crawler-hits', many(500))).status).toBe(202)
    expect(h.hits()).toHaveLength(500)
    expect((await h.post('/v1/server/crawler-hits', many(501))).status).toBe(400)
  })
})
