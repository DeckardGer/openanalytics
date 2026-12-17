"use client";

import * as React from "react";
import { Switch } from "@/components/ui/switch";
import { SkeletonBar } from "@/components/ui/skeleton-reveal";
import type {
  ErrorPresentation,
  SiteIngestSettings,
  UpdateSiteIngestSettings,
} from "@/lib/api";
import {
  featurePatch,
  heartbeatChoices,
  samplingChoices,
  type Choice,
  type TrackingFeature,
} from "@/lib/tracking-features";
import { cn } from "@/lib/utils";

/**
 * Settings → General → Tracking features: the four signals the tracker sends
 * beside pageviews, each one a switch, and the two dials that tune them.
 *
 * They were writable only through `PATCH /ingest-settings` before this panel.
 * Each row says what the signal records and where it shows up in the
 * dashboard, or that it shows up nowhere: a switch whose cost and benefit the
 * owner cannot see is not a choice.
 *
 * Every change saves the moment it is made and is shown only once the server
 * confirms, the way Visitor identity and the public dashboard's switches do.
 */

type Row = {
  feature: TrackingFeature;
  title: string;
  detail: string;
};

const ROWS: readonly Row[] = [
  {
    feature: "web_vitals",
    title: "Web vitals",
    detail:
      "How fast each page loads, responds and settles in your visitors' own browsers (LCP, INP, CLS, FCP and TTFB). Shown in the Web vitals card on the Overview.",
  },
  {
    feature: "engagement",
    title: "Engagement time",
    detail:
      "How long each page is visible and in use; a tab left in the background adds nothing. Feeds bounce rate and visit duration on the Overview: with it off, every one-page visit counts as a bounce and lasts no time at all.",
  },
  {
    feature: "interactions",
    title: "Click positions",
    detail:
      "Each click's element, its visible text with personal details redacted, and where on the page it landed, up to 100 per pageview. Form values are never read. No view in the dashboard shows this yet, so switching it off loses nothing you can see today.",
  },
  {
    feature: "heartbeat",
    title: "Live presence",
    detail:
      "A small ping while a tab is visible, so someone reading quietly stays in the Online count on Realtime. With it off, a visitor shows as online for five minutes after their last pageview or event, whether they stayed or left.",
  },
];

export function TrackingFeaturesForm({
  settings,
  busy,
  error,
  onChange,
}: {
  settings: SiteIngestSettings;
  /** Any write to these settings in flight: one at a time, so an older
   *  response cannot land after a newer one and undo it. */
  busy: boolean;
  error: ErrorPresentation | null;
  onChange: (patch: UpdateSiteIngestSettings) => void;
}) {
  return (
    <div className="flex flex-col">
      <ul className="divide-y divide-border">
        {ROWS.map((row) => {
          const on = settings.features[row.feature];
          return (
            <li className="flex flex-col gap-3 px-5 py-3" key={row.feature}>
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <p className="text-sm">{row.title}</p>
                  <p className="text-xs leading-5 text-muted-foreground">
                    {row.detail}
                  </p>
                </div>
                <Switch
                  aria-label={row.title}
                  checked={on}
                  className="mt-0.5"
                  disabled={busy}
                  onCheckedChange={(next: boolean) =>
                    onChange(featurePatch(row.feature, next))
                  }
                />
              </div>

              {on && row.feature === "interactions" ? (
                <Dial
                  choices={samplingChoices(settings.interaction_sampling)}
                  disabled={busy}
                  hint="Below 100%, each click is kept at that rate, so counts come out lower in proportion."
                  label="Interaction sampling"
                  onPick={(interaction_sampling) =>
                    onChange({ interaction_sampling })
                  }
                  title="Clicks kept"
                  value={settings.interaction_sampling}
                />
              ) : null}

              {on && row.feature === "heartbeat" ? (
                <Dial
                  choices={heartbeatChoices(settings.heartbeat_interval_seconds)}
                  disabled={busy}
                  hint="Longer means fewer requests from each open tab. A visitor who closes the tab leaves the Online count about five minutes after the last ping, at any setting."
                  label="Heartbeat interval"
                  onPick={(heartbeat_interval_seconds) =>
                    onChange({ heartbeat_interval_seconds })
                  }
                  title="Ping every"
                  value={settings.heartbeat_interval_seconds}
                />
              ) : null}
            </li>
          );
        })}
      </ul>

      <div className="flex flex-col gap-1 border-t border-border px-5 py-3">
        <p className="text-xs leading-5 text-muted-foreground">
          Browsers pick up a change within about five minutes, on their next
          page load. What was already recorded stays.
        </p>
        {error ? (
          <p className="text-xs text-destructive" role="alert">
            <strong>{error.title}</strong> {error.body}
          </p>
        ) : null}
      </div>
    </div>
  );
}

/**
 * A setting under its feature: a short name and the house segmented pill (the
 * widget preview's light/dark toggle), never a free number field — the presets
 * are the useful values, and every one is inside the API's bounds.
 */
function Dial({
  title,
  label,
  hint,
  choices,
  value,
  disabled,
  onPick,
}: {
  title: string;
  /** The group's accessible name. */
  label: string;
  hint: string;
  choices: Choice[];
  value: number;
  disabled: boolean;
  onPick: (value: number) => void;
}) {
  return (
    <div className="flex flex-col gap-1.5 rounded-xl border border-border bg-white px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">{title}</span>
        <div
          aria-label={label}
          className="flex h-7 w-fit items-center gap-0.5 rounded-lg bg-secondary/60 p-0.5"
          role="group"
        >
          {choices.map((choice) => {
            const active = choice.value === value;
            return (
              <button
                aria-pressed={active}
                className={cn(
                  "h-full rounded-[7px] px-2.5 text-xs font-medium tabular-nums outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-not-allowed",
                  active
                    ? "bg-white text-foreground shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
                    : "cursor-pointer text-muted-foreground hover:text-foreground",
                  disabled && !active ? "opacity-60" : null
                )}
                disabled={disabled}
                key={choice.value}
                onClick={() => {
                  if (!active) onPick(choice.value);
                }}
                title={
                  choice.custom
                    ? "Set through the API. Pick another value to replace it."
                    : undefined
                }
                type="button"
              >
                {choice.label}
              </button>
            );
          })}
        </div>
      </div>
      <p className="text-xs leading-5 text-muted-foreground">{hint}</p>
    </div>
  );
}

/** For a viewer, who cannot read these settings: what the panel is for. */
export function TrackingFeaturesViewerNotice() {
  return (
    <div className="flex flex-col gap-1 p-5 text-sm leading-6 text-muted-foreground">
      <p>
        Beside pageviews, the tracker can record web vitals, engagement time,
        click positions and live presence.
      </p>
      <p>Only an owner or admin can see and change which ones are on.</p>
    </div>
  );
}

export function TrackingFeaturesSkeleton() {
  return (
    <ul className="divide-y divide-border">
      {[0, 1, 2, 3].map((index) => (
        <li
          className="flex items-center justify-between gap-4 px-5 py-3"
          key={index}
        >
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <SkeletonBar className="h-3.5 w-28" />
            <SkeletonBar className="h-3 w-full max-w-md" />
          </div>
          <SkeletonBar className="h-5 w-9 shrink-0 rounded-full" />
        </li>
      ))}
    </ul>
  );
}
