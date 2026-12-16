import { FlagIcon } from "@/components/icons/hugeicons";
import { cn } from "@/lib/utils";

/**
 * The overview chart's marker glyphs, shared by the marker layer, its legend
 * and the day tooltip so a sale looks the same everywhere it is mentioned.
 *
 * Three shapes as well as colours, so the kinds tell apart without colour
 * vision: a sale is a diamond in the success green the app uses for money that
 * landed, a mention a round dot in ink, and a note the app's flag icon in a
 * lighter ink (a note is the team's own, so it stays neutral). On the plot a
 * white ring (the flag: a halo) lifts each one off what is behind it.
 *
 * `tone="dark"` is the same two filled shapes for the dark tooltip. The light
 * ring and the ink fill read there as a hollow white ring (the dark fill
 * vanishes into the dark surface), so on dark the ink turns light, as ink
 * does on a dark surface, and the ring becomes a faint light outline.
 */

type GlyphProps = { muted?: boolean; tone?: "light" | "dark" };

export function SaleGlyph({ muted = false, tone = "light" }: GlyphProps) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "block size-1.5 rotate-45 rounded-xs ring-1",
        tone === "dark" ? "ring-white/40" : "ring-white",
        muted ? "bg-success/30" : "bg-success"
      )}
    />
  );
}

export function MentionGlyph({ muted = false, tone = "light" }: GlyphProps) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "block size-2 rounded-full ring-1",
        tone === "dark"
          ? cn("ring-white/30", muted ? "bg-white/35" : "bg-white/85")
          : cn("ring-white", muted ? "bg-foreground/25" : "bg-foreground/75")
      )}
    />
  );
}

/**
 * A note: the app's own flag (`FlagIcon`, Hugeicons' Flag03), so it reads as
 * the same mark the rest of the dashboard uses. The icon is square and its
 * pennant sits in the middle of its grid, so a slot that centres it centres
 * the flag on the marker's x. Drawn a little larger than the 8px slot, with
 * a heavier stroke than the 1.8 the app's 16px icons use, so its line comes
 * out about as thick at this size; a halo in the chart's own background lifts
 * it off the line behind it.
 */
export function NoteGlyph({ muted = false, tone = "light" }: GlyphProps) {
  return (
    <FlagIcon
      aria-hidden="true"
      className={cn(
        "block shrink-0",
        tone === "dark"
          ? muted
            ? "text-white/35"
            : "text-white/85"
          : cn(
              "drop-shadow-[0_0_1px_var(--chart-background)]",
              muted ? "text-foreground/25" : "text-foreground/70"
            )
      )}
      size={NOTE_GLYPH_SIZE}
      strokeWidth={2.4}
    />
  );
}

/** The flag's drawn size: the 8px slot, plus 1.5px each side for its thin line. */
const NOTE_GLYPH_SIZE = 11;

/** The revenue layer's legend mark: a short bar in the bars' own fill. */
export function RevenueGlyph({ muted = false }: { muted?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "block h-2.5 w-1.5 rounded-[1.5px]",
        muted ? "bg-success/15" : "bg-success/40"
      )}
    />
  );
}
