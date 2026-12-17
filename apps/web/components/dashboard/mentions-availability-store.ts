"use client";

import * as React from "react";

/**
 * fork: whether X mentions run on this installation at all.
 *
 * The api reports it as `available` on the mention settings: `false` when the
 * operator set `MENTIONS_ENABLED=false`. The floating tab bar needs it to drop
 * its Mentions tab. A probe on the unblocked screens writes availability
 * here so the bar can also read it when the gate replaces those screens.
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

/** Revenue requires a confirmed owner. Mentions stays until known off. */
export function visibleTabs<T extends { segment: string }>(
  tabs: readonly T[],
  mentionsAvailable: boolean | null,
  owner = false
): readonly T[] {
  const allowed = owner ? tabs : tabs.filter((tab) => tab.segment !== "/revenue");
  if (mentionsAvailable === false) return allowed.filter((tab) => tab.segment !== "/mentions");
  return allowed.length === tabs.length ? tabs : allowed;
}

