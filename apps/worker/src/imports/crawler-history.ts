import { createHash } from 'node:crypto'
import {
  classifyCrawler,
  crawlerStatusClass,
  CRAWLER_COMPANIES,
  type HistoryCrawlerPage,
} from '@openanalytics/domain'

const purposes = {
  answer_fetch: 'answer',
  search_index: 'index',
  training: 'train',
  ai_crawler: 'other',
} as const

const companies = new Map(
  Object.entries(CRAWLER_COMPANIES).map(([key, c]) => [c.name.toLowerCase(), key]),
)

function identity({ company, userAgent, category }: HistoryCrawlerPage['crawlers'][number]) {
  const entry = classifyCrawler(userAgent)
  if (entry)
    return {
      crawler: entry.key,
      crawler_name: entry.token,
      company: entry.company,
      purpose: entry.purpose,
    }
  // The DataFast ID is company::agent::category. Keep a filterable, stable
  // key even for names with spaces or punctuation, and display the name.
  const digest = createHash('sha256')
    .update(JSON.stringify([company, userAgent, category]))
    .digest('hex')
  return {
    crawler: 'df-' + digest.slice(0, 24),
    crawler_name: userAgent,
    company: companies.get(company.toLowerCase()) ?? company,
    purpose: purposes[category],
  }
}

// Allocate each status class across the remaining crawler/verdict counts.
// Round cumulative shares, so small groups cannot each round up the same
// error, and both the page and every crawler/verdict total stay exact.
export function crawlerRows(page: HistoryCrawlerPage) {
  const groups = page.crawlers.flatMap((c) => {
    const base = identity(c)
    return [
      { ...base, verdict: 'verified', remaining: c.ipVerifiedRequests },
      { ...base, verdict: 'unknown', remaining: c.userAgentOnlyRequests },
    ]
  })
  const classes = [page.requestCount, 0, 0, 0, 0, 0]
  for (const { statusCode, requestCount } of page.statusCodes) {
    const status = crawlerStatusClass(statusCode)
    classes[0]! -= requestCount
    classes[status]! += requestCount
  }
  const rows = []
  let remaining = page.requestCount
  for (const [status_class, count] of classes.entries()) {
    if (!count) continue
    let cumulative = 0,
      assigned = 0
    for (const group of groups) {
      cumulative += group.remaining
      const through = Math.round((cumulative / remaining) * count)
      const hits = through - assigned
      if (!hits) continue
      const { crawler, crawler_name, company, purpose, verdict } = group
      rows.push({
        crawler,
        crawler_name,
        company,
        purpose,
        verdict,
        status_class,
        path: page.path,
        hits,
      })
      group.remaining -= hits
      assigned = through
    }
    remaining -= count
  }
  return rows
}
