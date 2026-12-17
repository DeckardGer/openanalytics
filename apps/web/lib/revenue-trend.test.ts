import { expect, it, vi } from "vitest";
import { MOCK_REVENUE_TIMESERIES, mockRevenueReport } from "./mock";
import { revenueTrend } from "./revenue-trend";

const base = MOCK_REVENUE_TIMESERIES;
const meta = {
  ...base.meta,
  effective_range: { from: "2026-03-07T05:00:00Z", to: "2026-03-11T04:00:00Z" },
  timezone: "America/New_York",
  freshness: { ...base.meta.freshness!, as_of: "2026-03-09T12:00:00Z" },
};

it("fills quiet days across DST without creating future sales buckets", () => {
  const points = revenueTrend({
    meta,
    series: [{ ...base.series[0], bucket: "2026-03-09T04:00:00Z", net_minor: -350 }],
  });
  expect(points.map((p) => p.net)).toEqual([0, 0, -350]);
  expect(points[2]?.date.toISOString()).toBe("2026-03-09T04:00:00.000Z");
});

it("keeps a partial first hour in a quarter-hour zone", () => {
  const points = revenueTrend({
    meta: {
      ...meta, timezone: "Asia/Kathmandu", resolution: "hour",
      effective_range: { from: "2026-03-07T05:45:00Z", to: "2026-03-07T07:15:00Z" },
    },
    series: [{ ...base.series[0], bucket: "2026-03-07T05:15:00Z", net_minor: 300 }],
  });
  expect(points.map((p) => p.net)).toEqual([300, 0]);
});

it("keeps mock sales on the same grid as a rolling 24-hour chart", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-17T12:18:00Z"));
  const { trend, summary } = mockRevenueReport({
    from: "2026-12-16T12:18:00Z", to: "2026-12-17T12:18:00Z", timezone: "UTC",
  });
  vi.useRealTimers();
  expect(revenueTrend(trend).reduce((sum, p) => sum + p.net, 0)).toBe(summary.totals.net_minor);
});
