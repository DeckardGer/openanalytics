import {
  ApiError,
  CRAWLER_HIT_KIND,
  crawlerHitBatchSchema,
  serverEventBatchSchema,
  type ClientEvent,
  type CrawlerHit,
  type PersistedCrawlerHit,
  type PersistedEvent,
  type ServerEvent,
} from '@openanalytics/contracts'
import {
  CRAWLER_DIRECTORY_VERSION,
  billableCount,
  classifyCrawler,
  classifyEvents,
  classifyUserAgent,
  createIpRangeMatcher,
  decideIngestAdmission,
  INGEST_SCOPES,
  hasIngestScope,
  resolveEventTime,
  resolveIngestVisitor,
  sanitizeUrl,
  type ClassificationCandidate,
  type VisitorContext,
} from '@openanalytics/domain'
import type { EnqueueInput, ExcludedEnqueueInput } from '@openanalytics/redis'
import type { RequestContextVariables } from '@openanalytics/observability/hono'
import { Hono, type Context } from 'hono'
import { markDatacenter } from './datacenters.ts'
import { readIngestBody } from './body.ts'
import { hashAddress } from './client-identity.ts'
import type { CollectorDeps } from './deps.ts'
import { buildPersistedEvent, payloadHashOf } from './events.ts'
import { countExclusions, noteGeoResolved } from './exclusions.ts'
import type { CachedIngestConfig } from './ingest-config-store.ts'
import type { IngestLimiter } from './limiter.ts'
import { botRuleLabels, COLLECTOR_METRICS } from './metrics.ts'
import { liveActionsOf, presencePageFrom } from './presence.ts'
import { mintId, storedIdFor } from './server-ids.ts'

/**
 * `POST /v1/server/events` and `POST /v1/server/crawler-hits` — ingest from a
 * site's own backend, edge worker or middleware.
 *
 * ## Why this is a second surface and not a flag on `/v1/events`
 *
 * The browser route trusts nothing about its caller and does not need to: the
 * address, the user agent and the origin are read off the request, so a caller
 * can only ever describe itself. Here the caller describes *somebody else* —
 * it forwards the visitor's address and user agent — and the only thing that
 * makes that acceptable is that the caller is the site. So this surface is
 * authenticated with a secret `server_ingest` key (migration 0054) in
 * `Authorization: Bearer`, and the public tracking key does not resolve here.
 *
 * ## What is the same, on purpose
 *
 * Everything after the caller is known: the body limits (`readIngestBody`),
 * admission, the site rate ceiling and daily ceiling, the bot ruleset, the
 * site's own exclusions, sanitization, the envelope (`buildPersistedEvent`,
 * the browser route's own function), and the one durable enqueue with its
 * atomic batch, its dedup and its `409`. A server event is a `PersistedEvent`
 * like any other by the time it is queued, and the worker cannot tell.
 *
 * ## What differs, and why
 *
 * - **No origin check.** There is no browser and no `Origin`; the key is the
 *   authorization.
 * - **No `Sec-GPC`.** The header belongs to a browser request this route never
 *   sees. A site that forwards events for a visitor who sent it is the party
 *   that must honour it, before calling.
 * - **Per-address ceilings are not judged** (`judge: 'site'`): one backend
 *   speaks for every visitor.
 * - **A bot is reported, not hidden.** The browser route answers a crawler
 *   exactly as it answers a person, so the crawler learns nothing. This caller
 *   is the site's own code, and telling it "3 of these were automated" is
 *   useful to it and teaches nobody anything.
 *
 * ## The forwarded address
 *
 * Read in memory for three things — geo, the site's IP exclusions and the
 * identity hash (or, for a crawler hit, the published-range verdict) — and
 * dropped with the request frame. It is never queued, never stored, never a
 * metric label and never in an error: a validation failure names the field's
 * path and nothing else. The payload hash covers it, and a hash is all of it
 * that outlives the request.
 */

/** Which server route a metric or refusal belongs to. */
type ServerEndpoint = 'server_events' | 'server_crawler_hits'

/** The label on a server event's envelope (`events_raw.sdk`). */
const SERVER_SDK = { sdk: 'server', sdk_version: '1' } as const

/**
 * Presence is refreshed for at most this many page views of one request. A
 * backend may batch a hundred visitors; a hundred realtime round trips on the
 * response path would make the batch size a latency knob.
 */
const MAX_PRESENCE_TOUCHES = 25

const addressProbe = createIpRangeMatcher([])

/** The forwarded address when it parses as one, else `null`. Never returned to a caller. */
function usableAddress(ip: string | undefined): string | null {
  if (ip === undefined) return null
  return addressProbe.matches(ip) === null ? null : ip
}

function bearerToken(c: Context): string | null {
  const header = c.req.header('authorization')
  if (header === undefined) return null
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match?.[1] ?? null
}

/** The slice of a zod schema this file needs; the collector has no zod of its own. */
interface Parser<T> {
  safeParse(input: unknown):
    | { success: true; data: T }
    | {
        success: false
        error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }
      }
}

function parseWith<T>(schema: Parser<T>, json: unknown, noun: string): T {
  const parsed = schema.safeParse(json)
  if (parsed.success) return parsed.data
  const first = parsed.error.issues[0]
  throw new ApiError('VALIDATION_FAILED', `The ${noun} is not valid.`, {
    details: {
      reason: 'schema',
      // The path, never the value: the body holds forwarded addresses and user
      // agents, and an error that echoed it would put them in a response and
      // in every log that keeps one.
      path: first?.path.join('.') ?? '',
      issue: first?.message ?? 'invalid',
    },
  })
}

interface ServerGate {
  readonly resolved: CachedIngestConfig
  readonly receivedAt: Date
  readonly acceptedAt: Date
  readonly grace: boolean
}

/**
 * Authenticate, admit and charge — the server path's `passIngestGate`.
 *
 * The key is resolved before the body is parsed: an unauthenticated caller
 * gets a `401` for the cost of one cached lookup, not for the cost of
 * validating a hundred events it had no right to send.
 */
async function authenticate(
  c: Context,
  deps: CollectorDeps,
  endpoint: ServerEndpoint,
): Promise<CachedIngestConfig> {
  const server = deps.server
  if (server === undefined) {
    throw new ApiError('SERVICE_UNAVAILABLE', 'Server ingest is not configured.')
  }

  const token = bearerToken(c)
  const resolved = token === null ? null : await server.keyStore.resolve(token)
  if (resolved === null) {
    deps.metrics.increment(COLLECTOR_METRICS.serverKeyRejected, { endpoint })
    // Missing, malformed, unknown, revoked and expired are one answer, so the
    // response says nothing about which keys once existed.
    c.header('WWW-Authenticate', 'Bearer')
    throw new ApiError('UNAUTHENTICATED', 'A valid server ingest key is required.', {
      details: { reason: 'invalid_ingest_key' },
    })
  }
  // A store that does not report a grant is read as the one every key had
  // before `ingest:proxy` existed. The Postgres store always reports it.
  if (!hasIngestScope(resolved.keyScopes ?? INGEST_SCOPES)) {
    // A first-party proxy's key (`ingest:proxy`): live, and this site's, but
    // its grant is vouching for a relayed browser request, not posting events.
    // Said plainly, since the caller already holds a key that resolves.
    deps.metrics.increment(COLLECTOR_METRICS.serverKeyRejected, { endpoint })
    throw new ApiError('FORBIDDEN', 'This key may only vouch for a first-party proxy.', {
      details: { reason: 'proxy_only_key' },
    })
  }
  return resolved
}

async function admitAndCharge(
  c: Context,
  deps: CollectorDeps,
  limiter: IngestLimiter,
  input: {
    readonly resolved: CachedIngestConfig
    readonly endpoint: ServerEndpoint
    readonly cost: number
    readonly receivedAt: Date
  },
): Promise<ServerGate> {
  const { resolved, endpoint } = input
  const { config } = resolved
  const acceptedAt = deps.now?.() ?? new Date()

  let admission = decideIngestAdmission({ config, now: acceptedAt })
  if (
    !admission.admitted &&
    admission.reason === 'site_suspended' &&
    deps.cloud &&
    resolved.cloud
  ) {
    admission = deps.cloud.admitSuspended({ config, facts: resolved.cloud, now: acceptedAt })
  }
  if (!admission.admitted) {
    deps.metrics.increment(COLLECTOR_METRICS.ingestRefused, {
      site_id: config.siteId,
      endpoint,
      reason: admission.reason,
    })
    throw new ApiError(admission.code, admission.message ?? 'No site matches this key.', {
      details: { reason: admission.reason },
    })
  }

  // The bucket is the credential. A backend has a stable key and an address
  // shared with whatever else its host runs; hashed like an address so the key
  // id is not spelled into a Valkey key.
  const bucket = hashAddress(`server-key:${resolved.keyId ?? config.siteId}`, {
    secret: deps.identityKey.secret,
    keyVersion: deps.identityKey.keyVersion,
    utcDate: acceptedAt.toISOString().slice(0, 10),
  })
  const limit = await limiter.check({
    siteId: config.siteId,
    ipHash: bucket,
    identityHash: bucket,
    cost: input.cost,
    at: acceptedAt,
    judge: 'site',
  })
  if (limit.limited) {
    c.header('Retry-After', String(limit.retryAfterSeconds))
    throw new ApiError('RATE_LIMITED', 'Too many events. Retry after the indicated delay.', {
      details: { reason: limit.scope, retry_after_seconds: limit.retryAfterSeconds },
    })
  }

  return { resolved, receivedAt: input.receivedAt, acceptedAt, grace: admission.mode === 'grace' }
}

/**
 * The one durable write, shared by both routes: a failure is a `503` with
 * `Retry-After` and an id reused for different content is a `409`, exactly as
 * on `/v1/events`.
 */
async function enqueue(
  c: Context,
  deps: CollectorDeps,
  siteId: string,
  inputs: readonly (EnqueueInput | ExcludedEnqueueInput)[],
  /** Maps a position in `inputs` back to the caller's batch, for the 409. */
  originalIndex: (index: number) => number,
) {
  let result
  try {
    result = await deps.queue.enqueueBatch(inputs)
  } catch (error) {
    deps.metrics.increment(COLLECTOR_METRICS.queueWriteFailed, { site_id: siteId })
    c.header('Retry-After', String(deps.policy.QUEUE_FAILURE_RETRY_AFTER_SECONDS))
    throw new ApiError('SERVICE_UNAVAILABLE', 'The batch could not be durably queued.', {
      details: { reason: 'queue_unavailable' },
      cause: error,
    })
  }

  if (result.outcome === 'idempotency_conflict') {
    deps.metrics.increment(COLLECTOR_METRICS.idempotencyConflict, { site_id: siteId })
    throw new ApiError(
      'IDEMPOTENCY_CONFLICT',
      'An id in this batch was already accepted with different content.',
      {
        details: {
          reason: 'event_id_reused',
          index: originalIndex(result.index),
          first_accepted_at: result.firstAcceptedAt,
        },
      },
    )
  }
  return result.results
}

function resolveTimes<T extends { occurred_at?: string | undefined }>(
  units: readonly T[],
  acceptedAt: Date,
) {
  const times = units.map((unit) =>
    resolveEventTime({ occurredAt: unit.occurred_at ?? acceptedAt, acceptedAt }),
  )
  const rejected = times.findIndex((time) => !time.accepted)
  if (rejected !== -1) {
    const time = times[rejected]
    throw new ApiError('VALIDATION_FAILED', 'The batch contains an entry the server refuses.', {
      details: {
        reason: time?.accepted === false ? time.reason : 'invalid_timestamp',
        index: rejected,
      },
    })
  }
  return times.map((time) => {
    if (!time.accepted) {
      throw new ApiError('INTERNAL_ERROR', 'Time missing after validation.', { expose: false })
    }
    return time
  })
}

/** The browser contract's event, built from the server contract's. */
function asClientEvent(event: ServerEvent, eventId: string, occurredAt: Date): ClientEvent {
  const common = {
    event_id: eventId,
    occurred_at: occurredAt.toISOString(),
    ...(event.session_id === undefined ? {} : { client_session_id: event.session_id }),
    ...(event.referrer === undefined ? {} : { referrer: event.referrer }),
    ...(event.properties === undefined ? {} : { properties: event.properties }),
  }
  const page = (url: string) => ({
    url,
    ...(event.title === undefined ? {} : { title: event.title }),
  })
  if (event.type === 'page_view') {
    return { ...common, type: 'page_view', page: page(event.url) }
  }
  return {
    ...common,
    type: event.type,
    name: event.name,
    ...(event.url === undefined ? {} : { page: page(event.url) }),
  }
}

export function createServerIngestRoutes(deps: CollectorDeps, limiter: IngestLimiter) {
  const routes = new Hono<{ Variables: RequestContextVariables }>()

  // -------------------------------------------------------------------------
  // POST /v1/server/events
  // -------------------------------------------------------------------------
  routes.post('/events', async (c) => {
    const receivedAt = deps.now?.() ?? new Date()
    const resolved = await authenticate(c, deps, 'server_events')
    const body = await readIngestBody(c)
    const batch = parseWith(serverEventBatchSchema, body.json, 'event batch')
    const gate = await admitAndCharge(c, deps, limiter, {
      resolved,
      endpoint: 'server_events',
      cost: batch.events.length,
      receivedAt,
    })
    const { config, settings } = resolved
    const { acceptedAt } = gate

    const times = resolveTimes(batch.events, acceptedAt)

    // Per event, because a server batch is many visitors: each one's own
    // forwarded address and user agent decide its geo, its bot verdict, its
    // exclusion and its identity. The address lives in these locals only.
    const units = batch.events.map((event, index) => {
      const address = usableAddress(event.ip)
      const geo = address === null || deps.geo === undefined ? null : deps.geo(address)
      const userAgent = event.user_agent ?? null
      // No user agent is not a bot here. On the browser route a request with
      // none is automated by definition; a backend reporting a webhook-driven
      // event simply has no browser to quote.
      const bot = userAgent === null ? null : classifyUserAgent(userAgent)
      const exclusion = resolved.exclusions.empty
        ? null
        : resolved.exclusions.reasonFor({
            ip: address,
            country: geo?.country ?? null,
            url: event.url ?? null,
            fallbackHostname: null,
          })
      return {
        event,
        index,
        address,
        geo,
        userAgent,
        bot: bot?.bot ? bot : null,
        datacenterSource:
          bot?.bot || exclusion
            ? undefined
            : markDatacenter(
                deps,
                c.get('logger'),
                config.siteId,
                acceptedAt,
                address,
                'server_events',
                1,
              ),
        exclusion,
        time: times[index] as (typeof times)[number],
        eventId: storedIdFor(config.siteId, event.event_id),
      }
    })

    if (units.some((unit) => unit.geo?.country)) noteGeoResolved(deps, acceptedAt)
    if (units.some((unit) => unit.event.ip !== undefined && unit.address === null)) {
      // A forwarded address that does not parse is treated as absent: the
      // event is kept with no geo rather than refused over an enrichment.
      deps.metrics.increment(COLLECTOR_METRICS.enrichmentDegraded, {
        site_id: config.siteId,
        endpoint: 'server_events',
      })
    }

    // Bots first, as on the browser route: a crawler from an excluded range is
    // still counted as a crawler. They are dropped here, before the queue, and
    // never reach a dedup record: an automated request is not an event.
    const bots = units.map((unit) => unit.bot).filter((bot) => bot !== null)
    for (const bot of bots) {
      const labels = botRuleLabels(bot)
      deps.metrics.increment(COLLECTOR_METRICS.botFiltered, {
        site_id: config.siteId,
        endpoint: 'server_events',
        ...labels,
      })
      void deps.realtime
        .countBot({ siteId: config.siteId, signature: labels.signature, at: acceptedAt, cost: 1 })
        .catch(() => undefined)
    }
    const kept = units.filter((unit) => unit.bot === null)

    countExclusions(deps, {
      siteId: config.siteId,
      // The exclusion counter's endpoint label is the browser path's two
      // values; server events are events.
      endpoint: 'events',
      reasons: kept.map((unit) => unit.exclusion),
    })

    if (kept.length === 0) {
      return c.json({ accepted: 0, duplicate: 0, bot: bots.length }, 202)
    }

    const clientEvents = kept.map((unit) =>
      asClientEvent(unit.event, unit.eventId, unit.time.occurredAt),
    )
    const candidates: ClassificationCandidate[] = clientEvents.map((event) => ({
      eventId: event.event_id,
      type: event.type,
      // A server event is the site's own SDK traffic, billed like the
      // tracker's: there is no third origin for the classifier to discount.
      origin: 'client_sdk',
      bot: false,
      ...('name' in event && event.name !== undefined ? { name: event.name } : {}),
    }))
    const classifications = classifyEvents(candidates)
    const billable = billableCount(classifications)

    const window =
      deps.cloud && resolved.cloud
        ? await deps.cloud.checkUsage({
            config,
            facts: resolved.cloud,
            acceptedAt,
            billable,
          })
        : null

    const envelopes: (PersistedEvent | undefined)[] = []
    const visitors: (VisitorContext | undefined)[] = []
    const inputs = kept.map((unit, position): EnqueueInput | ExcludedEnqueueInput => {
      // Hashed as the caller sent it, forwarded fields included, so a retry
      // matches and a changed body under the same id is a conflict.
      const payloadHash = payloadHashOf(unit.event)
      if (unit.exclusion !== null) {
        return {
          siteId: config.siteId,
          eventId: unit.eventId,
          payloadHash,
          acceptedAt: acceptedAt.toISOString(),
          excluded: true,
        }
      }

      // THE SEAM: every forwarded `visitor_id` reaches identity through this
      // call and nowhere else (`packages/domain/src/ingest-visitor.ts`).
      const visitor = resolveIngestVisitor({
        visitorId: unit.event.visitor_id ?? null,
        ip: unit.address,
        userAgent: unit.userAgent,
        siteId: config.siteId,
        // Cookie mode makes a forwarded tracker token the visitor's identity.
        visitorIdentity: settings.visitorIdentity,
        occurredAt: unit.time.occurredAt,
        key: deps.identityKey,
        geo: { country: unit.geo?.country ?? null, city: unit.geo?.city ?? null },
      })
      visitors[position] = visitor

      const persisted = buildPersistedEvent({
        datacenterSource: unit.datacenterSource,
        event: clientEvents[position] as ClientEvent,
        batch: { context: SERVER_SDK },
        gateConfig: config,
        redactQueryKeys: settings.redactQueryKeys,
        attributedRevenue: settings.attributedRevenue,
        occurredAt: unit.time.occurredAt,
        clockSkewed: unit.time.clockSkewed,
        receivedAt: gate.receivedAt,
        acceptedAt,
        billable: classifications[position]?.billable ?? false,
        rule: null,
        usageWindowStart: window?.startsAt ?? acceptedAt,
        grace: gate.grace,
        deps,
        userAgent: unit.userAgent,
        country: unit.geo?.country ?? null,
        city: unit.geo?.city ?? null,
        rawAddress: null,
        visitor,
      })
      envelopes[position] = persisted

      return {
        siteId: config.siteId,
        eventId: unit.eventId,
        payloadHash,
        payload: JSON.stringify(persisted),
        acceptedAt: acceptedAt.toISOString(),
      }
    })

    const results = await enqueue(
      c,
      deps,
      config.siteId,
      inputs,
      (index) => kept[index]?.index ?? index,
    )

    const accepted = results.filter((entry) => entry.outcome !== 'duplicate').length
    const duplicate = results.length - accepted
    const enqueued = results.filter((entry) => entry.enqueued).length

    deps.metrics.increment(COLLECTOR_METRICS.eventsEnqueued, { site_id: config.siteId }, enqueued)
    if (duplicate > 0) {
      deps.metrics.increment(
        COLLECTOR_METRICS.eventsDuplicate,
        { site_id: config.siteId },
        duplicate,
      )
    }

    const newlyBillable = results.reduce(
      (total, entry, position) =>
        entry.enqueued && classifications[position]?.billable === true ? total + 1 : total,
      0,
    )
    if (deps.cloud && window !== null && newlyBillable > 0) {
      await deps.cloud.recordUsage({ config, window, newlyBillable, acceptedAt })
    }

    // Realtime, in its own failure boundary: the events are accepted whatever
    // happens here. Newly enqueued page views only — a duplicate already had
    // its touch, and a custom event with no request behind it is not somebody
    // present on the site.
    try {
      let touched = 0
      for (const [position, entry] of results.entries()) {
        if (touched >= MAX_PRESENCE_TOUCHES) break
        const persisted = envelopes[position]
        const visitor = visitors[position]
        const event = clientEvents[position]
        if (!entry.enqueued || !persisted || !visitor || event?.type !== 'page_view') continue
        const page = presencePageFrom(event.page, settings.redactQueryKeys)
        touched += 1
        await deps.realtime.touchVisitor({
          siteId: config.siteId,
          visitorId: visitor.anonymousId,
          at: acceptedAt,
          country: visitor.country,
          city: visitor.city,
          lat: kept[position]?.geo?.lat ?? null,
          lng: kept[position]?.geo?.lng ?? null,
          deviceType: visitor.deviceType,
          browser: visitor.browser,
          os: visitor.os,
          ...(page ? { page } : {}),
          feed: {
            eventId: persisted.event_id,
            occurredAt: new Date(persisted.occurred_at),
            referrer: persisted.source.referrer_domain,
          },
        })
      }
      await deps.realtime.recordActions({
        siteId: config.siteId,
        at: acceptedAt,
        actions: liveActionsOf(
          results.flatMap((entry, position) => {
            const event = envelopes[position]
            const visitorId = visitors[position]?.anonymousId
            return entry.enqueued && event && visitorId ? [{ event, visitorId }] : []
          }),
          acceptedAt,
        ),
      })
    } catch {
      deps.metrics.increment(COLLECTOR_METRICS.realtimeDegraded, { site_id: config.siteId })
    }

    return c.json({ accepted, duplicate, bot: bots.length }, 202)
  })

  // -------------------------------------------------------------------------
  // POST /v1/server/crawler-hits
  // -------------------------------------------------------------------------
  routes.post('/crawler-hits', async (c) => {
    const receivedAt = deps.now?.() ?? new Date()
    const resolved = await authenticate(c, deps, 'server_crawler_hits')
    const body = await readIngestBody(c)
    const batch = parseWith(crawlerHitBatchSchema, body.json, 'crawler hit batch')
    const gate = await admitAndCharge(c, deps, limiter, {
      resolved,
      endpoint: 'server_crawler_hits',
      cost: batch.hits.length,
      receivedAt,
    })
    const { config, settings } = resolved
    const { acceptedAt } = gate

    const times = resolveTimes(batch.hits, acceptedAt)
    const verifier = await (deps.server as NonNullable<CollectorDeps['server']>).crawlerRanges
      .current()
      .catch(() => null)
    if (verifier === null) {
      deps.metrics.increment(COLLECTOR_METRICS.crawlerRangesDegraded)
    }

    let unknownAgent = 0
    let excluded = 0
    const kept: { hit: CrawlerHit; index: number; payload: PersistedCrawlerHit }[] = []

    batch.hits.forEach((hit, index) => {
      // The directory decides what is stored. A sender forwards whatever
      // looked automated, and most of that is nobody this product names; it
      // is dropped here rather than kept as "other", because an unknown user
      // agent may be a person's script and there is no key to reduce it to.
      const entry = classifyCrawler(hit.user_agent)
      if (entry === null) {
        unknownAgent += 1
        return
      }

      const path = crawlerPathOf(hit, settings.redactQueryKeys)
      if (path === null) {
        unknownAgent += 1
        return
      }

      const address = usableAddress(hit.ip)
      // The site's own exclusions apply: a path or host the owner said not to
      // count is not counted for a crawler either, and neither is a hit from
      // an excluded range (a staging probe wearing a crawler's name).
      if (!resolved.exclusions.empty) {
        const reason =
          hit.url !== undefined
            ? resolved.exclusions.reasonFor({
                ip: address,
                country: null,
                url: hit.url,
                fallbackHostname: null,
              })
            : resolved.exclusions.matchesIp(address)
              ? 'ip'
              : resolved.exclusions.matchesPath(path)
                ? 'path'
                : null
        if (reason !== null) {
          excluded += 1
          return
        }
      }

      const time = times[index] as (typeof times)[number]
      // The address is read here, once, and only this word leaves.
      const verdict = verifier === null ? 'unknown' : verifier.verdictFor(entry, address)

      kept.push({
        hit,
        index,
        payload: {
          kind: CRAWLER_HIT_KIND,
          schema_version: 1,
          event_id:
            hit.hit_id === undefined
              ? mintId(acceptedAt)
              : storedIdFor(config.siteId, hit.hit_id, 'crawler_hit'),
          site_id: config.siteId,
          ingest_generation: config.ingestGeneration,
          occurred_at: time.occurredAt.toISOString(),
          accepted_at: acceptedAt.toISOString(),
          path,
          crawler: entry.key,
          company: entry.company,
          purpose: entry.purpose,
          verdict,
          status: hit.status ?? 0,
          directory_version: CRAWLER_DIRECTORY_VERSION,
        },
      })
    })

    if (unknownAgent > 0) {
      deps.metrics.increment(
        COLLECTOR_METRICS.crawlerHitsIgnored,
        { site_id: config.siteId, reason: 'unknown_agent' },
        unknownAgent,
      )
    }
    if (excluded > 0) {
      deps.metrics.increment(
        COLLECTOR_METRICS.crawlerHitsIgnored,
        { site_id: config.siteId, reason: 'excluded' },
        excluded,
      )
    }
    const ignored = unknownAgent + excluded

    if (kept.length === 0) return c.json({ accepted: 0, duplicate: 0, ignored }, 202)

    const results = await enqueue(
      c,
      deps,
      config.siteId,
      kept.map(({ hit, payload }): EnqueueInput => ({
        siteId: config.siteId,
        eventId: payload.event_id,
        payloadHash: payloadHashOf(hit),
        payload: JSON.stringify(payload),
        acceptedAt: acceptedAt.toISOString(),
      })),
      (index) => kept[index]?.index ?? index,
    )

    let accepted = 0
    for (const [position, entry] of results.entries()) {
      if (!entry.enqueued) continue
      accepted += 1
      const payload = kept[position]?.payload
      if (payload === undefined) continue
      deps.metrics.increment(COLLECTOR_METRICS.crawlerHitsEnqueued, {
        site_id: config.siteId,
        crawler: payload.crawler,
        verdict: payload.verdict,
      })
    }

    return c.json({ accepted, duplicate: results.length - accepted, ignored }, 202)
  })

  return routes
}

/**
 * The path a hit is stored under: sanitized exactly as a page view's is, so
 * "crawled" and "visited" name a page the same way and can be joined.
 *
 * The query string is dropped outright rather than redacted key by key. A
 * crawler follows whatever link it found, including ones that carry somebody's
 * token, and a crawler report has no use for a query.
 */
function crawlerPathOf(hit: CrawlerHit, redactQueryKeys: readonly string[]): string | null {
  const raw = hit.url ?? `https://site.invalid${hit.path ?? '/'}`
  const sanitized = sanitizeUrl(raw, { redactQueryKeys })
  if (sanitized === null) return null
  return sanitized.path === '' ? '/' : sanitized.path
}
