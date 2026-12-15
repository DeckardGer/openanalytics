/**
 * UUIDv7 generation.
 *
 * Docs snapshot 02 §7.1: every historical event carries a client-generated
 * UUIDv7 `event_id`, minted **before** the first send attempt. That ordering is
 * the whole point — if the id were created per attempt, a retry after a lost
 * response would look like a new event and be stored twice. v7 also keeps the
 * time prefix, so queue and ClickHouse keys stay roughly ordered.
 *
 * Layout (RFC 9562): 48-bit big-endian milliseconds, 4-bit version, 12 bits of
 * counter, 2-bit variant, 62 bits of randomness.
 */

export function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (n) => n.toString(16).padStart(2, '0')).join('')
}

export interface UuidV7Source {
  /** Wall clock in milliseconds. */
  now(): number
  /** Fills the given array with random bytes. */
  randomBytes(into: Uint8Array): Uint8Array
}

function defaultRandomBytes(into: Uint8Array): Uint8Array {
  const cryptoRef = (globalThis as { crypto?: Crypto }).crypto
  if (cryptoRef && typeof cryptoRef.getRandomValues === 'function') {
    cryptoRef.getRandomValues(into)
    return into
  }
  // Older browsers without WebCrypto still need a well-formed id. Collisions
  // matter less than format here: dedup is `(site_id,event_id)` scoped and the
  // millisecond prefix plus the counter already separates same-tab events.
  for (let index = 0; index < into.length; index += 1) {
    into[index] = Math.floor(Math.random() * 256)
  }
  return into
}

export function createUuidV7(source: Partial<UuidV7Source> = {}): () => string {
  const now = source.now ?? (() => Date.now())
  const randomBytes = source.randomBytes ?? defaultRandomBytes

  let lastMillisecond = -1
  let counter = 0

  return function uuidV7(): string {
    const millisecond = now()

    if (millisecond === lastMillisecond) {
      // Same millisecond: advance the counter so ids stay strictly ordered
      // within a burst instead of relying on random tie-breaks.
      counter = (counter + 1) & 0xfff
    } else {
      lastMillisecond = millisecond
      counter = 0
    }

    const bytes = new Uint8Array(16)
    const time = Math.max(0, Math.floor(millisecond))

    for (let i = 0; i < 6; i++) bytes[5 - i] = Math.floor(time / 256 ** i)
    bytes.set(randomBytes(new Uint8Array(10)), 6)

    // Version 7 in the high nibble of byte 6, counter in the remaining 12 bits.
    bytes[6] = 0x70 | ((counter >> 8) & 0x0f)
    bytes[7] = counter & 0xff
    // RFC 4122 variant bits.
    bytes[8] = 0x80 | ((bytes[8] ?? 0) & 0x3f)

    // 8-4-4-4-12: the last group is whatever follows the fourth hyphen.
    return hex(bytes).replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')
  }
}

/** Process-wide generator used by the tracker runtime. */
export const uuidV7 = createUuidV7()
