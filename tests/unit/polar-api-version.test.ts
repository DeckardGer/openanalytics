import { createPolarRevenueAdapter } from '@openanalytics/integrations'
import { describe, expect, it } from 'vitest'

/**
 * Polar answers a request that names no API version with its newest one, and
 * on 2027-01-11 that becomes `2027-01`. Every payload shape this adapter reads
 * was taken from `2026-10`, so every request names it: a version Polar moves
 * to by itself is a change nobody reviewed.
 */
function recording() {
  const headers: Headers[] = []
  const client = createPolarRevenueAdapter(async (_input, init) => {
    headers.push(new Headers(init?.headers))
    return new Response(
      JSON.stringify({ items: [], pagination: { total_count: 0, max_page: 1 } }),
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      },
    )
  })
  return { client, headers }
}

describe('the Polar adapter', () => {
  it('names the API version it was written against when it checks a token', async () => {
    const { client, headers } = recording()
    await client.verifyCredential('polar_oat_test')
    expect(headers[0]?.get('polar-version')).toBe('2026-10')
  })

  it('names it on every list read', async () => {
    const { client, headers } = recording()
    await client.listObjects('polar_oat_test', 'charges', {
      cursor: null,
      windowStart: new Date('2026-07-01T00:00:00.000Z'),
      windowEnd: new Date('2026-08-01T00:00:00.000Z'),
      pageSize: 100,
    })
    expect(headers.length).toBeGreaterThan(0)
    for (const sent of headers) expect(sent.get('polar-version')).toBe('2026-10')
  })
})
