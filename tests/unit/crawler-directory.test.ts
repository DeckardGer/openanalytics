import {
  AI_ASSISTANT_HOSTS,
  AI_ASSISTANT_TAGS,
  AI_REFERRAL_HOSTS_WITHOUT_CRAWLER,
  AI_REFERRAL_TAGS_WITHOUT_CRAWLER,
  CRAWLER_COMPANIES,
  CRAWLER_CONTROL_TOKENS,
  CRAWLER_DIRECTORY,
  CRAWLER_PURPOSES,
  CRAWLER_RANGE_SOURCES,
  aiReferralCompanyOf,
  classifyChannel,
  classifyCrawler,
  classifyUserAgent,
  crawlerByKey,
  crawlerStatusClass,
} from '@openanalytics/domain'
import { describe, expect, it } from 'vitest'

/**
 * The crawler directory, pinned to the user-agent strings each vendor
 * documents.
 *
 * Every fixture below is the string on the vendor's own page (the `docs` URL
 * of its entry), fetched 2026-12-15. A vendor that changes a token breaks the
 * fixture that names it, which is the point: the entry and its citation get
 * re-read together rather than drifting apart.
 */

interface Fixture {
  readonly userAgent: string
  readonly key: string
  readonly purpose: (typeof CRAWLER_PURPOSES)[number]
  readonly company: string
}

const DOCUMENTED: readonly Fixture[] = [
  // OpenAI — https://developers.openai.com/api/docs/bots
  {
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.4; +https://openai.com/gptbot',
    key: 'gptbot',
    purpose: 'train',
    company: 'openai',
  },
  {
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36; compatible; OAI-SearchBot/1.4; +https://openai.com/searchbot',
    key: 'oai-searchbot',
    purpose: 'index',
    company: 'openai',
  },
  {
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot',
    key: 'chatgpt-user',
    purpose: 'answer',
    company: 'openai',
  },
  {
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-AdsBot/1.0; +https://openai.com/adsbot',
    key: 'oai-adsbot',
    purpose: 'other',
    company: 'openai',
  },
  // Anthropic — support.claude.com article 8896518 names the three tokens.
  {
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)',
    key: 'claudebot',
    purpose: 'train',
    company: 'anthropic',
  },
  {
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)',
    key: 'claude-user',
    purpose: 'answer',
    company: 'anthropic',
  },
  {
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-SearchBot/1.0; +Claude-SearchBot@anthropic.com)',
    key: 'claude-searchbot',
    purpose: 'index',
    company: 'anthropic',
  },
  { userAgent: 'anthropic-ai', key: 'anthropic-legacy', purpose: 'train', company: 'anthropic' },
  // Perplexity — https://docs.perplexity.ai/guides/bots
  {
    userAgent: 'Mozilla/5.0 (compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)',
    key: 'perplexitybot',
    purpose: 'index',
    company: 'perplexity',
  },
  {
    userAgent:
      'Mozilla/5.0 (compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)',
    key: 'perplexity-user',
    purpose: 'answer',
    company: 'perplexity',
  },
  // Google — the user-triggered fetchers and common crawlers pages.
  {
    userAgent:
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36 (compatible; Google-GeminiNotebook; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-gemininotebook)',
    key: 'google-gemininotebook',
    purpose: 'answer',
    company: 'google',
  },
  {
    userAgent: 'Mozilla/5.0 (compatible; Google-NotebookLM)',
    key: 'google-gemininotebook',
    purpose: 'answer',
    company: 'google',
  },
  {
    userAgent:
      'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Mobile Safari/537.36 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)',
    key: 'google-agent',
    purpose: 'answer',
    company: 'google',
  },
  {
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GoogleOther) Chrome/138.0.0.0 Safari/537.36',
    key: 'googleother',
    purpose: 'other',
    company: 'google',
  },
  {
    userAgent: 'Mozilla/5.0 (compatible; Google-CloudVertexBot)',
    key: 'google-cloudvertexbot',
    purpose: 'index',
    company: 'google',
  },
  {
    userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    key: 'googlebot',
    purpose: 'other',
    company: 'google',
  },
  // Microsoft
  {
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/116.0.1938.76 Safari/537.36',
    key: 'bingbot',
    purpose: 'other',
    company: 'microsoft',
  },
  // Meta — https://developers.facebook.com/docs/sharing/webmasters/web-crawlers
  {
    userAgent:
      'meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)',
    key: 'meta-externalagent',
    purpose: 'train',
    company: 'meta',
  },
  {
    userAgent: 'meta-externalfetcher/1.1',
    key: 'meta-externalfetcher',
    purpose: 'answer',
    company: 'meta',
  },
  { userAgent: 'meta-webindexer/1.1', key: 'meta-webindexer', purpose: 'index', company: 'meta' },
  { userAgent: 'meta-externalads/1.1', key: 'meta-externalads', purpose: 'other', company: 'meta' },
  {
    userAgent: 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
    key: 'facebookexternalhit',
    purpose: 'other',
    company: 'meta',
  },
  // Amazon — https://developer.amazon.com/amazonbot
  {
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Amazonbot/0.1) Chrome/119.0.6045.214 Safari/537.36',
    key: 'amazonbot',
    purpose: 'train',
    company: 'amazon',
  },
  {
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Amzn-SearchBot/0.1) Chrome/119.0.6045.214 Safari/537.36',
    key: 'amzn-searchbot',
    purpose: 'index',
    company: 'amazon',
  },
  {
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Amzn-User/0.1) Chrome/119.0.6045.214 Safari/537.36',
    key: 'amzn-user',
    purpose: 'answer',
    company: 'amazon',
  },
  // Mistral — https://docs.mistral.ai/robots/
  {
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; MistralAI-User/1.0; +https://docs.mistral.ai/robots)',
    key: 'mistralai-user',
    purpose: 'answer',
    company: 'mistral',
  },
  {
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; MistralAI-Index/1.0; +https://docs.mistral.ai/robots)',
    key: 'mistralai-index',
    purpose: 'index',
    company: 'mistral',
  },
  {
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; MistralAI-Training/1.0; +https://docs.mistral.ai/robots)',
    key: 'mistralai-training',
    purpose: 'train',
    company: 'mistral',
  },
  // DuckDuckGo
  {
    userAgent: 'DuckAssistBot/1.2; (+http://duckduckgo.com/duckassistbot.html)',
    key: 'duckassistbot',
    purpose: 'answer',
    company: 'duckduckgo',
  },
  // Apple — https://support.apple.com/en-us/119829
  {
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)',
    key: 'applebot',
    purpose: 'index',
    company: 'apple',
  },
  // Common Crawl — https://commoncrawl.org/faq
  {
    userAgent: 'CCBot/2.0 (https://commoncrawl.org/faq/)',
    key: 'ccbot',
    purpose: 'train',
    company: 'commoncrawl',
  },
  // ByteDance — no first-party page; the widely reported string.
  {
    userAgent: 'Mozilla/5.0 (compatible; Bytespider; spider-feedback@bytedance.com)',
    key: 'bytespider',
    purpose: 'train',
    company: 'bytedance',
  },
]

const NOT_CRAWLERS: readonly string[] = [
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4.1 Mobile/15E148 Safari/604.1',
  'curl/8.6.0',
  'python-requests/2.32.0',
  // Automated, and deliberately nobody this list names.
  'Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)',
  'Mozilla/5.0 (compatible; SemrushBot/7~bl; +http://www.semrush.com/bot.html)',
  // xAI and Cohere are documented gaps, not entries.
  'Mozilla/5.0 (compatible; GrokBot/1.0; +https://x.ai)',
  'cohere-ai',
  '',
  '   ',
]

describe('classifyCrawler', () => {
  it.each(DOCUMENTED)('reads $key from its documented user agent', (fixture) => {
    const entry = classifyCrawler(fixture.userAgent)
    expect(entry?.key).toBe(fixture.key)
    expect(entry?.purpose).toBe(fixture.purpose)
    expect(entry?.company).toBe(fixture.company)
  })

  it('has a fixture for every entry, so none is reachable only in theory', () => {
    const covered = new Set(DOCUMENTED.map((fixture) => fixture.key))
    expect(CRAWLER_DIRECTORY.map((entry) => entry.key).filter((key) => !covered.has(key))).toEqual(
      [],
    )
  })

  it.each(NOT_CRAWLERS)('names nobody for %j', (userAgent) => {
    expect(classifyCrawler(userAgent)).toBeNull()
  })

  it('answers null for an absent user agent', () => {
    expect(classifyCrawler(null)).toBeNull()
    expect(classifyCrawler(undefined)).toBeNull()
  })

  it('is case-insensitive, like the tokens in real logs', () => {
    expect(classifyCrawler('gptbot/1.0')?.key).toBe('gptbot')
    expect(classifyCrawler('CLAUDEBOT')?.key).toBe('claudebot')
  })

  it('keeps a token and the longer token that contains it apart', () => {
    // Each pair shares a prefix; a greedy pattern on the short one would
    // swallow the long one and move an answer fetch under training.
    expect(classifyCrawler('Claude-SearchBot/1.0')?.key).toBe('claude-searchbot')
    expect(classifyCrawler('Claude-User/1.0')?.key).toBe('claude-user')
    expect(classifyCrawler('Perplexity-User/1.0')?.key).toBe('perplexity-user')
    expect(classifyCrawler('OAI-SearchBot/1.4')?.key).toBe('oai-searchbot')
    expect(classifyCrawler('Amzn-SearchBot/0.1')?.key).toBe('amzn-searchbot')
    expect(classifyCrawler('meta-externalfetcher/1.1')?.key).toBe('meta-externalfetcher')
  })

  it('never classifies a robots-only control token as a crawler', () => {
    // Neither has an HTTP user agent. Apple: "Applebot-Extended does not crawl
    // webpages"; Google: Google-Extended "doesn't have a separate HTTP request
    // user agent string". A request wearing one is not that vendor's crawler.
    for (const token of CRAWLER_CONTROL_TOKENS) {
      expect(classifyCrawler(token.token), token.token).toBeNull()
      expect(
        classifyCrawler(`Mozilla/5.0 (compatible; ${token.token}/1.0)`),
        token.token,
      ).toBeNull()
      expect(crawlerByKey(token.crawledBy), token.token).not.toBeNull()
    }
  })

  it('only reads the first 512 characters, like every other header', () => {
    expect(classifyCrawler(`${'x'.repeat(600)} GPTBot/1.4`)).toBeNull()
  })
})

describe('the directory is well-formed', () => {
  it('gives every crawler a unique, storable key', () => {
    const keys = CRAWLER_DIRECTORY.map((entry) => entry.key)
    expect(new Set(keys).size).toBe(keys.length)
    for (const key of keys) expect(key).toMatch(/^[a-z0-9-]{1,64}$/)
  })

  it('cites an https vendor page for every entry', () => {
    for (const entry of CRAWLER_DIRECTORY) {
      expect(entry.docs, entry.key).toMatch(/^https:\/\//)
      expect(CRAWLER_PURPOSES, entry.key).toContain(entry.purpose)
      expect(Object.keys(CRAWLER_COMPANIES), entry.key).toContain(entry.company)
    }
  })

  it('names only range sources that exist, each on https', () => {
    for (const entry of CRAWLER_DIRECTORY) {
      for (const source of entry.ranges) {
        expect(Object.keys(CRAWLER_RANGE_SOURCES), entry.key).toContain(source)
      }
    }
    for (const [key, source] of Object.entries(CRAWLER_RANGE_SOURCES)) {
      expect(key).toMatch(/^[a-z0-9-]{1,64}$/)
      expect(source.url, key).toMatch(/^https:\/\//)
      expect(source.docs, key).toMatch(/^https:\/\//)
    }
  })

  it('fetches no range file no crawler is verified against', () => {
    const used = new Set(CRAWLER_DIRECTORY.flatMap((entry) => entry.ranges))
    expect(Object.keys(CRAWLER_RANGE_SOURCES).filter((key) => !used.has(key as never))).toEqual([])
  })

  it('says so where a vendor publishes no ranges for an AI crawler', () => {
    // An entry with no ranges can only ever be `unknown`. For the three AI
    // purposes that is a fact a reader should be told, not left to infer.
    for (const entry of CRAWLER_DIRECTORY) {
      if (entry.ranges.length > 0 || entry.purpose === 'other') continue
      const companyNotes = CRAWLER_DIRECTORY.filter(
        (other) => other.company === entry.company && other.note !== undefined,
      )
      expect(companyNotes.length, `${entry.key} has no ranges and no note`).toBeGreaterThan(0)
    }
  })

  it('agrees with the bot ruleset that every one of these is not a visitor', () => {
    // The two lists have different jobs, and one direction between them is an
    // invariant: anything the directory names must also be filtered out of
    // visitor analytics, or a crawler could be both a hit and a pageview.
    for (const fixture of DOCUMENTED) {
      expect(classifyUserAgent(fixture.userAgent).bot, fixture.key).toBe(true)
    }
  })
})

describe('crawlerStatusClass', () => {
  it('keeps the class and drops the code', () => {
    expect(crawlerStatusClass(200)).toBe(2)
    expect(crawlerStatusClass(304)).toBe(3)
    expect(crawlerStatusClass(404)).toBe(4)
    expect(crawlerStatusClass(503)).toBe(5)
  })

  it('reads anything that is not a response status as "not reported"', () => {
    for (const value of [undefined, null, 0, 99, 600, 200.5, Number.NaN]) {
      expect(crawlerStatusClass(value)).toBe(0)
    }
  })
})

describe('crawled by ↔ sent visitors from', () => {
  it('maps every assistant host to a crawler company or says it has none', () => {
    // The guard against the two lists drifting: an assistant added to the
    // channel classifier must be given a company here, or be listed as having
    // no crawler, before this passes.
    const mapped: string[] = Object.values(CRAWLER_COMPANIES).flatMap((company) => [
      ...company.referralHosts,
    ])
    for (const host of AI_ASSISTANT_HOSTS) {
      const known = mapped.includes(host) || AI_REFERRAL_HOSTS_WITHOUT_CRAWLER.includes(host)
      expect(known, `${host} is in AI_ASSISTANT_HOSTS and in neither list`).toBe(true)
    }
    for (const host of [...mapped, ...AI_REFERRAL_HOSTS_WITHOUT_CRAWLER]) {
      expect(AI_ASSISTANT_HOSTS, host).toContain(host)
    }
  })

  it('maps every assistant tag likewise', () => {
    const mapped: string[] = Object.values(CRAWLER_COMPANIES).flatMap((company) => [
      ...company.referralTags,
    ])
    for (const tag of AI_ASSISTANT_TAGS) {
      const known = mapped.includes(tag) || AI_REFERRAL_TAGS_WITHOUT_CRAWLER.includes(tag)
      expect(known, `${tag} is in AI_ASSISTANT_TAGS and in neither list`).toBe(true)
    }
  })

  it('names the company whose assistant sent the visit', () => {
    const of = (referrerDomain: string, utmSource = '', utmMedium = '') =>
      aiReferralCompanyOf({ referrerDomain, utmSource, utmMedium })
    expect(of('chatgpt.com')).toBe('openai')
    expect(of('chat.openai.com')).toBe('openai')
    expect(of('claude.ai')).toBe('anthropic')
    expect(of('www.perplexity.ai')).toBe('perplexity')
    expect(of('gemini.google.com')).toBe('google')
    expect(of('copilot.microsoft.com')).toBe('microsoft')
    // No referrer, the assistant's own tag: ChatGPT's and Claude's apps.
    expect(of('', 'chatgpt.com')).toBe('openai')
    expect(of('', 'Claude AI', 'claude.ai')).toBe('anthropic')
  })

  it('answers null for anything the channel classifier does not call ai', () => {
    const tuples = [
      { referrerDomain: 'google.com', utmSource: '', utmMedium: '' },
      { referrerDomain: '', utmSource: '', utmMedium: '' },
      // A paid tag outranks an assistant's, as it does on the Sources card.
      { referrerDomain: 'chatgpt.com', utmSource: 'chatgpt', utmMedium: 'cpc' },
      // Another site's referrer keeps the click, even with an assistant's tag.
      { referrerDomain: 'news.ycombinator.com', utmSource: 'chatgpt.com', utmMedium: '' },
    ]
    for (const tuple of tuples) {
      expect(classifyChannel(tuple)).not.toBe('ai')
      expect(aiReferralCompanyOf(tuple)).toBeNull()
    }
  })

  it('answers null for an assistant whose company runs no listed crawler', () => {
    const tuple = { referrerDomain: 'grok.com', utmSource: '', utmMedium: '' }
    expect(classifyChannel(tuple)).toBe('ai')
    expect(aiReferralCompanyOf(tuple)).toBeNull()
  })
})
