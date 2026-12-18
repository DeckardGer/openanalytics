import { describe, expect, it, vi } from 'vitest'
import {
  review,
  parseCommand,
  checkTimezone,
  checkCutover,
} from '../../apps/worker/src/imports/import-file.ts'

const stage = [
  '--site',
  'store',
  '--provider',
  'datafast',
  '--file',
  '/tmp/data.zip',
  '--cutover',
  '2025-02-01',
]
const id = '22222222-2222-4222-8222-222222222222'
describe('server import', () => {
  it('reviews only totals, without identifiers', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      review(
        {
          id: 'private-run',
          provider: 'datafast',
          state: 'ready_for_review',
          summary: {
            date_range: { from: '2024-01-01', to: '2024-01-31' },
            proposed_cutover_date: '2024-02-01',
            total_rows: 3,
            reports: {},
            warnings: [],
            emails_to_file: 1,
            payments_to_credit: 2,
            crawler_history: { days: 31, requests: 76, crawlers: 4 },
          },
        },
        id,
      )
      const output = log.mock.calls.flat().join(' ')
      expect(output).toContain('emails to file 1')
      expect(output).toContain('payments to credit 2')
      expect(output).toContain('76 requests from 4 crawlers across 31 days')
      expect(output).not.toContain(id)
      expect(output).not.toContain('private-run')
    } finally {
      log.mockRestore()
    }
  })
  it('requires a separate run-scoped publish or rollback', () => {
    expect(parseCommand(stage)).toMatchObject({ action: 'stage' })
    expect(() => parseCommand([...stage, '--publish', id])).toThrow()
    expect(() => parseCommand(['--site', 'store', '--publish', id, '--rollback', id])).toThrow()
    expect(parseCommand(['--site', 'store', '--publish', id])).toMatchObject({
      action: 'publish',
      runId: id,
    })
    expect(parseCommand(['--site', 'store', '--rollback', id])).toMatchObject({
      action: 'rollback',
      runId: id,
    })
    expect(() => parseCommand([...stage, '--cutover', '2025-02-30'])).toThrow()
  })
  it('requires explicit timezone confirmation for legacy files and never overrides metadata', () => {
    expect(() => checkTimezone('', undefined, 'UTC')).toThrow(/--timezone/)
    expect(() => checkTimezone('OpenAnalytics-Timezone: America/New_York', 'UTC', 'UTC')).toThrow(
      /timezone/,
    )
    expect(() => checkTimezone('', 'Asia/Tokyo', 'UTC')).toThrow(/timezone/)
    checkTimezone('', 'UTC', 'UTC')
  })
  it('allows partial overlap but prevents an empty history, a gap, or hiding live days', () => {
    const range = { from: '2025-01-01', to: '2025-01-31' }
    checkCutover('2025-02-01', null, range)
    checkCutover('2025-01-15', null, range)
    expect(() => checkCutover('2025-01-01', null, range)).toThrow(/cutover/)
    expect(() => checkCutover('2025-02-02', null, range)).toThrow(/cutover/)
    expect(() => checkCutover('2025-02-01', new Date('2025-01-30'), range)).toThrow(/live/)
  })
})
