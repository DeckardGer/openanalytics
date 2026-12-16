import { describe, expect, it } from 'vitest'
import { QUERY_OPERATIONS, findOperation } from '../../apps/query-gateway/src/operations.ts'

/**
 * The visitor-type statements and the `visitor_type` filter slot, as far as
 * they can be checked without a server. `tests/migration/visitor-first-seen`
 * proves what they return.
 */

const SITE = '11111111-1111-4111-8111-111111111111'
const RANGE = { site_id: SITE, from: '2026-07-08T00:00:00.000Z', to: '2026-07-15T00:00:00.000Z' }

const bind = (id: string, input: Record<string, unknown>) => {
  const operation = findOperation(id)
  if (!operation) throw new Error(`no such operation ${id}`)
  return operation.bindParams(input)
}

describe('analytics.visitor_types', () => {
  const operation = findOperation('analytics.visitor_types')!

  it('reads the session facts and the first-seen record, never the raw events', () => {
    expect(operation.sql).toContain('FROM session_facts_versions AS sfv')
    expect(operation.sql).toContain('FROM visitor_first_seen AS fsx')
    expect(operation.sql).not.toMatch(/\bevents_raw\b/)
  })

  it('takes the current version first and drops a retraction afterwards, without FINAL', () => {
    expect(operation.sql).toContain('LIMIT 1 BY sfv.site_id, sfv.session_id')
    expect(operation.sql).toContain('WHERE latest.retracted = 0')
    expect(operation.sql).not.toMatch(/\bFINAL\b/)
  })

  it('scopes both tables to the site', () => {
    expect(operation.requiresSiteScope).toBe(true)
    expect(operation.sql).toContain('fsx.site_id = {site_id:UUID}')
    expect(operation.sql).toContain('fsw.site_id = {site_id:UUID}')
  })

  it('returns one row and is capped at the fact scan’s 92 days', () => {
    expect(operation.maxRows).toBe(1)
    expect(bind('analytics.visitor_types', RANGE)).toEqual({
      site_id: SITE,
      from: '2026-07-08 00:00:00.000',
      to: '2026-07-15 00:00:00.000',
    })
    expect(() =>
      bind('analytics.visitor_types', { ...RANGE, from: '2026-04-13T00:00:00.000Z' }),
    ).toThrow()
    expect(() =>
      bind('analytics.visitor_types', { ...RANGE, from: '2026-04-14T00:00:00.000Z' }),
    ).not.toThrow()
  })

  it('names a visitor, a session, an engaged session and a page view count per type', () => {
    for (const type of ['new', 'returning', 'unknown']) {
      for (const measure of ['visitors', 'sessions', 'engaged_sessions', 'pageviews']) {
        expect(operation.sql).toContain(` AS ${type}_${measure}`)
      }
    }
  })
})

describe('the visitor_type filter slot', () => {
  const country = { dimension: 'country', operator: 'is', values: ['US'] }
  const returning = { dimension: 'visitor_type', operator: 'is', values: ['returning'] }

  it('stays closed for a filter set that does not name it', () => {
    const bound = bind('analytics.filtered_sessions_hour', {
      ...RANGE,
      timezone: 'UTC',
      filters: [country],
    })
    expect(bound).toMatchObject({ vt_on: 0, vt_vals: '[]' })
  })

  it('binds the allowed types into one slot and takes no session slot', () => {
    const bound = bind('analytics.filtered_sessions_hour', {
      ...RANGE,
      timezone: 'UTC',
      filters: [country, { dimension: 'visitor_type', operator: 'is_not', values: ['unknown'] }],
    })
    expect(bound).toMatchObject({
      vt_on: 1,
      vt_vals: '["new","returning"]',
      s1_on: 1,
      s1_dim: 'country',
      s2_on: 0,
    })
  })

  it('classifies against the range even where the session window opens a day earlier', () => {
    const bound = bind('analytics.filtered_overview_hour', { ...RANGE, filters: [returning] })
    expect(bound).toMatchObject({
      session_from: '2026-07-07 00:00:00.000',
      vt_from: '2026-07-08 00:00:00.000',
    })
  })

  it('refuses a substring operator and a value that is not a type', () => {
    const input = (filter: Record<string, unknown>) => ({
      ...RANGE,
      timezone: 'UTC',
      filters: [filter],
    })
    expect(() =>
      bind('analytics.filtered_sessions_hour', input({ ...returning, operator: 'contains' })),
    ).toThrow()
    expect(() =>
      bind('analytics.filtered_sessions_hour', input({ ...returning, values: ['loyal'] })),
    ).toThrow()
  })

  it('gates the first-seen lookup in every statement that carries the slot', () => {
    const carriers = [...QUERY_OPERATIONS.values()].filter((operation) =>
      operation.sql.includes('{vt_on:UInt8}'),
    )
    expect(carriers.length).toBeGreaterThan(20)
    for (const operation of carriers) {
      // Both scans of the lookup: the first-seen table and the window's facts.
      const gates = operation.sql.match(/AND \{vt_on:UInt8\} = 1/g) ?? []
      expect(gates.length, operation.id).toBeGreaterThanOrEqual(2)
      expect(gates.length % 2, operation.id).toBe(0)
    }
  })
})
