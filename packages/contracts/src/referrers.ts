/**
 * Which referrer hosts are one source.
 *
 * Facebook sends visitors from `facebook.com` and through `l.facebook.com`,
 * Reddit from `reddit.com` and `old.reddit.com`, X from `x.com` and `t.co`.
 * The dashboard names each of those families once, and a read that groups by
 * the raw host has to fold them the same way or it prints "Facebook" twice,
 * each with part of the money. This is that one list, in the contract package
 * because it is the one package the web and the api may both import: the
 * Sources card folds by it (`apps/web/lib/referrers.ts`, which carries the
 * same tables and is pinned to these by `tests/unit/referrer-sources.test.ts`)
 * and the api folds its revenue breakdowns by it.
 *
 * Unknown hosts pass through as themselves, less a leading `www.`, so nothing
 * here hides a source; it only merges the hosts of one.
 */

export interface ReferrerSource {
  /** Display name — "Google", or the bare host when unrecognised. */
  readonly name: string
  /** Canonical domain, for a favicon. */
  readonly domain: string
}

type ReferrerInfo = ReferrerSource

/** Full-host matches, after `www.` stripping — checked before suffixes so
 *  `mail.google.com` can be Gmail while `google.com` stays Google. */
const EXACT: Record<string, ReferrerInfo> = {
  't.co': { name: 'X', domain: 'x.com' },
  'x.com': { name: 'X', domain: 'x.com' },
  'twitter.com': { name: 'X', domain: 'x.com' },
  'youtu.be': { name: 'YouTube', domain: 'youtube.com' },
  'news.ycombinator.com': {
    name: 'Hacker News',
    domain: 'news.ycombinator.com',
  },
  'hn.algolia.com': { name: 'Hacker News', domain: 'news.ycombinator.com' },
  'mail.google.com': { name: 'Gmail', domain: 'mail.google.com' },
  'news.google.com': { name: 'Google News', domain: 'news.google.com' },
  'gemini.google.com': { name: 'Gemini', domain: 'gemini.google.com' },
  'notebooklm.google.com': {
    name: 'NotebookLM',
    domain: 'notebooklm.google.com',
  },
  'copilot.microsoft.com': {
    name: 'Copilot',
    domain: 'copilot.microsoft.com',
  },
  't.me': { name: 'Telegram', domain: 'telegram.org' },
  'telegram.me': { name: 'Telegram', domain: 'telegram.org' },
  'lnkd.in': { name: 'LinkedIn', domain: 'linkedin.com' },
  'fb.com': { name: 'Facebook', domain: 'facebook.com' },
  'bsky.app': { name: 'Bluesky', domain: 'bsky.app' },
  'dev.to': { name: 'DEV', domain: 'dev.to' },
  'search.brave.com': { name: 'Brave Search', domain: 'search.brave.com' },
  'chat.openai.com': { name: 'ChatGPT', domain: 'chatgpt.com' },
  'chatgpt.com': { name: 'ChatGPT', domain: 'chatgpt.com' },
  'claude.ai': { name: 'Claude', domain: 'claude.ai' },
  'perplexity.ai': { name: 'Perplexity', domain: 'perplexity.ai' },
  'grok.com': { name: 'Grok', domain: 'grok.com' },
  'chat.deepseek.com': { name: 'DeepSeek', domain: 'deepseek.com' },
  'chat.mistral.ai': { name: 'Le Chat', domain: 'mistral.ai' },
  'chat.qwen.ai': { name: 'Qwen', domain: 'qwen.ai' },
  'meta.ai': { name: 'Meta AI', domain: 'meta.ai' },
  'you.com': { name: 'You.com', domain: 'you.com' },
  'poe.com': { name: 'Poe', domain: 'poe.com' },
  'phind.com': { name: 'Phind', domain: 'phind.com' },
  'kimi.com': { name: 'Kimi', domain: 'kimi.com' },
  'duck.ai': { name: 'Duck.ai', domain: 'duck.ai' },
  'discord.gg': { name: 'Discord', domain: 'discord.com' },
}

/** Registrable-domain matches: the host itself or any subdomain of it
 *  (`l.facebook.com`, `old.reddit.com`). */
const SUFFIX: Array<[string, ReferrerInfo]> = [
  ['google.com', { name: 'Google', domain: 'google.com' }],
  ['bing.com', { name: 'Bing', domain: 'bing.com' }],
  ['duckduckgo.com', { name: 'DuckDuckGo', domain: 'duckduckgo.com' }],
  ['yahoo.com', { name: 'Yahoo', domain: 'yahoo.com' }],
  ['yandex.ru', { name: 'Yandex', domain: 'yandex.com' }],
  ['yandex.com', { name: 'Yandex', domain: 'yandex.com' }],
  ['baidu.com', { name: 'Baidu', domain: 'baidu.com' }],
  ['ecosia.org', { name: 'Ecosia', domain: 'ecosia.org' }],
  ['facebook.com', { name: 'Facebook', domain: 'facebook.com' }],
  ['instagram.com', { name: 'Instagram', domain: 'instagram.com' }],
  ['linkedin.com', { name: 'LinkedIn', domain: 'linkedin.com' }],
  ['reddit.com', { name: 'Reddit', domain: 'reddit.com' }],
  ['youtube.com', { name: 'YouTube', domain: 'youtube.com' }],
  ['tiktok.com', { name: 'TikTok', domain: 'tiktok.com' }],
  ['pinterest.com', { name: 'Pinterest', domain: 'pinterest.com' }],
  ['whatsapp.com', { name: 'WhatsApp', domain: 'whatsapp.com' }],
  ['threads.net', { name: 'Threads', domain: 'threads.net' }],
  ['twitch.tv', { name: 'Twitch', domain: 'twitch.tv' }],
  ['github.com', { name: 'GitHub', domain: 'github.com' }],
  ['gitlab.com', { name: 'GitLab', domain: 'gitlab.com' }],
  ['stackoverflow.com', { name: 'Stack Overflow', domain: 'stackoverflow.com' }],
  ['producthunt.com', { name: 'Product Hunt', domain: 'producthunt.com' }],
  ['medium.com', { name: 'Medium', domain: 'medium.com' }],
  ['substack.com', { name: 'Substack', domain: 'substack.com' }],
  ['discord.com', { name: 'Discord', domain: 'discord.com' }],
  ['slack.com', { name: 'Slack', domain: 'slack.com' }],
  ['notion.so', { name: 'Notion', domain: 'notion.so' }],
  ['figma.com', { name: 'Figma', domain: 'figma.com' }],
  ['dribbble.com', { name: 'Dribbble', domain: 'dribbble.com' }],
  ['behance.net', { name: 'Behance', domain: 'behance.net' }],
  ['wikipedia.org', { name: 'Wikipedia', domain: 'wikipedia.org' }],
  ['npmjs.com', { name: 'npm', domain: 'npmjs.com' }],
]

/** All Google country properties (`google.de`, `google.com.tr`, …). */
const GOOGLE_TLD = /(^|\.)google\.[a-z]{2,3}(\.[a-z]{2})?$/

/** The source a referrer host belongs to. */
export function resolveReferrerSource(raw: string): ReferrerSource {
  // The wire carries bare domains, but be lenient about a stray URL.
  let host = raw.trim().toLowerCase()
  host = host.replace(/^[a-z+]+:\/\//, '').replace(/[/:?#].*$/, '')
  host = host.replace(/\.$/, '').replace(/^www\./, '')
  if (host === '') return { name: raw, domain: raw }

  const exact = EXACT[host]
  if (exact !== undefined) return exact
  for (const [base, info] of SUFFIX) {
    if (host === base || host.endsWith(`.${base}`)) return info
  }
  if (GOOGLE_TLD.test(host)) return { name: 'Google', domain: 'google.com' }
  return { name: host, domain: host }
}

/** Every host the tables name, for the test that pins the web's copy to them. */
export const REFERRER_SOURCE_HOSTS: readonly string[] = [
  ...Object.keys(EXACT),
  ...SUFFIX.map(([base]) => base),
]
