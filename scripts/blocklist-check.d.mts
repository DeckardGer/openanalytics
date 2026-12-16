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
  readonly blocked: boolean
  readonly rule: string | null
  readonly exception: string | null
  readonly failing: boolean
}

export const LISTS: readonly { name: string; url: string; license: string }[]
export function placements(contract: {
  TRACKER_ENDPOINTS: { script: string; events: string; heartbeat: string; config: string }
  FIRST_PARTY_PROXY: { defaultPrefix: string; scriptName: string }
}): Placement[]
export function isNameless(rule: Rule): boolean
export function evaluate(engine: Engine, placements: readonly Placement[]): CheckResult[]
