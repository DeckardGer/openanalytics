"use client";

import * as React from "react";
import { Radio, RadioGroup } from "@/components/ui/radio-group";
import type { SiteIngestSettings } from "@/lib/api";
import { cn } from "@/lib/utils";

type Mode = SiteIngestSettings["visitor_identity"];

const choices = [
  {
    value: "cookieless",
    title: "Cookieless (default)",
    detail:
      "The visitor ID changes at UTC midnight. Returning browsers count again the next day.",
  },
  {
    value: "cookie",
    title: "First-party cookie",
    detail:
      "With consent, recognise the same browser across days and subdomains for up to 365 days. If cookies are blocked, local storage works on this origin only.",
  },
] as const;

export function VisitorIdentityChoice({
  mode,
  busy,
  onChange,
}: {
  mode: Mode;
  busy: boolean;
  onChange: (next: Mode) => void;
}) {
  return (
    <div className="flex flex-col gap-3 p-5">
      <RadioGroup
        aria-label="Visitor identity"
        disabled={busy}
        value={mode}
        onValueChange={(value) => {
          if (value === "cookie" || value === "cookieless") onChange(value);
        }}
      >
        {choices.map(({ value, title, detail }) => (
          <label
            key={value}
            className={cn(
              "flex cursor-pointer gap-3 rounded-lg border p-3 transition-colors",
              mode === value
                ? "border-foreground/24"
                : "border-border/60 hover:border-border"
            )}
          >
            <Radio className="mt-0.5" value={value} />
            <span className="min-w-0 flex-1">
              <span className="block text-xs font-medium text-foreground">
                {title}
              </span>
              <span className="mt-1 block text-xs leading-5 text-muted-foreground">
                {detail}
              </span>
            </span>
          </label>
        ))}
      </RadioGroup>
      <p className="text-xs leading-5 text-muted-foreground">
        Measurement stays cookieless until your visitor agrees and your site
        signals consent. Switching modes can change unique counts and
        attribution for future visits. Past events stay as recorded.{" "}
        <a className="underline underline-offset-2" href="/docs/privacy">
          Connect your consent banner
        </a>
      </p>
    </div>
  );
}
