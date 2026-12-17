import { z } from 'zod'
import { EVENT_LIMITS, eventIdSchema, eventNameSchema, eventPropertiesSchema } from './events.ts'
import { utcInstantSchema } from './time.ts'

/**
 * The server ingest wire contract: `POST /v1/server/events` and
 * `POST /v1/server/crawler-hits` on the collector.
 *
 * The browser contract (`events.ts`) describes what a tracker may say about
 * the request it is itself making. This one describes what a site's *backend*
 * may say about requests it served: it forwards the visitor's user agent and
 * address instead of having them read off the connection, which is why the
 * surface is authenticated with a secret key and the browser one is not.
 *
 * Both are strict objects for the same reason: an unknown field is a caller
 * who believes they sent something the server is ignoring.
 */

export const SERVER_INGEST_LIMITS = {
  /** A client-supplied idempotency id. */
  idMaxLength: 128,
  /** The opaque visitor id a site forwards from its own cookie. */
  visitorIdMaxLength: 128,
  userAgentMaxLength: 512,
  /** The longest textual IPv6 address, with brackets and a port to spare. */
  ipMaxLength: 64,
  /** Events per request: the browser batch's ceiling. */
  maxEventsPerBatch: EVENT_LIMITS.maxEventsPerBatch,
  /** Crawler hits per request. Larger than an event batch: a hit is five fields. */
  maxCrawlerHitsPerBatch: 500,
  crawlerPathMaxLength: EVENT_LIMITS.urlMaxLength,
} as const

/**
 * An idempotency id the caller chooses: a UUID, an order number, a request id.
 *
 * Wider than the tracker's UUIDv7-only `event_id` because a backend's natural
 * key is rarely a UUIDv7 and asking for one would have every integration mint
 * random ids, which defeats the retry-safety the id exists for. The collector
 * maps it to the stored event id deterministically and per site.
 */
export const serverIngestIdSchema = z
  .string()
  .min(1)
  .max(SERVER_INGEST_LIMITS.idMaxLength)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/, 'id must be alphanumeric with _ . : -')

const forwardedUserAgentSchema = z.string().min(1).max(SERVER_INGEST_LIMITS.userAgentMaxLength)

/**
 * The visitor's address, as the site's server saw it. Shape-checked only
 * loosely here; the collector parses it and treats an unparseable value as
 * absent. Used for geo, exclusions and the identity hash, then dropped: it is
 * never stored and never logged.
 */
const forwardedIpSchema = z
  .string()
  .min(2)
  .max(SERVER_INGEST_LIMITS.ipMaxLength)
  .regex(/^[0-9A-Fa-f:.[\]]+$/, 'ip must be an IPv4 or IPv6 address')

const serverEventCommon = {
  event_id: serverIngestIdSchema,
  /** Omitted, the event is stamped with the time the collector accepted it. */
  occurred_at: utcInstantSchema.optional(),
  title: z.string().max(EVENT_LIMITS.pageTitleMaxLength).optional(),
  referrer: z.string().max(EVENT_LIMITS.referrerMaxLength).optional(),
  properties: eventPropertiesSchema.optional(),
  user_agent: forwardedUserAgentSchema.optional(),
  ip: forwardedIpSchema.optional(),
  /**
   * Opaque id from the site's own first-party cookie — in cookie mode, the
   * tracker's `oa_v_<tracking key>` token. Routed through one seam
   * (`resolveIngestVisitor`); see that function for what it does.
   */
  visitor_id: z.string().min(1).max(SERVER_INGEST_LIMITS.visitorIdMaxLength).optional(),
  /** The tracker's `client_session_id`, when the site can forward it. */
  session_id: z.string().min(1).max(EVENT_LIMITS.clientSessionIdMaxLength).optional(),
}

const serverPageViewSchema = z.strictObject({
  ...serverEventCommon,
  type: z.literal('page_view'),
  url: z.url().max(EVENT_LIMITS.urlMaxLength),
})

const serverCustomEventSchema = z.strictObject({
  ...serverEventCommon,
  type: z.literal('custom_event'),
  name: eventNameSchema,
  url: z.url().max(EVENT_LIMITS.urlMaxLength).optional(),
})

/**
 * An outcome the backend records (a sign-up, an activation, a checkout
 * started): stored as the browser's `oa.conversion()` is, so it counts as a
 * goal on the visitor profile and in conversion counts. Revenue is still read
 * from the payment provider, never from these.
 */
const serverConversionSchema = z.strictObject({
  ...serverEventCommon,
  type: z.literal('conversion'),
  name: eventNameSchema,
  url: z.url().max(EVENT_LIMITS.urlMaxLength).optional(),
})

export const serverEventSchema = z.discriminatedUnion('type', [
  serverPageViewSchema,
  serverCustomEventSchema,
  serverConversionSchema,
])

export type ServerEvent = z.infer<typeof serverEventSchema>

function uniqueIds<T>(
  items: readonly T[],
  idOf: (item: T) => string | undefined,
  path: string,
  field: string,
  ctx: z.RefinementCtx,
): void {
  const seen = new Set<string>()
  items.forEach((item, index) => {
    const id = idOf(item)
    if (id === undefined) return
    if (seen.has(id)) {
      ctx.addIssue({
        code: 'custom',
        path: [path, index, field],
        message: `${field} must be unique within a batch`,
      })
    }
    seen.add(id)
  })
}

export const serverEventBatchSchema = z
  .strictObject({
    events: z.array(serverEventSchema).min(1).max(SERVER_INGEST_LIMITS.maxEventsPerBatch),
  })
  .superRefine((batch, ctx) => {
    uniqueIds(batch.events, (event) => event.event_id, 'events', 'event_id', ctx)
  })

export type ServerEventBatch = z.infer<typeof serverEventBatchSchema>

export const serverEventBatchAcceptedSchema = z.strictObject({
  /** Events taken for the first time, including ones the site's exclusions drop. */
  accepted: z.number().int().min(0),
  /** Events whose id was already accepted with the same content. */
  duplicate: z.number().int().min(0),
  /** Events dropped because the forwarded user agent is an automated client. */
  bot: z.number().int().min(0),
})

export type ServerEventBatchAccepted = z.infer<typeof serverEventBatchAcceptedSchema>

/**
 * One request a crawler made to the site, as the site's server or edge saw it.
 *
 * `path` or `url`, one of them: an edge worker has the URL, a log shipper has
 * the path. Only the path is kept, without its query string.
 */
export const crawlerHitSchema = z
  .strictObject({
    /** Makes a retry safe. Omitted, the hit is stored every time it is sent. */
    hit_id: serverIngestIdSchema.optional(),
    occurred_at: utcInstantSchema.optional(),
    path: z
      .string()
      .min(1)
      .max(SERVER_INGEST_LIMITS.crawlerPathMaxLength)
      .startsWith('/')
      .optional(),
    url: z.url().max(EVENT_LIMITS.urlMaxLength).optional(),
    user_agent: forwardedUserAgentSchema,
    /** Used for the verified/unverified verdict and then dropped. */
    ip: forwardedIpSchema.optional(),
    /** The HTTP status the site answered with. */
    status: z.number().int().min(100).max(599).optional(),
  })
  .superRefine((hit, ctx) => {
    if (hit.path === undefined && hit.url === undefined) {
      ctx.addIssue({ code: 'custom', path: ['path'], message: 'one of path or url is required' })
    }
  })

export type CrawlerHit = z.infer<typeof crawlerHitSchema>

export const crawlerHitBatchSchema = z
  .strictObject({
    hits: z.array(crawlerHitSchema).min(1).max(SERVER_INGEST_LIMITS.maxCrawlerHitsPerBatch),
  })
  .superRefine((batch, ctx) => {
    uniqueIds(batch.hits, (hit) => hit.hit_id, 'hits', 'hit_id', ctx)
  })

export type CrawlerHitBatch = z.infer<typeof crawlerHitBatchSchema>

export const crawlerHitBatchAcceptedSchema = z.strictObject({
  /** Hits from a crawler the directory knows, taken for the first time. */
  accepted: z.number().int().min(0),
  duplicate: z.number().int().min(0),
  /** Hits whose user agent names no crawler in the directory. Not stored. */
  ignored: z.number().int().min(0),
})

export type CrawlerHitBatchAccepted = z.infer<typeof crawlerHitBatchAcceptedSchema>

/**
 * The queue payload for one crawler hit.
 *
 * It travels on the same durable stream as `PersistedEvent` — same dedup, same
 * manifest, same deletion fence — and `kind` is what tells the worker which
 * table it belongs in. A `PersistedEvent` has no `kind`, so the two cannot be
 * mistaken for each other, and a hit can never become a row in `events_raw`.
 *
 * There is no address, no user agent and no visitor field of any sort: the
 * directory key says who, and the verdict says whether the address agreed.
 */
export const CRAWLER_HIT_KIND = 'crawler_hit'

export const persistedCrawlerHitSchema = z.strictObject({
  kind: z.literal(CRAWLER_HIT_KIND),
  schema_version: z.literal(1),
  /** UUIDv7-shaped, derived per site from `hit_id` or minted. */
  event_id: eventIdSchema,
  site_id: z.string().min(1),
  ingest_generation: z.number().int().min(0),

  occurred_at: utcInstantSchema,
  accepted_at: utcInstantSchema,

  path: z.string().min(1).max(SERVER_INGEST_LIMITS.crawlerPathMaxLength),
  crawler: z.string().min(1).max(64),
  company: z.string().min(1).max(64),
  purpose: z.enum(['answer', 'index', 'train', 'other']),
  verdict: z.enum(['verified', 'unverified', 'unknown']),
  /** The response status, or 0 when the sender did not say. */
  status: z.number().int().min(0).max(599),
  directory_version: z.number().int().min(1),
})

export type PersistedCrawlerHit = z.infer<typeof persistedCrawlerHitSchema>
