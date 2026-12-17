import { describe, expect, it } from 'vitest'
import { matchedVia } from '../../apps/api/src/analytics/service.ts'

/**
 * The API narrows the stored `matched_via` to the contract's vocabulary and
 * falls back to `none` for a value it does not know. A renewal that inherited
 * its subscription's attribution is stored as `subscription`, and it must reach
 * the transactions list as that rather than as an unmatched payment.
 */
describe('matched_via on the wire', () => {
  it('keeps every value the matcher writes, subscription included', () => {
    for (const value of [
      'conversion_event',
      'client_reference',
      'customer_identity',
      'subscription',
      'import',
    ] as const) {
      expect(matchedVia(value)).toBe(value)
    }
  })

  it('reads an empty join or an unknown value as none', () => {
    expect(matchedVia('')).toBe('none')
    expect(matchedVia('ip_guess')).toBe('none')
  })
})
