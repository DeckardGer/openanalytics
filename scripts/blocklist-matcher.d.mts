/** See `blocklist-matcher.mjs`. */
export interface Rule {
  readonly raw: string
  readonly source: string
  readonly exception: boolean
  readonly important: boolean
  readonly literals: readonly string[]
  readonly regexSource?: string
}

export interface ParsedList {
  readonly rules: Rule[]
  readonly unsupported: Map<string, number>
}

export interface BlockRequest {
  readonly url: string
  readonly pageUrl: string
  readonly type: string
  readonly method?: string
}

export interface Verdict {
  readonly blocked: boolean
  /** Every block rule that still applies after exceptions, in no set order. */
  readonly surviving: readonly Rule[]
  /** Every block rule that matched, before exceptions. */
  readonly matched: readonly Rule[]
  /** The exception that lifted the ordinary blocks, if one matched. */
  readonly exception: Rule | null
}

export interface Engine {
  readonly size: number
  evaluate(request: BlockRequest): Verdict
}

export function siteOf(hostname: string): string
export function parseRule(text: string, source?: string): Rule | { unsupported: string } | null
export function parseList(text: string, source: string): ParsedList
export function createEngine(lists: readonly ParsedList[]): Engine
