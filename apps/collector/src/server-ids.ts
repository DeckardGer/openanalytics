import { createHash, randomBytes } from 'node:crypto'
import { isUuidV7 } from '@openanalytics/contracts'

/**
 * The stored id for a server-supplied idempotency id.
 *
 * The pipeline's event id is a UUIDv7 everywhere downstream: the dedup key's
 * charset, the queue's day index, the `UUID` column. A backend's natural key
 * is an order number or a request id, so the server contract accepts any
 * token and this maps it:
 *
 * - a lowercase UUIDv7 is kept as it is, so a caller that already mints them
 *   sees its own ids in an export;
 * - anything else becomes a UUIDv7-*shaped* digest of `(site, id)`. Stable, so
 *   a retry lands on the same dedup record; scoped by site, so two sites using
 *   `order-1001` do not collide; and it is a digest, not a timestamp — the
 *   leading 48 bits of such an id say nothing about when the event happened,
 *   which nothing in the product reads them for.
 *
 * A caller's own UUIDv7 is the one case with no namespace: it is kept verbatim,
 * so the same UUIDv7 sent as an event and as a hit is one id. A UUIDv7 is
 * unique by construction, so that only happens to a caller who reuses one on
 * purpose.
 */
export function storedIdFor(
  siteId: string,
  suppliedId: string,
  /**
   * Which kind of unit the id names. An event and a crawler hit share one
   * dedup space on the queue, and a backend that numbers both from the same
   * counter must not have `42` the event collide with `42` the hit.
   */
  kind: 'event' | 'crawler_hit' = 'event',
): string {
  if (isUuidV7(suppliedId)) return suppliedId
  const digest = createHash('sha256')
    .update(`server_ingest\n${kind}\n${siteId}\n${suppliedId}`)
    .digest()
  return shapeAsUuidV7(digest)
}

/** A fresh id for a unit the sender gave no id for. Not idempotent, by definition. */
export function mintId(now: Date): string {
  const bytes = randomBytes(16)
  // A real UUIDv7: the acceptance time in the first 48 bits.
  bytes.writeUIntBE(now.getTime(), 0, 6)
  return shapeAsUuidV7(bytes)
}

function shapeAsUuidV7(source: Buffer): string {
  const bytes = Buffer.from(source.subarray(0, 16))
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
