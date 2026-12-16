import { ApiError } from '@openanalytics/contracts'
import { createServiceMetadata, type Metrics } from '@openanalytics/observability'
import { createServiceApp } from '@openanalytics/observability/hono'
import { createCapturedLogger } from '@openanalytics/testkit'
import { describe, expect, it } from 'vitest'

/**
 * A request the browser gave up on (a filter changed, a page left) stops its
 * gateway calls, and the api answers a caller that is already gone. That is
 * the system working, not failing: it must not be logged as a failed request
 * with a stack, nor counted in `http_errors`, where a dashboard's ordinary
 * filter clicks would read as a 5xx rate.
 */
function app() {
  const captured = createCapturedLogger()
  const counted: string[] = []
  const metrics = {
    increment: (name: string) => counted.push(name),
    gauge: () => {},
  } as unknown as Metrics
  const service = createServiceMetadata({ name: 'api', version: '0.0.0-test', environment: 'test' })
  const hono = createServiceApp({ service, logger: captured.logger, metrics })
  hono.get('/abandoned', () => {
    throw new ApiError('SERVICE_UNAVAILABLE', 'The request was abandoned', {
      details: { operation: 'analytics.overview_day', abandoned: true },
    })
  })
  hono.get('/unavailable', () => {
    throw new ApiError('SERVICE_UNAVAILABLE', 'The analytics service rejected the request')
  })
  return { hono, captured, counted }
}

describe('a request its caller abandoned', () => {
  it('answers 499, is not counted as a server error, and logs one quiet line', async () => {
    const { hono, captured, counted } = app()
    const response = await hono.request('/abandoned')
    expect(response.status).toBe(499)
    expect(counted).not.toContain('http_errors')
    expect(captured.find('request_failed')).toHaveLength(0)
    const [line] = captured.find('request_abandoned')
    expect(line).toMatchObject({ level: 'info', operation: 'analytics.overview_day' })
    expect(JSON.stringify(line)).not.toContain('stack')
  })

  it('leaves a real outage a 503 that is counted and logged', async () => {
    const { hono, captured, counted } = app()
    const response = await hono.request('/unavailable')
    expect(response.status).toBe(503)
    expect(counted).toContain('http_errors')
    expect(captured.find('request_failed')).toHaveLength(1)
  })
})
