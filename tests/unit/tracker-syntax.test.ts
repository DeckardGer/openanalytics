import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { spreadInOptionalChain } from '../../scripts/tracker-syntax.mjs'

/**
 * The tracker bundle keeps `?.` as written although its targets include Chrome
 * and Edge 80, which esbuild would otherwise lower it for. That is only sound
 * while the bundle never spreads arguments into a call inside an optional
 * chain — the one form those versions get wrong (compat-table: "spread
 * parameters after optional chaining", Chrome 91). The build refuses such a
 * bundle; these tests pin that the refusal sees every spelling of it and
 * nothing else.
 */

describe('spreadInOptionalChain', () => {
  it.each([
    // The compat-table subtest, case by case.
    'fn?.(...[], 1)',
    'fn?.(...[], ...[])',
    'o.method?.(...[], 1)',
    'n?.method(...[], 1)',
    // Shapes a text pattern would miss.
    'o?.a.b(...x)',
    'o?.[k](...x)',
    'a?.b(c, ...d)',
    'a?.b(f(x), ...d)',
    'a?.b(c).d(...e)',
    'var t=function(){return u?.v(w,...x)}',
  ])('finds %s', (code) => {
    expect(spreadInOptionalChain(code)).not.toBeNull()
  })

  it.each([
    'a?.b(c)',
    'f(...x)',
    'a?.b; f(...x)',
    // A rest parameter is not a spread argument.
    'function g(...x) { return a?.b(c) }',
    // Parenthesised, the chain ends before the call.
    '(a?.b)(...x)',
  ])('accepts %s', (code) => {
    expect(spreadInOptionalChain(code)).toBeNull()
  })

  it('is what the build checks, in the build that relies on it', () => {
    const script = readFileSync(
      join(import.meta.dirname, '..', '..', 'scripts', 'build-tracker.mjs'),
      'utf8',
    )
    expect(script).toContain("supported: { 'optional-chain': true }")
    expect(script).toContain('spreadInOptionalChain(output.text)')
  })
})
