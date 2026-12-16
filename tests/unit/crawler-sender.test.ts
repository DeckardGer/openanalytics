import { crawlerHitBatchSchema } from '@openanalytics/contracts'
import { CRAWLER_DIRECTORY, classifyCrawler } from '@openanalytics/domain'
import { describe, expect, it } from 'vitest'
import {
  clientIpOf,
  crawlerHitFrom,
  isStaticPath,
  looksAutomated,
  reportCrawlerHit,
} from '../../docs/crawlers/openanalytics-crawlers.ts'

/**
 * The drop-in sender (`docs/crawlers/openanalytics-crawlers.ts`).
 *
 * It is a file people copy into their own project, so nothing in this
 * repository imports it and nothing but this suite would notice it drifting
 * from the contract it posts to. Two properties are pinned: what it sends is
 * exactly what the collector accepts, and it cannot hurt the site it runs on.
 */

const GPTBOT =
  'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.4; +https://openai.com/gptbot'
const CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'
const SAFARI_IOS =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4.1 Mobile/15E148 Safari/604.1'

const request = (path: string, headers: Record<string, string>) =>
  new Request(`https://shop.example.com${path}`, { headers })

const OPTIONS = { endpoint: 'https://collect.example.com/', ingestKey: 'oa_ik_test' }

describe('the pre-filter', () => {
  it('lets through every crawler the directory can name', () => {
    // The collector decides what is stored; this filter only has to never be
    // the reason a documented crawler went unreported. Each directory token is
    // tried bare and inside a browser-shaped string.
    for (const entry of CRAWLER_DIRECTORY) {
      for (const token of entry.token.split(' / ')) {
        const bare = `${token}/1.0`
        const wrapped = `Mozilla/5.0 (compatible; ${token}/1.0; +https://example.com)`
        expect(classifyCrawler(bare)?.key, token).toBe(entry.key)
        expect(looksAutomated(bare), token).toBe(true)
        expect(looksAutomated(wrapped), token).toBe(true)
      }
    }
  })

  it('does not report ordinary browsers', () => {
    for (const userAgent of [CHROME, SAFARI_IOS, '', null, undefined]) {
      expect(looksAutomated(userAgent)).toBe(false)
    }
  })

  it('skips build output and static files', () => {
    for (const path of ['/_next/static/chunks/a.js', '/favicon.ico', '/logo.svg', '/app.css']) {
      expect(isStaticPath(path), path).toBe(true)
    }
    for (const path of ['/', '/pricing', '/blog/post.html', '/docs/api']) {
      expect(isStaticPath(path), path).toBe(false)
    }
  })
})

describe('crawlerHitFrom', () => {
  it('builds a hit the collector’s contract accepts', () => {
    const hit = crawlerHitFrom(
      request('/pricing?plan=pro', { 'user-agent': GPTBOT, 'cf-connecting-ip': '132.196.86.17' }),
      { status: 200 },
    )
    expect(hit).toMatchObject({
      url: 'https://shop.example.com/pricing',
      user_agent: GPTBOT,
      ip: '132.196.86.17',
      status: 200,
    })
    expect(crawlerHitBatchSchema.safeParse({ hits: [hit] }).success).toBe(true)
  })

  it('sends the path without its query string', () => {
    const hit = crawlerHitFrom(request('/reset?token=abc123', { 'user-agent': GPTBOT }))
    expect(JSON.stringify(hit)).not.toContain('abc123')
  })

  it('sends the host with the path, so the site’s hostname exclusions apply', () => {
    // A path alone left the collector unable to tell a staging host from the
    // live one, so a hostname exclusion never applied to crawler traffic.
    const hit = crawlerHitFrom(
      new Request('https://staging.example.com/docs/setup?utm_source=x#top', {
        headers: { 'user-agent': GPTBOT },
      }),
    )
    expect(hit?.url).toBe('https://staging.example.com/docs/setup')
    expect(JSON.stringify(hit)).not.toContain('utm_source')
    expect(crawlerHitBatchSchema.safeParse({ hits: [hit] }).success).toBe(true)
  })

  it('keeps a very long address inside the contract’s bound', () => {
    const hit = crawlerHitFrom(request(`/${'a'.repeat(3000)}`, { 'user-agent': GPTBOT }))
    expect(hit?.url.length).toBeLessThanOrEqual(1024)
    expect(crawlerHitBatchSchema.safeParse({ hits: [hit] }).success).toBe(true)
  })

  it('leaves out a status it was not given, or one that is not a status', () => {
    expect(crawlerHitFrom(request('/', { 'user-agent': GPTBOT }))).not.toHaveProperty('status')
    expect(
      crawlerHitFrom(request('/', { 'user-agent': GPTBOT }), { status: 0 }),
    ).not.toHaveProperty('status')
  })

  it('answers null for a browser, a static file and a sampled-out request', () => {
    expect(crawlerHitFrom(request('/pricing', { 'user-agent': CHROME }))).toBeNull()
    expect(crawlerHitFrom(request('/app.css', { 'user-agent': GPTBOT }))).toBeNull()
    expect(crawlerHitFrom(request('/', { 'user-agent': GPTBOT }), {}, { sampleRate: 0 })).toBeNull()
  })

  it('reports everything by default: no sampling', () => {
    for (let index = 0; index < 50; index += 1) {
      expect(crawlerHitFrom(request('/', { 'user-agent': GPTBOT }))).not.toBeNull()
    }
  })

  it('reads the client address from the platform’s header', () => {
    expect(clientIpOf(request('/', { 'cf-connecting-ip': '203.0.113.1' }))).toBe('203.0.113.1')
    expect(clientIpOf(request('/', { 'x-real-ip': '203.0.113.2' }))).toBe('203.0.113.2')
    expect(clientIpOf(request('/', { 'x-forwarded-for': '203.0.113.3, 10.0.0.1' }))).toBe(
      '203.0.113.3',
    )
    expect(clientIpOf(request('/', {}))).toBeUndefined()
  })
})

describe('reportCrawlerHit', () => {
  it('posts one hit to the crawler route with the key as a bearer', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    const fake = (async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} })
      return new Response('{"accepted":1,"duplicate":0,"ignored":0}', { status: 202 })
    }) as typeof fetch

    await reportCrawlerHit(
      request('/pricing', { 'user-agent': GPTBOT }),
      { status: 200 },
      { ...OPTIONS, fetch: fake },
    )

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('https://collect.example.com/v1/server/crawler-hits')
    expect(calls[0]?.init.method).toBe('POST')
    expect(calls[0]?.init.headers).toMatchObject({ authorization: 'Bearer oa_ik_test' })
    const body = JSON.parse(String(calls[0]?.init.body)) as unknown
    expect(crawlerHitBatchSchema.safeParse(body).success).toBe(true)
  })

  it('sends nothing for a browser', async () => {
    let called = false
    const fake = (async () => {
      called = true
      return new Response(null, { status: 202 })
    }) as typeof fetch
    await reportCrawlerHit(request('/', { 'user-agent': CHROME }), {}, { ...OPTIONS, fetch: fake })
    expect(called).toBe(false)
  })

  it('sends nothing when it is not configured', async () => {
    let called = false
    const fake = (async () => {
      called = true
      return new Response(null, { status: 202 })
    }) as typeof fetch
    await reportCrawlerHit(
      request('/', { 'user-agent': GPTBOT }),
      {},
      { endpoint: '', ingestKey: '', fetch: fake },
    )
    expect(called).toBe(false)
  })

  it('never rejects: not when the collector is down, errors or hangs', async () => {
    const down = (async () => {
      throw new TypeError('fetch failed')
    }) as typeof fetch
    const erroring = (async () => new Response('nope', { status: 500 })) as typeof fetch
    const hanging = ((_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })) as typeof fetch

    const crawler = () => request('/', { 'user-agent': GPTBOT })
    await expect(
      reportCrawlerHit(crawler(), {}, { ...OPTIONS, fetch: down }),
    ).resolves.toBeUndefined()
    await expect(
      reportCrawlerHit(crawler(), {}, { ...OPTIONS, fetch: erroring }),
    ).resolves.toBeUndefined()
    // And it gives up on its own: the timeout aborts the hung request.
    const started = Date.now()
    await expect(
      reportCrawlerHit(crawler(), {}, { ...OPTIONS, fetch: hanging, timeoutMs: 50 }),
    ).resolves.toBeUndefined()
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('never rejects on a request it cannot read', async () => {
    const broken = { headers: new Headers({ 'user-agent': GPTBOT }), url: 'not a url' } as Request
    await expect(reportCrawlerHit(broken, {}, OPTIONS)).resolves.toBeUndefined()
  })
})
