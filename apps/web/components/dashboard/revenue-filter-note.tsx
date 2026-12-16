"use client";

import { ApiErrorPanel } from "@/components/dashboard/api-error";
import {
  FilteredRangePanel,
  useAnalyticsFilters,
} from "@/components/dashboard/filter-context";
import type { ErrorPresentation, RevenueFilterMeta } from "@/lib/api";
import { revenueLeftOutNote } from "@/lib/revenue-filter";
import { cn } from "@/lib/utils";

/**
 * What every revenue card owes the reader while the screen is filtered.
 *
 * Revenue follows the filter: a card shows the payments of the visits the
 * chips select. A payment tied to no visit can be in neither side of a
 * filter, so the server leaves it out and counts it, and the card prints
 * that count rather than let a filtered total read as the whole truth. The
 * wording and the rule are `lib/revenue-filter.ts`.
 */
export function RevenueFilterNote({
  filter,
  className,
}: {
  /** `meta.revenue.filter` of the card's read; null when it was not filtered. */
  filter: RevenueFilterMeta | null | undefined;
  className?: string;
}) {
  const note = revenueLeftOutNote(filter);
  if (note === null) return null;
  return (
    <p
      className={cn(
        "cursor-help text-[11px] leading-4 text-muted-foreground",
        className
      )}
      title={note.why}
    >
      {note.text}
    </p>
  );
}

/**
 * A revenue card's failed read. Under a filter a range past 92 days is not
 * an error to retry but a refusal with two honest exits, the same panel the
 * traffic cards show; anything else is the generic panel.
 */
export function RevenueReadError({
  error,
  onRetry,
  className,
}: {
  error: ErrorPresentation;
  onRetry?: () => void;
  className?: string;
}) {
  const { active } = useAnalyticsFilters();
  if (active && error.kind === "filtered_range") {
    return <FilteredRangePanel className={className} />;
  }
  return <ApiErrorPanel className={className} error={error} onRetry={onRetry} />;
}
