/**
 * Pinned date ranges: which of the range menu's entries a person keeps at
 * the top, in their own order, and whether the menu shows only those.
 *
 * Remembered per user and per site id, in this browser (`localStorage`). The
 * account's server-side preferences (`/v1/me/preferences`) hold one column,
 * the timezone, and are not a general store; a layout preference for one
 * menu does not justify building one, and the cost of the local choice is
 * only that a second browser starts unpinned.
 *
 * The keys are the menu's own interval keys, kept as plain strings here so
 * this module stays free of the screen code; `parsePinnedRanges` drops any
 * key the menu does not know, so a renamed or removed interval cannot leave a
 * pin behind that renders nothing.
 */

export type PinnedRanges = {
  /** Pinned interval keys, in the order they show. */
  readonly pinned: readonly string[];
  /** Whether the menu shows only the pinned ranges, with "More" for the rest. */
  readonly collapsed: boolean;
};

export const NO_PINS: PinnedRanges = { pinned: [], collapsed: false };

/** Per user and per site id (never the slug, which a rename changes). */
export function pinnedRangesKey(userId: string, siteId: string): string {
  return `oa:pinned-ranges:v1:${userId}:${siteId}`;
}

/** A stored entry, or nothing pinned when it is missing, corrupt or foreign. */
export function parsePinnedRanges(
  raw: string | null,
  known: readonly string[]
): PinnedRanges {
  if (raw === null) return NO_PINS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return NO_PINS;
  }
  if (typeof parsed !== "object" || parsed === null) return NO_PINS;
  const { pinned, collapsed } = parsed as {
    pinned?: unknown;
    collapsed?: unknown;
  };
  if (!Array.isArray(pinned)) return NO_PINS;
  const keys: string[] = [];
  for (const key of pinned) {
    if (typeof key === "string" && known.includes(key) && !keys.includes(key)) {
      keys.push(key);
    }
  }
  if (keys.length === 0) return NO_PINS;
  return { pinned: keys, collapsed: collapsed === true };
}

/** Pins at the end of the pinned order, or unpins. */
export function togglePin(prefs: PinnedRanges, key: string): PinnedRanges {
  const pinned = prefs.pinned.includes(key)
    ? prefs.pinned.filter((entry) => entry !== key)
    : [...prefs.pinned, key];
  // Collapsed means "pinned only": with nothing pinned that would be an
  // empty menu, so the last unpin also expands it.
  return { pinned, collapsed: pinned.length > 0 && prefs.collapsed };
}

/**
 * Moves a pinned range one place up (`-1`) or down (`1`). Unchanged — the
 * same object — when it is not pinned or is already at that end.
 */
export function movePin(
  prefs: PinnedRanges,
  key: string,
  delta: -1 | 1
): PinnedRanges {
  const from = prefs.pinned.indexOf(key);
  const to = from + delta;
  if (from === -1 || to < 0 || to >= prefs.pinned.length) return prefs;
  const pinned = [...prefs.pinned];
  pinned[from] = pinned[to];
  pinned[to] = key;
  return { ...prefs, pinned };
}

export function setCollapsed(
  prefs: PinnedRanges,
  collapsed: boolean
): PinnedRanges {
  return { ...prefs, collapsed: collapsed && prefs.pinned.length > 0 };
}

/**
 * The menu's two groups: the pinned ranges in their pinned order, then the
 * rest in the menu's own order. Only what this screen offers: a pin for a
 * range the screen withholds (the public board has no "All time") is skipped,
 * not drawn as a row that cannot be served.
 */
export function arrangeRanges<T extends { readonly key: string }>(
  offered: readonly T[],
  prefs: PinnedRanges
): { pinned: T[]; rest: T[] } {
  const pinned: T[] = [];
  for (const key of prefs.pinned) {
    const range = offered.find((entry) => entry.key === key);
    if (range) pinned.push(range);
  }
  const rest = offered.filter((entry) => !prefs.pinned.includes(entry.key));
  return { pinned, rest };
}
