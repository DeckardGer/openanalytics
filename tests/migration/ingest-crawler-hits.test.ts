import { randomUUID } from 'node:crypto'
import {
  EVENT_SCHEMA_VERSION,
  type PersistedCrawlerHit,
  type PersistedEvent,
} from '@openanalytics/contracts'
import type { CrawlerHitRow, EventsIngest, EventsRawRow } from '@openanalytics/clickhouse'
import { deriveBatchId, loadPolicy, type Policy } from '@openanalytics/domain'
import { createRecordingMetrics } from '@openanalytics/observability'
import {
  createDatabase,
  createOrContinueManifest,
  createSiteWithOwner,
  getManifest,
  newId,
  type Database,
  type Manifest,
} from '@openanalytics/postgres'
import type { EventStreamConsumer, QueueMaintenance, StreamMessage } from '@openanalytics/redis'
import { createCapturedLogger } from '@openanalytics/testkit'
import { Client, Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { IngestDeps } from '../../apps/worker/src/ingest/deps.ts'
import { runManifest } from '../../apps/worker/src/ingest/pipeline.ts'
import { applyPostgresStreams } from '../support/postgres-streams.ts'

/**
 * Crawler hits through the worker's manifest pipeline, against a real Postgres.
 *
 * A hit rides the same stream as a visitor event, so the claim that it can
 * never *become* one has to be proven where the two part ways: in
 * `runManifest`. The ClickHouse double records which insert each row was
 * handed to; everything Postgres does — the manifest, the write fence, the
 * usage ledger, the install-verified signal — is the real thing.
 */

const CONNECTION_STRING = process.env['TEST_POSTGRES_URL']
const describeIfPostgres = CONNECTION_STRING ? describe : describe.skip

const STREAM = 'event_stream'
const GROUP = 'ingest_workers'

describeIfPostgres('crawler hits in the ingest pipeline', () => {
  const connectionString = CONNECTION_STRING as string
  const schemaName = `crawlpipe_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let pool: Pool
  let db: Database
  let policy: Policy
  let ownerId: string

  beforeAll(async () => {
    const admin = new Client({ connectionString })
    await admin.connect()
    try {
      await admin.query(`CREATE SCHEMA ${schemaName}`)
    } finally {
      await admin.end()
    }
    const url = new URL(connectionString)
    url.searchParams.set('options', `-c search_path=${schemaName}`)
    const scoped = url.toString()
    const { logger } = createCapturedLogger()
    await applyPostgresStreams({ connectionString: scoped, logger })
    pool = new Pool({ connectionString: scoped })
    db = createDatabase(pool)
    policy = loadPolicy({})

    ownerId = newId()
    await pool.query(
      `INSERT INTO users (id, name, email, email_verified) VALUES ($1, 'U', $2, true)`,
      [ownerId, `${ownerId}@example.com`],
    )
  })

  afterAll(async () => {
    await pool?.end()
    const admin = new Client({ connectionString })
    await admin.connect()
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`)
    } finally {
      await admin.end()
    }
  })

  const createSite = async (): Promise<string> => {
    const { siteId } = await createSiteWithOwner(db, {
      slug: `s-${newId()}`,
      name: 'S',
      ownerUserId: ownerId,
    })
    return siteId
  }

  const eventId = () => `01890000-0000-7000-8000-${randomUUID().replace(/-/g, '').slice(0, 12)}`

  const envelope = (siteId: string): PersistedEvent => ({
    schema_version: EVENT_SCHEMA_VERSION,
    event_id: eventId(),
    site_id: siteId,
    type: 'page_view',
    name: null,
    occurred_at: '2026-12-10T10:00:00.000Z',
    received_at: '2026-12-10T10:00:01.000Z',
    accepted_at: '2026-12-10T10:00:01.000Z',
    clock_skewed: false,
    ingest_generation: 1,
    billing_user_id: ownerId,
    billing_assignment_version: 1,
    usage_window_start: '2026-12-01T00:00:00.000Z',
    usage_window_id: null,
    billing_grace: false,
    billable: true,
    rule_id: null,
    rule_version: null,
    anonymous_id: 'anon-1',
    session_id: null,
    user_id: null,
    page: { url: 'https://shop.example.com/p', path: '/p', title: 'P' },
    source: {
      referrer_domain: null,
      referrer_path: null,
      utm_source: null,
      utm_medium: null,
      utm_campaign: null,
      utm_content: null,
      utm_term: null,
      click_id_source: null,
      ref_source: null,
    },
    properties: {},
    context: {
      sdk: 'server',
      sdk_version: '1',
      device_type: 'desktop',
      browser: 'chrome',
      os: 'macos',
      country: null,
      city: null,
    },
  })

  const crawlerHit = (
    siteId: string,
    overrides: Partial<PersistedCrawlerHit> = {},
  ): PersistedCrawlerHit => ({
    kind: 'crawler_hit',
    schema_version: 1,
    event_id: eventId(),
    site_id: siteId,
    ingest_generation: 1,
    occurred_at: '2026-12-10T10:00:00.000Z',
    accepted_at: '2026-12-10T10:00:01.000Z',
    path: '/pricing',
    crawler: 'gptbot',
    company: 'openai',
    purpose: 'train',
    verdict: 'verified',
    status: 200,
    directory_version: 1,
    ...overrides,
  })

  let messageCounter = 0
  const messageFor = (payload: {
    site_id: string
    event_id: string
    accepted_at: string
  }): StreamMessage => ({
    id: `1765360000000-${(messageCounter += 1)}`,
    siteId: payload.site_id,
    eventId: payload.event_id,
    payloadHash: 'ph',
    acceptedAt: payload.accepted_at,
    payload: JSON.stringify(payload),
  })

  const stubConsumer = (
    messages: readonly StreamMessage[],
    acked: string[],
  ): EventStreamConsumer => {
    const byId = new Map(messages.map((message) => [message.id, message]))
    return {
      ensureGroup: () => Promise.resolve(false),
      read: () => Promise.resolve([]),
      ack: (ids) => {
        acked.push(...ids)
        return Promise.resolve(ids.length)
      },
      reclaim: () => Promise.resolve({ nextCursor: '0-0', messages: [], deletedIds: [] }),
      pending: () => Promise.resolve({ count: 0, minId: null, maxId: null, consumers: [] }),
      fetchByIds: (ids) => {
        const found = ids.map((id) => byId.get(id)).filter((m): m is StreamMessage => Boolean(m))
        return Promise.resolve({ messages: found, missingIds: ids.filter((id) => !byId.has(id)) })
      },
    }
  }

  const stubMaintenance = {
    publishDeadLetter: (input: { messages: readonly StreamMessage[] }) =>
      Promise.resolve(input.messages.length),
  } as unknown as QueueMaintenance

  /** Records which insert every row was handed to, and under which token. */
  class RecordingClickHouse {
    readonly events: { rows: readonly EventsRawRow[]; token: string }[] = []
    readonly crawlerHits: { rows: readonly CrawlerHitRow[]; token: string }[] = []
    failCrawlerInsert = false

    readonly ingest = {
      insertEvents: (rows: readonly EventsRawRow[], options: { token: string }) => {
        this.events.push({ rows, token: options.token })
        return Promise.resolve({ rows: rows.length, durationMs: 1 })
      },
      insertCrawlerHits: (rows: readonly CrawlerHitRow[], options: { token: string }) => {
        if (this.failCrawlerInsert) return Promise.reject(new Error('crawler_hits: no grant'))
        this.crawlerHits.push({ rows, token: options.token })
        return Promise.resolve({ rows: rows.length, durationMs: 1 })
      },
    } as unknown as EventsIngest
  }

  const run = async (messages: readonly StreamMessage[], clickhouse: RecordingClickHouse) => {
    const messageIds = messages.map((message) => message.id)
    const batchId = deriveBatchId({ streamName: STREAM, consumerGroup: GROUP, messageIds })
    const plan = await createOrContinueManifest(db, {
      batchId,
      streamName: STREAM,
      consumerGroup: GROUP,
      payloadHash: 'ph',
      byteSize: 100,
      messages: messages.map((message) => ({
        messageId: message.id,
        siteId: message.siteId,
        eventId: message.eventId,
        payloadHash: message.payloadHash,
        acceptedAt: new Date(message.acceptedAt),
      })),
      claimedBy: 'test-worker',
      leaseTtlMs: 60_000,
    })
    const manifest: Manifest = plan.manifest
    const acked: string[] = []
    const { logger, lines } = createCapturedLogger()
    const metrics = createRecordingMetrics()
    const deps: IngestDeps = {
      db,
      consumer: stubConsumer(messages, acked),
      maintenance: stubMaintenance,
      clickhouse: clickhouse.ingest,
      cache: null,
      logger,
      metrics,
      policy,
      consumerName: 'test-worker',
      streamName: STREAM,
      consumerGroup: GROUP,
      now: () => new Date(),
    }
    const outcome = await runManifest(deps, manifest)
    return { outcome, acked, metrics, lines, batchId }
  }

  const firstEventAt = async (siteId: string): Promise<Date | null> => {
    const { rows } = await pool.query<{ first_event_at: Date | null }>(
      `SELECT first_event_at FROM sites WHERE id = $1`,
      [siteId],
    )
    return rows[0]?.first_event_at ?? null
  }

  const usageDelta = async (batchId: string): Promise<number> => {
    const { rows } = await pool.query<{ total: string | null }>(
      `SELECT sum(delta)::text AS total FROM usage_batch_deltas WHERE batch_id = $1`,
      [batchId],
    )
    return Number(rows[0]?.total ?? 0)
  }

  it('sends a hit to crawler_hits and an event to events_raw, from one batch', async () => {
    const siteId = await createSite()
    const event = envelope(siteId)
    const hit = crawlerHit(siteId)
    const messages = [messageFor(event), messageFor(hit)]
    const clickhouse = new RecordingClickHouse()

    const { outcome, acked, batchId } = await run(messages, clickhouse)

    expect(outcome.kind).toBe('completed')
    expect(clickhouse.events).toHaveLength(1)
    expect(clickhouse.events[0]?.rows.map((row) => row.event_id)).toEqual([event.event_id])
    expect(clickhouse.crawlerHits).toHaveLength(1)
    expect(clickhouse.crawlerHits[0]?.rows).toEqual([
      {
        site_id: siteId,
        event_id: hit.event_id,
        batch_id: batchId,
        occurred_at: '2026-12-10 10:00:00.000',
        accepted_at: '2026-12-10 10:00:01.000',
        ingest_generation: 1,
        path: '/pricing',
        crawler: 'gptbot',
        company: 'openai',
        purpose: 'train',
        verdict: 'verified',
        status: 200,
        directory_version: 1,
      },
    ])
    // The same stable token, so a retry is a no-op in each table separately.
    expect(clickhouse.crawlerHits[0]?.token).toBe(batchId)
    expect(clickhouse.events[0]?.token).toBe(batchId)
    // Both messages are acknowledged, and only after both inserts.
    expect(acked.sort()).toEqual(messages.map((message) => message.id).sort())
    expect((await getManifest(db, batchId))?.state).toBe('completed')
    // The one billable unit is the page view.
    expect(await usageDelta(batchId)).toBe(1)
  })

  it('never bills a crawler hit, and never counts one as the site’s first event', async () => {
    const siteId = await createSite()
    const hits = [crawlerHit(siteId), crawlerHit(siteId, { crawler: 'claudebot' })]
    const clickhouse = new RecordingClickHouse()

    const { outcome, batchId, acked } = await run(hits.map(messageFor), clickhouse)

    expect(outcome).toEqual({ kind: 'completed', rows: 0, billable: 0 })
    // No events insert at all: an empty one would burn the batch's token.
    expect(clickhouse.events).toHaveLength(0)
    expect(clickhouse.crawlerHits[0]?.rows).toHaveLength(2)
    expect(acked).toHaveLength(2)
    expect(await usageDelta(batchId)).toBe(0)
    // A crawler fetching the site is not the tracker being installed.
    expect(await firstEventAt(siteId)).toBeNull()
  })

  it('drops a deleted site’s hits at the write fence, with its events', async () => {
    const siteId = await createSite()
    // The deletion job bumps the generation; anything stamped with the old one
    // must not be written, whichever table it was bound for.
    await pool.query(`UPDATE sites SET ingest_generation = 2 WHERE id = $1`, [siteId])
    const clickhouse = new RecordingClickHouse()

    const { outcome, acked } = await run(
      [messageFor(envelope(siteId)), messageFor(crawlerHit(siteId))],
      clickhouse,
    )

    expect(outcome.kind).toBe('completed')
    expect(clickhouse.events).toHaveLength(0)
    expect(clickhouse.crawlerHits).toHaveLength(0)
    // Still acknowledged: a dropped row must not stall the queue behind it.
    expect(acked).toHaveLength(2)
  })

  it('drops a hit payload that does not parse, without becoming an event', async () => {
    const siteId = await createSite()
    const good = crawlerHit(siteId)
    const bad = { ...crawlerHit(siteId), verdict: 'probably', ip: '203.0.113.9' }
    const clickhouse = new RecordingClickHouse()

    const { outcome, metrics } = await run([messageFor(good), messageFor(bad)], clickhouse)

    expect(outcome.kind).toBe('completed')
    expect(clickhouse.crawlerHits[0]?.rows.map((row) => row.event_id)).toEqual([good.event_id])
    expect(clickhouse.events).toHaveLength(0)
    expect(metrics.countOf('worker_payload_invalid')).toBe(1)
    // The strict schema is what refused the extra field: a payload carrying an
    // address never reaches a row.
    expect(JSON.stringify(clickhouse.crawlerHits)).not.toContain('203.0.113.9')
  })

  it('retries the batch when the crawler insert fails, and acknowledges nothing', async () => {
    const siteId = await createSite()
    const event = envelope(siteId)
    const clickhouse = new RecordingClickHouse()
    clickhouse.failCrawlerInsert = true

    const { outcome, acked, batchId } = await run(
      [messageFor(event), messageFor(crawlerHit(siteId))],
      clickhouse,
    )

    // The events insert landed and will deduplicate on the retry by its token;
    // the batch as a whole is not done, so nothing is forgotten by the queue.
    expect(outcome.kind).toBe('retry')
    expect(acked).toHaveLength(0)
    expect((await getManifest(db, batchId))?.state).not.toBe('completed')
    expect(await usageDelta(batchId)).toBe(0)
  })
})
