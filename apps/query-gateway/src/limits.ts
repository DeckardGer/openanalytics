import { ApiError } from '@openanalytics/contracts'
import type { MiddlewareHandler } from 'hono'
import type { SignedRequestVariables } from './auth.ts'

/**
 * Request limits required by docs snapshot 04, Milestone 1 item 2.
 *
 * Body size lives with the body reader in `auth.ts`, because the cap has to
 * apply before the bytes are hashed. The rest is here.
 *
 * Rate limiting is deliberately **not** given a default. G-005 in
 * docs snapshot 05 is an open GATE covering rate-limit values and windows, and
 * AGENTS.md forbids a gate value appearing as an invented default. The mechanism
 * is implemented and configurable, and stays disabled until the gate closes with
 * an ADR — concurrency, timeout and body size carry the load until then.
 */

export interface ConcurrencyLimitOptions {
  readonly maxConcurrent: number
}

/**
 * A request's hold on the door limit, which it can put down while it waits.
 *
 * A read queued behind its admission class is not running anything: it is a
 * parked promise. Counting it against the door let one page's own burst of
 * heavy reads fill the door with waiters and refuse the same page's ordinary
 * cards, so the route puts the slot down while it waits and picks it up again
 * when admitted. Picking it up is not checked against the limit — the class's
 * own limit already admitted it — so the door can run over by at most the sum
 * of the class limits, which are small by design.
 */
export interface DoorSlot {
  leave(): void
  rejoin(): void
}

export interface DoorVariables extends SignedRequestVariables {
  doorSlot: DoorSlot
}

/**
 * Bounds in-flight queries.
 *
 * Shedding at the door rather than queueing: a request that waits behind a full
 * gateway has already lost its caller's timeout budget, and an unbounded wait
 * queue converts a ClickHouse slowdown into a gateway memory problem. The
 * refusal is a retryable 503 so the caller can back off (docs snapshot 02 §7.2).
 *
 * A request that its caller abandons gives its slot back as soon as its read
 * stops, which the route arranges by aborting the read with the request.
 */
export function concurrencyLimit(
  options: ConcurrencyLimitOptions,
): MiddlewareHandler<{ Variables: DoorVariables }> {
  let inFlight = 0

  return async (c, next) => {
    if (inFlight >= options.maxConcurrent) {
      c.get('logger').warn('query_shed', { limit: options.maxConcurrent })
      throw new ApiError('SERVICE_UNAVAILABLE', 'Gateway is at capacity', {
        details: { max_concurrent: options.maxConcurrent },
      })
    }

    inFlight += 1
    let held = true
    const slot: DoorSlot = {
      leave() {
        if (!held) return
        held = false
        inFlight -= 1
      },
      rejoin() {
        if (held) return
        held = true
        inFlight += 1
      },
    }
    c.set('doorSlot', slot)
    try {
      await next()
    } finally {
      slot.leave()
    }
  }
}

export interface AdmissionOptions {
  /** How many reads of the class may run at once. */
  readonly maxConcurrent: number
  /**
   * How many may wait. A waiter holds no door slot (`DoorSlot`), so this is
   * what keeps the queue bounded; one past it is refused at once.
   */
  readonly maxWaiting?: number
}

export interface AdmissionRunOptions {
  /** The caller's own signal: a waiter whose caller went away leaves the queue. */
  readonly signal?: AbortSignal
  /** Put down while waiting, picked up when admitted. */
  readonly doorSlot?: DoorSlot
}

export interface Admission {
  /**
   * Run `work` once a slot is free, waiting at most `waitBudgetMs` for one.
   * `work` is told how long it waited, so the caller can charge the wait to
   * the request's own deadline.
   */
  run<T>(
    waitBudgetMs: number,
    work: (waitedMs: number) => Promise<T>,
    options?: AdmissionRunOptions,
  ): Promise<T>
  /** In flight and waiting, for a log line or a test. */
  readonly depth: () => { readonly running: number; readonly waiting: number }
}

/**
 * Admission for one class of expensive read: a few at a time, the rest wait.
 *
 * The door limit above sheds, and this does not, for a reason: the reads of
 * one class arrive together. A dashboard filtered by visitor type asks for a
 * dozen of them in one burst and nothing retries a 503, so shedding the tenth
 * would blank a card that would have been answered a second later. They are
 * queued in arrival order instead.
 *
 * The queue cannot grow without bound, which is what the door limit's own
 * comment warns about: it holds at most `maxWaiting` (the gateway passes
 * `QUERY_MAX_CONCURRENCY`), a waiter that is not admitted inside its budget —
 * the request's own timeout — is refused with the same retryable 503, and a
 * waiter whose caller has gone away leaves at once. A waiter does not hold a
 * door slot while it waits (`DoorSlot`): a page's own burst of heavy reads
 * would otherwise refuse the same page's ordinary cards.
 */
export function createAdmission(options: AdmissionOptions): Admission {
  let running = 0
  const waiting: (() => void)[] = []

  // A finished read hands its slot straight to the longest waiter, without
  // the count dipping in between: a waiter resumes a tick later, and a read
  // arriving in that tick would otherwise take the slot as well.
  const release = (): void => {
    const next = waiting.shift()
    if (next === undefined) running -= 1
    else next()
  }

  return {
    depth: () => ({ running, waiting: waiting.length }),
    async run<T>(
      waitBudgetMs: number,
      work: (waitedMs: number) => Promise<T>,
      runOptions: AdmissionRunOptions = {},
    ): Promise<T> {
      const startedAt = performance.now()
      const { signal, doorSlot } = runOptions
      if (signal?.aborted) throw abandoned()
      if (running < options.maxConcurrent) {
        running += 1
      } else if (waiting.length >= (options.maxWaiting ?? Number.POSITIVE_INFINITY)) {
        throw atCapacity()
      } else {
        doorSlot?.leave()
        try {
          await new Promise<void>((resolve, reject) => {
            const leave = (): void => {
              clearTimeout(timer)
              signal?.removeEventListener('abort', onAbort)
              const index = waiting.indexOf(admit)
              if (index >= 0) waiting.splice(index, 1)
            }
            const admit = (): void => {
              leave()
              resolve()
            }
            const onAbort = (): void => {
              leave()
              reject(abandoned())
            }
            const timer = setTimeout(() => {
              leave()
              reject(atCapacity())
            }, waitBudgetMs)
            signal?.addEventListener('abort', onAbort, { once: true })
            waiting.push(admit)
          })
        } finally {
          doorSlot?.rejoin()
        }
      }
      try {
        return await work(performance.now() - startedAt)
      } finally {
        release()
      }
    },
  }

  function atCapacity(): ApiError {
    return new ApiError('SERVICE_UNAVAILABLE', 'Gateway is at capacity', {
      details: { max_concurrent: options.maxConcurrent, admission: true },
    })
  }
}

/** The error a read whose caller went away settles with; nobody reads it. */
export function abandoned(): Error {
  const error = new Error('the caller went away')
  error.name = 'AbortError'
  return error
}

export interface RateLimitOptions {
  readonly requestsPerMinute: number
  readonly now?: () => number
}

/**
 * Fixed-window limiter, keyed by signing key ID.
 *
 * Only constructed when a limit is configured. In-process state is enough for
 * one gateway instance; a multi-instance limit needs the shared `realtime-cache`
 * store named in G-005, which is also where the fail-open behaviour that gate
 * asks about will be decided.
 */
export function rateLimit(
  options: RateLimitOptions,
): MiddlewareHandler<{ Variables: SignedRequestVariables }> {
  const now = options.now ?? Date.now
  const windows = new Map<string, { windowStart: number; count: number }>()

  return async (c, next) => {
    const key = c.get('signingKeyId')
    const at = now()
    const windowStart = at - (at % 60_000)
    const current = windows.get(key)

    if (current === undefined || current.windowStart !== windowStart) {
      windows.set(key, { windowStart, count: 1 })
    } else if (current.count >= options.requestsPerMinute) {
      throw new ApiError('RATE_LIMITED', 'Too many gateway requests', {
        details: { limit_per_minute: options.requestsPerMinute },
      })
    } else {
      current.count += 1
    }

    await next()
  }
}

/**
 * Per-request deadline.
 *
 * The signal is handed to the ClickHouse reader rather than raced against it: a
 * `Promise.race` would resolve the request while the query kept running, which
 * is how a timeout turns into an unbounded pile of abandoned server-side work.
 */
export function withTimeout<T>(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
  /** The caller's own signal: a read nobody is waiting for stops with it. */
  caller?: AbortSignal,
): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('query timeout')), timeoutMs)
  const signal = caller ? AbortSignal.any([controller.signal, caller]) : controller.signal
  return run(signal).finally(() => {
    clearTimeout(timer)
  })
}
