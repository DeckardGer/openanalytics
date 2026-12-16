/**
 * What the overview chart marks on its timeline: posts that mention the site,
 * and the team's notes. Sales are not marked: the revenue bars are the money,
 * and a marker for a sale most days would only crowd them.
 *
 * The loaders take their reads as arguments so the rules about *when* to read
 * are tested without a network. Mentions and notes are readable by every
 * member. The revenue gate the chart's money layers share lives here too:
 * revenue is `revenue:read`, which is owner-only, and needs a connected
 * provider, so an admin or a viewer never sends a revenue request at all (a
 * `403` per page load would be noise in their console and our logs), and an
 * owner without a connection stops after the connection read.
 *
 * Every failure becomes "nothing of that kind". The markers decorate the
 * chart; they never get to break it.
 */

import type {
  AnalyticsRange,
  ChartNote,
  ChartNotesResponse,
  Mention,
  MentionsResponse,
  RevenueConnectionState,
  SiteRole,
} from "./api";

/** One page is enough for markers; 200 is the contract's page maximum. */
export const MARKER_PAGE_LIMIT = 200;

export type ChartMarkerDeps = {
  listMentions: (
    siteId: string,
    range: AnalyticsRange,
    options: { limit: number; signal?: AbortSignal }
  ) => Promise<Pick<MentionsResponse, "items">>;
};

export type ChartMarkerData = {
  mentions: Mention[];
};

/** The connection read the revenue gate asks. */
export type RevenueStateRead = (
  siteId: string,
  options: { signal?: AbortSignal }
) => Promise<RevenueConnectionState>;

/** `revenue:read` is owner-only (the overview's revenue card hides for anyone else). */
export function canReadRevenue(role: SiteRole): boolean {
  return role === "owner";
}

/**
 * The revenue gate every chart layer shares: the member may read revenue
 * (owner only, decided without a request) and a provider is connected. A
 * `disabled` connection keeps its recorded history, which is still real
 * money, so it counts. Throws what the connection read throws; callers turn
 * that into "no layer".
 */
export async function hasRevenueAccess(
  siteId: string,
  role: SiteRole,
  revenueState: RevenueStateRead,
  signal?: AbortSignal
): Promise<boolean> {
  if (!canReadRevenue(role)) return false;
  const state = await revenueState(siteId, { signal });
  return state.status !== "not_connected";
}

async function loadMentions(
  siteId: string,
  range: AnalyticsRange,
  deps: ChartMarkerDeps,
  signal?: AbortSignal
): Promise<Mention[]> {
  try {
    const page = await deps.listMentions(siteId, range, {
      limit: MARKER_PAGE_LIMIT,
      signal,
    });
    return page.items;
  } catch {
    return [];
  }
}

/** The range's mentions. Every member reads them, so there is no gate. */
export async function loadChartMarkers(
  request: { siteId: string; range: AnalyticsRange; signal?: AbortSignal },
  deps: ChartMarkerDeps
): Promise<ChartMarkerData> {
  const { siteId, range, signal } = request;
  return { mentions: await loadMentions(siteId, range, deps, signal) };
}

/**
 * The notes pinned to the chart (migration 0050). Readable by every member,
 * so the read needs no gate; it is its own call rather than part of
 * `loadChartMarkers` because a note written here re-reads the notes alone,
 * not the mentions beside them.
 */
export type ChartNoteDeps = {
  listNotes: (
    siteId: string,
    range: AnalyticsRange,
    options: { signal?: AbortSignal }
  ) => Promise<Pick<ChartNotesResponse, "items">>;
};

/** The range's notes; a failed read is no notes, never a broken chart. */
export async function loadChartNotes(
  request: { siteId: string; range: AnalyticsRange; signal?: AbortSignal },
  deps: ChartNoteDeps
): Promise<ChartNote[]> {
  try {
    const page = await deps.listNotes(request.siteId, request.range, { signal: request.signal });
    return page.items;
  } catch {
    return [];
  }
}

/** How long one connection read answers for, per site. */
const REVENUE_STATE_TTL_MS = 60_000;

/**
 * One connection read per site, shared by every layer that needs the revenue
 * gate (the chart's revenue bars and the breakdown cards' revenue column),
 * instead of one read per layer on every range change.
 *
 * The read is sent without a caller's abort signal: it is shared, and one
 * caller leaving must not cancel it for the other. A failed read is not kept,
 * and an answer expires after a minute, so a provider connected in another
 * tab or on the integrations page shows up on the next range change rather
 * than on the next page load.
 */
export function sharedRevenueState(
  read: RevenueStateRead,
  options: { ttlMs?: number; now?: () => number } = {}
): RevenueStateRead {
  const ttlMs = options.ttlMs ?? REVENUE_STATE_TTL_MS;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { at: number; pending: Promise<RevenueConnectionState> }>();
  return (siteId) => {
    const cached = cache.get(siteId);
    if (cached && now() - cached.at < ttlMs) return cached.pending;
    const pending = read(siteId, {}).catch((raised: unknown) => {
      if (cache.get(siteId)?.pending === pending) cache.delete(siteId);
      throw raised;
    });
    cache.set(siteId, { at: now(), pending });
    return pending;
  };
}

/**
 * Everything the overview chart's legend can hide: the two marker kinds and
 * the revenue bars. One list in one stored value, so the bars and then the
 * notes joined without a new key.
 */
export type OverviewChartLayer = "mention" | "note" | "revenue";

/**
 * The legend's stored value, a JSON array of hidden layers. Entries this
 * build does not know are dropped, and anything unreadable hides nothing: a
 * `"sale"` saved while sales were a layer reads as nothing, and a build that
 * predates notes reads a saved `"note"` as nothing.
 */
export function parseHiddenLayers(raw: string): OverviewChartLayer[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (kind): kind is OverviewChartLayer =>
        kind === "mention" || kind === "note" || kind === "revenue"
    );
  } catch {
    return [];
  }
}
