export type FadeEdges = boolean | "left" | "right";

export interface FadeSides {
  /** Whether the left edge should fade out. */
  left: boolean;
  /** Whether the right edge should fade out. */
  right: boolean;
  /** True if either side fades — use to gate gradient/mask defs. */
  any: boolean;
}

export function resolveFadeSides(fade: FadeEdges): FadeSides {
  if (fade === false) {
    return { left: false, right: false, any: false };
  }
  if (fade === "left") {
    return { left: true, right: false, any: true };
  }
  if (fade === "right") {
    return { left: false, right: true, any: true };
  }
  return { left: true, right: true, any: true };
}

export interface FadeGradientStop {
  offset: string;
  opacity: number;
}

/** How visible a faded edge stays: soft, but the newest day still reads. */
const EDGE_OPACITY = 0.25;

/**
 * Stops for a horizontal fade gradient: a narrow band (8% each side) that
 * eases to `EDGE_OPACITY` at the faded side(s), full strength in the middle.
 * It used to run 15% in and reach 0, which hid most of the latest day.
 */
export function fadeGradientStops(sides: FadeSides): FadeGradientStop[] {
  return [
    { offset: "0%", opacity: sides.left ? EDGE_OPACITY : 1 },
    { offset: "8%", opacity: 1 },
    { offset: "92%", opacity: 1 },
    { offset: "100%", opacity: sides.right ? EDGE_OPACITY : 1 },
  ];
}

/** Horizontal fade gradient pinned to the chart viewport (not the series path bounds). */
export function viewportFadeGradientAttrs(innerWidth: number) {
  return {
    gradientUnits: "userSpaceOnUse" as const,
    x1: 0,
    x2: innerWidth,
    y1: 0,
    y2: 0,
  };
}
