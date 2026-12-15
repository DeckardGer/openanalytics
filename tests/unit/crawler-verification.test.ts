import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  CRAWLER_RANGE_FILE_MAX_PREFIXES,
  CRAWLER_RANGE_MAX_AGE_MS,
  classifyCrawler,
  crawlerByKey,
  createCrawlerVerifier,
  createIpRangeMatcher,
  parseCrawlerRangeFile,
  type CrawlerEntry,
  type StoredCrawlerRanges,
} from '@openanalytics/domain'
import { describe, expect, it } from 'vitest'

/**
 * The verifier, against range files recorded from the vendors.
 *
 * `tests/support/fixtures/crawler-ranges/*.json` are the published files as
 * they were on 2026-12-15 (Amazon's trimmed to its first twelve entries; the
 * rest verbatim). Recorded rather than fetched, so the suite pins the *shape*
 * each vendor ships — CIDR, bare addresses, IPv6, extra top-level fields —
 * without making CI depend on eleven public hosts.
 */

const NOW = new Date('2026-12-15T12:00:00.000Z')

function recorded(name: string): unknown {
  const path = fileURLToPath(
    new URL(`../support/fixtures/crawler-ranges/${name}.json`, import.meta.url),
  )
  return JSON.parse(readFileSync(path, 'utf8'))
}

function stored(source: string, fixture: string, fetchedAt: Date = NOW): StoredCrawlerRanges {
  const parsed = parseCrawlerRangeFile(recorded(fixture))
  if (parsed === null) throw new Error(`fixture ${fixture} did not parse`)
  return { source, prefixes: parsed.prefixes, fetchedAt }
}

function entry(key: string): CrawlerEntry {
  const found = crawlerByKey(key)
  if (found === null) throw new Error(`no crawler ${key}`)
  return found
}

describe('parseCrawlerRangeFile', () => {
  it.each([
    ['openai-gptbot', 18],
    ['openai-searchbot', 39],
    ['anthropic', 15],
    ['perplexity-user', 10],
    ['google-agents', 20],
    ['mistral-user', 4],
    ['ccbot', 5],
    ['amazonbot', 12],
    ['applebot', 24],
  ])('reads every prefix of the recorded %s file', (name, count) => {
    const parsed = parseCrawlerRangeFile(recorded(name))
    expect(parsed?.prefixes).toHaveLength(count)
    for (const prefix of parsed?.prefixes ?? []) expect(prefix).toMatch(/\/\d{1,3}$/)
  })

  it('reads Amazon’s bare addresses as single-address ranges', () => {
    expect(parseCrawlerRangeFile(recorded('amazonbot'))?.prefixes).toContain('100.24.149.244/32')
  })

  it('reads IPv6 prefixes in their canonical spelling', () => {
    expect(parseCrawlerRangeFile(recorded('google-agents'))?.prefixes).toContain(
      '2001:4860:c::/124',
    )
  })

  it('carries the file’s own creationTime and ignores fields it does not know', () => {
    // Common Crawl adds `synctoken` and `notes`; neither is an error.
    expect(parseCrawlerRangeFile(recorded('ccbot'))?.creationTime).toBe('2026-08-11T13:40:00Z')
  })

  it.each([
    ['null', null],
    ['an array', []],
    ['a string', 'prefixes'],
    ['no prefixes', { creationTime: 'x' }],
    ['prefixes that is not a list', { prefixes: {} }],
    ['an empty list', { prefixes: [] }],
    ['nothing usable', { prefixes: [{ ipv4Prefix: 'not-an-address' }, { other: 1 }, null, 7] }],
  ])('answers null for %s, so the caller keeps its previous copy', (_label, document) => {
    expect(parseCrawlerRangeFile(document)).toBeNull()
  })

  it('refuses a prefix wide enough to verify the whole internet', () => {
    const parsed = parseCrawlerRangeFile({
      prefixes: [
        { ipv4Prefix: '0.0.0.0/0' },
        { ipv4Prefix: '10.0.0.0/7' },
        { ipv6Prefix: '::/0' },
        { ipv6Prefix: '2000::/3' },
        { ipv4Prefix: '203.0.113.0/24' },
      ],
    })
    expect(parsed?.prefixes).toEqual(['203.0.113.0/24'])
  })

  it('de-duplicates and caps what it keeps', () => {
    const many = Array.from({ length: CRAWLER_RANGE_FILE_MAX_PREFIXES + 50 }, (_, index) => ({
      ipv4Prefix: `11.${Math.floor(index / 65_536) % 256}.${Math.floor(index / 256) % 256}.${index % 256}`,
    }))
    const parsed = parseCrawlerRangeFile({
      prefixes: [{ ipv4Prefix: '203.0.113.5' }, { ipv4Prefix: '203.0.113.5/32' }, ...many],
    })
    expect(parsed?.prefixes).toHaveLength(CRAWLER_RANGE_FILE_MAX_PREFIXES)
    expect(parsed?.prefixes.filter((prefix) => prefix === '203.0.113.5/32')).toHaveLength(1)
  })
})

describe('createCrawlerVerifier', () => {
  const verifier = createCrawlerVerifier(
    [
      stored('openai-gptbot', 'openai-gptbot'),
      stored('openai-searchbot', 'openai-searchbot'),
      stored('anthropic', 'anthropic'),
      stored('perplexity-user', 'perplexity-user'),
      stored('google-user-triggered-agents', 'google-agents'),
      stored('amazonbot', 'amazonbot'),
      stored('ccbot', 'ccbot'),
    ],
    { now: NOW },
  )

  it('verifies an address inside the vendor’s published range', () => {
    expect(verifier.verdictFor(entry('gptbot'), '132.196.86.17')).toBe('verified')
    expect(verifier.verdictFor(entry('claudebot'), '216.73.217.9')).toBe('verified')
    expect(verifier.verdictFor(entry('perplexity-user'), '18.97.43.81')).toBe('verified')
    expect(verifier.verdictFor(entry('amazonbot'), '100.24.149.244')).toBe('verified')
  })

  it('verifies an IPv6 address against an IPv6 prefix', () => {
    expect(verifier.verdictFor(entry('google-agent'), '2001:4860:c::7')).toBe('verified')
    expect(verifier.verdictFor(entry('ccbot'), '2600:1f28:365:8001::1')).toBe('verified')
  })

  it('calls an address outside every published range unverified', () => {
    // A documentation address wearing GPTBot's user agent: the spoofed case.
    expect(verifier.verdictFor(entry('gptbot'), '203.0.113.9')).toBe('unverified')
    expect(verifier.verdictFor(entry('claudebot'), '198.51.100.1')).toBe('unverified')
    expect(verifier.verdictFor(entry('google-agent'), '2001:db8::1')).toBe('unverified')
  })

  it('checks a crawler against its own vendor’s list and no other', () => {
    // A real Anthropic address under OpenAI's user agent is still not OpenAI.
    expect(verifier.verdictFor(entry('gptbot'), '216.73.217.9')).toBe('unverified')
    // And GPTBot's range does not verify OAI-SearchBot, which has its own file.
    expect(verifier.verdictFor(entry('oai-searchbot'), '132.196.86.17')).toBe('unverified')
  })

  it('shares Anthropic’s one list across its three bots', () => {
    for (const key of ['claudebot', 'claude-user', 'claude-searchbot']) {
      expect(verifier.verdictFor(entry(key), '216.73.216.1'), key).toBe('verified')
    }
  })

  it('reads the forms a proxy header carries an address in', () => {
    expect(verifier.verdictFor(entry('gptbot'), '132.196.86.17:44321')).toBe('verified')
    expect(verifier.verdictFor(entry('gptbot'), '::ffff:132.196.86.17')).toBe('verified')
    expect(verifier.verdictFor(entry('google-agent'), '[2001:4860:c::7]:443')).toBe('verified')
  })

  it('answers unknown when the sender forwarded no address', () => {
    expect(verifier.verdictFor(entry('gptbot'), null)).toBe('unknown')
    expect(verifier.verdictFor(entry('gptbot'), '')).toBe('unknown')
    expect(verifier.verdictFor(entry('gptbot'), '   ')).toBe('unknown')
  })

  it('answers unknown, not unverified, for text that is not an address', () => {
    expect(verifier.verdictFor(entry('gptbot'), 'not-an-ip')).toBe('unknown')
    expect(verifier.verdictFor(entry('gptbot'), '999.1.1.1')).toBe('unknown')
  })

  it('answers unknown for a vendor that publishes no ranges', () => {
    for (const key of ['meta-externalagent', 'bytespider', 'mistralai-training']) {
      expect(entry(key).ranges, key).toEqual([])
      expect(verifier.verdictFor(entry(key), '203.0.113.9'), key).toBe('unknown')
    }
  })

  it('answers unknown when the vendor’s list was never fetched', () => {
    // `chatgpt-user` has its own file and this verifier was not given it.
    expect(verifier.loadedSources).not.toContain('openai-chatgpt-user')
    expect(verifier.verdictFor(entry('chatgpt-user'), '203.0.113.9')).toBe('unknown')
  })

  it('still verifies from the lists it has when one of several is missing', () => {
    // Gemini Notebook names two Google files. With one loaded, a hit inside it
    // is verified; a hit outside it cannot be called spoofed, because the
    // address might be in the file nobody has.
    const partial = createCrawlerVerifier(
      [
        {
          source: 'google-user-triggered-fetchers',
          prefixes: ['203.0.113.0/24'],
          fetchedAt: NOW,
        },
      ],
      { now: NOW },
    )
    const notebook = entry('google-gemininotebook')
    expect(notebook.ranges).toHaveLength(2)
    expect(partial.verdictFor(notebook, '203.0.113.9')).toBe('verified')
    expect(partial.verdictFor(notebook, '198.51.100.1')).toBe('unknown')
  })

  it('stops trusting a list that has not been refreshed for a week', () => {
    const justInside = new Date(NOW.getTime() - CRAWLER_RANGE_MAX_AGE_MS)
    const justOutside = new Date(NOW.getTime() - CRAWLER_RANGE_MAX_AGE_MS - 1)

    const fresh = createCrawlerVerifier([stored('openai-gptbot', 'openai-gptbot', justInside)], {
      now: NOW,
    })
    expect(fresh.verdictFor(entry('gptbot'), '203.0.113.9')).toBe('unverified')

    // One millisecond older, and the same address is no longer called spoofed:
    // a stale copy of somebody else's list is not evidence against anyone.
    const stale = createCrawlerVerifier([stored('openai-gptbot', 'openai-gptbot', justOutside)], {
      now: NOW,
    })
    expect(stale.loadedSources).toEqual([])
    expect(stale.verdictFor(entry('gptbot'), '203.0.113.9')).toBe('unknown')
    expect(stale.verdictFor(entry('gptbot'), '132.196.86.17')).toBe('unknown')
  })

  it('ignores a stored row for a source this build does not know', () => {
    const unknownSource = createCrawlerVerifier(
      [{ source: 'somebody-new', prefixes: ['203.0.113.0/24'], fetchedAt: NOW }],
      { now: NOW },
    )
    expect(unknownSource.loadedSources).toEqual([])
  })

  it('judges the whole path from a user agent to a verdict', () => {
    const claimed = classifyCrawler(
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.4; +https://openai.com/gptbot',
    )
    expect(claimed).not.toBeNull()
    expect(verifier.verdictFor(claimed as CrawlerEntry, '132.196.86.200')).toBe('verified')
    expect(verifier.verdictFor(claimed as CrawlerEntry, '8.8.8.8')).toBe('unverified')
  })
})

describe('createIpRangeMatcher', () => {
  it('tells "not in the list" from "not an address"', () => {
    const matcher = createIpRangeMatcher(['203.0.113.0/24', 'nonsense', '2001:db8::/32'])
    expect(matcher.size).toBe(2)
    expect(matcher.matches('203.0.113.7')).toBe(true)
    expect(matcher.matches('203.0.114.7')).toBe(false)
    expect(matcher.matches('2001:db8::1')).toBe(true)
    expect(matcher.matches('hello')).toBeNull()
  })
})
