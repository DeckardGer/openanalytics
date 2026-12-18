import { expect, it } from 'vitest'
import { historyCrawlerPage } from '@openanalytics/domain'
import { crawlerRows } from '../../apps/worker/src/imports/crawler-history.ts'

const crawler = (userAgent: string, category: string, requestCount = 2) => ({
  userAgent,
  company: 'OpenAI',
  category,
  requestCount,
  ipVerifiedRequests: 1,
  userAgentOnlyRequests: requestCount - 1,
})
const page = {
  path: '/docs?token=private',
  requestCount: 10,
  statusCodes: [
    { statusCode: 200, requestCount: 7 },
    { statusCode: 404, requestCount: 2 },
    { statusCode: 503, requestCount: 1 },
  ],
  crawlers: [
    crawler('ChatGPT-User', 'training', 4),
    crawler('NewBot', 'search_index'),
    crawler('NewReader', 'answer_fetch'),
    crawler('NewTrainer', 'training'),
  ],
}
it('prefers the live matcher and preserves unknown names and category-specific keys', () => {
  const rows = crawlerRows(historyCrawlerPage.parse(page))
  expect(rows).toContainEqual(
    expect.objectContaining({
      crawler: 'chatgpt-user',
      company: 'openai',
      purpose: 'answer',
      path: '/docs',
    }),
  )
  for (const [crawler_name, purpose] of [
    ['NewBot', 'index'],
    ['NewReader', 'answer'],
    ['NewTrainer', 'train'],
  ])
    expect(rows).toContainEqual(
      expect.objectContaining({
        crawler_name,
        purpose,
        company: 'openai',
        crawler: expect.stringMatching(/^df-[a-f0-9]{24}$/),
      }),
    )
  const apple = crawlerRows(
    historyCrawlerPage.parse({
      ...page,
      crawlers: [{ ...crawler('Applebot', 'training', 10), company: 'Apple' }],
    }),
  )
  expect(apple[0]).toMatchObject({ crawler: 'applebot', company: 'apple', purpose: 'index' })
  const other = crawlerRows(
    historyCrawlerPage.parse({ ...page, crawlers: [crawler('NewBot', 'ai_crawler', 10)] }),
  )
  expect(other[0]?.purpose).toBe('other')
  expect(other[0]?.crawler).not.toBe(rows.find((r) => r.crawler_name === 'NewBot')?.crawler)
})
it('apportions mixed statuses without losing a request, a verdict or a page error', () => {
  const rows = crawlerRows(historyCrawlerPage.parse(page))
  const sum = (keep: (row: (typeof rows)[number]) => boolean) =>
    rows.filter(keep).reduce((n, r) => n + r.hits, 0)
  expect(sum(() => true)).toBe(10)
  expect(sum((r) => r.status_class === 4)).toBe(2)
  expect(sum((r) => r.status_class === 5)).toBe(1)
  expect(sum((r) => r.verdict === 'verified')).toBe(4)
  expect(sum((r) => r.verdict === 'unknown')).toBe(6)
  expect(sum((r) => r.crawler === 'chatgpt-user')).toBe(4)
  expect(sum((r) => r.crawler === 'chatgpt-user' && r.status_class >= 4)).toBe(1)
  expect(rows.every((r) => r.hits > 0 && Number.isInteger(r.hits))).toBe(true)
  expect(
    crawlerRows(historyCrawlerPage.parse({ ...page, statusCodes: [] })).every(
      (r) => r.status_class === 0,
    ),
  ).toBe(true)
})
it('rejects inconsistent crawler, status and verification counts and strips private labels', () => {
  for (const patch of [
    { requestCount: 11 },
    { ipVerifiedRequests: 5, userAgentOnlyRequests: 5 },
    { statusCodes: [{ statusCode: 500, requestCount: 11 }] },
    { crawlers: [{ ...crawler('NewBot', 'training', 10), ipVerifiedRequests: 2 }] },
  ])
    expect(historyCrawlerPage.safeParse({ ...page, ...patch }).success).toBe(false)
  const privatePage = historyCrawlerPage.parse({
    ...page,
    path: '/192.0.2.3#private',
    crawlers: [crawler('192.0.2.4', 'training', 10)],
  })
  expect(JSON.stringify(crawlerRows(privatePage))).not.toMatch(/192\.0\.2|private/)
})

it('keeps UUIDs and redacts private segments on every imported crawler row', () => {
  const uuid = '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77'
  const path = `/docs/${uuid}/jane%40example.org/192.0.2.1/abc123def456ghi789jkl012mno345?private`
  const rows = crawlerRows(historyCrawlerPage.parse({ ...page, path }))
  expect([...new Set(rows.map((row) => row.path))]).toEqual([
    `/docs/${uuid}/[redacted]/[redacted]/[redacted]`,
  ])
})
