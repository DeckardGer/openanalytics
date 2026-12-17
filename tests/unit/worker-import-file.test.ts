import { describe, expect, it } from 'vitest'
import {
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
