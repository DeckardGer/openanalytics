"use client";

import * as React from "react";
import { LIVE_API, mentionSettings } from "@/lib/api";
import { useSiteSummary } from "@/components/dashboard/site-summary-context";

/**
 * fork: whether X mentions run on this installation at all.
 *
 * The api reports it as `available` on the mention settings: `false` when the
 * operator set `MENTIONS_ENABLED=false`. The floating tab bar needs it to drop
 * its Mentions tab, but it sits outside the lifecycle gate that knows the
 * site, so — like the globe's selection — it travels through a tiny external
 * store: a probe inside the gate reads it and writes it here.
 *
 * `null` means "not known yet". The tab stays until a read says otherwise, so
 * the bar never shows a tab, hides it and shows it again on a slow read.
 */
let available: boolean | null = null;
const listeners = new Set<() => void>();

export function subscribeMentionsAvailable(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => listeners.delete(onChange);
}

export function readMentionsAvailable(): boolean | null {
  return available;
}

export function readMentionsAvailableServer(): boolean | null {
  return null;
}

export function setMentionsAvailable(next: boolean | null): void {
  if (next === available) return;
  available = next;
  for (const listener of listeners) listener();
}

export function useMentionsAvailable(): boolean | null {
  return React.useSyncExternalStore(
    subscribeMentionsAvailable,
    readMentionsAvailable,
    readMentionsAvailableServer
  );
}

/** The tabs to draw: everything, minus Mentions once it is known to be off. */
export function visibleTabs<T extends { segment: string }>(
  tabs: readonly T[],
  mentionsAvailable: boolean | null
): readonly T[] {
  if (mentionsAvailable !== false) return tabs;
  return tabs.filter((tab) => tab.segment !== "/mentions");
}

/**
 * Mounted inside the lifecycle gate, where the site is known: one settings
 * read per site, written to the store. A failed read leaves it unknown, which
 * keeps the tab — the Mentions screen then says what is wrong itself.
 */
export function MentionsAvailabilityProbe() {
  const { site } = useSiteSummary();
  const siteId = site?.site_id ?? null;
  React.useEffect(() => {
    if (siteId === null || !LIVE_API) return;
    let cancelled = false;
    mentionSettings.get(siteId).then(
      (settings) => {
        if (!cancelled) setMentionsAvailable(settings.available);
      },
      () => {}
    );
    return () => {
      cancelled = true;
    };
  }, [siteId]);
  return null;
}
