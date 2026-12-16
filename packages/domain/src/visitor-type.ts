import { STABLE_VISITOR_PREFIX } from './anonymous-identity.ts'

/**
 * New and returning visitors.
 *
 * ## The definition
 *
 * Over a range `[from, to)`, a visitor with a session in the range is
 *
 * - **new** when their first session ever on the site starts inside the range
 * - **returning** when they had a session that started before `from`
 * - **unknown** when they cannot be recognised from one day to the next
 *
 * "First session ever" is read from a per-visitor first-seen record
 * (ClickHouse migration 0035), not from the range, so the answer does not
 * depend on how far back the range reaches.
 *
 * ## A type belongs to a visitor
 *
 * A visitor -- the resolved identity every visitor count uses, the user hash
 * when there is one and the anonymous id otherwise -- has ONE type over a
 * range, and every one of their sessions in the range carries it. It is
 * decided over all of the visitor's sessions in the range and by nothing
 * else: not by which session is being looked at, and not by whatever other
 * filter is set. So "returning visitors" on a card and the sessions behind a
 * `visitor_type is returning` filter are the same people and the same
 * sessions, and a visitor does not change type when a filter hides the
 * session that proves it (`classifyVisitor`).
 *
 * ## Who can be recognised
 *
 * Only a **stable identity** carries across days:
 *
 * - a cookie-mode visitor id (the `v_` anonymous id a site with
 *   `visitor_identity: cookie` derives from the visitor's first-party token)
 * - an `identify()` user hash, in either identity mode
 *
 * The default cookieless anonymous id is a hash that rotates every UTC day, by
 * design (D-102). Two days of one person are two ids, so "has this visitor
 * been here before" has no answer, and the honest report is `unknown` rather
 * than calling every one of them new. Nothing here guesses.
 *
 * ## The identity map
 *
 * A session can carry both: a cookie visitor who is signed in. The first-seen
 * record keeps one row per identity, and a session's visitor is returning when
 * EITHER identity was seen before the range. So a cookie visitor who signs up
 * today is not a new visitor today (their cookie was here before), and a known
 * user on a new browser is not one either (their account was).
 *
 * The lookup is one hop, through the identities a session itself carries. A
 * visitor browsing signed out on a second device is that device's cookie and
 * nothing more until they sign in there.
 */

export const VISITOR_TYPES = ['new', 'returning', 'unknown'] as const

export type VisitorType = (typeof VISITOR_TYPES)[number]

export function isVisitorType(value: unknown): value is VisitorType {
  return typeof value === 'string' && (VISITOR_TYPES as readonly string[]).includes(value)
}

/**
 * The identities of one session that do not rotate, cookie id first.
 *
 * Empty for a cookieless anonymous session — the case every read reports as
 * `unknown`. The first-seen view in migration 0035 spells the same rule in
 * SQL, and `tests/migration/visitor-first-seen.test.ts` holds the two together.
 */
export function stableVisitorIdentities(session: {
  readonly anonymousId: string
  readonly userId: string
}): readonly string[] {
  const identities: string[] = []
  if (session.anonymousId.startsWith(STABLE_VISITOR_PREFIX)) identities.push(session.anonymousId)
  if (session.userId !== '') identities.push(session.userId)
  return identities
}

/**
 * What ONE session says about its visitor over a range — the first half of
 * the rule, executable. The visitor's type is `classifyVisitor` over what all
 * of their sessions in the range say.
 *
 * `firstSeenMs` answers for one identity, `undefined` when none is on record.
 * An identity with no record cannot have been seen before the range, so the
 * session in hand is its first and the visitor is new.
 */
export function classifyVisitorType(input: {
  readonly identities: readonly string[]
  readonly firstSeenMs: (identity: string) => number | undefined
  readonly rangeFromMs: number
}): VisitorType {
  if (input.identities.length === 0) return 'unknown'
  const seenBefore = input.identities.some((identity) => {
    const firstSeen = input.firstSeenMs(identity)
    return firstSeen !== undefined && firstSeen < input.rangeFromMs
  })
  return seenBefore ? 'returning' : 'new'
}

const VISITOR_TYPE_STRENGTH: Record<VisitorType, number> = { unknown: 0, new: 1, returning: 2 }

/**
 * A visitor's type over a range, from what each of their sessions in the
 * range says (`classifyVisitorType`): the strongest of them, returning over
 * new over unknown.
 *
 * Sessions of one visitor can disagree in exactly one way that matters. An
 * account signs in for the first time in the range on a cookie that was here
 * before, and again on a browser that was not: the second session, by itself,
 * knows nobody, and the visitor did come back. New against unknown cannot
 * disagree in practice -- a visitor is one user hash or one anonymous id, and
 * that id is stable on every session or on none -- and the order is given
 * anyway so the function is total.
 */
export function classifyVisitor(sessionTypes: readonly VisitorType[]): VisitorType {
  let strongest: VisitorType = 'unknown'
  for (const type of sessionTypes) {
    if (VISITOR_TYPE_STRENGTH[type] > VISITOR_TYPE_STRENGTH[strongest]) strongest = type
  }
  return strongest
}
