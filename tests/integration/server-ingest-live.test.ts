import { randomUUID } from 'node:crypto'
import {
  createApp,
  createFallbackLimiter,
  type CollectorDeps,
} from '../../apps/collector/src/index.ts'
import { persistedCrawlerHitSchema, persistedEventSchema } from '@openanalytics/contracts'
import {
  DEFAULT_TRACKER_SETTINGS,
  EMPTY_INGEST_EXCLUSIONS,
  compileIngestExclusions,
  createCrawlerVerifier,
  loadPolicy,
  type SiteIngestConfig,
} from '@openanalytics/domain'
import {
  createLogger,
  createRecordingMetrics,
  createServiceMetadata,
} from '@openanalytics/observability'
import {
  createEventStreamQueue,
  createQueueClient,
  createRealtimeCache,
  dedupKey,
  siteQueueIndexKey,
  visitorMetaKey,
} from '@openanalytics/redis'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * `/v1/server/*` against a live Valkey.
 *
 * The unit suite proves what the routes decide; a double cannot prove what the
 * enqueue script does with it. Here the real script, the real dedup records
 * and the real rate-limit counters are underneath, and the questions are the
 * ones only they can answer: is a concurrent retry really one stream entry,
 * does a hit land on the *same* stream and site index as an event (so the
 * worker and site deletion find it), and do the limiter's counters behave for
 * a caller that is one backend rather than many browsers.
 */

const VALKEY_URL = process.env['TEST_VALKEY_URL']
const describeIfValkey = VALKEY_URL ? describe : describe.skip

const POLICY = loadPolicy({})
const INGEST_KEY = 'oa_ik_live_test_key_000000000000'
const CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'
const GPTBOT = 'Mozilla/5.0 (compatible; GPTBot/1.4; +https://openai.com/gptbot)'

describeIfValkey('server ingest against a live Valkey', () => {
  const streamKey = `srv_test_stream:${randomUUID()}`
  const keyPrefix = `srv_test:${randomUUID()}:`

  let client: ReturnType<typeof createQueueClient>
  let siteId: string
  let app: ReturnType<typeof createApp>
  let now: Date

  const post = (path: string, body: unknown, key: string | null = INGEST_KEY) =>
    app.request(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(key === null ? {} : { authorization: `Bearer ${key}` }),
      },
      body: JSON.stringify(body),
    })

  /** Every payload on the stream for this test's site, parsed. */
  const streamPayloads = async (): Promise<Record<string, unknown>[]> => {
    const entries = await client.xrange(streamKey, '-', '+')
    return entries
      .map(([, fields]) => {
        const record: Record<string, string> = {}
        for (let index = 0; index < fields.length; index += 2) {
          record[fields[index] as string] = fields[index + 1] as string
        }
        return record
      })
      .filter((record) => record['site_id'] === siteId)
      .map((record) => JSON.parse(record['payload'] as string) as Record<string, unknown>)
  }

  beforeAll(() => {
    client = createQueueClient({
      mode: 'worker',
      url: VALKEY_URL as string,
      connectionName: 'server-ingest-test',
    })
  })

  beforeEach(() => {
    now = new Date()
    siteId = `site-${randomUUID().replace(/-/g, '')}`.slice(0, 40)
    const config: SiteIngestConfig = {
      siteId,
      status: 'active',
      ingestGeneration: 1,
      configVersion: 1,
      billingUserId: `user-${randomUUID().replace(/-/g, '')}`.slice(0, 40),
      billingAssignmentVersion: 1,
      keyExpiresAt: null,
      allowedDomains: [],
    }
    const resolved = {
      config,
      settings: DEFAULT_TRACKER_SETTINGS,
      slug: 'shop',
      noCodeRules: [],
      exclusions: compileIngestExclusions(EMPTY_INGEST_EXCLUSIONS),
      keyId: 'key-live-1',
    }
    const verifier = createCrawlerVerifier(
      [{ source: 'openai-gptbot', prefixes: ['132.196.86.0/24'], fetchedAt: now }],
      { now },
    )
    const deps: CollectorDeps = {
      configStore: { resolve: async () => null, invalidate: () => undefined },
      queue: createEventStreamQueue({ client, policy: POLICY, streamKey }),
      realtime: createRealtimeCache({
        client,
        eventMaxLatenessHours: POLICY.EVENT_MAX_LATENESS_HOURS,
        keyPrefix,
      }),
      policy: POLICY,
      identityKey: { keyVersion: 1, secret: 'live-identity-secret-000000' },
      metrics: createRecordingMetrics(),
      fallbackLimiter: createFallbackLimiter({ perMinute: 120, maxEntries: 100 }),
      now: () => now,
      server: {
        keyStore: {
          resolve: async (key: string) => (key === INGEST_KEY ? resolved : null),
          invalidate: () => undefined,
        },
        crawlerRanges: { current: async () => verifier },
      },
    }
    const service = createServiceMetadata({
      name: 'collector',
      version: '0.0.0',
      commit: 'test',
      environment: 'test',
    })
    app = createApp({
      service,
      logger: createLogger({ service, sink: () => undefined }),
      env: { ...POLICY, PORT: 0 } as never,
      ingest: deps,
    })
  })

  afterAll(async () => {
    await client?.del(streamKey)
    const keys = await client?.keys(`${keyPrefix}*`)
    if (keys && keys.length > 0) await client.del(...keys)
    await client?.quit()
  })

  it('queues an event and a crawler hit on the one stream the worker reads', async () => {
    const events = await post('/v1/server/events', {
      events: [
        {
          event_id: 'order-1',
          type: 'page_view',
          url: 'https://shop.example.com/pricing',
          user_agent: CHROME,
          ip: '203.0.113.9',
        },
      ],
    })
    const hits = await post('/v1/server/crawler-hits', {
      hits: [
        { hit_id: 'hit-1', path: '/pricing', user_agent: GPTBOT, ip: '132.196.86.17', status: 200 },
      ],
    })
    expect(events.status).toBe(202)
    expect(hits.status).toBe(202)

    const payloads = await streamPayloads()
    expect(payloads).toHaveLength(2)
    const event = payloads.find((payload) => payload['kind'] === undefined)
    const hit = payloads.find((payload) => payload['kind'] === 'crawler_hit')
    expect(persistedEventSchema.safeParse(event).success).toBe(true)
    expect(persistedCrawlerHitSchema.safeParse(hit).success).toBe(true)
    expect(hit).toMatchObject({ crawler: 'gptbot', verdict: 'verified', path: '/pricing' })

    // Nothing on the stream, in any field, holds either forwarded address.
    const raw = JSON.stringify(await client.xrange(streamKey, '-', '+'))
    expect(raw).not.toContain('203.0.113.9')
    expect(raw).not.toContain('132.196.86.17')
  })

  it('indexes both under the site, so deletion and dedup can find them', async () => {
    await post('/v1/server/crawler-hits', {
      hits: [{ hit_id: 'hit-1', path: '/', user_agent: GPTBOT }],
    })
    const [payload] = await streamPayloads()
    const eventId = String(payload?.['event_id'])

    const record = await client.hgetall(dedupKey(siteId, eventId))
    expect(record['stream_id']).toBeTruthy()
    const day = now.toISOString().slice(0, 10)
    const indexed = await client.lrange(siteQueueIndexKey(siteId, day), 0, -1)
    expect(indexed).toEqual([`${record['stream_id']}|${eventId}`])
  })

  it('creates exactly one stream entry for 25 concurrent identical hits', async () => {
    const body = { hits: [{ hit_id: 'same', path: '/', user_agent: GPTBOT, status: 200 }] }
    const responses = await Promise.all(
      Array.from({ length: 25 }, () => post('/v1/server/crawler-hits', body)),
    )
    expect(responses.every((response) => response.status === 202)).toBe(true)
    const answers = (await Promise.all(responses.map((response) => response.json()))) as {
      accepted: number
      duplicate: number
    }[]
    expect(answers.filter((answer) => answer.accepted === 1)).toHaveLength(1)
    expect(answers.filter((answer) => answer.duplicate === 1)).toHaveLength(24)
    expect(await streamPayloads()).toHaveLength(1)
  })

  it('refuses a reused id with different content, and queues none of that batch', async () => {
    const first = {
      events: [{ event_id: 'order-9', type: 'custom_event', name: 'purchase' }],
    }
    expect((await post('/v1/server/events', first)).status).toBe(202)
    const conflict = await post('/v1/server/events', {
      events: [
        { event_id: 'order-10', type: 'custom_event', name: 'purchase' },
        { event_id: 'order-9', type: 'custom_event', name: 'refund' },
      ],
    })
    expect(conflict.status).toBe(409)
    expect(await streamPayloads()).toHaveLength(1)
  })

  it('keeps an event and a hit that share a caller id apart', async () => {
    await post('/v1/server/events', {
      events: [{ event_id: '42', type: 'custom_event', name: 'purchase' }],
    })
    const hit = await post('/v1/server/crawler-hits', {
      hits: [{ hit_id: '42', path: '/', user_agent: GPTBOT }],
    })
    expect(hit.status).toBe(202)
    expect(await hit.json()).toEqual({ accepted: 1, duplicate: 0, ignored: 0 })
    expect(await streamPayloads()).toHaveLength(2)
  })

  it('lets one backend send far past the per-browser ceilings', async () => {
    // 100 events in each of three requests: 300 in a minute from one caller,
    // where the browser path stops an address at 120 and an identity at 100.
    for (let batch = 0; batch < 3; batch += 1) {
      const response = await post('/v1/server/events', {
        events: Array.from({ length: 100 }, (_, index) => ({
          event_id: `b${batch}-${index}`,
          type: 'custom_event',
          name: 'tick',
        })),
      })
      expect(response.status, `batch ${batch}`).toBe(202)
    }
    expect(await streamPayloads()).toHaveLength(300)
  })

  it('writes presence for a server page view under the visitor it derived', async () => {
    await post('/v1/server/events', {
      events: [
        {
          event_id: 'pv-1',
          type: 'page_view',
          url: 'https://shop.example.com/docs',
          user_agent: CHROME,
          ip: '203.0.113.9',
        },
      ],
    })
    const [payload] = await streamPayloads()
    const meta = await client.hgetall(
      `${keyPrefix}${visitorMetaKey(siteId, String(payload?.['anonymous_id']))}`,
    )
    expect(meta['path']).toBe('/docs')
    expect(JSON.stringify(meta)).not.toContain('203.0.113.9')
  })

  it('answers 401 and writes nothing without the key', async () => {
    const response = await post(
      '/v1/server/crawler-hits',
      { hits: [{ path: '/', user_agent: GPTBOT }] },
      null,
    )
    expect(response.status).toBe(401)
    expect(await streamPayloads()).toHaveLength(0)
  })
})
