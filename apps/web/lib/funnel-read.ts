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

/** The request's identity: a new filter set is a new read. */
export function funnelReadKey(
  siteId: string,
  funnelId: string,
  filters: string | undefined
): string {
  return `${siteId}:${funnelId}:${filters ?? ""}`;
}
