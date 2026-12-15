"use client";

import * as React from "react";
import { LIVE_API, mentionSettings } from "@/lib/api";
import { useSiteSummary } from "@/components/dashboard/site-summary-context";
import { setMentionsAvailable } from "@/components/dashboard/mentions-availability-store";

export {
  readMentionsAvailable,
  setMentionsAvailable,
  useMentionsAvailable,
  visibleTabs,
} from "@/components/dashboard/mentions-availability-store";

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
