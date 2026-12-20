"use client";

import * as React from "react";
import { Switch } from "@/components/ui/switch";
import { ApiErrorPanel } from "@/components/dashboard/api-error";
import {
  ExclusionsForm,
  ExclusionsViewerNotice,
} from "@/components/dashboard/exclusions-form";
import { CustomerEmailsPanel } from "@/components/dashboard/customer-emails-panel";
import { VisitorIdentityChoice } from "@/components/dashboard/visitor-identity";
import { SettingsPanel } from "@/components/dashboard/settings-panel";
import {
  TrackingFeaturesForm,
  TrackingFeaturesSkeleton,
  TrackingFeaturesViewerNotice,
} from "@/components/dashboard/tracking-features";
import { SkeletonBar, SkeletonReveal } from "@/components/ui/skeleton-reveal";
import { useApiResource } from "@/hooks/use-api-resource";
import {
  ingestSettings,
  LIVE_API,
  type SiteIngestSettings,
  type SiteSummary,
  type UpdateSiteIngestSettings,
} from "@/lib/api";
import { canEditExclusions, type ExclusionLists } from "@/lib/exclusions";
import { mockIngestSettings } from "@/lib/mock";
import { applyTrackingPatch } from "@/lib/tracking-features";
import { useAction } from "@/lib/use-api";

/**
 * Settings → General → Exclusions: addresses, pages, countries and hosts
 * whose visits the site does not count. The collector drops them before
 * anything is stored; this block is where the lists are kept.
 *
 * It sits under Project settings because it is the same kind of decision as
 * the origin allowlist there — which traffic this site's numbers are made
 * of — even though it is stored with the ingest settings rather than the site.
 *
 * Every add and remove saves the moment it is made, like the mention terms,
 * and is reflected only once the server confirms. The server replaces all
 * four lists on each write, so each save sends the whole set.
 */
export function IngestSettingsPanels({
  site,
  revealed,
}: {
  site: SiteSummary;
  /** The tab's shared reveal gate, so this card does not land on its own. */
  revealed: boolean;
}) {
  const canEdit = canEditExclusions(site.role);

  // The same owner/admin capability covers every panel. Keep one settings
  // read and serialize saves so an older response cannot undo a newer one.
  if (canEdit) {
    return (
      <IngestEditor
        key={site.site_id}
        revealed={revealed}
        siteId={site.site_id}
      />
    );
  }
  // The read is owner/admin too, so a viewer is told what these are rather
  // than shown values nobody fetched.
  return (
    <>
      <SettingsPanel title="Tracking features">
        <SkeletonReveal ready={revealed} skeleton={<TrackingFeaturesSkeleton />}>
          <TrackingFeaturesViewerNotice />
        </SkeletonReveal>
      </SettingsPanel>
      <SettingsPanel title="Exclusions">
        <SkeletonReveal ready={revealed} skeleton={<ExclusionsSkeleton />}>
          <ExclusionsViewerNotice />
        </SkeletonReveal>
      </SettingsPanel>
    </>
  );
}

function IngestEditor({
  siteId,
  revealed,
}: {
  siteId: string;
  revealed: boolean;
}) {
  const load = React.useCallback(async (): Promise<SiteIngestSettings> => {
    if (!LIVE_API) return mockIngestSettings();
    return ingestSettings.get(siteId);
  }, [siteId]);
  const resource = useApiResource(load);

  /** The last confirmed write, standing in front of the read it replaced. */
  const [confirmed, setConfirmed] = React.useState<SiteIngestSettings | null>(
    null
  );
  const settings =
    confirmed ?? (resource.status === "ready" ? resource.data : null);

  const identity = useAction(
    async (visitor_identity: SiteIngestSettings["visitor_identity"]) => {
      if (!settings) return;
      const next = LIVE_API
        ? await ingestSettings.update(siteId, { visitor_identity })
        : { ...settings, visitor_identity };
      setConfirmed(next);
    }
  );

  const tracking = useAction(async (patch: UpdateSiteIngestSettings) => {
    if (!settings) return;
    const next = LIVE_API
      ? await ingestSettings.update(siteId, patch)
      : applyTrackingPatch(settings, patch);
    setConfirmed(next);
  });

  const emails = useAction(async (customer_emails: boolean) => {
    if (!settings) return;
    const next = LIVE_API
      ? await ingestSettings.update(siteId, { customer_emails })
      : { ...settings, customer_emails };
    setConfirmed(next);
  });

  const write = useAction(async (patch: { exclusions: ExclusionLists } | { filter_datacenters: boolean }) => {
    if (!settings) return;
    const next = LIVE_API
      ? await ingestSettings.update(siteId, patch)
      : { ...settings, ...patch };
    setConfirmed(next);
  });

  const ready = revealed && resource.status !== "loading";
  const busy = write.busy || identity.busy || tracking.busy || emails.busy;
  return (
    <>
      <SettingsPanel title="Visitor identity">
        <SkeletonReveal
          ready={ready}
          skeleton={<SkeletonBar className="h-48 w-full" />}
        >
          {resource.status === "error" ? (
            <ApiErrorPanel error={resource.error} onRetry={resource.retry} />
          ) : settings ? (
            <VisitorIdentityChoice
              mode={settings.visitor_identity}
              busy={busy}
              onChange={identity.run}
            />
          ) : null}
          {identity.error ? (
            <p className="px-5 pb-4 text-xs text-destructive" role="alert">
              <strong>{identity.error.title}</strong> {identity.error.body}
            </p>
          ) : null}
        </SkeletonReveal>
      </SettingsPanel>
      <SettingsPanel title="Tracking features">
        <SkeletonReveal ready={ready} skeleton={<TrackingFeaturesSkeleton />}>
          {resource.status === "error" ? (
            <ApiErrorPanel error={resource.error} onRetry={resource.retry} />
          ) : settings ? (
            <TrackingFeaturesForm
              busy={busy}
              error={tracking.error}
              onChange={tracking.run}
              settings={settings}
            />
          ) : null}
        </SkeletonReveal>
      </SettingsPanel>
      {/* Owner or admin only, like everything in this editor: the parent
          renders it for nobody else. */}
      <CustomerEmailsPanel
        busy={busy}
        enabled={ready && settings ? settings.customer_emails : null}
        error={emails.error}
        onToggle={emails.run}
        siteId={siteId}
      />
      <SettingsPanel title="Exclusions">
        <SkeletonReveal ready={ready} skeleton={<ExclusionsSkeleton />}>
          {resource.status === "error" ? (
            <ApiErrorPanel error={resource.error} onRetry={resource.retry} />
          ) : settings ? (
            <>
              <div className="flex items-start justify-between gap-4 border-b px-5 py-3">
                <div>
                  <p className="text-sm">Filter data-centre traffic</p>
                  <p className="text-xs leading-5 text-muted-foreground">
                    {settings.datacenter_refresh_enabled ? (
                      <>
                        Exclude visits from known hosting networks. This can hide many real employees
                        on B2B sites. Turn this off to count people using commercial VPNs, corporate
                        secure gateways like Palo Alto Prisma Access, remote browser isolation services
                        like Menlo, or cloud desktops like AppStream or Citrix when they connect
                        through those networks.
                        WorkSpaces gateways are exempt. Network data by{" "}
                        <a className="underline" href="https://db-ip.com">DB-IP</a>.
                      </>
                    ) : (
                      "Filtering is unavailable on this install because range downloads are disabled."
                    )}
                  </p>
                  {settings.datacenter_filtered_today != null && (
                    <p className="mt-1 text-xs tabular-nums">
                      Filtered today (UTC) · {settings.datacenter_filtered_today.toLocaleString()} events and heartbeats
                    </p>
                  )}
                </div>
                <Switch
                  aria-label="Filter data-centre traffic"
                  checked={settings.datacenter_refresh_enabled && settings.filter_datacenters}
                  className="mt-0.5"
                  disabled={busy || !settings.datacenter_refresh_enabled}
                  onCheckedChange={(filter_datacenters: boolean) =>
                    write.run({ filter_datacenters })
                  }
                />
              </div>
              <ExclusionsForm
                busy={busy}
                canEdit
                countryActive={settings.exclusions_country_active}
                error={write.error}
                exclusions={settings.exclusions}
                onChange={(exclusions) => write.run({ exclusions })}
              />
            </>
          ) : null}
        </SkeletonReveal>
      </SettingsPanel>
    </>
  );
}

function ExclusionsSkeleton() {
  return (
    <div className="flex flex-col gap-3 p-5">
      <SkeletonBar className="h-20 w-full rounded-lg" />
      <SkeletonBar className="h-20 w-full rounded-lg" />
      <SkeletonBar className="h-20 w-full rounded-lg" />
      <SkeletonBar className="h-20 w-full rounded-lg" />
    </div>
  );
}
