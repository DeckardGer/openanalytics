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
 * Bounds in-flight queries.
 *
 * Shedding at the door rather than queueing: a request that waits behind a full
 * gateway has already lost its caller's timeout budget, and an unbounded wait
 * queue converts a ClickHouse slowdown into a gateway memory problem. The
 * refusal is a retryable 503 so the caller can back off (docs snapshot 02 §7.2).
 */
export function concurrencyLimit(
  options: ConcurrencyLimitOptions,
): MiddlewareHandler<{ Variables: SignedRequestVariables }> {
  let inFlight = 0

  return async (c, next) => {
    if (inFlight >= options.maxConcurrent) {
      c.get('logger').warn('query_shed', { limit: options.maxConcurrent })
      throw new ApiError('SERVICE_UNAVAILABLE', 'Gateway is at capacity', {
        details: { max_concurrent: options.maxConcurrent },
      })
    }

    inFlight += 1
    try {
      await next()
    } finally {
      inFlight -= 1
    }
  }
}

export interface AdmissionOptions {
  /** How many reads of the class may run at once. */
  readonly maxConcurrent: number
}

export interface Admission {
  /**
   * Run `work` once a slot is free, waiting at most `waitBudgetMs` for one.
   * `work` is told how long it waited, so the caller can charge the wait to
   * the request's own deadline.
   */
  run<T>(waitBudgetMs: number, work: (waitedMs: number) => Promise<T>): Promise<T>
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
 * comment warns about: every waiter is already holding one of the door's
 * slots, so there are never more of them than `QUERY_MAX_CONCURRENCY`, and a
 * waiter that is not admitted inside its budget — the request's own timeout —
 * is refused with the same retryable 503.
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
    async run<T>(waitBudgetMs: number, work: (waitedMs: number) => Promise<T>): Promise<T> {
      const startedAt = performance.now()
      if (running < options.maxConcurrent) {
        running += 1
      } else {
        await new Promise<void>((resolve, reject) => {
          const admit = (): void => {
            clearTimeout(timer)
            resolve()
          }
          const timer = setTimeout(() => {
            const index = waiting.indexOf(admit)
            if (index >= 0) waiting.splice(index, 1)
            reject(
              new ApiError('SERVICE_UNAVAILABLE', 'Gateway is at capacity', {
                details: { max_concurrent: options.maxConcurrent, admission: true },
              }),
            )
          }, waitBudgetMs)
          waiting.push(admit)
        })
      }
      try {
        return await work(performance.now() - startedAt)
      } finally {
        release()
      }
    },
  }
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
): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('query timeout')), timeoutMs)
  return run(controller.signal).finally(() => {
    clearTimeout(timer)
  })
}
