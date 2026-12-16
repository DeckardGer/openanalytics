import type { BarSegment, BarTone } from "@/lib/row-bars";
import { cn } from "@/lib/utils";

/**
 * The bar under a breakdown row: a thin line along the row's bottom, from the
 * row's content edge, as long as the row's share of the largest row, in the
 * accent; a revenue segment, where the card shows revenue, continues it in
 * the success green. The hovered row's line deepens and nothing else changes.
 *
 * A line, not a fill behind the row: a fill sat under the text and over the
 * white hover glide (`HoverList`), two backgrounds on one row, and as the
 * glide slid between rows every translucent bar it crossed changed colour for
 * a frame. Under the row, the line leaves the glide the row's only fill.
 *
 * It deepens on `data-hovered` (a `HoverList` row) or on its own `group/bar`
 * hover, for a row outside a hover list, like the See all modal's.
 */
const TONE: Record<BarTone, string> = {
  traffic: "bg-primary/30 group-data-[hovered]:bg-primary/70 group-hover/bar:bg-primary/70",
  revenue: "bg-success/40 group-data-[hovered]:bg-success/80 group-hover/bar:bg-success/80",
};

const percent = (fraction: number) => `${Math.round(fraction * 10_000) / 100}%`;

export function RowBar({
  segments,
  className,
}: {
  segments: readonly BarSegment[];
  /** Where the line starts and ends, for a row whose content is not inset by 1.25rem. */
  className?: string;
}) {
  const total = segments.reduce((sum, segment) => sum + segment.fraction, 0);
  if (!(total > 0)) return null;
  return (
    <span
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute right-5 bottom-[3px] left-5 h-[3px] overflow-hidden rounded-full",
        className
      )}
    >
      <span
        className="flex h-full"
        style={{ width: percent(Math.min(1, total)) }}
      >
        {segments.map((segment) => (
          <span
            className={`h-full transition-colors duration-100 ease-out ${TONE[segment.tone]}`}
            key={segment.tone}
            style={{ width: percent(segment.fraction / total) }}
          />
        ))}
      </span>
    </span>
  );
}
