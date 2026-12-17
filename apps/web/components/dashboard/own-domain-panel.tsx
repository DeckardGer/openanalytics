"use client";

import * as React from "react";
import { CustomSubdomainSteps } from "@/components/dashboard/custom-subdomain-steps";
import { FirstPartyProxySteps } from "@/components/dashboard/first-party-proxy-steps";
import { Note } from "@/components/dashboard/install-steps";
import { SettingsPanel } from "@/components/dashboard/settings-panel";
import { Badge } from "@/components/ui/badge";
import { Radio, RadioGroup } from "@/components/ui/radio-group";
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

        {/* The dashboard's standard choice: the shared radio, and the same
            selected and resting borders as revenue mode and visitor identity. */}
        <RadioGroup
          aria-label="How to serve from your own domain"
          className="grid gap-2 sm:grid-cols-2"
          onValueChange={(next) => setWay(next as Way)}
          value={way}
        >
          {WAYS.map((entry) => (
            <label
              className={cn(
                "flex cursor-pointer gap-3 rounded-lg border p-3 transition-colors",
                way === entry.id
                  ? "border-foreground/24"
                  : "border-border/60 hover:border-border"
              )}
              key={entry.id}
            >
              <Radio
                aria-describedby={`${groupId}-${entry.id}`}
                className="mt-0.5"
                value={entry.id}
              />
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="text-xs font-medium text-foreground">
                    {entry.title}
                  </span>
                  <Badge size="sm" variant="secondary">
                    {entry.badge}
                  </Badge>
                </span>
                <span
                  className="mt-1 block text-xs leading-5 text-muted-foreground"
                  id={`${groupId}-${entry.id}`}
                >
                  {entry.description}
                </span>
              </span>
            </label>
          ))}
        </RadioGroup>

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
