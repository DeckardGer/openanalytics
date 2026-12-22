import type { RealtimeAction, RealtimeFeedEvent } from "@openanalytics/contracts";
import { trackerEventLabel } from "@/lib/outbound-links";

/**
 * What visitors are doing right now, as one list.
 *
 * The stream sends page views and actions (the site's events and goals) apart,
 * because other screens read page history out of the first. People do both in
 * one sitting, so the globe shows them in the order they happened.
 */
export type LiveActivity = {
  id: string;
  visitor: string;
  at: string;
  kind: "view" | "action";
  /** The path of a view, the event's name in words for an action. */
  label: string;
  /** The page an action happened on, when it named one. */
  path: string | null;
};

type LiveSnapshot = {
  events?: readonly Pick<
    RealtimeFeedEvent,
    "event_id" | "visitor" | "occurred_at" | "path"
  >[];
  actions?: readonly RealtimeAction[];
};

/** Newest first. */
export function liveActivity(snapshot: LiveSnapshot | null): LiveActivity[] {
  if (snapshot === null) return [];
  const views = (snapshot.events ?? []).map((event): LiveActivity => ({
    id: event.event_id,
    visitor: event.visitor,
    at: event.occurred_at,
    kind: "view",
    label: event.path,
    path: event.path,
  }));
  const actions = (snapshot.actions ?? []).map((action): LiveActivity => ({
    id: action.event_id,
    visitor: action.visitor,
    at: action.occurred_at,
    kind: "action",
    label: trackerEventLabel(action.name) ?? action.name,
    path: action.path,
  }));
  return [...views, ...actions].sort(
    (a, b) => Date.parse(b.at) - Date.parse(a.at)
  );
}

/**
 * The newest thing each visitor has done that was not on the screen before.
 *
 * `seen` is null until the first snapshot has been drawn: what is already on
 * the feed when the globe opens happened before anyone was looking, and
 * announcing all of it at once would say otherwise.
 */
export function newActivity(
  activity: readonly LiveActivity[],
  seen: ReadonlySet<string> | null
): Map<string, LiveActivity> {
  const fresh = new Map<string, LiveActivity>();
  if (seen === null) return fresh;
  for (const item of activity) {
    if (!seen.has(item.id) && !fresh.has(item.visitor)) {
      fresh.set(item.visitor, item);
    }
  }
  return fresh;
}
