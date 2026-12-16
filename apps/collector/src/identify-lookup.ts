import type { KeyObject } from 'node:crypto'
import { ApiError, buildErrorEnvelope } from '@openanalytics/contracts'
import {
  SIGNATURE_HEADERS,
  SIGNATURE_LIFETIME_CEILING_MS,
  SIGNATURE_SCHEME,
  canonicalSigningString,
  sha256Hex,
  signedPathOf,
  verifySignature,
} from '@openanalytics/auth/service-signature'
import { externalUserIdHash, type IdentityKey } from '@openanalytics/domain'
import type { Logger, Metrics, ServiceMetadata } from '@openanalytics/observability'
import { createServiceApp, type RequestContextVariables } from '@openanalytics/observability/hono'
import { Hono } from 'hono'

/**
 * The identify() lookup: one derivation, answered for the api only.
 *
 * Visitor search finds a person by the site's own user id — the value the site
 * passed to `identify()`. That value is stored only as
 * `externalUserIdHash(site, id)`, an HMAC under `ANONYMOUS_IDENTITY_SECRET`,
 * and the api must never hold that key: it sees addresses, and a key that can
 * re-derive an anonymous id from an address does not belong anywhere that does
 * (`packages/domain/src/env.ts`, the api's FORBIDDEN list). So the api does not
 * hash; it asks the service that already holds the key and already performs
 * this exact derivation on every identify event.
 *
 * What makes that safe rather than an oracle on the public intake service:
 *
 * - **Only the api can ask.** The request carries the D-208 Ed25519 signature
 *   the api already mints for the query gateway, verified here with the public
 *   half, under an audience of its own (`identify-lookup:<ENVIRONMENT>`) so a
 *   gateway signature never verifies here and this one never verifies there.
 *   It binds the method, path, body hash and a lifetime of at most a minute.
 * - **Only the external-user derivation.** The route computes
 *   `externalUserIdHash` and nothing else; it cannot be asked for an anonymous
 *   id, which is the derivation the key boundary exists to protect.
 * - **Nothing is kept.** The raw id is in this request's memory and nowhere
 *   else: not logged, not echoed in an error, not cached.
 * - **It is not on the public listener.** The collector's public port is what
 *   every ingress routes to — Caddy forwards every unmatched path there, and
 *   Coolify and Dokploy route the whole host — so this route is served by a
 *   second listener of its own (`IDENTIFY_LOOKUP_PORT`), which no blueprint
 *   publishes, and the public app answers `/internal/*` with a 404.
 * - **It reads nothing it was not asked to.** The signature headers are
 *   checked before a byte of body is read; the body is read as a stream and
 *   abandoned at 2 KB or after a deadline, whatever `Content-Length` says;
 *   and only a few requests are served at a time.
 *
 * No nonce store, deliberately. The answer is a pure function of the signed
 * body, so a replay inside the signature's minute returns the same hash to
 * someone who already had to read the request — over TLS — to replay it.
 *
 * Served only when the identity key and the verify key are both configured:
 * absent, the listener is not started and the api reports user-id search as
 * unavailable.
 */

export const IDENTIFY_LOOKUP_PATH = '/internal/identify-hash'

/** Longest body the route reads: a site id and one user id. */
const MAX_BODY_BYTES = 2_048
/** How long the route waits for that body before it gives up on the request. */
const BODY_DEADLINE_MS = 5_000
/** Requests served at once. The api makes one per search, so this is plenty. */
const DEFAULT_MAX_IN_FLIGHT = 8
/** The tracker's own ceiling on an `identify()` id (`EXTERNAL_USER_ID_MAX_LENGTH`). */
const EXTERNAL_USER_ID_MAX_LENGTH = 128

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The two fields, exactly, or null. No message: one could quote the input. */
function parseLookupBody(
  body: string,
): { readonly siteId: string; readonly externalUserId: string } | null {
  let value: unknown
  try {
    value = JSON.parse(body)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (Object.keys(record).some((key) => key !== 'site_id' && key !== 'external_user_id')) {
    return null
  }
  const siteId = record['site_id']
  const externalUserId = record['external_user_id']
  if (typeof siteId !== 'string' || !UUID.test(siteId)) return null
  if (typeof externalUserId !== 'string') return null
  if (externalUserId.length === 0 || externalUserId.length > EXTERNAL_USER_ID_MAX_LENGTH) {
    return null
  }
  return { siteId: siteId.toLowerCase(), externalUserId }
}

export interface IdentifyLookupOptions {
  readonly identityKey: IdentityKey
  readonly verifyKey: KeyObject
  readonly audience: string
  /** When set, only this signing key id is accepted. */
  readonly keyId?: string
  readonly now?: () => Date
  /** Requests served at once; past it, `503`. */
  readonly maxInFlight?: number
}

const RFC3339_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/
const CLOCK_SKEW_MS = 5_000
const MAX_LIFETIME_MS = Math.min(60_000, SIGNATURE_LIFETIME_CEILING_MS)

function unauthenticated(reason: string): ApiError {
  return new ApiError('UNAUTHENTICATED', 'The identify lookup needs a signed request', {
    details: { reason },
  })
}

interface SignedHeaders {
  readonly signature: string
  readonly keyId: string
  readonly audience: string
  readonly issuedAtRaw: string
  readonly expiresAtRaw: string
  readonly nonce: string
  readonly bodySha256: string
}

/**
 * Everything about the signature that the headers alone decide: present,
 * this scheme, this audience, this key, a short unexpired lifetime. Checked
 * before the body is read, so an unsigned or stale request costs no read.
 * Throws, never returns false: every failure is the same 401 with a reason
 * an operator can read.
 */
function checkSignatureHeaders(
  headers: (name: string) => string | undefined,
  options: IdentifyLookupOptions,
): SignedHeaders {
  const get = (name: string): string => {
    const value = headers(name)
    if (value === undefined || value === '') throw unauthenticated('MISSING_SIGNATURE')
    return value
  }
  const signature = get(SIGNATURE_HEADERS.signature)
  if (get(SIGNATURE_HEADERS.scheme) !== SIGNATURE_SCHEME) {
    throw unauthenticated('MALFORMED_SIGNATURE')
  }
  const keyId = get(SIGNATURE_HEADERS.keyId)
  const audience = get(SIGNATURE_HEADERS.audience)
  const issuedAtRaw = get(SIGNATURE_HEADERS.issuedAt)
  const expiresAtRaw = get(SIGNATURE_HEADERS.expiresAt)
  const nonce = get(SIGNATURE_HEADERS.nonce)
  const bodySha256 = get(SIGNATURE_HEADERS.bodySha256)

  if (audience !== options.audience) throw unauthenticated('WRONG_AUDIENCE')
  if (!RFC3339_MS.test(issuedAtRaw) || !RFC3339_MS.test(expiresAtRaw)) {
    throw unauthenticated('MALFORMED_SIGNATURE')
  }
  const issuedAt = Date.parse(issuedAtRaw)
  const expiresAt = Date.parse(expiresAtRaw)
  if (expiresAt <= issuedAt || expiresAt - issuedAt > MAX_LIFETIME_MS) {
    throw unauthenticated('MALFORMED_SIGNATURE')
  }
  const nowMs = (options.now ?? (() => new Date()))().getTime()
  if (nowMs >= expiresAt || issuedAt > nowMs + CLOCK_SKEW_MS) throw unauthenticated('EXPIRED')
  if (!/^[0-9a-f]{64}$/i.test(bodySha256)) throw unauthenticated('MALFORMED_SIGNATURE')
  if (options.keyId !== undefined && keyId !== options.keyId) {
    throw unauthenticated('BAD_SIGNATURE')
  }
  return { signature, keyId, audience, issuedAtRaw, expiresAtRaw, nonce, bodySha256 }
}

/** The body against the headers' hash, then the signature over all of it. */
function verifySignedBody(
  signed: SignedHeaders,
  method: string,
  url: string,
  body: string,
  options: IdentifyLookupOptions,
): void {
  if (signed.bodySha256.toLowerCase() !== sha256Hex(body)) throw unauthenticated('BODY_MISMATCH')
  const canonical = canonicalSigningString({
    keyId: signed.keyId,
    audience: signed.audience,
    method,
    path: signedPathOf(url),
    issuedAt: signed.issuedAtRaw,
    expiresAt: signed.expiresAtRaw,
    nonce: signed.nonce,
    bodySha256: signed.bodySha256,
  })
  if (
    !verifySignature({
      verifyKey: options.verifyKey,
      canonical,
      signatureBase64: signed.signature,
    })
  ) {
    throw unauthenticated('BAD_SIGNATURE')
  }
}

function tooLarge(): ApiError {
  return new ApiError('PAYLOAD_TOO_LARGE', 'The identify lookup body is too large')
}

/**
 * The body, read as a stream and abandoned — the stream cancelled — the moment
 * it passes `MAX_BODY_BYTES` or the deadline passes. A declared length over
 * the ceiling is refused before anything is read; a missing or lying one
 * changes nothing, because the count is of the bytes that arrive.
 */
async function readBoundedBody(request: Request): Promise<string> {
  const declared = request.headers.get('content-length')
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES)) {
    throw tooLarge()
  }
  if (request.body === null) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new ApiError('VALIDATION_FAILED', 'The identify lookup body did not arrive')),
      BODY_DEADLINE_MS,
    )
  })
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), deadline])
      if (done) break
      total += value.byteLength
      if (total > MAX_BODY_BYTES) throw tooLarge()
      chunks.push(value)
    }
  } catch (error) {
    // Stop the sender: nothing more of this body will be read.
    await reader.cancel().catch(() => undefined)
    throw error
  } finally {
    clearTimeout(timer)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new ApiError('VALIDATION_FAILED', 'The identify lookup body is invalid')
  }
}

export function createIdentifyLookupRoutes(
  options: IdentifyLookupOptions,
): Hono<{ Variables: RequestContextVariables }> {
  const app = new Hono<{ Variables: RequestContextVariables }>()
  const maxInFlight = options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT
  let inFlight = 0

  app.post('/', async (c) => {
    // A bound on concurrent work, before any of it: a flood of slow bodies
    // holds at most this many requests open.
    if (inFlight >= maxInFlight) {
      throw new ApiError('SERVICE_UNAVAILABLE', 'The identify lookup is busy; retry shortly', {
        details: { reason: 'identify_lookup_busy' },
      })
    }
    inFlight += 1
    try {
      let body: string
      try {
        const signed = checkSignatureHeaders((name) => c.req.header(name), options)
        body = await readBoundedBody(c.req.raw)
        verifySignedBody(signed, c.req.method, c.req.url, body, options)
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'UNAUTHENTICATED') throw error
        // A refused signature is a caller's configuration, not a fault here:
        // one warning with its reason, as the other signature checks log
        // theirs, and not the generic failure line with the error's stack.
        c.get('logger').warn('identify_lookup_refused', {
          code: error.code,
          reason: error.details['reason'],
          retryable: false,
        })
        return c.json(
          buildErrorEnvelope({
            code: error.code,
            message: error.expose ? error.message : 'Request failed',
            requestId: c.get('requestId'),
            details: error.details,
          }),
          401,
        )
      }

      const parsed = parseLookupBody(body)
      if (parsed === null) {
        throw new ApiError('VALIDATION_FAILED', 'The identify lookup body is invalid')
      }

      const { userId, keyVersion } = externalUserIdHash({
        siteId: parsed.siteId,
        externalUserId: parsed.externalUserId,
        key: options.identityKey,
      })
      c.header('cache-control', 'no-store')
      return c.json({ user_id: userId, key_version: keyVersion })
    } finally {
      inFlight -= 1
    }
  })

  return app
}

/**
 * The internal listener's whole app: the service's request context, error
 * envelope and health route, and this one route — nothing of the public
 * ingest surface. `main.ts` serves it on `IDENTIFY_LOOKUP_PORT`, a port no
 * ingress routes to.
 */
export function createIdentifyLookupApp(deps: {
  readonly service: ServiceMetadata
  readonly logger: Logger
  readonly metrics?: Metrics
  readonly lookup: IdentifyLookupOptions
}) {
  const app = createServiceApp({
    service: deps.service,
    logger: deps.logger,
    ...(deps.metrics ? { metrics: deps.metrics } : {}),
  })
  app.route(IDENTIFY_LOOKUP_PATH, createIdentifyLookupRoutes(deps.lookup))
  return app
}
