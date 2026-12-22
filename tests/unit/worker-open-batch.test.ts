import { loadPolicy } from '@openanalytics/domain'
import { describe, expect, it } from 'vitest'
import { OpenBatch } from '../../apps/worker/src/ingest/batcher.ts'

describe('the open batch', () => {
  it('never asks for a blocking read of 0 ms, which waits forever', () => {
    const policy = loadPolicy({})
    let now = 0
    const batch = new OpenBatch(policy, () => new Date(now))
    expect(batch.blockMsBudget()).toBe(policy.WORKER_BATCH_MAX_FLUSH_MS)

    batch.add([{ id: '1-0', payload: '{}' } as never])
    now = policy.WORKER_BATCH_MAX_FLUSH_MS - 1
    expect(batch.blockMsBudget()).toBe(1)
    // The deadline passes between the last flush decision and this read.
    for (const late of [0, 1, 500]) {
      now = policy.WORKER_BATCH_MAX_FLUSH_MS + late
      expect(batch.blockMsBudget()).toBeGreaterThan(0)
      expect(batch.shouldFlush(false).flush).toBe(true)
    }
  })
})
