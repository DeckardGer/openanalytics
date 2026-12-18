import { expect, it } from "vitest";
import {
  drawPoster,
  POSTER_KINDS,
  POSTER_WIDTH,
  type PosterKind,
  type PosterMetric,
} from "./overview-poster";

const visitors: PosterMetric = { key: "visitors", label: "Visitors", value: "2,473" };
const views: PosterMetric = { key: "pageviews", label: "Pageviews", value: "5,967" };
const bounce: PosterMetric = { key: "bounce", label: "Bounce rate", value: "72%" };
const revenue = (value: string): PosterMetric => ({ key: "revenue", label: "Revenue", value });

function render(kind: PosterKind, metrics: PosterMetric[] = []) {
  const drawn = new Map<string, { x: number; size: number; width: number }>();
  const noop = () => {};
  const ctx = {
    font: "",
    letterSpacing: "0px",
    setTransform: noop,
    fillRect: noop,
    save: noop,
    restore: noop,
    beginPath: noop,
    moveTo: noop,
    arcTo: noop,
    closePath: noop,
    fill: noop,
    measureText(value: string) {
      const size = parseFloat(this.font.split(" ")[1]);
      const width = value.length * (size * 0.6 + parseFloat(this.letterSpacing));
      return { size, width };
    },
    fillText(value: string, x: number) {
      drawn.set(value, { x, ...this.measureText(value) });
    },
  };
  drawPoster(
    ctx as unknown as CanvasRenderingContext2D,
    {
      kind,
      site: { name: "Example", favicon: null },
      period: { label: "Today", dates: "Dec 18" },
      metrics,
      series: [],
      filters: null,
      list: null,
      realtime: null,
    },
    {
      theme: "light",
      color: "blue",
      chart: false,
      showName: true,
      showIcon: true,
      values: true,
      summary: true,
      ranks: true,
      livePages: true,
      liveCountries: true,
    },
    "sans-serif"
  );
  return drawn;
}

it.each(POSTER_KINDS)("keeps the site's own branding without a signature on %s", (kind) => {
  const drawn = render(kind);
  expect(drawn.has("Example")).toBe(true);
  expect(drawn.has("E")).toBe(true);
  expect(drawn.has("Open Analytics")).toBe(false);
});

it.each([
  { metrics: [visitors], cap: 96 },
  { metrics: [revenue("US$123,456,789,012,345.67")], cap: 96 },
  { metrics: [visitors, views], cap: 96 },
  { metrics: [visitors, revenue("€1.234.567,89")], cap: 96 },
  { metrics: [visitors, views, bounce], cap: 80 },
  { metrics: [visitors, views, revenue("US$12,345.67")], cap: 80 },
  { metrics: [visitors, views, bounce, revenue("$45")], cap: 72 },
  { metrics: [visitors, views, bounce, revenue("US$167.32")], cap: 72 },
  { metrics: [visitors, views, bounce, revenue("€1.234.567,89")], cap: 72 },
  { metrics: [{ ...visitors, value: "123,456,789" }, views, bounce, revenue("$45")], cap: 72 },
])("fits full values at the largest shared size (case %#, cap $cap)", ({ metrics, cap }) => {
  const drawn = render("overview", metrics);
  const margin = 72;
  const gutter = 24;
  const column = (POSTER_WIDTH - 2 * margin - (metrics.length - 1) * gutter) / metrics.length;
  const values = metrics.map(({ value }) => drawn.get(value)!);
  const size = values[0].size;
  for (const value of values) {
    expect(value.x + value.width).toBeLessThanOrEqual(POSTER_WIDTH - margin);
    expect(value.width).toBeLessThanOrEqual(column);
  }
  values.forEach((value, index) => {
    const label = drawn.get(metrics[index].label.toUpperCase());
    expect(value.x).toBe(margin + index * (column + gutter));
    expect(label?.x).toBe(value.x);
    expect(value.size).toBe(size);
  });
  expect(size).toBeGreaterThan(0);
  expect(size).toBeLessThanOrEqual(cap);
  if (size < cap) {
    expect(values.some(({ width }) => (width / size) * (size + 1) > column)).toBe(true);
  }
});
