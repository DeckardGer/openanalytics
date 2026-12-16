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

/** Longest response the api reads: `{"user_id":"<64 hex>","key_version":N}`. */
const MAX_RESPONSE_BYTES = 1_024

/** Reads at most `MAX_RESPONSE_BYTES`, cancelling the stream past it. */
async function readBoundedText(response: Response): Promise<string | null> {
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Where the lookup goes, decided once at boot from what the operator stated.
 *
 * The request carries a raw user id, so the api never infers the address:
 * `COLLECTOR_INTERNAL_URL` or nothing — never a fallback to the public
 * `COLLECTOR_BASE_URL`, which is an internet ingress (and does not serve the
 * lookup at all since it moved to its own listener). An address that *is*
 * public — the public collector's origin, or anything an operator marked
 * public with `IDENTIFY_LOOKUP_ALLOW_PUBLIC_URL` — is taken only over
 * `https:` and only with that opt-in.
 */
export function resolveIdentifyLookupUrl(env: {
  readonly COLLECTOR_INTERNAL_URL?: string | undefined
  readonly COLLECTOR_BASE_URL?: string | undefined
  readonly IDENTIFY_LOOKUP_ALLOW_PUBLIC_URL: boolean
}):
  | { readonly url: string }
  | {
      readonly url: null
      readonly reason: 'not_configured' | 'public_url_not_allowed' | 'public_url_not_https'
    } {
  const stated = env.COLLECTOR_INTERNAL_URL
  if (stated === undefined || stated === '') return { url: null, reason: 'not_configured' }
  const target = new URL(stated)
  const publicOrigin =
    env.COLLECTOR_BASE_URL === undefined || env.COLLECTOR_BASE_URL === ''
      ? null
      : new URL(env.COLLECTOR_BASE_URL).host
  const isPublic = env.IDENTIFY_LOOKUP_ALLOW_PUBLIC_URL || target.host === publicOrigin
  if (isPublic) {
    if (!env.IDENTIFY_LOOKUP_ALLOW_PUBLIC_URL)
      return { url: null, reason: 'public_url_not_allowed' }
    if (target.protocol !== 'https:') return { url: null, reason: 'public_url_not_https' }
  }
  return { url: stated }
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

    // One deadline for the whole exchange — connect, headers and body — so a
    // collector that answers slowly, or never finishes answering, holds a
    // search for at most this long.
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.#options.timeoutMs ?? 5_000)
    let status: number | undefined
    let text: string | null
    try {
      const response = await this.#fetch(this.#url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body,
        signal: controller.signal,
        // Never followed: a redirect would re-send the body — a raw user id —
        // to wherever it points. A 3xx is an unavailable lookup like any other.
        redirect: 'manual',
      })
      status = response.status
      if (response.type === 'opaqueredirect' || status < 200 || status > 299) {
        await response.body?.cancel().catch(() => undefined)
        throw identifyLookupUnavailable(status === 0 ? undefined : status)
      }
      text = await readBoundedText(response)
    } catch (error) {
      if (error instanceof ApiError) throw error
      // The cause is dropped on purpose: a fetch error can carry the request.
      throw identifyLookupUnavailable(status)
    } finally {
      clearTimeout(timer)
    }

    if (text === null) throw identifyLookupUnavailable(status)
    let payload: unknown
    try {
      payload = JSON.parse(text)
    } catch {
      throw identifyLookupUnavailable(status)
    }
    const userId =
      typeof payload === 'object' && payload !== null
        ? (payload as Record<string, unknown>)['user_id']
        : undefined
    if (typeof userId !== 'string' || !/^[0-9a-f]{64}$/.test(userId)) {
      throw identifyLookupUnavailable(status)
    }
    return userId
  }
}
