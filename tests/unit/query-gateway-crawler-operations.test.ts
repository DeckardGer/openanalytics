import { describe, expect, it } from 'vitest'
import { findOperation } from '../../apps/query-gateway/src/operations.ts'

/**
 * The crawler operations' parameter boundary. The statements themselves run
 * against a real ClickHouse in `tests/migration/crawler-hits.test.ts`; this is
 * what the gateway refuses before a statement is ever sent.
 */

const SITE = '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77'
const RANGE = { from: '2026-12-10T00:00:00.000Z', to: '2026-12-11T00:00:00.000Z' }
const base = { site_id: SITE, ...RANGE, verdicts: ['verified', 'unknown'] }

const bind = (id: string, params: unknown) => {
  const operation = findOperation(id)
  if (!operation) throw new Error(`no such operation ${id}`)
  return operation.bindParams(params)
}

describe('crawler operations', () => {
  it('reads the rollup, is site-scoped, and never touches a visitor table', () => {
    for (const id of [
      'analytics.crawler_summary',
      'analytics.crawler_timeseries_hour',
      'analytics.crawler_timeseries_day',
      'analytics.crawler_pages',
      'analytics.crawler_page_companies',
    ]) {
      const operation = findOperation(id)
      expect(operation?.requiresSiteScope, id).toBe(true)
      expect(operation?.sql, id).toContain('FROM crawler_hits_15m')
      expect(operation?.sql, id).toContain('t.site_id = {site_id:UUID}')
      expect(operation?.sql, id).not.toMatch(/events_raw|sessions|_15m AS (?!t\b)|JOIN/)
    }
  })

  it('binds the verdicts as an array parameter, never into the statement', () => {
    const bound = bind('analytics.crawler_summary', base)
    expect(bound['verdicts']).toBe("['verified','unknown']")
    expect(findOperation('analytics.crawler_summary')?.sql).toContain(
      't.verdict IN {verdicts:Array(String)}',
    )
  })

  it.each([
    ['no verdicts', { ...base, verdicts: undefined }],
    ['an empty verdict list', { ...base, verdicts: [] }],
    ['a verdict that is not one', { ...base, verdicts: ['verified', "x') OR 1=1 --"] }],
    ['a repeated verdict', { ...base, verdicts: ['verified', 'verified'] }],
    ['no site', { ...base, site_id: undefined }],
    ['an unknown parameter', { ...base, path: '/x' }],
    ['a range that is not quarter-aligned', { ...base, from: '2026-12-10T00:07:00.000Z' }],
    ['a range longer than 367 days', { ...base, from: '2025-01-01T00:00:00.000Z' }],
    ['an inverted range', { ...base, from: RANGE.to, to: RANGE.from }],
  ])('refuses %s', (_label, params) => {
    expect(() => bind('analytics.crawler_summary', params)).toThrow(/invalid/i)
  })

  it('keeps the hourly series to eight days and lets the daily one run a year', () => {
    const month = { ...base, from: '2026-11-01T00:00:00.000Z', timezone: 'UTC' }
    expect(() => bind('analytics.crawler_timeseries_hour', month)).toThrow(/invalid/i)
    expect(() => bind('analytics.crawler_timeseries_day', month)).not.toThrow()
  })

  it('treats an absent purpose or crawler as "all", and refuses a malformed one', () => {
    const bound = bind('analytics.crawler_pages', base)
    expect(bound).toMatchObject({ purpose: '', crawler: '', limit: 100 })
    expect(() => bind('analytics.crawler_pages', { ...base, purpose: 'reading' })).toThrow()
    expect(() => bind('analytics.crawler_pages', { ...base, crawler: "x' OR '1" })).toThrow()
    expect(() => bind('analytics.crawler_pages', { ...base, limit: 501 })).toThrow()
  })

  it('bounds the landings read to 92 days and to plain needles', () => {
    const landings = { site_id: SITE, ...RANGE, needles: ['chatgpt.com', 'claude'] }
    expect(bind('analytics.ai_referral_landings', landings)['needles']).toBe(
      "['chatgpt.com','claude']",
    )
    expect(() =>
      bind('analytics.ai_referral_landings', { ...landings, from: '2026-08-01T00:00:00.000Z' }),
    ).toThrow(/invalid/i)
    for (const needle of ["a'b", 'A', 'x y', '%']) {
      expect(() =>
        bind('analytics.ai_referral_landings', { ...landings, needles: [needle] }),
      ).toThrow()
    }
    expect(() => bind('analytics.ai_referral_landings', { ...landings, needles: [] })).toThrow()
  })
})
