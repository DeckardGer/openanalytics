import type { KeyObject } from 'node:crypto'
import { ApiError } from '@openanalytics/contracts'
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
 *
 * No nonce store, deliberately. The answer is a pure function of the signed
 * body, so a replay inside the signature's minute returns the same hash to
 * someone who already had to read the request — over TLS — to replay it.
 *
 * Mounted only when the identity key and the verify key are both configured:
 * absent, the path is a 404 and the api reports user-id search as unavailable.
 */

export const IDENTIFY_LOOKUP_PATH = '/internal/identify-hash'

/** Longest body the route reads: a site id and one user id. */
const MAX_BODY_BYTES = 2_048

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
  if (externalUserId.length === 0 || externalUserId.length > 256) return null
  return { siteId: siteId.toLowerCase(), externalUserId }
}

export interface IdentifyLookupOptions {
  readonly identityKey: IdentityKey
  readonly verifyKey: KeyObject
  readonly audience: string
  /** When set, only this signing key id is accepted. */
  readonly keyId?: string
  readonly now?: () => Date
}

const RFC3339_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/
const CLOCK_SKEW_MS = 5_000
const MAX_LIFETIME_MS = Math.min(60_000, SIGNATURE_LIFETIME_CEILING_MS)

function unauthenticated(reason: string): ApiError {
  return new ApiError('UNAUTHENTICATED', 'The identify lookup needs a signed request', {
    details: { reason },
  })
}

/**
 * Verifies the signature over the request as received. Throws, never returns
 * false: every failure is the same 401 with a reason an operator can read.
 */
function verifySigned(
  headers: (name: string) => string | undefined,
  method: string,
  url: string,
  body: string,
  options: IdentifyLookupOptions,
): void {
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
  if (bodySha256.toLowerCase() !== sha256Hex(body)) throw unauthenticated('BODY_MISMATCH')
  if (options.keyId !== undefined && keyId !== options.keyId) {
    throw unauthenticated('BAD_SIGNATURE')
  }

  const canonical = canonicalSigningString({
    keyId,
    audience,
    method,
    path: signedPathOf(url),
    issuedAt: issuedAtRaw,
    expiresAt: expiresAtRaw,
    nonce,
    bodySha256,
  })
  if (!verifySignature({ verifyKey: options.verifyKey, canonical, signatureBase64: signature })) {
    throw unauthenticated('BAD_SIGNATURE')
  }
}

export function createIdentifyLookupRoutes(options: IdentifyLookupOptions): Hono {
  const app = new Hono()

  app.post('/', async (c) => {
    const body = await c.req.text()
    if (Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) {
      throw new ApiError('PAYLOAD_TOO_LARGE', 'The identify lookup body is too large')
    }
    verifySigned((name) => c.req.header(name), c.req.method, c.req.url, body, options)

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
  })

  return app
}
