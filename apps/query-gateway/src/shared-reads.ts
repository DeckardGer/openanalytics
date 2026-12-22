import { abandoned, type DoorSlot } from './limits.ts'

/**
 * One execution for identical reads that are in flight together.
 *
 * The query cache only helps a request that arrives after another has
 * finished. A dashboard's cards arrive at once: each asks for the freshness
 * watermark, and every filtered revenue card asks what the filter left out, so
 * the same statement ran several times side by side and each copy slowed the
 * others. The first request runs the read; the rest wait for its answer.
 *
 * This holds nothing once the read settles, so it is not a cache and applies to
 * uncacheable operations too: every answer comes from a read that was still
 * running when it was asked for.
 */
export class SharedReads<T> {
  readonly #running = new Map<string, Promise<T>>()

  /**
   * Runs `read`, or waits for the identical one already running.
   *
   * A read stops when the caller that started it hangs up. That is no answer
   * for the others, so one of them starts it again rather than failing.
   */
  async run(
    key: string,
    signal: AbortSignal,
    read: () => Promise<T>,
    /** Put down while waiting for another's read, as a queued read does. */
    doorSlot?: DoorSlot,
  ): Promise<{ readonly value: T; readonly shared: boolean }> {
    for (;;) {
      const running = this.#running.get(key)
      if (running === undefined)
        return { value: await this.#start(key, signal, read), shared: false }
      doorSlot?.leave()
      try {
        return { value: await unlessAborted(running, signal), shared: true }
      } catch (error) {
        if (signal.aborted || !(error instanceof StarterLeft)) throw error
      } finally {
        doorSlot?.rejoin()
      }
    }
  }

  async #start(key: string, signal: AbortSignal, read: () => Promise<T>): Promise<T> {
    const result = read()
    const offered = result.then(
      (value) => {
        this.#running.delete(key)
        return value
      },
      (error: unknown) => {
        this.#running.delete(key)
        throw signal.aborted ? new StarterLeft() : error
      },
    )
    // With nobody waiting, a failure is the starter's alone to handle.
    offered.catch(() => undefined)
    this.#running.set(key, offered)
    return result
  }
}

/** The caller that started a shared read hung up before it finished. */
class StarterLeft extends Error {}

function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abandoned())
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abandoned())
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}
