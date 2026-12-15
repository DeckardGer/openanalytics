import { CONFIG_CACHE_TTL_MS, SITE_GONE_TTL_MS } from './constants.ts'
import type { TrackerConfigPatch, TrackerRuntimeConfig } from './core.ts'
import type { SafeStorage } from './storage.ts'
import { endpoint } from './transport.ts'

export { CONFIG_CACHE_TTL_MS, SITE_GONE_TTL_MS }

/**
 * Tracker configuration fetch (docs snapshot 02 §11).
 *
 * The response is public, cacheable and version-stamped. Two caches sit in front
 * of it: the CDN's, keyed by `ETag`, and this one in `localStorage`. Inside the
 * soft TTL the tracker makes no request at all; after it, the request is a
 * conditional `If-None-Match`, so the common answer is a 304 with no body.
 *
 * The tracking key is a query parameter here because a `<script>`-driven GET has
 * nowhere else to put it. It stays write-only: this endpoint returns
 * configuration, never data, and the response carries no credential of any kind.
 *
 * A failed or malformed config is never fatal — the tracker keeps its defaults.
 */

const CONFIG_KEY = 'oa.config'

/** The whole configuration a gone site needs: send nothing. */
const DISABLED_PATCH: TrackerConfigPatch = { disabled: true }

interface TrackerConfigResponse {
  visitor_identity?: string
  config_version?: number
  collection_paused?: boolean
  /**
   * The site's origin allowlist, as the collector holds it (ADR-0081, D1).
   *
   * It has always been on the wire (`toTrackerConfig` in
   * `ingest-config-store.ts`) and was parsed by nobody. The tracker reads it to
   * tell the developer, once, that this host is not one the server counts.
   */
  allowed_domains?: string[]
  redact_query_keys?: string[]
  interaction_sampling?: number
  heartbeat_interval_seconds?: number
  features?: Partial<TrackerRuntimeConfig['features']>
  attributed_revenue?: boolean
  no_code_rules?: TrackerRuntimeConfig['noCodeRules']
}

interface CachedConfig {
  key?: string
  etag: string | null
  at: number
  body: TrackerConfigResponse
  /** Set when the last answer was a 404: no live site matches the key. */
  gone?: true
}

export function toRuntimeConfig(response: TrackerConfigResponse): TrackerConfigPatch {
  const runtime: {
    cookie: boolean
    disabled: boolean
    allowedDomains?: readonly string[]
    redactQueryKeys?: readonly string[]
    interactionSampling?: number
    heartbeatIntervalSeconds?: number
    features?: TrackerRuntimeConfig['features']
    attributedRevenue?: boolean
    noCodeRules?: TrackerRuntimeConfig['noCodeRules']
  } = {
    cookie: response.visitor_identity === 'cookie',
    // Set on every response, in both directions (ADR-0074, amendment 2): the
    // paused light must clear the moment a configuration without it arrives,
    // and "absent means leave it alone" — the rule for every other field —
    // would leave a tracker paused after the window reopened. The server only
    // emits `true`; absence IS the resume signal.
    disabled: response.collection_paused === true,
  }
  if (Array.isArray(response.allowed_domains)) {
    runtime.allowedDomains = response.allowed_domains.filter(
      (domain): domain is string => typeof domain === 'string',
    )
  }
  if (Array.isArray(response.redact_query_keys)) {
    runtime.redactQueryKeys = response.redact_query_keys
      .filter((key): key is string => typeof key === 'string')
      .map((key) => key.toLowerCase())
  }
  if (typeof response.interaction_sampling === 'number') {
    runtime.interactionSampling = Math.min(1, Math.max(0, response.interaction_sampling))
  }
  if (typeof response.heartbeat_interval_seconds === 'number') {
    runtime.heartbeatIntervalSeconds = Math.min(
      300,
      Math.max(5, Math.round(response.heartbeat_interval_seconds)),
    )
  }
  if (Array.isArray(response.no_code_rules)) {
    runtime.noCodeRules = response.no_code_rules
  }
  if (typeof response.attributed_revenue === 'boolean') {
    runtime.attributedRevenue = response.attributed_revenue
  }
  if (response.features) {
    runtime.features = {
      web_vitals: response.features.web_vitals !== false,
      engagement: response.features.engagement !== false,
      interactions: response.features.interactions !== false,
      heartbeat: response.features.heartbeat !== false,
    }
  }

  return runtime
}

export interface ConfigLoaderDeps {
  readonly collectorUrl: string
  readonly trackingKey: string
  readonly storage: SafeStorage
  readonly now: () => number
  readonly fetchImpl?: ((url: string, init: RequestInit) => Promise<Response>) | undefined
}

function readCache(storage: SafeStorage, trackingKey?: string): CachedConfig | null {
  const raw = storage.get(CONFIG_KEY)
  if (!raw) return null
  try {
    const entry = JSON.parse(raw) as CachedConfig | null
    if (typeof entry?.at === 'number') {
      return trackingKey && entry.key && entry.key !== trackingKey ? null : entry
    }
  } catch {
    /* corrupt entry; treated as absent */
  }
  return null
}

/**
 * Whether a fresh gone-marker says this site has no live key (ADR-0074).
 *
 * Synchronous on purpose: the boot path asks before installing anything, so a
 * page on a blocked site arms no listeners, starts no timers and opens no
 * connection. Past the TTL the answer flips back to `false` and the ordinary
 * boot re-probes.
 */
export function isSiteGone(storage: SafeStorage, nowMs: number, trackingKey?: string): boolean {
  const cached = readCache(storage, trackingKey)
  return cached?.gone === true && nowMs - cached.at < SITE_GONE_TTL_MS
}

export async function loadTrackerConfig(
  deps: ConfigLoaderDeps,
): Promise<TrackerConfigPatch | null> {
  const cached = readCache(deps.storage, deps.trackingKey)
  // Retain the old measurement settings offline, never stale permission.
  const offline = () => (cached ? { ...toRuntimeConfig(cached.body), cookie: null } : null)

  if (cached?.gone === true) {
    // Its own, longer TTL: a gone site's browsers should probe hourly, not
    // every five minutes. A stale marker falls through to the fetch below.
    if (deps.now() - cached.at < SITE_GONE_TTL_MS) return DISABLED_PATCH
  } else if (cached && deps.now() - cached.at < CONFIG_CACHE_TTL_MS) {
    return toRuntimeConfig(cached.body)
  }

  const fetchImpl = deps.fetchImpl
  if (!fetchImpl) return offline()

  const url = endpoint(
    deps.collectorUrl,
    `/v1/tracker/config?key=${encodeURIComponent(deps.trackingKey)}`,
  )

  const save = (entry: CachedConfig): void => deps.storage.set(CONFIG_KEY, JSON.stringify(entry))

  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      credentials: 'omit',
      mode: 'cors',
      ...(cached?.etag ? { headers: { 'If-None-Match': cached.etag } } : {}),
    })

    if (response.status === 304 && cached) {
      save({ ...cached, at: deps.now() })
      return toRuntimeConfig(cached.body)
    }

    if (response.status === 404) {
      save({ key: deps.trackingKey, etag: null, at: deps.now(), body: {}, gone: true })
      return DISABLED_PATCH
    }

    if (!response.ok) return offline()

    const body = (await response.json()) as TrackerConfigResponse
    save({
      key: deps.trackingKey,
      etag: response.headers.get('etag'),
      at: deps.now(),
      body,
    })
    return toRuntimeConfig(body)
  } catch {
    // Offline, blocked or malformed: the tracker keeps working on defaults or
    // the last known good configuration.
    return offline()
  }
}
