"use client";

import { motion } from "motion/react";
import { useChartStable, useYScale } from "@/components/charts/chart-context";
import { useAxisWidth } from "@/components/dashboard/use-axis-width";
import { LEFT_AXIS_GAP } from "@/lib/chart-axis";

const SERIES_PHASES = new Set(["revealing", "ready", "exitingReady"]);

/** The layer chips' row at the plot's top-left, which the labels keep clear of. */
const CHIPS_ROW_PX = 40;

const COUNT = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

/**
 * The traffic's axis, left of the plot in the room the chart leaves for it
 * (`leftAxisMargin`): a few compact counts of the chart's main scale, the
 * visitors and pageviews areas, mirroring the revenue bars' axis on the
 * right. Outside the series clip, like the x-axis.
 */
export function TrafficAxis({
  visible,
  onWidth,
}: {
  visible: boolean;
  /** The widest label's width in px, measured once drawn. */
  onWidth?: (px: number) => void;
}) {
  const { chartPhase } = useChartStable();
  const yScale = useYScale();
  // Zero needs no label, and the chart's top-left corner holds the layer
  // chips (Notes, Revenue, Add note): a tick that high would sit on them.
  const ticks = yScale
    .ticks(3)
    .filter(
      (tick) => tick > 0 && Number.isInteger(tick) && (yScale(tick) ?? 0) >= CHIPS_ROW_PX
    );
  const drawn = visible && SERIES_PHASES.has(chartPhase) && ticks.length > 0;
  const ref = useAxisWidth(drawn ? ticks.map((tick) => COUNT.format(tick)).join("|") : "", onWidth);
  if (!drawn) return null;
  return (
    <motion.g
      ref={ref}
      animate={{ opacity: 1 }}
      initial={{ opacity: 0 }}
      pointerEvents="none"
      transition={{ duration: 0.2, ease: "easeOut" }}
    >
      {ticks.map((tick) => (
        <text
          className="tabular-nums"
          fill="var(--muted-foreground)"
          fillOpacity={0.8}
          fontSize={10}
          key={tick}
          textAnchor="end"
          x={-LEFT_AXIS_GAP}
          y={(yScale(tick) ?? 0) - 4}
        >
          {COUNT.format(tick)}
        </text>
      ))}
    </motion.g>
  );
}

// Drawn outside the series' reveal clip, like the x-axis and the right axis:
// its labels sit in the left margin, which the clip would cut away.
TrafficAxis.__isClipExcluded = true;
