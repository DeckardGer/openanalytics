import { sanitizeUrl } from '@openanalytics/domain'
import {
  DATAFAST_ALIAS_EVENT,
  OUTBOUND_LINK_EVENT,
  type ClientEvent,
  type EventBatch,
  type PersistedEvent,
} from '@openanalytics/contracts'
import { REALTIME_FEED_WINDOW_MS, type LiveAction } from '@openanalytics/redis'

/**
 * Shared realtime-presence derivation for both ingest paths.
 *
 * The historical batch and the heartbeat both feed presence, and both must send
 * the *same* sanitized page they would persist — a path with no fragment, no
 * credentials and no sensitive query keys (docs snapshot 02 §11, §17). Deriving
 * it in one place keeps the two paths from drifting, and keeps a raw URL out of
 * the realtime store.
 */

/**
 * The sanitized `{ path, title? }` a presence touch carries, or `null` when the
 * page is absent or unparseable. Only the path is stored — the realtime snapshot
 * groups by path, never by the full URL.
 */
export function presencePageFrom(
  page: { url: string; title?: string | undefined } | undefined,
  redactQueryKeys: readonly string[],
): { path: string; title?: string } | null {
  if (page === undefined) return null
  const sanitized = sanitizeUrl(page.url, { redactQueryKeys })
  if (sanitized === null) return null
  return page.title === undefined
    ? { path: sanitized.path }
    : { path: sanitized.path, title: page.title }
}

/**
 * The page a batch's presence touch should reflect: the last page_view by
 * `occurred_at`, breaking a tie toward later array order.
 *
 * A batch may carry several pageviews (a burst flushed together); the visitor's
 * current page is the newest of them. Ties break toward the later array position
 * because that is the order the client produced them in — the last one it built
 * is the one it is on.
 *
 * The index comes back with the event because the caller needs the batch-parallel
 * arrays at the same position — the validated `occurred_at` and whether the
 * enqueue actually accepted this event rather than recognising a retry.
 */
export function lastPageViewOf(batch: EventBatch): { event: ClientEvent; index: number } | null {
  let chosen: { event: ClientEvent; index: number } | null = null
  let chosenAt = Number.NEGATIVE_INFINITY
  batch.events.forEach((event, index) => {
    if (event.type !== 'page_view') return
    const at = Date.parse(event.occurred_at)
    // `>=` so an equal timestamp later in the array wins the tie.
    if (at >= chosenAt) {
      chosen = { event, index }
      chosenAt = at
    }
  })
  return chosen
}

/** Actions one request may put on the live feed. A backfill of a hundred events
 * is not a hundred things happening now. */
const MAX_ACTIONS_PER_REQUEST = 10

/**
 * The live activity feed's entry for an event, or null when it has none.
 *
 * The site's own events and goals, and links that leave the site. The tracker's
 * other events are measurements rather than something a person did (a scroll
 * depth, a checkout reference), and the DataFast alias is plumbing.
 *
 * Built from the persisted envelope, so the name and page are the sanitized ones
 * the reports show. Properties stay behind.
 */
function liveActionOf(event: PersistedEvent, visitorId: string): LiveAction | null {
  const { name } = event
  if ((event.type !== 'custom_event' && event.type !== 'conversion') || name === null) return null
  if (name.startsWith('oa:') ? name !== OUTBOUND_LINK_EVENT : name === DATAFAST_ALIAS_EVENT) {
    return null
  }
  return {
    eventId: event.event_id,
    occurredAt: new Date(event.occurred_at),
    visitorId,
    name,
    path: event.page?.path ?? null,
  }
}

/**
 * The newest actions of a request, oldest first.
 *
 * Only what happened within the feed's own window: an offline tab's queue or a
 * server's late batch is accepted for a day, and is not news.
 */
export function liveActionsOf(
  events: readonly { readonly event: PersistedEvent; readonly visitorId: string }[],
  at: Date,
): LiveAction[] {
  return events
    .flatMap(({ event, visitorId }) => liveActionOf(event, visitorId) ?? [])
    .filter((action) => at.getTime() - action.occurredAt.getTime() < REALTIME_FEED_WINDOW_MS)
    .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())
    .slice(-MAX_ACTIONS_PER_REQUEST)
}
