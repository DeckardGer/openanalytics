"use client";

import * as React from "react";
import { CustomSubdomainSteps } from "@/components/dashboard/custom-subdomain-steps";
import { FirstPartyProxySteps } from "@/components/dashboard/first-party-proxy-steps";
import { Note } from "@/components/dashboard/install-steps";
import { SettingsPanel } from "@/components/dashboard/settings-panel";
import { Badge } from "@/components/ui/badge";
import type { ApiKeySummary } from "@/lib/api";
import { cn } from "@/lib/utils";

/**
 * Serve the tracker through the site's own domain (Installation tab).
 *
 * Two ways, offered as a choice rather than stacked: a subdomain pointed at
 * the collector by DNS, which is one record and one collector setting, and a
 * path proxied by the site itself, which also defeats blockers that uncloak
 * DNS aliases but means running a proxy with a secret key. The subdomain is
 * the default because most sites need nothing more.
 */

type Way = "subdomain" | "path";

const WAYS: readonly {
  id: Way;
  title: string;
  badge: string;
  description: string;
}[] = [
  {
    id: "subdomain",
    title: "Custom subdomain",
    badge: "Simplest",
    description:
      "A name like o.yoursite.com pointed at your collector. One DNS record and one collector setting; nothing runs on your site.",
  },
  {
    id: "path",
    title: "Path on your site",
    badge: "Strongest against blockers",
    description:
      "Your site forwards a path like /_o to the collector. It also gets past blockers that look behind DNS names, and renames the script, at the cost of running a small proxy with a secret key.",
  },
];

export function OwnDomainPanel({
  siteId,
  siteKey,
  siteDomains,
  keys,
  domainLabel,
  onKeysChanged,
}: {
  siteId: string;
  siteKey: string;
  siteDomains: readonly string[];
  keys: readonly ApiKeySummary[];
  domainLabel: string;
  onKeysChanged: () => void;
}) {
  const [way, setWay] = React.useState<Way>("subdomain");
  const groupId = React.useId();

  return (
    <SettingsPanel
      action={
        <a
          className="text-xs font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          href="/docs/proxy"
        >
          Guide
        </a>
      }
      title="Serve from your own domain"
    >
      <div className="flex flex-col gap-5 p-5">
        <Note>
          Ad and content blockers stop requests to analytics hosts they
          recognise. Serve the script and its requests from {domainLabel}{" "}
          instead, and they become requests to your own site. Pick one:
        </Note>

        <div
          aria-label="How to serve from your own domain"
          className="grid gap-2 sm:grid-cols-2"
          role="radiogroup"
        >
          {WAYS.map((entry) => {
            const selected = way === entry.id;
            return (
              <button
                aria-checked={selected}
                aria-describedby={`${groupId}-${entry.id}`}
                className={cn(
                  "flex cursor-pointer flex-col items-start gap-1.5 rounded-xl border bg-white p-3.5 text-left transition-[border-color,box-shadow] focus-visible:[outline:2px_solid_var(--ring)] focus-visible:[outline-offset:2px]",
                  selected
                    ? "border-ring shadow-[0_0_0_1px_var(--ring)]"
                    : "border-border hover:border-ring/60"
                )}
                key={entry.id}
                onClick={() => setWay(entry.id)}
                role="radio"
                type="button"
              >
                <span className="flex w-full flex-wrap items-center gap-x-2 gap-y-1">
                  <span
                    aria-hidden="true"
                    className={cn(
                      "flex size-3.5 shrink-0 items-center justify-center rounded-full border",
                      selected ? "border-ring" : "border-input"
                    )}
                  >
                    {selected ? (
                      <span className="size-1.5 rounded-full bg-foreground" />
                    ) : null}
                  </span>
                  <span className="text-sm font-medium">{entry.title}</span>
                  <Badge size="sm" variant="secondary">
                    {entry.badge}
                  </Badge>
                </span>
                <span
                  className="text-xs leading-5 text-muted-foreground"
                  id={`${groupId}-${entry.id}`}
                >
                  {entry.description}
                </span>
              </button>
            );
          })}
        </div>

        {way === "subdomain" ? (
          <CustomSubdomainSteps siteDomains={siteDomains} siteKey={siteKey} />
        ) : (
          <FirstPartyProxySteps
            keys={keys}
            onKeysChanged={onKeysChanged}
            siteId={siteId}
            siteKey={siteKey}
          />
        )}
      </div>
    </SettingsPanel>
  );
}
