import type { FunnelDefinition } from "@/lib/api";

type FunnelParameters = Pick<FunnelDefinition, "steps" | "window_ms" | "scope">;

/**
 * What the funnels screen sends to `GET .../analytics/funnel` for a saved
 * definition: its stored parameters, and the screen's session filter when one
 * is on. Filtered, the funnel is computed over the events of the visits the
 * filter selects; with none, it is the funnel over every visit, exactly the
 * request it always was (no `filters` at all, not an empty one).
 */
export function funnelReadInput(
  def: FunnelParameters,
  filters: string | undefined
): {
  steps: string[];
  window_ms: number;
  scope: FunnelDefinition["scope"];
  filters?: string;
} {
  return {
    steps: [...def.steps],
    window_ms: def.window_ms,
    scope: def.scope,
    ...(filters ? { filters } : {}),
  };
}

/**
 * The request's identity: the funnel, the window it is read over (both
 * endpoints and the zone they were cut in), and the filter set. A new range,
 * a timezone change or a new filter set is a new read.
 */
export function funnelReadKey(
  siteId: string,
  funnelId: string,
  range: { from: string; to: string; timezone: string },
  filters: string | undefined
): string {
  return [
    siteId,
    funnelId,
    range.from,
    range.to,
    range.timezone,
    filters ?? "",
  ].join("|");
}

/**
 * The longest range the funnel read computes synchronously, filtered or not
 * (`MAX_FUNNEL_RANGE_MS` on the server): a funnel is ordered steps over the
 * raw events, never a rollup. A longer range is refused, so the screen does
 * not send one; it offers the last 90 days instead.
 */
export const FUNNEL_MAX_RANGE_DAYS = 92;

export function funnelRangeTooLong(range: { from: string; to: string }): boolean {
  return (
    Date.parse(range.to) - Date.parse(range.from) >
    FUNNEL_MAX_RANGE_DAYS * 86_400_000
  );
}

/**
 * The picked range as the end of a sentence ("Nothing entered this funnel
 * ..."). Keyed by the range menu's interval keys; an unknown key reads as
 * "in this period" rather than naming a window the read did not cover.
 */
const PERIOD_PHRASES: Record<string, string> = {
  today: "today",
  yesterday: "yesterday",
  "24h": "in the last 24 hours",
  "7d": "in the last 7 days",
  "30d": "in the last 30 days",
  "90d": "in the last 90 days",
  "6mo": "in the last 6 months",
  "12mo": "in the last 12 months",
  all: "since the site began",
};

export function funnelPeriodPhrase(interval: string): string {
  return PERIOD_PHRASES[interval] ?? "in this period";
}
