import { randomUUID } from 'node:crypto'
import { signRequest } from '@openanalytics/auth'
import { ApiError } from '@openanalytics/contracts'

/**
 * The api's side of the identify() lookup (`apps/collector/src/identify-lookup.ts`).
 *
 * Visitor search takes the site's own user id and needs the hash the collector
 * stored it under. The api may not hold the key that derives it, so it asks the
 * collector, with the same Ed25519 signature it mints for the query gateway and
 * an audience of the lookup's own.
 *
 * The raw user id is in the request body and in this function's memory, and
 * nowhere else: never a URL, a log line, an error message or an error's details.
 * A failure is reported as "the lookup is unavailable", with the collector's
 * status — never with what was being looked up.
 */
export interface IdentifyHasher {
  /** The `events_raw.user_id` an `identify(externalUserId)` on this site stored. */
  hash(siteId: string, externalUserId: string): Promise<string>
}

export interface HttpIdentifyHasherOptions {
  /** The collector's base URL; the lookup path is appended. */
  readonly collectorUrl: string
  readonly privateKeyPem: string
  readonly keyId: string
  readonly audience: string
  readonly timeoutMs?: number
  readonly fetch?: typeof globalThis.fetch
  readonly now?: () => Date
}

const LOOKUP_PATH = '/internal/identify-hash'
const SIGNATURE_LIFETIME_MS = 30_000

export function identifyLookupUnavailable(status?: number): ApiError {
  return new ApiError(
    'SERVICE_UNAVAILABLE',
    'Searching by your own user id is unavailable: the collector’s identify lookup is not reachable or not configured',
    {
      details: {
        reason: 'identify_lookup_unavailable',
        ...(status === undefined ? {} : { collector_status: status }),
      },
      expose: true,
    },
  )
}

export class HttpIdentifyHasher implements IdentifyHasher {
  readonly #url: string
  readonly #options: HttpIdentifyHasherOptions
  readonly #fetch: typeof globalThis.fetch

  constructor(options: HttpIdentifyHasherOptions) {
    this.#url = `${options.collectorUrl.replace(/\/+$/, '')}${LOOKUP_PATH}`
    this.#options = options
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis)
  }

  async hash(siteId: string, externalUserId: string): Promise<string> {
    // Trimmed exactly as the collector trims before hashing, so the request
    // body and the stored derivation agree on what was asked.
    const body = JSON.stringify({ site_id: siteId, external_user_id: externalUserId.trim() })
    const headers = signRequest({
      privateKeyPem: this.#options.privateKeyPem,
      keyId: this.#options.keyId,
      audience: this.#options.audience,
      method: 'POST',
      url: this.#url,
      body,
      nonce: randomUUID(),
      issuedAt: (this.#options.now ?? (() => new Date()))(),
      lifetimeMs: SIGNATURE_LIFETIME_MS,
    })

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.#options.timeoutMs ?? 5_000)
    let response: Response
    try {
      response = await this.#fetch(this.#url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body,
        signal: controller.signal,
      })
    } catch {
      // The cause is dropped on purpose: a fetch error can carry the request.
      throw identifyLookupUnavailable()
    } finally {
      clearTimeout(timer)
    }

    if (!response.ok) throw identifyLookupUnavailable(response.status)
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      throw identifyLookupUnavailable(response.status)
    }
    const userId =
      typeof payload === 'object' && payload !== null
        ? (payload as Record<string, unknown>)['user_id']
        : undefined
    if (typeof userId !== 'string' || !/^[0-9a-f]{64}$/.test(userId)) {
      throw identifyLookupUnavailable(response.status)
    }
    return userId
  }
}
