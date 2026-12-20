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

  it('scopes every scan of both tables to the site', () => {
    expect(operation.requiresSiteScope).toBe(true)
    // The first-seen record three times (the plain filter, the identities
    // with a retraction, and the version sort for those), the window's facts
    // for their identities, and the facts being counted.
    for (const alias of ['fsx', 'fsy', 'fsz', 'fsw', 'sfv']) {
      expect(operation.sql, alias).toContain(`${alias}.site_id = {site_id:UUID}`)
    }
  })

  it('takes the latest row of the record first and drops a retraction afterwards', () => {
    // The contract of migration 0035, where a retraction exists...
    expect(operation.sql).toContain('LIMIT 1 BY fsy.site_id, fsy.identity_hash, fsy.session_id')
    expect(operation.sql).toMatch(/\) AS fsc\s+WHERE fsc\.retracted = 0/)
    // ...and a plain filter only for an identity that has none.
    expect(operation.sql).toMatch(/AND fsx\.retracted = 0[\s\S]+AND fsx\.identity_hash NOT IN \(/)
    expect(operation.sql).toContain('AND fsz.retracted = 1')
  })

  it('types a visitor once, over every live session they have in the window', () => {
    expect(operation.sql).toContain(
      'multiIf(max(cur.seen_before) = 1, 2, max(cur.recognised) = 1, 1, 0) AS kind',
    )
    expect(operation.sql).toContain('GROUP BY visitor')
    expect(operation.sql).toContain(' AS first_visits')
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

  it('gates every scan of the lookup in every statement that carries the slot', () => {
    const carriers = [...QUERY_OPERATIONS.values()].filter((operation) =>
      operation.sql.includes('{vt_on:UInt8}'),
    )
    expect(carriers.length).toBeGreaterThan(20)
    for (const operation of carriers) {
      // Per slot: the window's facts twice (their identities, and the
      // returning visitors among them) and the first-seen record four times
      // (the filter, the version sort, and the retracted identities each of
      // those two names).
      const gates = operation.sql.match(/AND \{vt_on:UInt8\} = 1/g) ?? []
      expect(gates.length, operation.id).toBeGreaterThanOrEqual(6)
      expect(gates.length % 6, operation.id).toBe(0)
      // And nothing of the lookup is left ungated, unless the statement
      // reports the type itself.
      if (!operation.id.endsWith('visitor_types')) {
        const scans =
          operation.sql.match(
            /FROM (visitor_first_seen AS fs[xyz]|session_facts_versions AS fs[wr])/g,
          ) ?? []
        expect(scans.length, operation.id).toBe(gates.length)
      }
    }
  })

  it('is in every statement that selects sessions by the filter slots', () => {
    // A selection built without the slot does not fail. It ignores
    // `visitor_type` and answers as if the clause were not there, so the
    // omission is refused here, by name.
    const selecting = [...QUERY_OPERATIONS.values()].filter((operation) =>
      operation.sql.includes('{s1_on:UInt8}'),
    )
    expect(selecting.length).toBeGreaterThan(20)
    for (const operation of selecting) {
      expect(operation.sql.includes('{vt_on:UInt8}'), operation.id).toBe(true)
    }
  })

  it('classifies by visitor, from the window’s returning visitors', () => {
    const operation = findOperation('analytics.filtered_sessions_hour')!
    expect(operation.sql).toContain('sipHash128(sfv.visitor_id) IN (')
    expect(operation.sql).toContain('SELECT fsv.visitor')
    // Require a pageview only after selecting each session's latest version.
    expect(operation.sql).toMatch(
      /LIMIT 1 BY fsr\.site_id, fsr\.session_id\s+\) AS fsv\s+WHERE fsv\.retracted = 0\s+AND fsv\.pageviews > 0\s+AND fsv\.seen_before = 1/,
    )
  })
})

describe('admission', () => {
  const returning = { dimension: 'visitor_type', operator: 'is', values: ['returning'] }
  const country = { dimension: 'country', operator: 'is', values: ['US'] }
  const classOf = (id: string, input: Record<string, unknown>) =>
    findOperation(id)!.admissionClass(bind(id, input))

  it('classes the split as a visitor lookup, filtered or not', () => {
    expect(classOf('analytics.visitor_types', RANGE)).toBe('visitor_lookup')
    expect(classOf('analytics.filtered_visitor_types', { ...RANGE, filters: [country] })).toBe(
      'visitor_lookup',
    )
  })

  it('classes a filtered read by whether its filters name a visitor type', () => {
    const input = (filters: unknown[]) => ({ ...RANGE, timezone: 'UTC', filters })
    expect(classOf('analytics.filtered_sessions_hour', input([country]))).toBeNull()
    expect(classOf('analytics.filtered_sessions_hour', input([country, returning]))).toBe(
      'visitor_lookup',
    )
  })

  it('leaves every other read to the door limit, or to the heavy class it names itself', () => {
    const others = [...QUERY_OPERATIONS.values()].filter(
      (operation) =>
        !operation.sql.includes('{vt_on:UInt8}') && !operation.id.endsWith('visitor_types'),
    )
    expect(others.length).toBeGreaterThan(20)
    // Never a visitor lookup. The person-level reads and the funnels have a
    // class of their own (tests/unit/query-gateway-admission.test.ts names
    // every member of it); everything else is the door limit alone.
    const classes = new Map(others.map((operation) => [operation.id, operation.admissionClass({})]))
    expect([...classes.values()]).not.toContain('visitor_lookup')
    const heavy = [...classes].filter(([, admission]) => admission === 'heavy').map(([id]) => id)
    expect(heavy.sort()).toEqual([
      'analytics.funnel_session',
      'analytics.funnel_visitor',
      'analytics.visitor_accounts',
      'analytics.visitor_identity',
      'analytics.visitor_profile',
      'analytics.visitor_search',
      'analytics.visitor_timeline',
    ])
    expect([...classes.values()].filter((admission) => admission === null).length).toBe(
      others.length - heavy.length,
    )
  })
})

describe('a property condition on a linking hint', () => {
  // The api refuses these by name before it asks. The gateway is the last
  // place a clause is looked at before it is bound, and repeats the rule for
  // the reason it repeats the caps.
  const params = (where: { key: string; value: string }) => ({
    ...RANGE,
    limit: 50,
    filters: [{ dimension: 'event', operator: 'is', values: ['purchase'], where }],
  })

  const issuesOf = (run: () => unknown): unknown => {
    try {
      run()
    } catch (err) {
      return (err as { details?: { issues?: unknown } }).details?.issues
    }
    return 'bound'
  }

  it('is refused by every filtered read, and an ordinary one is not', () => {
    const filtered = [...QUERY_OPERATIONS.values()].filter((operation) =>
      operation.id.startsWith('analytics.filtered_'),
    )
    expect(filtered.length).toBeGreaterThan(10)
    let checked = 0
    for (const operation of filtered) {
      let ordinary = true
      try {
        operation.bindParams(params({ key: 'plan', value: 'pro' }))
      } catch {
        // Needs parameters this probe does not supply; the two below are
        // compared only where the ordinary condition binds.
        ordinary = false
      }
      if (!ordinary) continue
      checked += 1
      for (const where of [
        { key: 'order_id', value: 'ord_10042' },
        { key: 'plan', value: 'oa_3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77' },
      ]) {
        const refusal = issuesOf(() => operation.bindParams(params(where)))
        expect(refusal, operation.id).toEqual([
          { path: 'filters.0.where', message: expect.stringMatching(/linking hint/) },
        ])
        // Named by key; the reference itself is never repeated.
        expect(JSON.stringify(refusal)).not.toContain(where.value)
      }
    }
    expect(checked).toBeGreaterThan(5)
  })
})
