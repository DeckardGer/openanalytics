import type { ServiceEnv } from '@openanalytics/domain'
import type * as Integrations from '@openanalytics/integrations'
import type { ProcessEmailOutboxDeps } from '@openanalytics/integrations'
import type { Database } from '@openanalytics/postgres'
import { createCapturedLogger } from '@openanalytics/testkit'
import { describe, expect, it, vi } from 'vitest'

/**
 * `ALERTS_ENABLED=false` stops the evaluator and the delivery drain, and the
 * email drain is the third place an alert can still leave from: mail already
 * in the outbox. The drain hands the switch to the outbox processor, which
 * ends those messages instead of sending them.
 */

const seen: ProcessEmailOutboxDeps[] = []

vi.mock('@openanalytics/integrations', async (importOriginal) => {
  const actual = await importOriginal<typeof Integrations>()
  return {
    ...actual,
    processEmailOutbox: async (deps: ProcessEmailOutboxDeps) => {
      seen.push(deps)
      return { claimed: 0, delivered: 0, failed: 0 }
    },
  }
})

const { startEmailDrain } = await import('../../apps/worker/src/email-drain.ts')

async function tickOnce(env: Record<string, unknown>): Promise<ProcessEmailOutboxDeps> {
  seen.length = 0
  const drain = startEmailDrain({
    db: {} as Database,
    env: env as unknown as ServiceEnv<'worker'>,
    logger: createCapturedLogger().logger,
  })
  await drain.stop()
  expect(seen).toHaveLength(1)
  return seen[0]!
}

describe('the email drain and the alerts kill switch', () => {
  it('tells the outbox that alerts are off', async () => {
    expect((await tickOnce({ ALERTS_ENABLED: false })).alertsEnabled).toBe(false)
  })

  it('and that they are on', async () => {
    expect((await tickOnce({ ALERTS_ENABLED: true })).alertsEnabled).toBe(true)
  })
})
