import {
  BATCH_DELAY_MS,
  MAX_BATCH_BYTES,
  MAX_EVENTS_PER_BATCH,
  TRACKER_SCHEMA_VERSION,
} from './constants.ts'
import type { RetryQueue } from './storage.ts'
import type { HeartbeatBody, TrackerContext, TrackerEvent } from './types.ts'

/**
 * Batching and delivery.
 *
 * Docs snapshot 02 §7.3 and §11: a small client batch, `sendBeacon` on the way
 * out, and a bounded retry queue behind both. Two rules shape everything here:
 *
 * - A historical event is either delivered or kept for a bounded retry. It is
 *   never silently dropped because a request failed.
 * - A heartbeat is neither. It is realtime-only, so a failed heartbeat is
 *   forgotten and the next interval takes over (§7.2) — queueing it would turn a
 *   presence ping into fake history.
 *
 * Requests are sent as `text/plain;charset=UTF-8` containing JSON. That is not
 * cosmetic: `navigator.sendBeacon` cannot set headers, and an
 * `application/json` cross-origin POST triggers a CORS preflight on every
 * batch. The collector reads the body as text either way.
 */

export const INGEST_CONTENT_TYPE = 'text/plain;charset=UTF-8'

export interface TransportDeps {
  readonly visitorId?: () => string | undefined
  readonly blocked?: () => boolean
  readonly waiting?: () => boolean
  readonly collectorUrl: string
  readonly trackingKey: string
  readonly context: TrackerContext
  readonly queue: RetryQueue
  readonly now: () => number
  readonly fetchImpl?: ((url: string, init: RequestInit) => Promise<Response>) | undefined
  readonly beaconImpl?: ((url: string, body: string) => boolean) | undefined
  readonly schedule?: ((task: () => void, delayMs: number) => void) | undefined
  readonly onError?: (reason: string) => void
}

export function endpoint(base: string, path: string): string {
  return base.replace(/\/+$/, '') + path
}

export function createTransport(deps: TransportDeps) {
  const eventsUrl = endpoint(deps.collectorUrl, '/v1/events')
  const heartbeatUrl = endpoint(deps.collectorUrl, '/v1/realtime/heartbeat')

  const schedule =
    deps.schedule ??
    ((task: () => void, delayMs: number) => {
      setTimeout(task, delayMs)
    })

  let buffer: TrackerEvent[] = []
  let flushScheduled = false

  const envelope = (fields: Record<string, unknown>, visitorId?: string): string =>
    JSON.stringify({
      schema_version: TRACKER_SCHEMA_VERSION,
      tracking_key: deps.trackingKey,
      sent_at: new Date(deps.now()).toISOString(),
      client_visitor_id: visitorId,
      ...fields,
    })

  const requeue = (events: readonly TrackerEvent[], reason: string): void => {
    deps.queue.push(events, deps.now())
    deps.onError?.(reason)
  }

  const request = (body: string): RequestInit => ({
    method: 'POST',
    body,
    keepalive: true,
    credentials: 'omit',
    mode: 'cors',
    headers: { 'Content-Type': INGEST_CONTENT_TYPE },
  })

  const post = async (payload: string, events: readonly TrackerEvent[]): Promise<void> => {
    const fetchImpl = deps.fetchImpl
    if (!fetchImpl) {
      requeue(events, 'no_transport')
      return
    }

    try {
      const response = await fetchImpl(eventsUrl, request(payload))

      if (response.ok) return

      // A rejected batch is rejected deterministically: retrying a validation
      // failure or a blocked site forever would only burn the visitor's battery.
      // Rate limiting and server faults are the retryable cases.
      if (response.status === 429 || response.status >= 500) {
        requeue(events, `status_${response.status}`)
        return
      }
      deps.onError?.(`dropped_${response.status}`)
    } catch {
      requeue(events, 'network_error')
    }
  }

  const sendBeacon = (payload: string, events: readonly TrackerEvent[]): void => {
    const beaconImpl = deps.beaconImpl
    if (!beaconImpl) {
      void post(payload, events)
      return
    }
    let delivered = false
    try {
      delivered = beaconImpl(eventsUrl, payload)
    } catch {
      delivered = false
    }
    // A refused beacon (queue full, payload too large) still has to survive the
    // page unload, so it goes back to the durable retry queue.
    if (!delivered) requeue(events, 'beacon_refused')
  }

  const flush = (options: { beacon?: boolean } = {}): void => {
    flushScheduled = false

    // Consent can be withdrawn while a pageview waits for configuration.
    if (deps.blocked?.()) {
      buffer = []
      return
    }
    if (!options.beacon && deps.waiting?.()) return
    // Retry records deliberately carry no visitor token or permission.
    // Send them separately so a subsequent grant cannot identify them.
    const send = (pending: TrackerEvent[], id?: string) => {
      // Reuse the payload we measured. Each slice starts with at most 100
      // events, so even the largest needs at most seven halvings. Visit the
      // left half first to keep send order.
      const deliver = (events: TrackerEvent[]): void => {
        const payload = envelope({ context: deps.context, events }, id)
        if (events.length > 1 && payload.length > MAX_BATCH_BYTES) {
          const middle = Math.ceil(events.length / 2)
          deliver(events.slice(0, middle))
          deliver(events.slice(middle))
        } else if (options.beacon === true) sendBeacon(payload, events)
        else void post(payload, events)
      }
      const count = pending.length
      for (let i = 0; i < count; i += MAX_EVENTS_PER_BATCH) {
        deliver(pending.slice(i, i + MAX_EVENTS_PER_BATCH))
      }
    }
    const queued = deps.queue.take(deps.now())
    const id = buffer.length ? deps.visitorId?.() : undefined
    if (id) {
      send(queued)
      send(buffer, id)
    } else send(queued.concat(buffer))
    buffer = []
  }

  return {
    /**
     * Buffer an event. `immediate` is for the pageview: docs snapshot 02 §7.3
     * asks for the critical pageview to leave at the first opportunity rather
     * than wait for a batching window.
     */
    enqueue(event: TrackerEvent, options: { immediate?: boolean } = {}): void {
      buffer.push(event)

      if (options.immediate === true) {
        flush()
        return
      }
      if (!flushScheduled) {
        flushScheduled = true
        schedule(() => flush(), BATCH_DELAY_MS)
      }
    },

    flush,

    /** Number of events waiting in memory. Used by tests and debug mode. */
    pending(): number {
      return buffer.length
    },

    /**
     * Realtime presence. Separate endpoint, no `event_id`, never queued and
     * never retried (docs snapshot 02 §7.2, D-101: usage weight 0).
     */
    sendHeartbeat(payload: Omit<HeartbeatBody, 'schema_version' | 'tracking_key' | 'sent_at'>) {
      const serialized = envelope(payload, deps.visitorId?.())

      const beaconImpl = deps.beaconImpl
      const fetchImpl = deps.fetchImpl
      try {
        if (beaconImpl) {
          beaconImpl(heartbeatUrl, serialized)
          return
        }
        if (fetchImpl) {
          void fetchImpl(heartbeatUrl, request(serialized)).catch(() => {
            // Realtime only: the next interval is the retry.
          })
        }
      } catch {
        // Same reasoning; a presence ping never becomes history.
      }
    },
  }
}

export type Transport = ReturnType<typeof createTransport>
