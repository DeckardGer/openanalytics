/**
 * A polling loop that asks less often while there is nothing to do.
 *
 * Most of the worker's loops are "is there anything yet?" against Postgres,
 * and on a self-hosted install the answer is no nearly all the time. At a
 * fixed interval that is a steady stream of statements that find nothing: the
 * three loops that now use this sent 82 a minute between them on an install
 * with no alert pending, no Telegram bot and no payment provider.
 *
 * `delaysMs[0]` is the wait after a turn that found work, and before the
 * first turn. Each consecutive turn that finds nothing moves one step along
 * the list, and the last step repeats: `[5s, 15s, 30s]` is 5 s while busy,
 * then 15 s, then 30 s for as long as it stays quiet. The last step is
 * therefore the most a loop adds to the wait for work nobody told it about;
 * `wake()` is for whoever does know.
 *
 * One turn at a time, as the `setInterval` loops this replaces were: a turn
 * that outlasts its wait is not overlapped, and the wait is counted from when
 * it ended.
 */

export interface IdleBackoffLoopOptions {
  /** One turn. True when it found work to do. */
  readonly tick: () => Promise<boolean>
  /** The waits, in milliseconds: after work first, then after each idle turn. */
  readonly delaysMs: readonly [number, ...number[]]
  /**
   * A turn that threw. It counts as one that found nothing, so a database
   * that is away is asked at the idle pace rather than the busy one.
   */
  readonly onError?: (err: unknown) => void
}

export interface IdleBackoffLoop {
  /** Take a turn now (or straight after the one in flight) and start over at the short wait. */
  wake(): void
  /** No further turn starts; resolves once the one in flight has ended. */
  stop(): Promise<void>
}

export function startIdleBackoffLoop(options: IdleBackoffLoopOptions): IdleBackoffLoop {
  const delays = options.delaysMs
  let stopped = false
  let running: Promise<void> | null = null
  let timer: NodeJS.Timeout | null = null
  let idleTurns = 0
  let wokenWhileRunning = false

  const schedule = (delayMs: number): void => {
    if (stopped) return
    timer = setTimeout(() => {
      timer = null
      running = turn()
    }, delayMs)
    // Never the reason the process stays up.
    timer.unref()
  }

  const turn = async (): Promise<void> => {
    let found = false
    try {
      found = await options.tick()
    } catch (err) {
      options.onError?.(err)
    }
    running = null
    if (wokenWhileRunning) {
      wokenWhileRunning = false
      idleTurns = 0
      schedule(0)
      return
    }
    idleTurns = found ? 0 : idleTurns + 1
    schedule(delays[Math.min(idleTurns, delays.length - 1)] as number)
  }

  schedule(delays[0])

  return {
    wake() {
      if (stopped) return
      if (running !== null) {
        wokenWhileRunning = true
        return
      }
      if (timer !== null) clearTimeout(timer)
      idleTurns = 0
      schedule(0)
    },
    async stop() {
      stopped = true
      if (timer !== null) clearTimeout(timer)
      timer = null
      if (running !== null) await running
    },
  }
}
