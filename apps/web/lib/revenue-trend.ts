import type { RevenueTimeseriesResponse } from "./api";
import { zonedDayStart } from "./zoned-day";

const HOUR = 3_600_000;

/** The API only returns buckets with activity. Keep the grid on the site's
 * clock, including the partial first hour of a rolling 24-hour range. */
export function revenueTrend({ meta, series }: RevenueTimeseriesResponse) {
  const rows = new Map(series.map((row) => [Date.parse(row.bucket), row]));
  const point = (ms: number) => {
    const row = rows.get(ms);
    return {
      date: new Date(ms),
      gross: row?.charge_gross_minor ?? 0,
      net: row?.net_minor ?? 0,
      payments: row?.charge_count ?? 0,
      refunds: row?.refund_minor ?? 0,
      recurring: row?.recurring_gross_minor,
      incomplete: (row?.unconverted_count ?? 0) > 0,
    };
  };
  if (!series.length || meta.truncated) return Array.from(rows.keys(), point);

  const from = Date.parse(meta.effective_range.from);
  const to = Date.parse(meta.effective_range.to);
  const until = Math.min(to, Date.parse(meta.freshness?.as_of ?? meta.effective_range.to));
  const start = zonedDayStart(new Date(from), meta.timezone).getTime();
  const hourly = meta.resolution === "hour";
  const first = hourly ? start + Math.floor((from - start) / HOUR) * HOUR : start;
  const points = [];
  for (let ms = first; ms < until;) {
    points.push(point(ms));
    ms = hourly ? ms + HOUR : zonedDayStart(new Date(ms), meta.timezone, { days: 1 }).getTime();
  }
  return points;
}

export function revenueDateFormat(timeZone: string, hourly: boolean) {
  const day = { day: "numeric", month: "short" } as const;
  const time = { hour: "numeric", minute: "2-digit" } as const;
  return {
    axis: new Intl.DateTimeFormat("en-US", { timeZone, ...(hourly ? time : day) }).format,
    title: new Intl.DateTimeFormat("en-US", {
      timeZone, ...day, year: "numeric", ...(hourly ? time : {}),
    }).format,
  };
}
