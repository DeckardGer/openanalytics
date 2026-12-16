import type { ReactNode } from "react";
import type { Mention } from "@/lib/api";
import {
  revenueTooltipModel,
  type RevenueBarPart,
  type RevenueBucket,
} from "@/lib/chart-revenue";
import { MentionGlyph, NoteGlyph } from "./chart-marker-glyphs";
import { cn } from "@/lib/utils";
import { MentionAvatar } from "./mention-avatar";

/**
 * The overview chart's day tooltip: what one bucket held, in sections read top
 * to bottom: when, traffic, money, and what happened (mentions and notes).
 *
 * Presentational and pure so its rules are tested by rendering it. The width
 * is fixed, so the panel does not jump as the cursor scrubs from a quiet day
 * to one with revenue; only its height follows the sections present.
 */

// Our palette: visitors in the brand primary, pageviews a quiet slate underlay.
export const VISITORS_COLOR = "#296FF0";
export const PAGEVIEWS_COLOR = "#94a3b8";
// The session metrics, when their tile drives the chart: two chart tokens
// apart from the traffic blue and the revenue green.
export const BOUNCE_RATE_COLOR = "var(--chart-5)";
export const AVG_VISIT_COLOR = "var(--chart-2)";

const intFmt = new Intl.NumberFormat("en-US");

/** Faces before a mention count; the count says how many there are. */
const TOOLTIP_FACES = 3;

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

export type OverviewTooltipContentProps = {
  /** The bucket's name, already formatted in the chart's zone and grain. */
  title: string;
  visitors: number;
  pageviews: number;
  /** This bucket's revenue; `null` when the layer is off, hidden or unreadable. */
  revenue: RevenueBucket | null;
  /** Marker counts for the bucket, after the legend's show/hide choice. */
  mentions: number;
  /** Notes pinned in the bucket; the popover on the marker shows their text. */
  notes?: number;
  /**
   * Who wrote the bucket's mentions, ranked, pictures only; the first three
   * are drawn as small faces before the count.
   */
  mentionAuthors?: ReadonlyArray<Pick<Mention["author"], "handle" | "name" | "avatar_url">>;
  /**
   * Which traffic series the chart is drawing, and so which rows the traffic
   * section has. Both by default; one when a tile drives the chart; none when
   * revenue does, and the section goes.
   */
  series?: readonly TrafficSeries[];
  /**
   * The previous period's bucket that sits under this one (bucket i with
   * bucket i), while the overview compares. `label` names that bucket's own
   * date, since it is not the date in the title.
   */
  previous?: { label: string; visitors: number; pageviews: number } | null;
  /**
   * A session metric (bounce rate, average visit) when its tile drives the
   * chart: one row, already formatted, and its previous-period value while
   * comparing. Shown in the traffic section's place.
   */
  session?: {
    label: string;
    color: string;
    value: string;
    previous: { label: string; value: string } | null;
  } | null;
};

export type TrafficSeries = "visitors" | "pageviews";

const ALL_SERIES: readonly TrafficSeries[] = ["visitors", "pageviews"];

const SERIES_ROWS: Record<TrafficSeries, { label: string; color: string }> = {
  visitors: { label: "Visitors", color: VISITORS_COLOR },
  pageviews: { label: "Pageviews", color: PAGEVIEWS_COLOR },
};

function Section({ children }: { children: ReactNode }) {
  return <div className="border-t border-white/10 px-3 py-2.5">{children}</div>;
}

/**
 * A revenue line's part of the bar, in the bar's own order of lightness on
 * the dark surface: new revenue solid green, recurring a lighter green, the
 * refunded part a faint tint behind a dashed outline.
 */
function PartSwatch({ part }: { part: RevenueBarPart }) {
  return (
    <span
      aria-hidden="true"
      className={
        part === "refund"
          ? "size-2 shrink-0 rounded-[2px] border border-dashed border-success bg-success/15"
          : cn(
              "size-2 shrink-0 rounded-[2px]",
              // Lighter, not fainter: on the dark surface a fainter green
              // reads darker, so recurring is the green mixed toward white.
              part === "new" ? "bg-success" : "bg-[color-mix(in_srgb,var(--success)_50%,white)]"
            )
      }
      data-revenue-part={part}
    />
  );
}

function Row({
  label,
  value,
  dot,
  dash,
  part,
}: {
  label: ReactNode;
  value: string;
  dot?: string;
  /** A short dashed stroke in the series colour: the previous period's line. */
  dash?: string;
  /** The part of the revenue bar the line is. */
  part?: RevenueBarPart;
}) {
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="flex min-w-0 items-center gap-2 text-chart-tooltip-muted">
        {part ? <PartSwatch part={part} /> : null}
        {dot ? (
          <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: dot }} />
        ) : null}
        {dash ? (
          <span
            aria-hidden="true"
            className="w-2 shrink-0 border-t-[1.5px] border-dashed"
            style={{ borderColor: dash }}
          />
        ) : null}
        <span className="truncate">{label}</span>
      </span>
      <span className="shrink-0 font-medium tabular-nums text-chart-tooltip-foreground">
        {value}
      </span>
    </div>
  );
}

export function OverviewTooltipContent({
  title,
  visitors,
  pageviews,
  revenue,
  mentions,
  notes = 0,
  mentionAuthors = [],
  series = ALL_SERIES,
  previous = null,
  session = null,
}: OverviewTooltipContentProps) {
  const counts: Record<TrafficSeries, number> = { visitors, pageviews };
  const money = revenue ? revenueTooltipModel(revenue, visitors) : null;
  const hasMarkers = mentions > 0 || notes > 0;

  return (
    <div className="w-56 select-none text-xs text-chart-tooltip-foreground">
      <div className="px-3 pt-2.5 pb-2 font-medium">{title}</div>

      {series.length > 0 ? (
        <Section>
          <div className="flex flex-col gap-1.5">
            {series.map((key) => (
              <div className="flex flex-col gap-1" key={key}>
                <Row
                  dot={SERIES_ROWS[key].color}
                  label={SERIES_ROWS[key].label}
                  value={intFmt.format(counts[key])}
                />
                {previous ? (
                  <Row
                    dash={SERIES_ROWS[key].color}
                    label={`Previous · ${previous.label}`}
                    value={intFmt.format(previous[key])}
                  />
                ) : null}
              </div>
            ))}
          </div>
        </Section>
      ) : null}

      {session ? (
        <Section>
          <div className="flex flex-col gap-1">
            <Row dot={session.color} label={session.label} value={session.value} />
            {session.previous ? (
              <Row
                dash={session.color}
                label={`Previous · ${session.previous.label}`}
                value={session.previous.value}
              />
            ) : null}
          </div>
        </Section>
      ) : null}

      {money ? (
        <Section>
          <p className="text-chart-tooltip-muted">Revenue</p>
          <p className="mt-0.5 text-lg font-medium leading-6 tabular-nums">{money.net}</p>
          {money.lines.length > 0 ? (
            <div className="mt-1.5 flex flex-col gap-1">
              {money.lines.map((line) => (
                <Row
                  key={line.label}
                  label={line.label}
                  part={line.part}
                  value={line.value}
                />
              ))}
            </div>
          ) : null}
        </Section>
      ) : null}

      {hasMarkers ? (
        <Section>
          <div className="flex flex-col gap-1.5">
            {mentions > 0 ? (
              <p className="flex items-center gap-2">
                <span className="flex size-2 items-center justify-center">
                  <MentionGlyph tone="dark" />
                </span>
                {mentionAuthors.length > 0 ? (
                  <span className="flex -space-x-1">
                    {mentionAuthors.slice(0, TOOLTIP_FACES).map((author) => (
                      <MentionAvatar
                        author={author}
                        className="ring-1 ring-black/50"
                        key={author.handle}
                        size={16}
                        tone="dark"
                      />
                    ))}
                  </span>
                ) : null}
                {plural(mentions, "mention", "mentions")}
              </p>
            ) : null}
            {notes > 0 ? (
              <p className="flex items-center gap-2">
                <span className="flex size-2 items-center justify-center">
                  <NoteGlyph tone="dark" />
                </span>
                {plural(notes, "note", "notes")}
              </p>
            ) : null}
          </div>
        </Section>
      ) : null}

      {money && money.notes.length > 0 ? (
        <Section>
          {money.notes.map((note) => (
            <p className="leading-5 text-chart-tooltip-muted" key={note}>
              {note}
            </p>
          ))}
        </Section>
      ) : null}
    </div>
  );
}
