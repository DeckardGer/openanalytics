"use client";

import * as React from "react";
import { ApiErrorPanel } from "@/components/dashboard/api-error";
import { SearchConsoleSettingsForm } from "@/components/dashboard/search-console-settings-form";
import { SettingsPanel } from "@/components/dashboard/settings-panel";
import { SkeletonBar, SkeletonReveal } from "@/components/ui/skeleton-reveal";
import { useApiResource } from "@/hooks/use-api-resource";
import {
  ApiError,
  LIVE_API,
  searchConsole,
  type SearchConsoleConnectionState,
  type SearchConsoleProperties,
  type SiteSummary,
} from "@/lib/api";
import { mockSearchConsoleConnection, mockSearchConsoleProperties } from "@/lib/mock";
import { canManageSearchConsole, parseCallbackOutcome } from "@/lib/search-console";
import { useAction } from "@/lib/use-api";

/**
 * Settings → Integrations → Google Search Console (Postgres 0053).
 *
 * **Drawn only where the deployment offers it.** Without the operator's
 * Google OAuth client every route answers `404`, and the panel is then not
 * drawn at all rather than offering a button that cannot work.
 *
 * **Owner-only.** Anyone else's read of the connection would be a `403`, so
 * for them the panel is not drawn at all; the overview card is theirs.
 *
 * Connecting leaves the dashboard for Google's consent screen; the API's
 * callback sends the browser back here with `?search_console=` naming the
 * outcome, which the panel shows once.
 */
export function SearchConsolePanel({ site }: { site: SiteSummary }) {
  const canManage = canManageSearchConsole(site.role);
  // Read after mount, from the URL the OAuth callback sent the owner back to,
  // rather than through `useSearchParams`, which would need a Suspense
  // boundary around the whole settings board.
  const [outcome, setOutcome] = React.useState<ReturnType<typeof parseCallbackOutcome>>(null);
  React.useEffect(() => {
    // A microtask hop keeps the state write out of the effect body, as the
    // tab bar and the globe do: a synchronous setState here cascades renders.
    const read = parseCallbackOutcome(new URLSearchParams(window.location.search).get("search_console"));
    void Promise.resolve().then(() => setOutcome(read));
  }, []);
  const [version, setVersion] = React.useState(0);
  /** The deployment does not offer Search Console: draw nothing. */
  const [unavailable, setUnavailable] = React.useState(false);

  const load = React.useCallback(async (): Promise<SearchConsoleConnectionState> => {
    void version;
    if (!LIVE_API) return mockSearchConsoleConnection();
    // Not drawn for them (below), so no request that is bound to be refused.
    if (!canManage) return { status: "not_connected" };
    try {
      return await searchConsole.state(site.site_id);
    } catch (raised) {
      if (raised instanceof ApiError && raised.status === 404) {
        setUnavailable(true);
        return { status: "not_connected" };
      }
      throw raised;
    }
  }, [canManage, site.site_id, version]);
  const resource = useApiResource(load);

  const [properties, setProperties] = React.useState<SearchConsoleProperties | null>(null);
  const loadProperties = useAction(async () => {
    if (!LIVE_API) {
      setProperties(mockSearchConsoleProperties());
      return;
    }
    setProperties(await searchConsole.properties(site.site_id));
  });

  const connect = useAction(async () => {
    if (!LIVE_API) return;
    const { authorization_url } = await searchConsole.authorize(site.site_id);
    window.location.assign(authorization_url);
  });

  const select = useAction(async (property: string) => {
    if (!LIVE_API) return;
    await searchConsole.selectProperty(site.site_id, property);
    setProperties(null);
    setVersion((n) => n + 1);
  });

  const disconnect = useAction(async () => {
    if (!LIVE_API) return;
    try {
      await searchConsole.disconnect(site.site_id);
    } catch (raised) {
      // Already gone is the state this button exists to reach.
      if (!(raised instanceof ApiError && raised.status === 404)) throw raised;
    }
    setProperties(null);
    setVersion((n) => n + 1);
  });

  const runLoadProperties = loadProperties.run;
  const onLoadProperties = React.useCallback(() => {
    void runLoadProperties();
  }, [runLoadProperties]);

  // Not drawn for anyone but the owner: their read of the connection would
  // be a 403, so the panel could not even tell whether this deployment offers
  // Search Console, and a sentence about an integration that may not exist
  // here would be the "UI hidden unless configured" rule broken. The overview
  // card is theirs to read.
  if (unavailable || !canManage) return null;
  const state = resource.status === "ready" ? resource.data : null;

  return (
    <SettingsPanel title="Google Search Console">
      <SkeletonReveal
        ready={resource.status !== "loading"}
        skeleton={
          <div className="flex flex-col gap-3 p-5">
            <SkeletonBar className="h-10 w-full rounded-lg" />
            <SkeletonBar className="h-4 w-40 rounded-md" />
          </div>
        }
      >
        {resource.status === "error" ? (
          <ApiErrorPanel error={resource.error} onRetry={resource.retry} />
        ) : state ? (
          <SearchConsoleSettingsForm
            busy={connect.busy || select.busy || disconnect.busy || loadProperties.busy}
            canManage={canManage}
            error={connect.error ?? select.error ?? disconnect.error ?? loadProperties.error}
            onConnect={() => void connect.run()}
            onDisconnect={() => void disconnect.run()}
            onLoadProperties={onLoadProperties}
            onSelectProperty={(property) => void select.run(property)}
            outcome={outcome}
            properties={properties}
            state={state}
          />
        ) : null}
      </SkeletonReveal>
    </SettingsPanel>
  );
}
