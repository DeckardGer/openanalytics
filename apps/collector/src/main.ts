import { serve } from '@hono/node-server'
import { loadVerifyKey } from '@openanalytics/auth/service-signature'
import { createServiceMetrics } from '@openanalytics/observability'
import { createDatabase, createPool, listDatacenterRanges } from '@openanalytics/postgres'
import {
  createEventStreamQueue,
  createIdentityEmailInbox,
  createQueueClient,
  createRealtimeCache,
  createRealtimeCacheClient,
} from '@openanalytics/redis'
import { bootstrapService } from './bootstrap.ts'
import { createApp } from './app.ts'
import { createIdentifyLookupApp, type IdentifyLookupOptions } from './identify-lookup.ts'
import type { CollectorDeps } from './deps.ts'
import { createFallbackLimiter } from './fallback-limiter.ts'
import { createGeoLookupFromFile } from './geoip.ts'
import { createDatacenterStore } from './datacenters.ts'
import { createCrawlerRangeStore } from './crawler-range-store.ts'
import {
  createIngestConfigStore,
  createServerIngestConfigStore,
  createTrackerConfigStore,
} from './ingest-config-store.ts'
import { readTrackerScript } from './tracker-script.ts'
import { collectorCloudExtension } from './cloud-extension.ts'

const { env, logger, service } = bootstrapService()
// G-006 remote-write, with the structured-log floor underneath (ADR-0010,
// ADR-0015). Instance is stable per process and hostname-free.
const serviceMetrics = createServiceMetrics({
  env,
  logger,
  service: service.name,
  instance: `${service.name}-${service.commit}`,
})
const metrics = serviceMetrics.metrics

/**
 * Wiring.
 *
 * Every dependency is optional and every absence is loud. A collector missing
 * its queue does not accept events optimistically — its ingest routes are simply
 * not mounted, which surfaces as a 404 an operator notices, rather than as a 202
 * for events nobody stored (docs snapshot 01 §4.3).
 */
const pool =
  env.DATABASE_URL === undefined
    ? null
    : createPool(env.DATABASE_URL, {
        onError: (error) =>
          logger.warn('postgres_connection_lost', {
            code: 'SERVICE_UNAVAILABLE',
            retryable: true,
            err: error,
          }),
      })
const db = pool === null ? null : createDatabase(pool)

const realtimeClient =
  env.REALTIME_CACHE_REDIS_URL === undefined
    ? null
    : createRealtimeCacheClient({
        url: env.REALTIME_CACHE_REDIS_URL,
        connectionName: `collector-rt-${service.version}`,
        // Same reasoning as the queue client below, and more so: this store's
        // failure is a *degradation* (G-005's bounded fail-open), and a
        // degradation that hangs the request is indistinguishable from an outage.
        enableOfflineQueue: false,
        onError: (error) =>
          logger.warn('realtime_cache_socket_error', { err: error, retryable: true }),
      })

const realtimeCache =
  realtimeClient === null
    ? null
    : createRealtimeCache({
        client: realtimeClient,
        eventMaxLatenessHours: env.EVENT_MAX_LATENESS_HOURS,
        // The collector writes the daily ceiling counter; the worker reads it
        // back as the streak memory the G-005 alert needs, so the retention
        // has to be decided here where the key is created.
        ceilingHistoryDays: env.SITE_CEILING_ALERT_CONSECUTIVE_DAYS,
      })

/**
 * The hosted quota and suspension gates (`cloud-extension.ts`), when this build
 * registered them — which is `main.cloud.ts` and nothing else.
 *
 * Built here rather than at import time because it needs exactly what the ingest
 * routes need, and it must be the *same* objects: the pool the config read uses
 * and the counter instance presence writes to. It is built before the config
 * store so the store can hand it a cache miss to decorate.
 */
const cloudFactory = collectorCloudExtension()
const cloud =
  cloudFactory && db && realtimeCache
    ? cloudFactory.create({ db, realtime: realtimeCache, metrics, policy: env })
    : undefined
if (cloudFactory && cloud === undefined) {
  logger.warn('cloud_extension_unmounted', {
    reason: 'DATABASE_URL or REALTIME_CACHE_REDIS_URL missing',
    extension: cloudFactory.name,
  })
} else if (cloud) {
  logger.info('cloud_extension_mounted', { extension: cloud.name })
}

const configStore =
  db === null
    ? null
    : createIngestConfigStore({
        db,
        policy: env,
        // The facts the hosted gates read, resolved on a cache miss and cached
        // with the config so no per-event round trip is added.
        ...(cloud ? { decorate: (resolved) => cloud.decorateConfig(resolved) } : {}),
      })

const trackerConfigStore =
  configStore === null
    ? undefined
    : createTrackerConfigStore(
        configStore,
        // The same verdicts the event path uses (ADR-0074 amendments):
        // configuration stops when admission stops, so a lapsed site's tracker
        // stands down instead of knocking for the whole suspension — and an
        // over-quota site's configuration carries the paused light, so its
        // tracker waits on a five-minute pulse instead of a refused batch per
        // pageview. Without the extension, suspended serves nothing and
        // nothing ever pauses.
        cloud
          ? {
              admitSuspended: (input) => cloud.admitSuspended(input),
              ...(cloud.collectionPaused
                ? { collectionPaused: (input) => cloud.collectionPaused!(input) }
                : {}),
            }
          : {},
      )

const queueClient =
  env.EVENT_STREAM_REDIS_URL === undefined
    ? null
    : createQueueClient({
        mode: 'collector',
        url: env.EVENT_STREAM_REDIS_URL,
        connectionName: `collector-${service.version}`,
        // A queue write that hangs burns the whole invocation and answers
        // nothing. Failing fast is what turns an outage into the 503 the tracker
        // retries (docs snapshot 02 §7.2).
        enableOfflineQueue: false,
        // A socket error is a degradation, never a reason to stop serving. The
        // factory attaches the listener regardless; this decides where it lands.
        onError: (error) => logger.warn('queue_socket_error', { err: error, retryable: true }),
      })

// Loaded eagerly so a configured-but-unreadable database fails startup loudly
// (a deployment mistake), while an unset path is an honest degradation: every
// event simply carries null geo (ADR-0015 addendum).
const geo = env.GEOIP_DB_PATH === undefined ? undefined : createGeoLookupFromFile(env.GEOIP_DB_PATH)
logger.info(geo === undefined ? 'geoip_not_configured' : 'geoip_loaded', {
  configured: geo !== undefined,
})

const ingest: CollectorDeps | undefined =
  db && configStore && queueClient && realtimeCache && env.ANONYMOUS_IDENTITY_SECRET
    ? {
        configStore,
        datacenters: createDatacenterStore({
          metrics,
          load: (previous) => listDatacenterRanges(db, previous),
        }),
        queue: createEventStreamQueue({ client: queueClient, policy: env }),
        identifyInbox: createIdentityEmailInbox({ client: queueClient }),
        realtime: realtimeCache,
        policy: env,
        identityKey: {
          secret: env.ANONYMOUS_IDENTITY_SECRET,
          keyVersion: env.ANONYMOUS_IDENTITY_KEY_VERSION,
        },
        metrics,
        fallbackLimiter: createFallbackLimiter({
          perMinute: env.LIMITER_FALLBACK_IP_PER_MINUTE,
          maxEntries: env.LIMITER_FALLBACK_LRU_ENTRIES,
        }),
        ...(geo === undefined ? {} : { geo }),
        ...(cloud ? { cloud } : {}),
        server: {
          // Its own cache and its own resolver: a tracking key presented to
          // `/v1/server/*` is looked up as a `server_ingest` key and finds
          // nothing, and the reverse.
          keyStore: createServerIngestConfigStore({
            db,
            policy: env,
            ...(cloud ? { decorate: (resolved) => cloud.decorateConfig(resolved) } : {}),
          }),
          crawlerRanges: createCrawlerRangeStore({
            db,
            onError: (error) =>
              logger.warn('crawler_ranges_load_failed', { err: error, retryable: true }),
          }),
        },
      }
    : undefined

if (ingest === undefined) {
  logger.warn('ingest_routes_unmounted', {
    code: 'SERVICE_UNAVAILABLE',
    // Which dependency, never its value.
    database: pool !== null,
    queue: queueClient !== null,
    realtime: realtimeClient !== null,
    identity_key: env.ANONYMOUS_IDENTITY_SECRET !== undefined,
  })
}

// The browser bundle, read once. Where Caddy fronts this service it serves the
// file itself and this is never reached; on a platform install there is no Caddy
// and this is the only thing that answers the URL in every install snippet.
const trackerScript = readTrackerScript()
if (trackerScript === undefined) {
  logger.warn('tracker_script_unmounted', {
    reason: 'no bundle at apps/tracker/bundle/oa.js — run `pnpm run tracker:build`',
  })
} else {
  logger.info('tracker_script_mounted', {
    bytes: trackerScript.body.byteLength,
    gzipped_bytes: trackerScript.gzipped.byteLength,
  })
}

// The api's identify() lookup for visitor search (`identify-lookup.ts`): the
// identity key it already holds, and the public half of the api's signing key.
// A bad key is a configuration error worth refusing loudly at boot, the way
// the gateway refuses one.
let identifyLookup: IdentifyLookupOptions | undefined
if (env.ANONYMOUS_IDENTITY_SECRET && env.QUERY_SIGNING_PUBLIC_KEY) {
  identifyLookup = {
    identityKey: {
      secret: env.ANONYMOUS_IDENTITY_SECRET,
      keyVersion: env.ANONYMOUS_IDENTITY_KEY_VERSION,
    },
    verifyKey: loadVerifyKey(env.QUERY_SIGNING_PUBLIC_KEY),
    audience: env.IDENTIFY_LOOKUP_AUDIENCE ?? `identify-lookup:${env.ENVIRONMENT}`,
    ...(env.QUERY_SIGNING_KEY_ID ? { keyId: env.QUERY_SIGNING_KEY_ID } : {}),
  }
  logger.info('identify_lookup_mounted')
} else {
  logger.info('identify_lookup_unmounted', {
    // Which half is missing, never its value.
    identity_key: env.ANONYMOUS_IDENTITY_SECRET !== undefined,
    verify_key: env.QUERY_SIGNING_PUBLIC_KEY !== undefined,
  })
}

const app = createApp({
  env,
  logger,
  service,
  // The same combined sink the ingest limiter already emits through, so the
  // request path flows into one place (ADR-0016).
  metrics,
  ...(trackerConfigStore === undefined ? {} : { trackerConfigStore }),
  ...(trackerScript === undefined ? {} : { trackerScript }),
  ...(ingest === undefined ? {} : { ingest }),
})

const server = serve({ fetch: app.fetch, port: env.PORT }, (info) => {
  logger.info('service_started', { port: info.port })
})

// The identify() lookup's own listener: a port no blueprint publishes and no
// ingress routes to, so the route is reachable from the api on the internal
// network and from nowhere else. Sharing the public port would put it behind
// every proxy rule that forwards "everything else" to the collector.
if (identifyLookup !== undefined && env.IDENTIFY_LOOKUP_PORT === env.PORT) {
  throw new Error('IDENTIFY_LOOKUP_PORT must differ from PORT: the lookup is never public')
}
const internalServer =
  identifyLookup === undefined
    ? null
    : serve(
        {
          fetch: createIdentifyLookupApp({ service, logger, metrics, lookup: identifyLookup })
            .fetch,
          port: env.IDENTIFY_LOOKUP_PORT,
          ...(env.IDENTIFY_LOOKUP_HOSTNAME ? { hostname: env.IDENTIFY_LOOKUP_HOSTNAME } : {}),
        },
        (info) => {
          logger.info('identify_lookup_listening', { port: info.port })
        },
      )

function shutdown(signal: string): void {
  logger.info('service_stopping', { signal })
  internalServer?.close()
  server.close(() => {
    void Promise.allSettled([
      // First, so the final counters reach the last push before the sockets go.
      serviceMetrics.stop(),
      pool?.end(),
      queueClient?.quit(),
      realtimeClient?.quit(),
    ]).finally(() => process.exit(0))
  })
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
