import * as React from "react";
import { CopyButton } from "@/components/ui/copy-button";
import { cn } from "@/lib/utils";

/**
 * The pieces the "Serve from your own domain" setups are built from: numbered
 * steps, code with a copy button, notes, and the small pill toggle that picks
 * a platform. Shared by the custom-subdomain and the path-proxy flows so the
 * two read as one panel.
 */

export const inputClass =
  "h-9 w-full rounded-xl border border-input bg-white px-3 font-mono text-sm outline-none transition-[box-shadow,border-color] focus-visible:border-ring focus-visible:[outline:2px_solid_var(--ring)] focus-visible:[outline-offset:-2px] aria-invalid:border-destructive/60";

export function Step({
  index,
  title,
  children,
}: {
  index: number;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2.5">
      <p className="flex items-center gap-2 text-sm font-medium">
        <span
          aria-hidden="true"
          className="flex size-5 shrink-0 items-center justify-center rounded-full bg-white text-[11px] font-medium tabular-nums text-muted-foreground ring-1 ring-border"
        >
          {index}
        </span>
        {title}
      </p>
      {children}
    </div>
  );
}

export function Code({
  caption,
  children,
}: {
  caption?: string;
  children: string;
}) {
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-white">
      {caption ? (
        <div className="border-b border-border px-4 py-1.5 font-mono text-[11px] text-muted-foreground">
          {caption}
        </div>
      ) : null}
      <pre className="max-h-96 overflow-auto px-4 py-3 font-mono text-xs leading-6">
        <code>{children}</code>
      </pre>
    </div>
  );
}

/** Code with its copy button in the corner. */
export function CopyableCode({
  caption,
  copyLabel,
  children,
}: {
  caption?: string;
  copyLabel: string;
  children: string;
}) {
  return (
    <div className="relative">
      <Code caption={caption}>{children}</Code>
      <div
        className={cn("absolute right-1.5", caption ? "top-0.5" : "top-1.5")}
      >
        <CopyButton label={copyLabel} text={children} />
      </div>
    </div>
  );
}

export const Note = ({ children }: { children: React.ReactNode }) => (
  <p className="text-sm leading-6 text-muted-foreground">{children}</p>
);

/** Inline code inside a note. */
export const Mono = ({ children }: { children: React.ReactNode }) => (
  <code className="font-mono text-[0.92em] text-foreground">{children}</code>
);

/** The pill row that picks a platform; one tab per entry. */
export function PlatformTabs<T extends string>({
  options,
  value,
  onChange,
}: {
  options: readonly { id: T; label: string }[];
  value: T;
  onChange: (next: T) => void;
}) {
  return (
    <div aria-label="Platform" className="flex flex-wrap gap-1.5" role="tablist">
      {options.map((entry) => (
        <button
          aria-selected={value === entry.id}
          className={cn(
            "h-7 cursor-pointer rounded-lg border px-2.5 text-xs font-medium transition-colors",
            value === entry.id
              ? "border-foreground/24 bg-secondary/60 text-foreground"
              : "border-border/60 bg-white text-muted-foreground hover:border-border hover:text-foreground"
          )}
          key={entry.id}
          onClick={() => onChange(entry.id)}
          role="tab"
          type="button"
        >
          {entry.label}
        </button>
      ))}
    </div>
  );
}
