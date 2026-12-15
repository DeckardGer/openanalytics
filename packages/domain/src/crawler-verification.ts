import {
  CRAWLER_RANGE_SOURCE_KEYS,
  type CrawlerEntry,
  type CrawlerRangeSourceKey,
  type CrawlerVerdict,
} from './crawler-directory.ts'
import { createIpRangeMatcher, normalizeExclusionIpRange } from './ingest-exclusions.ts'

/**
 * Is a hit that *says* it is GPTBot actually from OpenAI?
 *
 * A user agent is a string anybody can send. Several vendors publish the
 * address ranges their crawlers fetch from, and an address is much harder to
 * borrow than a header, so a hit whose source address is inside its vendor's
 * published ranges is `verified` and one outside them is `unverified`.
 *
 * Three rules shape this module:
 *
 * - **Only the verdict leaves.** The address is an argument and nothing
 *   returned from here can hold one. The collector reads it, asks, and drops
 *   it with the request frame — the same treatment the visitor path gives an
 *   address it used for geo.
 * - **`unverified` is a claim, so it needs evidence.** It is answered only
 *   when *every* range file the entry names is loaded and fresh. A file that
 *   was never fetched, or went stale because the refresh has been failing,
 *   makes the answer `unknown` instead: calling a genuine crawler spoofed
 *   because our copy of a list is three weeks old would be this product
 *   inventing an attack.
 * - **Vendors that publish nothing are `unknown`, permanently.** Not
 *   `unverified`: nothing was checked.
 */

/** Largest range file accepted. Google's biggest is ~75 KB; this is headroom. */
export const CRAWLER_RANGE_FILE_MAX_BYTES = 2 * 1024 * 1024
/** Most prefixes kept from one file. Amazon's largest list is ~1,000 entries. */
export const CRAWLER_RANGE_FILE_MAX_PREFIXES = 20_000
/**
 * How old a stored range list may be before it stops backing a verdict. The
 * worker refreshes daily; a week tolerates a long outage of one vendor's file
 * without letting a list that is no longer the vendor's decide who is spoofed.
 */
export const CRAWLER_RANGE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
/** How often the worker refreshes every range file. */
export const CRAWLER_RANGE_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000

export interface ParsedCrawlerRangeFile {
  /** Normalised CIDR ranges (`a.b.c.d/n`, canonical IPv6), de-duplicated. */
  readonly prefixes: readonly string[]
  /** The file's own `creationTime`, verbatim, when it states one. */
  readonly creationTime: string | null
}

/**
 * Reads a vendor range file.
 *
 * One shape covers every vendor in the directory: an object with a `prefixes`
 * array whose items carry `ipv4Prefix` or `ipv6Prefix`. Amazon writes bare
 * addresses where the others write CIDR; both parse. Returns `null` when the
 * document is not that shape or holds no usable prefix — a caller must keep
 * its previous copy rather than replace it with nothing, because an empty list
 * would turn every genuine hit `unverified`.
 */
export function parseCrawlerRangeFile(document: unknown): ParsedCrawlerRangeFile | null {
  if (document === null || typeof document !== 'object' || Array.isArray(document)) return null
  const raw = (document as { prefixes?: unknown }).prefixes
  if (!Array.isArray(raw)) return null

  const prefixes = new Set<string>()
  for (const item of raw) {
    if (prefixes.size >= CRAWLER_RANGE_FILE_MAX_PREFIXES) break
    if (item === null || typeof item !== 'object') continue
    const record = item as { ipv4Prefix?: unknown; ipv6Prefix?: unknown }
    const text = typeof record.ipv4Prefix === 'string' ? record.ipv4Prefix : record.ipv6Prefix
    if (typeof text !== 'string' || text.length > 64) continue
    const normalized = normalizeExclusionIpRange(text)
    // A `/0`-ish prefix in a vendor file would verify the whole internet. No
    // vendor publishes one; refusing it bounds what a tampered file can do.
    if (normalized === null || prefixLengthOf(normalized) < minimumPrefix(normalized)) continue
    prefixes.add(normalized)
  }
  if (prefixes.size === 0) return null

  const creationTime = (document as { creationTime?: unknown }).creationTime
  return {
    prefixes: [...prefixes],
    creationTime:
      typeof creationTime === 'string' && creationTime.length <= 64 ? creationTime : null,
  }
}

function prefixLengthOf(cidr: string): number {
  return Number(cidr.slice(cidr.lastIndexOf('/') + 1))
}

/** Narrowest acceptable network: a /8 for IPv4, a /16 for IPv6. */
function minimumPrefix(cidr: string): number {
  return cidr.includes(':') ? 16 : 8
}

/** One stored range list, as the collector loads it. */
export interface StoredCrawlerRanges {
  readonly source: string
  readonly prefixes: readonly string[]
  /** When the worker last fetched this list successfully. */
  readonly fetchedAt: Date
}

export interface CrawlerVerifier {
  /** Range sources loaded and fresh. For metrics and tests. */
  readonly loadedSources: readonly CrawlerRangeSourceKey[]
  /**
   * The verdict for one hit. `address` is the raw forwarded address or `null`;
   * it is read here and not kept.
   */
  verdictFor(entry: Pick<CrawlerEntry, 'ranges'>, address: string | null): CrawlerVerdict
}

export function createCrawlerVerifier(
  stored: readonly StoredCrawlerRanges[],
  options: { readonly now: Date; readonly maxAgeMs?: number },
): CrawlerVerifier {
  const maxAgeMs = options.maxAgeMs ?? CRAWLER_RANGE_MAX_AGE_MS
  const matchers = new Map<CrawlerRangeSourceKey, ReturnType<typeof createIpRangeMatcher>>()

  for (const list of stored) {
    if (!(CRAWLER_RANGE_SOURCE_KEYS as readonly string[]).includes(list.source)) continue
    if (options.now.getTime() - list.fetchedAt.getTime() > maxAgeMs) continue
    const matcher = createIpRangeMatcher(list.prefixes)
    if (matcher.size === 0) continue
    matchers.set(list.source as CrawlerRangeSourceKey, matcher)
  }

  return {
    loadedSources: [...matchers.keys()],
    verdictFor(entry, address): CrawlerVerdict {
      if (entry.ranges.length === 0) return 'unknown'
      if (address === null || address.trim() === '') return 'unknown'

      let everySourceLoaded = true
      for (const source of entry.ranges) {
        const matcher = matchers.get(source)
        if (matcher === undefined) {
          everySourceLoaded = false
          continue
        }
        const inside = matcher.matches(address)
        // Not an address at all: nothing was checked.
        if (inside === null) return 'unknown'
        if (inside) return 'verified'
      }
      return everySourceLoaded ? 'unverified' : 'unknown'
    },
  }
}
