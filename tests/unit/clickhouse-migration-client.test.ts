import { fileURLToPath } from 'node:url'
import { createClient } from '@clickhouse/client'
import { migrateClickHouse } from '@openanalytics/clickhouse'
import { createCapturedLogger } from '@openanalytics/testkit'
import { expect, it, vi } from 'vitest'

vi.mock('@clickhouse/client', () => ({
  createClient: vi.fn(() => ({
    command: vi.fn().mockResolvedValue(undefined),
    query: vi.fn().mockResolvedValue({ json: vi.fn().mockResolvedValue([]) }),
    close: vi.fn().mockResolvedValue(undefined),
  })),
}))

it('allows long data migrations and keeps the HTTP connection active during scans', async () => {
  await migrateClickHouse({
    url: 'http://clickhouse.test',
    username: 'migrator',
    password: '',
    database: 'analytics',
    directory: fileURLToPath(new URL('../../packages/clickhouse/migrations/', import.meta.url)),
    logger: createCapturedLogger().logger,
    dryRun: true,
  })
  expect(createClient).toHaveBeenCalledWith(
    expect.objectContaining({
      database: 'analytics',
      request_timeout: 30 * 60 * 1000,
      max_response_headers_size: 1024 * 1024,
      clickhouse_settings: expect.objectContaining({
        send_progress_in_http_headers: 1,
        http_headers_progress_interval_ms: '10000',
      }),
    }),
  )
})
