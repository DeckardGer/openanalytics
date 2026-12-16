import { describe, expect, it } from 'vitest'
import { revenueBackfillWindowStart } from '../../apps/worker/src/jobs/revenue-backfill.ts'

/**
 * The backfill's window start. The worker's re-normalization sweep asks for a
 * re-list of a Polar credential whose stored subscription orders lack a field
 * the adapter now reads, and names the oldest such order: the walk has to reach it even when
 * it is older than the connect-time window.
 */
describe('revenueBackfillWindowStart', () => {
  const NOW = Date.parse('2026-12-16T00:00:00Z')
  const DAY = 86_400_000

  it('is the policy window when the job asks for nothing', () => {
    expect(
      revenueBackfillWindowStart({ nowMs: NOW, backfillDays: 90, renormalizeFrom: undefined }),
    ).toEqual(new Date(NOW - 90 * DAY))
  })

  it('reaches back to an order older than the policy window', () => {
    expect(
      revenueBackfillWindowStart({
        nowMs: NOW,
        backfillDays: 90,
        renormalizeFrom: '2025-11-03T08:30:00Z',
      }),
    ).toEqual(new Date('2025-11-03T08:30:00Z'))
  })

  it('never narrows the window, and ignores what is not an instant', () => {
    for (const renormalizeFrom of ['2026-12-01T00:00:00Z', 'yesterday', 42, null, {}]) {
      expect(revenueBackfillWindowStart({ nowMs: NOW, backfillDays: 90, renormalizeFrom })).toEqual(
        new Date(NOW - 90 * DAY),
      )
    }
  })
})
