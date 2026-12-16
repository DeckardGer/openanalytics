/** See `blocklist-check.mjs`. */
import type { Engine, Rule } from './blocklist-matcher.mjs'

export interface PlannedRequest {
  readonly name: string
  readonly url: string
  readonly type: string
  readonly method: string
}

export interface Placement {
  readonly name: string
  readonly page: string
  readonly requests: readonly PlannedRequest[]
}

export interface CheckResult {
  readonly placement: string
  readonly request: string
  readonly url: string
  readonly type: string
  /** Blocked in at least one list set. */
  readonly blocked: boolean
  /** The list sets that block it, by anything. */
  readonly sets: readonly string[]
  /** The list sets in which a rule that names something survives. */
  readonly failingSets: readonly string[]
  /** Every surviving rule, as `raw  [list]`, sorted. */
  readonly rules: readonly string[]
  readonly failing: boolean
}

export const LISTS: readonly { name: string; url: string; license: string }[]
export const LIST_SETS: readonly { name: string; lists: readonly string[] }[]
export function placements(contract: {
  TRACKER_ENDPOINTS: { script: string; events: string; heartbeat: string; config: string }
  FIRST_PARTY_PROXY: { defaultPrefix: string; scriptName: string }
}): Placement[]
export function isNameless(rule: Rule): boolean
export function evaluate(
  engines: readonly { name: string; engine: Engine }[],
  placements: readonly Placement[],
): CheckResult[]
