import { AI_ASSISTANT_HOSTS, AI_ASSISTANT_TAGS, classifyChannel } from './channel.ts'
import { canonicalReferrerHost } from './referrer.ts'

/**
 * The crawler directory: which automated fetchers the Crawlers report names,
 * who runs each one, and what it fetches a page *for*.
 *
 * Crawlers do not run JavaScript, so the tracker never sees them; a site
 * reports their requests from its own server or edge (`POST
 * /v1/server/crawler-hits`) and the collector classifies each hit against this
 * list. `bot-ruleset.ts` is a different list with a different job: that one
 * decides what is *not a visitor* and is deliberately greedy; this one decides
 * what a request *is*, and names only what a vendor has documented.
 *
 * ## Purpose
 *
 * - `answer` — a live fetch a person triggered: somebody asked an assistant a
 *   question and it opened the page to answer it. The closest thing a crawler
 *   log has to a reader.
 * - `index` — crawling to build a search or retrieval index an AI product
 *   answers from and links out of.
 * - `train` — crawling that may feed model training.
 * - `other` — documented fetchers that are none of the three: classic search
 *   crawlers, link previews, ad validation.
 *
 * ## Every entry is grounded in the vendor's own documentation
 *
 * `docs` is the page the entry was read from, fetched 2026-12-15. Where a
 * vendor's page is unclear, silent or missing, the entry says so in `note`
 * rather than guessing quietly. Three known gaps are stated here because an
 * absent entry cannot carry a note:
 *
 * - **xAI / Grok** publishes no crawler page, token or range file; third-party
 *   lists name `GrokBot`, `xAI-Bot` and others with no first-party source. Not
 *   listed.
 * - **Cohere**'s crawler page (docs.cohere.com/docs/cohere-web-crawler)
 *   answered 404 when this was written. Not listed.
 * - **Microsoft Copilot** has no crawler of its own: it answers from the Bing
 *   index, so its crawling is `bingbot`'s and is listed there.
 *
 * ## Robots-only tokens are not crawlers
 *
 * `Google-Extended` and `Applebot-Extended` appear in every "AI crawlers" list
 * and never appear in a log: each is a robots.txt control token with no HTTP
 * user agent of its own (`CRAWLER_CONTROL_TOKENS`). A hit can never be
 * classified as one, and the dashboard says so instead of showing an eternal
 * zero.
 *
 * ## Changing this file
 *
 * `key` is stored in ClickHouse and is permanent: rename the product, never
 * the key. A purpose change applies to hits accepted after the deploy, because
 * the purpose is stamped at ingest (the rollup groups by it); bump
 * `CRAWLER_DIRECTORY_VERSION` when one changes so a row says which reading it
 * was given.
 */

export const CRAWLER_DIRECTORY_VERSION = 1

export const CRAWLER_PURPOSES = ['answer', 'index', 'train', 'other'] as const
export type CrawlerPurpose = (typeof CRAWLER_PURPOSES)[number]

export function isCrawlerPurpose(value: unknown): value is CrawlerPurpose {
  return typeof value === 'string' && (CRAWLER_PURPOSES as readonly string[]).includes(value)
}

/**
 * Whether a hit's source address was inside the ranges its vendor publishes.
 *
 * - `verified` — the address is in the vendor's published ranges.
 * - `unverified` — the vendor publishes ranges, this install holds a fresh copy
 *   of them, and the address is in none: the user agent was almost certainly
 *   borrowed. The dashboard calls these spoofed and keeps them apart.
 * - `unknown` — no verdict was possible: the vendor publishes no ranges, the
 *   sender forwarded no address, or the ranges have not been fetched yet.
 *
 * Only this word is stored. The address it was computed from is not.
 */
export const CRAWLER_VERDICTS = ['verified', 'unverified', 'unknown'] as const
export type CrawlerVerdict = (typeof CRAWLER_VERDICTS)[number]

export function isCrawlerVerdict(value: unknown): value is CrawlerVerdict {
  return typeof value === 'string' && (CRAWLER_VERDICTS as readonly string[]).includes(value)
}

/** The response's status class. `0` is "the sender did not say". */
export const CRAWLER_STATUS_CLASSES = [0, 2, 3, 4, 5] as const
export type CrawlerStatusClass = (typeof CRAWLER_STATUS_CLASSES)[number]

/** 200 → 2, 404 → 4, anything outside 200–599 (or absent) → 0. */
export function crawlerStatusClass(status: number | null | undefined): CrawlerStatusClass {
  if (status === null || status === undefined || !Number.isInteger(status)) return 0
  if (status < 200 || status > 599) return 0
  return Math.floor(status / 100) as CrawlerStatusClass
}

// ---------------------------------------------------------------------------
// Companies
// ---------------------------------------------------------------------------

export interface CrawlerCompany {
  readonly name: string
  /** The domain the dashboard fetches a favicon for. */
  readonly domain: string
  /**
   * The assistant hosts of this company in `AI_ASSISTANT_HOSTS`: the referrers
   * its products send people from. What joins "crawled by" to "sent visitors
   * from" on the dashboard. Empty when the company has no assistant the
   * AI-referral classification knows.
   */
  readonly referralHosts: readonly string[]
  /** Likewise for `AI_ASSISTANT_TAGS` (the utm values an assistant writes). */
  readonly referralTags: readonly string[]
}

export const CRAWLER_COMPANIES = {
  openai: {
    name: 'OpenAI',
    domain: 'chatgpt.com',
    referralHosts: ['chatgpt.com', 'chat.openai.com'],
    referralTags: ['chatgpt', 'openai'],
  },
  anthropic: {
    name: 'Anthropic',
    domain: 'claude.ai',
    referralHosts: ['claude.ai'],
    referralTags: ['claude', 'claudeai', 'anthropic'],
  },
  perplexity: {
    name: 'Perplexity',
    domain: 'perplexity.ai',
    referralHosts: ['perplexity.ai'],
    referralTags: ['perplexity', 'perplexityai'],
  },
  google: {
    name: 'Google',
    domain: 'gemini.google.com',
    referralHosts: ['gemini.google.com', 'notebooklm.google.com'],
    referralTags: ['gemini', 'googlegemini'],
  },
  microsoft: {
    name: 'Microsoft',
    domain: 'copilot.microsoft.com',
    referralHosts: ['copilot.microsoft.com'],
    referralTags: ['copilot', 'microsoftcopilot'],
  },
  meta: {
    name: 'Meta',
    domain: 'meta.ai',
    referralHosts: ['meta.ai'],
    referralTags: ['metaai'],
  },
  mistral: {
    name: 'Mistral',
    domain: 'mistral.ai',
    referralHosts: ['chat.mistral.ai'],
    referralTags: ['mistral', 'lechat'],
  },
  duckduckgo: {
    name: 'DuckDuckGo',
    domain: 'duck.ai',
    referralHosts: ['duck.ai'],
    referralTags: [],
  },
  amazon: { name: 'Amazon', domain: 'amazon.com', referralHosts: [], referralTags: [] },
  apple: { name: 'Apple', domain: 'apple.com', referralHosts: [], referralTags: [] },
  bytedance: { name: 'ByteDance', domain: 'bytedance.com', referralHosts: [], referralTags: [] },
  commoncrawl: {
    name: 'Common Crawl',
    domain: 'commoncrawl.org',
    referralHosts: [],
    referralTags: [],
  },
} as const satisfies Record<string, CrawlerCompany>

export type CrawlerCompanyKey = keyof typeof CRAWLER_COMPANIES

export function isCrawlerCompanyKey(value: unknown): value is CrawlerCompanyKey {
  return typeof value === 'string' && Object.hasOwn(CRAWLER_COMPANIES, value)
}

/**
 * Assistants the AI-referral classification knows whose company runs no
 * documented crawler. Listed so the test that walks `AI_ASSISTANT_HOSTS` can
 * tell "deliberately unmapped" from "somebody added an assistant and forgot
 * this file".
 */
export const AI_REFERRAL_HOSTS_WITHOUT_CRAWLER: readonly string[] = Object.freeze([
  'grok.com',
  'chat.deepseek.com',
  'chat.qwen.ai',
  'you.com',
  'poe.com',
  'phind.com',
  'kimi.com',
])

export const AI_REFERRAL_TAGS_WITHOUT_CRAWLER: readonly string[] = Object.freeze([
  'grok',
  'deepseek',
])

// ---------------------------------------------------------------------------
// Published IP ranges
// ---------------------------------------------------------------------------

export interface CrawlerRangeSource {
  /** The file the worker fetches. Always https, always the vendor's own host. */
  readonly url: string
  /** Where the vendor says this file is the list. */
  readonly docs: string
}

/**
 * Every range file the worker refreshes. All of them share one shape —
 * `{ "prefixes": [{ "ipv4Prefix": "…" } | { "ipv6Prefix": "…" }] }`, the form
 * Google introduced and the rest copied — which `parseCrawlerRangeFile` reads.
 *
 * The key is the storage key (`crawler_ip_ranges.source`) and is permanent.
 */
export const CRAWLER_RANGE_SOURCES = {
  'openai-gptbot': {
    url: 'https://openai.com/gptbot.json',
    docs: 'https://developers.openai.com/api/docs/bots',
  },
  'openai-searchbot': {
    url: 'https://openai.com/searchbot.json',
    docs: 'https://developers.openai.com/api/docs/bots',
  },
  'openai-chatgpt-user': {
    url: 'https://openai.com/chatgpt-user.json',
    docs: 'https://developers.openai.com/api/docs/bots',
  },
  'openai-adsbot': {
    url: 'https://openai.com/adsbot.json',
    docs: 'https://developers.openai.com/api/docs/bots',
  },
  // One list for all three Anthropic bots: an address on it says "Anthropic",
  // not which of the three.
  anthropic: {
    url: 'https://claude.com/crawling/bots.json',
    docs: 'https://support.claude.com/en/articles/8896518-does-anthropic-crawl-data-from-the-web-and-how-can-site-owners-block-the-crawler',
  },
  perplexitybot: {
    url: 'https://www.perplexity.ai/perplexitybot.json',
    docs: 'https://docs.perplexity.ai/guides/bots',
  },
  'perplexity-user': {
    url: 'https://www.perplexity.ai/perplexity-user.json',
    docs: 'https://docs.perplexity.ai/guides/bots',
  },
  'google-common-crawlers': {
    url: 'https://developers.google.com/static/crawling/ipranges/common-crawlers.json',
    docs: 'https://developers.google.com/search/docs/crawling-indexing/google-common-crawlers',
  },
  'google-user-triggered-fetchers': {
    url: 'https://developers.google.com/static/crawling/ipranges/user-triggered-fetchers.json',
    docs: 'https://developers.google.com/search/docs/crawling-indexing/google-user-triggered-fetchers',
  },
  'google-user-triggered-fetchers-google': {
    url: 'https://developers.google.com/static/crawling/ipranges/user-triggered-fetchers-google.json',
    docs: 'https://developers.google.com/search/docs/crawling-indexing/google-user-triggered-fetchers',
  },
  'google-user-triggered-agents': {
    url: 'https://developers.google.com/static/crawling/ipranges/user-triggered-agents.json',
    docs: 'https://developers.google.com/search/docs/crawling-indexing/google-user-triggered-fetchers',
  },
  bingbot: {
    url: 'https://www.bing.com/toolbox/bingbot.json',
    docs: 'https://www.bing.com/webmasters/help/verify-bingbot-2195837f',
  },
  applebot: {
    url: 'https://search.developer.apple.com/applebot.json',
    docs: 'https://support.apple.com/en-us/119829',
  },
  amazonbot: {
    url: 'https://amzndevresources.com/amazonbot/amazonbot-ip-addresses.json',
    docs: 'https://developer.amazon.com/amazonbot',
  },
  'amzn-searchbot': {
    url: 'https://amzndevresources.com/amazonbot/searchbot-ip-addresses.json',
    docs: 'https://developer.amazon.com/amazonbot',
  },
  'amzn-user': {
    url: 'https://amzndevresources.com/amazonbot/amznuser-ip-addresses.json',
    docs: 'https://developer.amazon.com/amazonbot',
  },
  'mistralai-user': {
    url: 'https://mistral.ai/mistralai-user-ips.json',
    docs: 'https://docs.mistral.ai/robots/',
  },
  'mistralai-index': {
    url: 'https://mistral.ai/mistralai-index-ips.json',
    docs: 'https://docs.mistral.ai/robots/',
  },
  duckassistbot: {
    url: 'https://duckduckgo.com/duckassistbot.json',
    docs: 'https://duckduckgo.com/duckduckgo-help-pages/results/duckassistbot',
  },
  ccbot: {
    url: 'https://index.commoncrawl.org/ccbot.json',
    docs: 'https://commoncrawl.org/faq',
  },
} as const satisfies Record<string, CrawlerRangeSource>

export type CrawlerRangeSourceKey = keyof typeof CRAWLER_RANGE_SOURCES

export const CRAWLER_RANGE_SOURCE_KEYS = Object.keys(
  CRAWLER_RANGE_SOURCES,
) as readonly CrawlerRangeSourceKey[]

export function isCrawlerRangeSourceKey(value: unknown): value is CrawlerRangeSourceKey {
  return typeof value === 'string' && Object.hasOwn(CRAWLER_RANGE_SOURCES, value)
}

// ---------------------------------------------------------------------------
// The directory
// ---------------------------------------------------------------------------

export interface CrawlerEntry {
  /** Stored in ClickHouse. Permanent. */
  readonly key: string
  /** The token as the vendor spells it; what the dashboard shows. */
  readonly token: string
  /** Matched against the request's user agent, case-insensitively. */
  readonly pattern: RegExp
  readonly company: CrawlerCompanyKey
  /** The product the fetch serves, in the vendor's words where it has any. */
  readonly product: string
  readonly purpose: CrawlerPurpose
  /** The vendor page this entry was read from. */
  readonly docs: string
  /**
   * The range files a genuine hit's address is in one of. Empty when the
   * vendor publishes none, and every such hit is `unknown`.
   */
  readonly ranges: readonly CrawlerRangeSourceKey[]
  /** What the vendor's documentation leaves unclear, when something is. */
  readonly note?: string
}

const OPENAI_DOCS = 'https://developers.openai.com/api/docs/bots'
const ANTHROPIC_DOCS =
  'https://support.claude.com/en/articles/8896518-does-anthropic-crawl-data-from-the-web-and-how-can-site-owners-block-the-crawler'
const PERPLEXITY_DOCS = 'https://docs.perplexity.ai/guides/bots'
const GOOGLE_COMMON_DOCS =
  'https://developers.google.com/search/docs/crawling-indexing/google-common-crawlers'
const GOOGLE_FETCHERS_DOCS =
  'https://developers.google.com/search/docs/crawling-indexing/google-user-triggered-fetchers'
const META_DOCS = 'https://developers.facebook.com/docs/sharing/webmasters/web-crawlers'
const AMAZON_DOCS = 'https://developer.amazon.com/amazonbot'
const MISTRAL_DOCS = 'https://docs.mistral.ai/robots/'
const APPLE_DOCS = 'https://support.apple.com/en-us/119829'

/**
 * In match order. Every pattern here names a distinct token, so the order only
 * decides ties between a token and a longer one that contains it; those pairs
 * are written longest first and `tests/unit/crawler-directory.test.ts` pins
 * each documented user-agent string to its entry.
 */
export const CRAWLER_DIRECTORY: readonly CrawlerEntry[] = Object.freeze([
  // --- OpenAI ---------------------------------------------------------------
  {
    key: 'chatgpt-user',
    token: 'ChatGPT-User',
    pattern: /chatgpt-user/i,
    company: 'openai',
    product: 'ChatGPT',
    purpose: 'answer',
    docs: OPENAI_DOCS,
    ranges: ['openai-chatgpt-user'],
  },
  {
    key: 'oai-searchbot',
    token: 'OAI-SearchBot',
    pattern: /oai-searchbot/i,
    company: 'openai',
    product: 'ChatGPT search',
    purpose: 'index',
    docs: OPENAI_DOCS,
    ranges: ['openai-searchbot'],
  },
  {
    key: 'oai-adsbot',
    token: 'OAI-AdsBot',
    pattern: /oai-adsbot/i,
    company: 'openai',
    product: 'ChatGPT ads validation',
    purpose: 'other',
    docs: OPENAI_DOCS,
    ranges: ['openai-adsbot'],
    note: 'Visits only pages submitted as ads; OpenAI says the data is not used for training.',
  },
  {
    key: 'gptbot',
    token: 'GPTBot',
    pattern: /gptbot/i,
    company: 'openai',
    product: 'OpenAI model training',
    purpose: 'train',
    docs: OPENAI_DOCS,
    ranges: ['openai-gptbot'],
  },

  // --- Anthropic ------------------------------------------------------------
  {
    key: 'claude-user',
    token: 'Claude-User',
    pattern: /claude-user/i,
    company: 'anthropic',
    product: 'Claude',
    purpose: 'answer',
    docs: ANTHROPIC_DOCS,
    ranges: ['anthropic'],
  },
  {
    key: 'claude-searchbot',
    token: 'Claude-SearchBot',
    pattern: /claude-searchbot/i,
    company: 'anthropic',
    product: 'Claude search',
    purpose: 'index',
    docs: ANTHROPIC_DOCS,
    ranges: ['anthropic'],
  },
  {
    key: 'claudebot',
    token: 'ClaudeBot',
    pattern: /claudebot/i,
    company: 'anthropic',
    product: 'Anthropic model training',
    purpose: 'train',
    docs: ANTHROPIC_DOCS,
    ranges: ['anthropic'],
  },
  {
    key: 'anthropic-legacy',
    token: 'anthropic-ai / Claude-Web',
    pattern: /anthropic-ai|claude-web/i,
    company: 'anthropic',
    product: 'Anthropic (retired tokens)',
    purpose: 'train',
    docs: ANTHROPIC_DOCS,
    ranges: [],
    note: 'Not on Anthropic’s current page, which names three robots. Still seen in logs and in old robots.txt files; the purpose is the one the tokens were blocked for, and no verdict is given because the page does not say the range list covers them.',
  },

  // --- Perplexity -----------------------------------------------------------
  {
    key: 'perplexity-user',
    token: 'Perplexity-User',
    pattern: /perplexity-user/i,
    company: 'perplexity',
    product: 'Perplexity',
    purpose: 'answer',
    docs: PERPLEXITY_DOCS,
    ranges: ['perplexity-user'],
  },
  {
    key: 'perplexitybot',
    token: 'PerplexityBot',
    pattern: /perplexitybot/i,
    company: 'perplexity',
    product: 'Perplexity search',
    purpose: 'index',
    docs: PERPLEXITY_DOCS,
    ranges: ['perplexitybot'],
  },

  // --- Google ---------------------------------------------------------------
  {
    key: 'google-gemininotebook',
    token: 'Google-GeminiNotebook',
    // `Google-NotebookLM` is the same fetcher's former name, which Google's
    // page lists as supported until August 2026.
    pattern: /google-gemininotebook|google-notebooklm/i,
    company: 'google',
    product: 'Gemini Notebook',
    purpose: 'answer',
    docs: GOOGLE_FETCHERS_DOCS,
    ranges: ['google-user-triggered-fetchers', 'google-user-triggered-fetchers-google'],
    note: 'Google publishes two fetcher range files and does not say which a given fetcher uses; a hit in either is verified.',
  },
  {
    key: 'google-agent',
    token: 'Google-Agent',
    pattern: /google-agent/i,
    company: 'google',
    product: 'Google agents (Gemini)',
    purpose: 'answer',
    docs: GOOGLE_FETCHERS_DOCS,
    ranges: ['google-user-triggered-agents'],
  },
  {
    key: 'google-cloudvertexbot',
    token: 'Google-CloudVertexBot',
    pattern: /google-cloudvertexbot/i,
    company: 'google',
    product: 'Vertex AI Agents',
    purpose: 'index',
    docs: GOOGLE_COMMON_DOCS,
    ranges: ['google-common-crawlers'],
    note: 'Crawls a site at its owner’s request to build a Vertex AI agent; Google says it has no effect on Search.',
  },
  {
    key: 'googleother',
    token: 'GoogleOther',
    pattern: /googleother/i,
    company: 'google',
    product: 'Google research and development',
    purpose: 'other',
    docs: GOOGLE_COMMON_DOCS,
    ranges: ['google-common-crawlers'],
    note: 'Google describes it as a generic crawler for product teams, "for example one-off crawls for internal research and development", and names no product.',
  },
  {
    key: 'googlebot',
    token: 'Googlebot',
    pattern: /googlebot|google-inspectiontool|storebot-google/i,
    company: 'google',
    product: 'Google Search',
    purpose: 'other',
    docs: GOOGLE_COMMON_DOCS,
    ranges: ['google-common-crawlers'],
    note: 'The classic search crawler. What Googlebot fetches also feeds AI Overviews and, unless robots.txt disallows the Google-Extended token, Gemini training; no request says which, so it is not counted under any AI purpose.',
  },

  // --- Microsoft ------------------------------------------------------------
  {
    key: 'bingbot',
    token: 'bingbot',
    pattern: /bingbot/i,
    company: 'microsoft',
    product: 'Bing (and Copilot answers)',
    purpose: 'other',
    docs: 'https://www.bing.com/webmasters/help/which-crawlers-does-bing-use-8c184ec0',
    ranges: ['bingbot'],
    note: 'Copilot has no crawler of its own and answers from the Bing index. Microsoft’s crawler page needs JavaScript and could not be read when this was written; the token and the range file are the long-published ones.',
  },

  // --- Meta -----------------------------------------------------------------
  {
    key: 'meta-externalfetcher',
    token: 'meta-externalfetcher',
    pattern: /meta-externalfetcher/i,
    company: 'meta',
    product: 'Meta AI',
    purpose: 'answer',
    docs: META_DOCS,
    ranges: [],
    note: 'Meta recommends allow-listing its addresses and publishes no range file on this page.',
  },
  {
    key: 'meta-webindexer',
    token: 'meta-webindexer',
    pattern: /meta-webindexer/i,
    company: 'meta',
    product: 'Meta AI search',
    purpose: 'index',
    docs: META_DOCS,
    ranges: [],
  },
  {
    key: 'meta-externalagent',
    token: 'meta-externalagent',
    pattern: /meta-externalagent/i,
    company: 'meta',
    product: 'Meta model training',
    purpose: 'train',
    docs: META_DOCS,
    ranges: [],
    note: 'Meta’s wording is "training foundation AI models or improving products by indexing content directly": training and indexing under one token. Counted as training, the use a site owner is more likely to want to know about.',
  },
  {
    key: 'meta-externalads',
    token: 'meta-externalads',
    pattern: /meta-externalads/i,
    company: 'meta',
    product: 'Meta advertising',
    purpose: 'other',
    docs: META_DOCS,
    ranges: [],
  },
  {
    key: 'facebookexternalhit',
    token: 'facebookexternalhit',
    pattern: /facebookexternalhit/i,
    company: 'meta',
    product: 'Link previews',
    purpose: 'other',
    docs: META_DOCS,
    ranges: [],
  },

  // --- Amazon ---------------------------------------------------------------
  {
    key: 'amzn-user',
    token: 'Amzn-User',
    pattern: /amzn-user/i,
    company: 'amazon',
    product: 'Alexa',
    purpose: 'answer',
    docs: AMAZON_DOCS,
    ranges: ['amzn-user'],
  },
  {
    key: 'amzn-searchbot',
    token: 'Amzn-SearchBot',
    pattern: /amzn-searchbot/i,
    company: 'amazon',
    product: 'Amazon search experiences',
    purpose: 'index',
    docs: AMAZON_DOCS,
    ranges: ['amzn-searchbot'],
  },
  {
    key: 'amazonbot',
    token: 'Amazonbot',
    pattern: /amazonbot/i,
    company: 'amazon',
    product: 'Amazon model training',
    purpose: 'train',
    docs: AMAZON_DOCS,
    ranges: ['amazonbot'],
    note: 'Amazon says it "may be used to train Amazon AI models" as well as to improve products generally.',
  },

  // --- Mistral --------------------------------------------------------------
  {
    key: 'mistralai-user',
    token: 'MistralAI-User',
    pattern: /mistralai-user/i,
    company: 'mistral',
    product: 'Le Chat',
    purpose: 'answer',
    docs: MISTRAL_DOCS,
    ranges: ['mistralai-user'],
  },
  {
    key: 'mistralai-index',
    token: 'MistralAI-Index',
    pattern: /mistralai-index/i,
    company: 'mistral',
    product: 'Mistral search',
    purpose: 'index',
    docs: MISTRAL_DOCS,
    ranges: ['mistralai-index'],
  },
  {
    key: 'mistralai-training',
    token: 'MistralAI-Training',
    pattern: /mistralai-training/i,
    company: 'mistral',
    product: 'Mistral model training',
    purpose: 'train',
    docs: MISTRAL_DOCS,
    ranges: [],
    note: 'Mistral publishes range files for its other two robots and none for this one.',
  },

  // --- DuckDuckGo -----------------------------------------------------------
  {
    key: 'duckassistbot',
    token: 'DuckAssistBot',
    pattern: /duckassistbot/i,
    company: 'duckduckgo',
    product: 'DuckDuckGo AI-assisted answers',
    purpose: 'answer',
    docs: 'https://duckduckgo.com/duckduckgo-help-pages/results/duckassistbot',
    ranges: ['duckassistbot'],
    note: 'DuckDuckGo says it "crawls pages in real-time for our AI-assisted answers" and does not say outright that each fetch follows one query.',
  },

  // --- Apple ----------------------------------------------------------------
  {
    key: 'applebot',
    token: 'Applebot',
    // Not `Applebot-Extended`: Apple says that token "does not crawl
    // webpages", so a request wearing it is not Applebot, whatever it is.
    pattern: /applebot(?!-extended)/i,
    company: 'apple',
    product: 'Siri, Spotlight and Safari search',
    purpose: 'index',
    docs: APPLE_DOCS,
    ranges: ['applebot'],
    note: 'One crawler for search and for training: Apple may train its foundation models on what Applebot fetched unless robots.txt disallows the Applebot-Extended token, and no request says which use it is for.',
  },

  // --- Common Crawl ---------------------------------------------------------
  {
    key: 'ccbot',
    token: 'CCBot',
    pattern: /\bccbot\b/i,
    company: 'commoncrawl',
    product: 'Common Crawl corpus',
    purpose: 'train',
    docs: 'https://commoncrawl.org/faq',
    ranges: ['ccbot'],
    note: 'Common Crawl is a public web archive, not a model vendor; it is counted as training because its corpus is a standard training source. Common Crawl also recommends forward-confirmed reverse DNS, which this product does not perform.',
  },

  // --- ByteDance ------------------------------------------------------------
  {
    key: 'bytespider',
    token: 'Bytespider',
    pattern: /bytespider/i,
    company: 'bytedance',
    product: 'ByteDance (Doubao, TikTok search)',
    purpose: 'train',
    // No first-party page could be found; this is where the search stopped.
    docs: 'https://zhanzhang.toutiao.com/',
    ranges: [],
    note: 'ByteDance publishes no English documentation, purpose statement or range file. The token is the one sites block by convention and the purpose is the commonly reported one, not a vendor statement.',
  },
])

const BY_KEY: ReadonlyMap<string, CrawlerEntry> = new Map(
  CRAWLER_DIRECTORY.map((entry) => [entry.key, entry]),
)

export function crawlerByKey(key: string): CrawlerEntry | null {
  return BY_KEY.get(key) ?? null
}

/** User agents are capped before matching, like every other header we read. */
const MAX_USER_AGENT_LENGTH = 512

/**
 * The directory entry a user agent names, or `null`.
 *
 * `null` is the common answer and not a failure: a sender forwards whatever
 * looked automated, and most of it is nobody this list knows.
 */
export function classifyCrawler(userAgent: string | null | undefined): CrawlerEntry | null {
  if (userAgent === null || userAgent === undefined) return null
  const value = userAgent.slice(0, MAX_USER_AGENT_LENGTH)
  if (value.trim() === '') return null
  for (const entry of CRAWLER_DIRECTORY) {
    if (entry.pattern.test(value)) return entry
  }
  return null
}

/**
 * Robots.txt tokens that control how crawled content is used and have no HTTP
 * user agent. They can be allowed or disallowed; they cannot visit.
 */
export const CRAWLER_CONTROL_TOKENS: readonly {
  readonly token: string
  readonly company: CrawlerCompanyKey
  readonly governs: string
  readonly crawledBy: string
  readonly docs: string
}[] = Object.freeze([
  {
    token: 'Google-Extended',
    company: 'google',
    governs: 'Whether content Google crawled may train Gemini models and ground their answers.',
    crawledBy: 'googlebot',
    docs: GOOGLE_COMMON_DOCS,
  },
  {
    token: 'Applebot-Extended',
    company: 'apple',
    governs: 'Whether content Applebot crawled may train Apple’s foundation models.',
    crawledBy: 'applebot',
    docs: APPLE_DOCS,
  },
])

// ---------------------------------------------------------------------------
// Crawled by ↔ sent visitors from
// ---------------------------------------------------------------------------

function tagKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function hostIn(host: string, list: readonly string[]): boolean {
  if (host === '') return false
  return list.some((entry) => host === entry || host.endsWith(`.${entry}`))
}

function hostOfTag(value: string): string {
  const trimmed = value.trim().toLowerCase()
  if (!trimmed.includes('.')) return ''
  return canonicalReferrerHost(trimmed.replace(/^[a-z+]+:\/\//, '').replace(/[/?#].*$/, ''))
}

function companyOfHost(host: string): CrawlerCompanyKey | null {
  for (const [key, company] of Object.entries(CRAWLER_COMPANIES)) {
    if (hostIn(host, company.referralHosts)) return key as CrawlerCompanyKey
  }
  return null
}

function companyOfTag(value: string): CrawlerCompanyKey | null {
  if (value.trim() === '') return null
  const host = hostOfTag(value)
  if (host !== '') return companyOfHost(host)
  const key = tagKey(value)
  for (const [company, entry] of Object.entries(CRAWLER_COMPANIES)) {
    if ((entry.referralTags as readonly string[]).includes(key)) {
      return company as CrawlerCompanyKey
    }
  }
  return null
}

/**
 * The crawler company whose assistant sent this visit, or `null`.
 *
 * Membership is `classifyChannel`'s and only its: a tuple is an AI referral
 * exactly when the channel classifier says `ai`, so the "sent visitors" figure
 * beside a crawler can never count a visit the AI referrals card does not.
 * This function only answers *whose* assistant, and answers `null` for an
 * assistant whose company runs no crawler this directory lists.
 */
export function aiReferralCompanyOf(input: {
  readonly referrerDomain: string
  readonly utmSource: string
  readonly utmMedium: string
}): CrawlerCompanyKey | null {
  if (classifyChannel(input) !== 'ai') return null
  const host = canonicalReferrerHost(input.referrerDomain)
  if (host !== '') return companyOfHost(host)
  return companyOfTag(input.utmSource) ?? companyOfTag(input.utmMedium)
}

/**
 * Every referrer host an AI referral can carry, for the read that pre-filters
 * landings before `aiReferralCompanyOf` judges them. The classifier's own
 * list, re-exported under the name the caller is looking for.
 */
export const AI_REFERRAL_HOSTS: readonly string[] = AI_ASSISTANT_HOSTS
export const AI_REFERRAL_TAGS: readonly string[] = AI_ASSISTANT_TAGS
