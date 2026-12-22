import type { Redis } from 'ioredis'
import { EVENT_STREAM_DLQ_KEY, EVENT_STREAM_GROUP, EVENT_STREAM_KEY } from './keys.ts'
import { lastDeliveredIdFor, parsePendingSummary } from './consumer.ts'
import type { QueueMaintenance } from './queue.ts'

/**
 * Dead-letter and retention operations on the durable queue (plan Milestone 6
 * items 9 and 10; docs snapshot 05, D-216).
 *
 * Kept apart from the consumer because they answer a different question. The
 * consumer is about delivering an event exactly once; this is about how long the
 * evidence of that delivery is kept, and what happens to a batch that could not
 * be delivered at all.
 */

/**
 * The millisecond timestamp encoded in a stream id.
 *
 * Redis stream ids are `<ms>-<seq>`, which is what lets retention be expressed
 * as a `MINID` trim rather than as a scan: the id *is* the timestamp, so the
 * cutoff is computable without reading a single entry.
 */
export function streamIdTimestampMs(id: string): number | null {
  const [millis] = id.split('-')
  const parsed = Number(millis)
  return Number.isFinite(parsed) ? parsed : null
}

export function minIdFor(before: Date): string {
  return `${before.getTime()}-0`
}

/** Picks the earlier of the retention cutoff and the oldest unfinished entry. */
export function safeTrimMinId(retentionMinId: string, oldestUnfinishedId: string | null): string {
  if (oldestUnfinishedId === null) return retentionMinId
  const retention = streamIdTimestampMs(retentionMinId)
  const unfinished = streamIdTimestampMs(oldestUnfinishedId)
  if (retention === null || unfinished === null) return oldestUnfinishedId
  return unfinished < retention ? oldestUnfinishedId : retentionMinId
}

/**
 * One numeric field out of an `INFO` section reply.
 *
 * `INFO` is a text blob, not a typed reply: `# Memory\r\nused_memory:123\r\n…`.
 * Parsed here rather than with `CONFIG GET` because `INFO memory` already
 * carries both halves of the ratio, and `CONFIG` is the command a managed
 * provider is most likely to have taken away.
 *
 * Anchored to the line start so `used_memory` cannot match `used_memory_rss`,
 * `used_memory_peak` or the dozen other fields that share its prefix — the
 * mistake a substring search makes silently, and with a plausible-looking
 * number.
 */
export function infoFieldValue(info: string, field: string): number | null {
  for (const line of info.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith(`${field}:`)) continue
    const parsed = Number(trimmed.slice(field.length + 1))
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

export interface QueueMaintenanceOptions {
  readonly client: Redis
  readonly streamKey?: string
  readonly groupName?: string
  readonly deadLetterKey?: string
}

export function createQueueMaintenance(options: QueueMaintenanceOptions): QueueMaintenance {
  const { client } = options
  const streamKey = options.streamKey ?? EVENT_STREAM_KEY
  const groupName = options.groupName ?? EVENT_STREAM_GROUP
  const deadLetterKey = options.deadLetterKey ?? EVENT_STREAM_DLQ_KEY

  /**
   * Id of the first entry the consumer group has never delivered, or null when
   * the group has read everything the stream holds.
   */
  const oldestUndeliveredId = async (): Promise<string | null> => {
    const groups = (await client.call('XINFO', 'GROUPS', streamKey)) as unknown[] | null
    const lastDeliveredId = lastDeliveredIdFor(groups, groupName)
    // The group vanishing between XPENDING and XINFO would mean someone is
    // destroying the queue underneath us; treat everything as undelivered
    // rather than reporting a healthy queue.
    const start = lastDeliveredId === null ? '-' : `(${lastDeliveredId}`
    const entries = (await client.call('XRANGE', streamKey, start, '+', 'COUNT', '1')) as
      [string, string[]][] | null
    return entries?.[0]?.[0] ?? null
  }

  return {
    async publishDeadLetter({ batchId, reason, messages }): Promise<number> {
      if (messages.length === 0) return 0

      const pipeline = client.pipeline()
      for (const message of messages) {
        pipeline.call(
          'XADD',
          deadLetterKey,
          '*',
          'batch_id',
          batchId,
          'reason',
          reason,
          'original_id',
          message.id,
          'site_id',
          message.siteId,
          'event_id',
          message.eventId,
          'payload_hash',
          message.payloadHash,
          'accepted_at',
          message.acceptedAt,
          'payload',
          message.payload,
        )
      }
      const replies = await pipeline.exec()
      for (const entry of replies ?? []) {
        const [error] = entry
        if (error) throw error
      }
      return messages.length
    },

    async trimAcked({ before }): Promise<{ trimmed: number; minId: string }> {
      // Unfinished is pending *or* never read. An entry no worker has taken yet
      // is in nobody's pending list, and trimming by age alone deleted it.
      //
      // The undelivered cursor is read FIRST. A worker reads between these two
      // commands, and in the other order entries it took in that gap were in
      // neither answer, so their payloads were trimmed before they were stored.
      // This way they are undelivered in one or pending in the other.
      const undelivered = await oldestUndeliveredId()
      const summary = parsePendingSummary(await client.call('XPENDING', streamKey, groupName))
      // Ids are delivered in order, so anything pending is older.
      const minId = safeTrimMinId(minIdFor(before), summary.minId ?? undelivered)

      // MINID rather than MAXLEN: retention here is an age, and a length cap
      // would discard by volume — so a traffic spike would silently shorten the
      // disaster-replay window exactly when it matters most.
      const trimmed = await client.call('XTRIM', streamKey, 'MINID', minId)
      return { trimmed: Number(trimmed ?? 0), minId }
    },

    async oldestPendingAgeMs(now: Date): Promise<number | null> {
      const summary = parsePendingSummary(await client.call('XPENDING', streamKey, groupName))

      // A pending entry is one already delivered and not yet ACKed. If there is
      // none, the oldest *undelivered* entry still counts as queue age — a
      // stalled worker that stops reading would otherwise look perfectly
      // healthy, which is the outage this metric exists to catch.
      //
      // Undelivered means past the group's last-delivered-id, NOT merely
      // present in the stream: ACKed payloads are retained for days as the
      // disaster-replay window (docs snapshot 05, D-216), so the stream's
      // oldest entry is normally finished work. Measuring from it kept the
      // G-006 alert firing on a fully drained queue.
      const candidate = summary.minId ?? (await oldestUndeliveredId())
      if (candidate === null) return null
      const at = streamIdTimestampMs(candidate)
      return at === null ? null : Math.max(0, now.getTime() - at)
    },

    async memoryUsageRatio(): Promise<number | null> {
      const info = String((await client.call('INFO', 'memory')) ?? '')
      const used = infoFieldValue(info, 'used_memory')
      const max = infoFieldValue(info, 'maxmemory')

      // `maxmemory: 0` is Valkey's "no limit", and there is no ratio to report
      // against infinity. Null, not zero: see the interface docstring.
      if (used === null || max === null || max <= 0) return null
      return used / max
    },
  }
}
