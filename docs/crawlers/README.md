# Reporting AI crawlers to OpenAnalytics

AI crawlers (GPTBot, ClaudeBot, ChatGPT-User, PerplexityBot and the rest) fetch
your pages without running JavaScript, so the tracker never sees them. Your
server sees every one. This directory is the code that reports them.

| File                                                             | What it is                                                         |
| ---------------------------------------------------------------- | ------------------------------------------------------------------ |
| [`openanalytics-crawlers.ts`](openanalytics-crawlers.ts)         | The sender: one file, no dependencies, MIT. Copy it into your app. |
| [`examples/next-middleware.ts`](examples/next-middleware.ts)     | Next.js `middleware.ts` (or `proxy.ts` on Next.js 16).             |
| [`examples/cloudflare-worker.ts`](examples/cloudflare-worker.ts) | A Cloudflare Worker in front of any origin.                        |

## Setup

1. **Mint a server ingest key.** In the dashboard: Settings → API keys →
   Create → Server ingest. It starts with `oa_ik_` and is shown once. It is a
   secret: it goes in your server's environment, never in a page.
2. **Copy `openanalytics-crawlers.ts` into your project** and call it from
   your middleware or your edge, as the two examples do.
3. **Set two environment variables** on the server:

   ```sh
   OA_COLLECTOR_URL=https://collect.example.com   # your collector
   OA_INGEST_KEY=oa_ik_...
   ```

To check the pipe before installing anything:

```sh
curl -X POST "$OA_COLLECTOR_URL/v1/server/crawler-hits" \
  -H "Authorization: Bearer $OA_INGEST_KEY" \
  -H "Content-Type: application/json" \
  -d '{"hits":[{"path":"/","user_agent":"GPTBot/1.4","status":200}]}'
# {"accepted":1,"duplicate":0,"ignored":0}
```

The test hit carries no `ip`, so it cannot be verified: it appears within about a minute under the AI crawlers card's **See all → Unknown**, not in the card's verified totals. Send the crawler's real address as `ip` to see it counted.

## What the sender does, and does not do

- **It never slows a page.** `reportCrawlerHit` returns a promise for
  `waitUntil`; nothing on the response path awaits it.
- **It never breaks a page.** The promise never rejects. A collector that is
  down, slow or erroring is swallowed, behind a two-second timeout.
- **It sends four things:** the page's URL without its query string (host and
  path), the user agent, the status when you know it, and the address the
  request came from. The host is what lets your site's hostname exclusions
  apply: an excluded staging host is not counted.
- **It samples nothing by default.** Pass `sampleRate` (0 to 1) only if the
  volume is a cost to you.
- **It skips ordinary browsers and static files** before sending anything. The
  browser check is a generous guess on purpose: the collector holds the real
  directory of documented crawlers, stores only those, and drops everything
  else, so over-sending costs a small request and under-sending loses a
  crawler.

## What is kept

| You send       | OpenAnalytics keeps                                                                             |
| -------------- | ----------------------------------------------------------------------------------------------- |
| The URL        | The path, without its query string. The host is checked against your exclusions, not stored.    |
| The user agent | Which documented crawler it names (`gptbot`). The string itself is not stored.                  |
| The address    | A verdict only: `verified`, `unverified` or `unknown`. The address is checked and then dropped. |
| The status     | The status.                                                                                     |

The address is what lets a hit be verified: OpenAI, Anthropic, Perplexity,
Google, Amazon, Apple, Mistral, DuckDuckGo, Bing and Common Crawl publish the
ranges their crawlers use, and a request claiming to be GPTBot from an address
outside OpenAI's ranges is recorded as spoofed. If you would rather not send
it, leave it out (`clientIpOf` is the only place it is read); every hit is
then `unknown`.

The card, API and MCP tools count only IP-verified requests by default
because a user agent is easy to spoof. **See all** separates **Unknown**
(no check available) and **Unverified** (outside the published ranges).
Use `verdicts=all` to include both, or `verdicts=verified,unknown` for
the previous default. Googlebot, Bingbot and Applebot count as Indexing
even for earlier dates. Applebot-Extended controls permission to train
on the content and makes no requests.

## Sending hits yourself

Anything that can make an HTTP request can report: a log shipper, an nginx
`mirror`, a cron job reading access logs.

```
POST {collector}/v1/server/crawler-hits
Authorization: Bearer oa_ik_...
Content-Type: application/json

{
  "hits": [
    {
      "hit_id": "req-8f21c4",                 // optional; makes a retry safe
      "occurred_at": "2026-12-15T10:00:00Z",  // optional; default is now, at most 24h old
      "url": "https://example.com/pricing",   // or "path": "/pricing" (no hostname exclusions then)
      "user_agent": "Mozilla/5.0 ... GPTBot/1.4 ...",
      "ip": "132.196.86.17",                  // optional; enables verification
      "status": 200                           // optional
    }
  ]
}
```

Up to 500 hits and 256 KiB per request. The answer is `202` with
`{"accepted", "duplicate", "ignored"}`: `ignored` counts hits whose user agent
names no documented crawler, or whose host, path or address your site
excludes. Hostname exclusions need the host, so they apply only to a hit sent
with `url`.
`401` is a bad key, `429` and `503` carry `Retry-After` and are safe to retry
with the same `hit_id`s.

The full contract is in
[`packages/contracts/openapi/openapi.yaml`](../../packages/contracts/openapi/openapi.yaml)
(`ingestCrawlerHits`), and the directory of crawlers, with the vendor
documentation each entry was read from, is
[`packages/domain/src/crawler-directory.ts`](../../packages/domain/src/crawler-directory.ts).
