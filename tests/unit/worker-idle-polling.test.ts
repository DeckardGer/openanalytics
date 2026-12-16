import { createCredentialVault, type TelegramBotClient } from '@openanalytics/integrations'
import { createCapturedLogger } from '@openanalytics/testkit'
import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  startAlertsDelivery,
  type AlertsDeliveryStore,
} from '../../apps/worker/src/alerts/deliver.ts'
import {
  createTelegramPoller,
  type TelegramLinkStore,
} from '../../apps/worker/src/alerts/telegram-link.ts'
import { startIdleBackoffLoop } from '../../apps/worker/src/idle-backoff.ts'
import {
  startLifecycleProjection,
  type LifecycleProjectionDeps,
  type LifecycleProjectionResult,
} from '../../apps/worker/src/revenue/project-lifecycle.ts'

/**
 * What the worker asks Postgres while there is nothing to do.
 *
 * A self-hosted install is one small box, and most of the time most of its
 * loops have no work. Measured before this file existed: a worker with no
 * alert pending, no Telegram bot and no payment provider sent Postgres 243
 * statements a minute, 82 of them from three loops asking "anything yet?" at
 * a fixed interval. A loop now waits longer after each turn that found
 * nothing and goes back to its short wait the moment it finds work.
 */

const SECOND = 1_000
const MINUTE = 60 * SECOND

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('an idle-backoff loop', () => {
  it('steps its wait up while turns find nothing, and holds at the last step', async () => {
    const at: number[] = []
    const started = Date.now()
    const loop = startIdleBackoffLoop({
      delaysMs: [5 * SECOND, 15 * SECOND, 30 * SECOND],
      tick: async () => {
        at.push((Date.now() - started) / SECOND)
        return await Promise.resolve(false)
      },
    })
    await vi.advanceTimersByTimeAsync(2 * MINUTE)
    // 5 s to the first turn, 15 s after one empty turn, then 30 s for good.
    expect(at).toEqual([5, 20, 50, 80, 110])
    await loop.stop()
  })

  it('goes back to the short wait after a turn that found work', async () => {
    const at: number[] = []
    const started = Date.now()
    let work = false
    const loop = startIdleBackoffLoop({
      delaysMs: [5 * SECOND, 15 * SECOND, 30 * SECOND],
      tick: async () => {
        at.push((Date.now() - started) / SECOND)
        const found = work
        work = false
        return await Promise.resolve(found)
      },
    })
    await vi.advanceTimersByTimeAsync(60 * SECOND)
    expect(at).toEqual([5, 20, 50])
    work = true
    await vi.advanceTimersByTimeAsync(60 * SECOND)
    // 80: found work. 85: the short wait, and nothing. Then the steps again.
    expect(at).toEqual([5, 20, 50, 80, 85, 100])
    await loop.stop()
  })

  it('runs at once when woken, without a second turn on top of a running one', async () => {
    let turns = 0
    let release: (() => void) | undefined
    const loop = startIdleBackoffLoop({
      delaysMs: [5 * SECOND, 30 * SECOND],
      tick: async () => {
        turns += 1
        if (turns === 2) {
          await new Promise<void>((resolve) => {
            release = resolve
          })
        }
        return false
      },
    })
    await vi.advanceTimersByTimeAsync(5 * SECOND)
    expect(turns).toBe(1)
    // Deep in a 30 s wait: a wake does not wait it out.
    loop.wake()
    await vi.advanceTimersByTimeAsync(0)
    expect(turns).toBe(2)
    // Woken twice while that turn is still running: one more turn, not two,
    // and never two at once.
    loop.wake()
    loop.wake()
    await vi.advanceTimersByTimeAsync(SECOND)
    expect(turns).toBe(2)
    release?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(turns).toBe(3)
    await loop.stop()
  })

  it('counts a turn that threw as one that found nothing, and keeps going', async () => {
    let turns = 0
    const errors: unknown[] = []
    const loop = startIdleBackoffLoop({
      delaysMs: [5 * SECOND, 30 * SECOND],
      tick: async () => {
        turns += 1
        throw new Error('database is away')
      },
      onError: (err) => errors.push(err),
    })
    await vi.advanceTimersByTimeAsync(70 * SECOND)
    // 5, 35, 65: a failing database is not asked every five seconds either.
    expect(turns).toBe(3)
    expect(errors).toHaveLength(3)
    await loop.stop()
  })

  it('takes no turn after it is stopped, and waits for the one in flight', async () => {
    let turns = 0
    let release: (() => void) | undefined
    const loop = startIdleBackoffLoop({
      delaysMs: [5 * SECOND],
      tick: async () => {
        turns += 1
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return true
      },
    })
    await vi.advanceTimersByTimeAsync(5 * SECOND)
    let stopped = false
    const stopping = loop.stop().then(() => {
      stopped = true
    })
    await vi.advanceTimersByTimeAsync(100)
    expect(stopped).toBe(false)
    release?.()
    await vi.advanceTimersByTimeAsync(100)
    await stopping
    expect(stopped).toBe(true)
    loop.wake()
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(turns).toBe(1)
  })
})

const vault = createCredentialVault(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
)

function idleDeliveryStore() {
  const calls = { reclaim: 0, claim: 0 }
  const store: AlertsDeliveryStore = {
    reclaim: async () => {
      calls.reclaim += 1
      return await Promise.resolve(0)
    },
    claim: async () => {
      calls.claim += 1
      return await Promise.resolve(null)
    },
    settle: async () => await Promise.resolve(true),
    recipients: async () => await Promise.resolve([]),
    enqueueEmail: async () => await Promise.resolve(true),
    replaceSecret: async () => {},
    coolBotDown: async () => {},
  }
  return { store, calls }
}

describe('the alert delivery loop with nothing to deliver', () => {
  const start = (store: AlertsDeliveryStore) =>
    startAlertsDelivery({
      store,
      vault,
      telegram: async () => await Promise.resolve(null),
      webhook: (async () => await Promise.resolve({ ok: true, status: 200 })) as never,
      logger: createCapturedLogger().logger,
      appBaseUrl: 'https://app.example.com',
    })

  it('asks for a delivery twice a minute, not twelve times, once it has been idle', async () => {
    const { store, calls } = idleDeliveryStore()
    const loop = start(store)
    await vi.advanceTimersByTimeAsync(MINUTE)
    // 5, 20, 50.
    expect(calls.claim).toBe(3)
    await vi.advanceTimersByTimeAsync(10 * MINUTE)
    expect(calls.claim).toBe(3 + 20)
    await loop.stop()
  })

  it('reclaims expired leases about once a minute, not on every turn', async () => {
    const { store, calls } = idleDeliveryStore()
    const loop = start(store)
    await vi.advanceTimersByTimeAsync(10 * MINUTE + 5 * SECOND)
    // On the first turn, then on the first turn at least a minute after the
    // last: every other 30 s turn.
    expect(calls.reclaim).toBeGreaterThanOrEqual(9)
    expect(calls.reclaim).toBeLessThanOrEqual(11)
    expect(calls.claim).toBeGreaterThan(calls.reclaim)
    await loop.stop()
  })

  it('looks at once when woken, however long it has been idle', async () => {
    const { store, calls } = idleDeliveryStore()
    const loop = start(store)
    await vi.advanceTimersByTimeAsync(3 * MINUTE)
    const before = calls.claim
    loop.wake()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.claim).toBe(before + 1)
    await loop.stop()
  })
})

function idleLinkStore(pending: () => boolean) {
  const calls = { hasPending: 0 }
  const store: TelegramLinkStore = {
    hasPending: async () => {
      calls.hasPending += 1
      return await Promise.resolve(pending())
    },
    complete: async () => await Promise.resolve({ ok: false, reason: 'unknown' } as never),
    siteName: async () => await Promise.resolve(null),
    telegramChannels: async () => await Promise.resolve([]),
    replaceSecret: async () => {},
    acquireLease: async () => await Promise.resolve({ offset: null, offsetUpdatedAt: null }),
    saveOffset: async () => await Promise.resolve(true),
    releaseLease: async () => {},
  }
  return { store, calls }
}

describe('the Telegram connect poller with nothing to connect', () => {
  const client: TelegramBotClient = {
    getMe: async () => await Promise.resolve({ ok: true, bot: { id: '1', username: 'oa_bot' } }),
    getUpdates: async () => await Promise.resolve({ ok: true, updates: [] }),
    sendMessage: async () => await Promise.resolve({ ok: true }),
  }
  const bot = { client, username: 'oa_bot', botId: '700000001', source: 'stored' as const }

  it('does not ask Postgres for a code while the deployment has no bot', async () => {
    const { store, calls } = idleLinkStore(() => false)
    let resolved = 0
    const poller = createTelegramPoller({
      store,
      vault,
      telegram: async () => {
        resolved += 1
        return await Promise.resolve(null)
      },
      logger: createCapturedLogger().logger,
    })
    for (let i = 0; i < 3; i += 1) {
      // A link cannot be created without a bot, so there is nothing to find:
      // only the bot is asked about, every thirty seconds.
      expect(await poller.turn()).toMatchObject({ outcome: 'no_bot', waitMs: 30 * SECOND })
    }
    expect(resolved).toBe(3)
    expect(calls.hasPending).toBe(0)
  })

  it('starts looking for a code once a bot is there, and stops asking about the bot', async () => {
    const { store, calls } = idleLinkStore(() => false)
    let configured = false
    let resolved = 0
    const poller = createTelegramPoller({
      store,
      vault,
      telegram: async () => {
        resolved += 1
        return await Promise.resolve(configured ? bot : null)
      },
      logger: createCapturedLogger().logger,
    })
    expect((await poller.turn()).outcome).toBe('no_bot')
    configured = true
    expect((await poller.turn()).outcome).toBe('idle')
    expect((await poller.turn()).outcome).toBe('idle')
    expect(calls.hasPending).toBe(2)
    // Once to find no bot, once to find it. Idle turns after that ask only
    // whether a code is waiting.
    expect(resolved).toBe(2)
  })

  it('checks for a code less often the longer none has been waiting, and promptly again after one', async () => {
    let pending = false
    const { store } = idleLinkStore(() => pending)
    const poller = createTelegramPoller({
      store,
      vault,
      telegram: async () => await Promise.resolve(bot),
      logger: createCapturedLogger().logger,
    })
    const waits: number[] = []
    for (let i = 0; i < 5; i += 1) waits.push((await poller.turn()).waitMs / SECOND)
    expect(waits).toEqual([5, 10, 15, 15, 15])
    pending = true
    expect((await poller.turn()).outcome).toBe('polled')
    pending = false
    expect((await poller.turn()).waitMs).toBe(5 * SECOND)
  })
})

describe('the subscription lifecycle projection with nothing to project', () => {
  const NOTHING: LifecycleProjectionResult = {
    sites: 0,
    lifecycleRows: 0,
    invoiceRows: 0,
    failed: 0,
  }
  const deps = {
    logger: createCapturedLogger().logger,
    metrics: { increment: () => {}, gauge: () => {} },
  } as unknown as LifecycleProjectionDeps

  it('asks which sites have something every two minutes, not every thirty seconds, once idle', async () => {
    const at: number[] = []
    const started = Date.now()
    const loop = startLifecycleProjection(deps, async () => {
      at.push((Date.now() - started) / SECOND)
      return await Promise.resolve(NOTHING)
    })
    await vi.advanceTimersByTimeAsync(10 * MINUTE)
    // 30 s, then 60 s, then 120 s apart.
    expect(at).toEqual([30, 90, 210, 330, 450, 570])
    await loop.stop()
  })

  it('is back to thirty seconds while there are sites to project', async () => {
    const at: number[] = []
    const started = Date.now()
    let sites = 0
    const loop = startLifecycleProjection(deps, async () => {
      at.push((Date.now() - started) / SECOND)
      return await Promise.resolve({ ...NOTHING, sites })
    })
    await vi.advanceTimersByTimeAsync(4 * MINUTE)
    expect(at).toEqual([30, 90, 210])
    sites = 1
    await vi.advanceTimersByTimeAsync(3 * MINUTE - 10 * SECOND)
    expect(at).toEqual([30, 90, 210, 330, 360, 390])
    await loop.stop()
  })
})
