import { aggregatePresenceSnapshot } from '@openanalytics/redis'
import { expect, it } from 'vitest'
import { toPrivateSnapshot, toPublicSnapshot } from '../../apps/realtime/src/snapshot.ts'

const generatedAt = new Date('2026-07-24T12:00:00.000Z')
const meta = {
  last_seen_ms: String(generatedAt.getTime()),
  country: 'AU',
  city: 'Perth',
  lat: '-32',
  lng: '115.9',
}
const presence = aggregatePresenceSnapshot({
  activeVisitors: 1,
  truncated: false,
  entries: [meta],
  present: [{ visitorId: 'visitor', meta }],
})

it('includes the visitor’s city and approximate location in every private snapshot', () => {
  expect(toPrivateSnapshot(presence, generatedAt).present[0]).toMatchObject({
    city: 'Perth',
    lat: -32,
    lng: 115.9,
  })
})

it('keeps the public snapshot count-only even when presence has a location', () => {
  expect(toPublicSnapshot(presence, generatedAt)).toStrictEqual({
    type: 'snapshot',
    generated_at: generatedAt.toISOString(),
    active_visitors: 1,
  })
})
