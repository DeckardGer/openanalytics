import {
  FILTER_DIMENSIONS,
  STABLE_VISITOR_PREFIX,
  VISITOR_TYPES,
  classifyVisitor,
  classifyVisitorType,
  operatorsFor,
  parseAnalyticsFilters,
  serializeAnalyticsFilters,
  sessionMatchesFilters,
  stableVisitorIdentities,
  visitorTypeSelection,
  type FilterSubject,
} from '@openanalytics/domain'
import { describe, expect, it } from 'vitest'

/**
 * New and returning visitors: the rule, and the `visitor_type` filter.
 *
 * `classifyVisitorType` is the reference the ClickHouse suite compares the
 * gateway's statement with, the way `sessionMatchesFilters` is for a filter.
 */

const COOKIE = `${STABLE_VISITOR_PREFIX}${'a'.repeat(64)}`
const DAILY = 'b'.repeat(64)
const USER = 'c'.repeat(64)

const FROM = Date.parse('2026-07-08T00:00:00.000Z')
const BEFORE = FROM - 1
const INSIDE = FROM

function classify(identities: readonly string[], firstSeen: Record<string, number>) {
  return classifyVisitorType({
    identities,
    firstSeenMs: (identity) => firstSeen[identity],
    rangeFromMs: FROM,
  })
}

describe('a stable identity', () => {
  it('is a cookie visitor id or an identify() hash, never a cookieless daily id', () => {
    expect(stableVisitorIdentities({ anonymousId: COOKIE, userId: '' })).toEqual([COOKIE])
    expect(stableVisitorIdentities({ anonymousId: DAILY, userId: USER })).toEqual([USER])
    expect(stableVisitorIdentities({ anonymousId: COOKIE, userId: USER })).toEqual([COOKIE, USER])
    expect(stableVisitorIdentities({ anonymousId: DAILY, userId: '' })).toEqual([])
  })
})

describe('the classification', () => {
  it('names three types, in the order they are reported', () => {
    expect(VISITOR_TYPES).toEqual(['new', 'returning', 'unknown'])
  })

  it('is new when the first session ever starts inside the range', () => {
    expect(classify([COOKIE], { [COOKIE]: INSIDE })).toBe('new')
  })

  it('is returning when a session began before the range, to the millisecond', () => {
    expect(classify([COOKIE], { [COOKIE]: BEFORE })).toBe('returning')
  })

  it('is unknown for a cookieless visitor: a daily id cannot say, and is not guessed', () => {
    expect(classify([], {})).toBe('unknown')
    expect(
      classify(stableVisitorIdentities({ anonymousId: DAILY, userId: '' }), { [DAILY]: BEFORE }),
    ).toBe('unknown')
  })

  it('takes either identity: a cookie visitor who signs in today came back, not arrived', () => {
    expect(classify([COOKIE, USER], { [COOKIE]: BEFORE, [USER]: INSIDE })).toBe('returning')
  })

  it('takes either identity: a known user on a new browser came back too', () => {
    expect(classify([COOKIE, USER], { [COOKIE]: INSIDE, [USER]: BEFORE })).toBe('returning')
  })

  it('is new when no first seen is on record: the session in hand is the first', () => {
    expect(classify([COOKIE], {})).toBe('new')
  })
})

function parse(clauses: unknown) {
  return parseAnalyticsFilters(JSON.stringify(clauses))
}

describe('the visitor_type filter', () => {
  it('is the last dimension, so every earlier one keeps its place in a normalized set', () => {
    expect(FILTER_DIMENSIONS.at(-1)).toBe('visitor_type')
  })

  it('takes is and is_not only: a type is one of three fixed names', () => {
    expect(operatorsFor('visitor_type')).toEqual(['is', 'is_not'])
    const refusal = parse([{ dimension: 'visitor_type', operator: 'contains', values: ['new'] }])
    expect(refusal).toMatchObject({ ok: false, dimension: 'visitor_type', operator: 'contains' })
  })

  it('refuses a value that is not a type, by name and with the list', () => {
    const refusal = parse([{ dimension: 'visitor_type', operator: 'is', values: ['loyal'] }])
    expect(refusal).toMatchObject({
      ok: false,
      message: 'unsupported visitor type: loyal',
      dimension: 'visitor_type',
      supported: ['new', 'returning', 'unknown'],
    })
    expect(parse([{ dimension: 'visitor_type', operator: 'is', values: [''] }]).ok).toBe(false)
  })

  it('round-trips the wire form', () => {
    const parsed = parse([{ dimension: 'visitor_type', operator: 'is', values: ['returning'] }])
    if (!parsed.ok) throw new Error(parsed.message)
    expect(serializeAnalyticsFilters(parsed.filters)).toBe(
      '[{"dimension":"visitor_type","operator":"is","values":["returning"]}]',
    )
  })

  it('selects a session by its visitor type, and an absent type reads as unknown', () => {
    const subject = (visitorType?: 'new' | 'returning' | 'unknown'): FilterSubject => ({
      attributes: {},
      events: [],
      ...(visitorType === undefined ? {} : { visitorType }),
    })
    const isNew = [{ dimension: 'visitor_type', operator: 'is', values: ['new'] }] as const
    const notNew = [{ dimension: 'visitor_type', operator: 'is_not', values: ['new'] }] as const
    expect(sessionMatchesFilters(subject('new'), isNew)).toBe(true)
    expect(sessionMatchesFilters(subject('returning'), isNew)).toBe(false)
    expect(sessionMatchesFilters(subject(), isNew)).toBe(false)
    expect(sessionMatchesFilters(subject('returning'), notNew)).toBe(true)
    expect(sessionMatchesFilters(subject(), notNew)).toBe(true)
  })
})

describe('the types a filter set leaves selectable', () => {
  it('is null without a visitor_type clause: nothing to look up', () => {
    expect(visitorTypeSelection([])).toBeNull()
    expect(
      visitorTypeSelection([{ dimension: 'country', operator: 'is', values: ['US'] }]),
    ).toBeNull()
  })

  it('is the is-values, minus the is_not-values, in reporting order', () => {
    expect(
      visitorTypeSelection([
        { dimension: 'visitor_type', operator: 'is', values: ['returning', 'new'] },
      ]),
    ).toEqual(['new', 'returning'])
    expect(
      visitorTypeSelection([
        { dimension: 'visitor_type', operator: 'is_not', values: ['unknown'] },
      ]),
    ).toEqual(['new', 'returning'])
    expect(
      visitorTypeSelection([
        { dimension: 'visitor_type', operator: 'is', values: ['new', 'unknown'] },
        { dimension: 'visitor_type', operator: 'is_not', values: ['unknown'] },
      ]),
    ).toEqual(['new'])
  })

  it('may be empty, which selects no session rather than every one', () => {
    expect(
      visitorTypeSelection([
        { dimension: 'visitor_type', operator: 'is', values: ['new'] },
        { dimension: 'visitor_type', operator: 'is_not', values: ['new'] },
      ]),
    ).toEqual([])
  })
})

describe('a visitor has one type', () => {
  it('is returning when any of their sessions in the window is', () => {
    // An account that signed in on a known cookie and again on a new browser:
    // by itself the second session knows nobody, and the visitor still came back.
    expect(classifyVisitor(['returning', 'new'])).toBe('returning')
    expect(classifyVisitor(['new', 'returning', 'new'])).toBe('returning')
  })

  it('is new when they can be recognised and no session was seen before', () => {
    expect(classifyVisitor(['new', 'new'])).toBe('new')
  })

  it('is unknown only when no session can say', () => {
    expect(classifyVisitor(['unknown'])).toBe('unknown')
    expect(classifyVisitor(['unknown', 'new'])).toBe('new')
    expect(classifyVisitor([])).toBe('unknown')
  })
})
