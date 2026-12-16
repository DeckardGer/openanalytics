/**
 * The text behind the dashboard's own date and time fields, which stand in
 * for the browser's `type="date"` and `type="datetime-local"` pickers.
 *
 * A day is a `YYYY-MM-DD` string throughout, the same value a native date
 * input holds, so a caller that stored one before stores the same thing now.
 * A calendar needs a `Date` to draw it, and that `Date` is only ever a name
 * for a day on the machine's clock: nothing here reads it as an instant.
 */

export type DayParts = { year: number; month: number; day: number };

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The parts of a real `YYYY-MM-DD` day, or null for anything else. */
export function parseDay(value: string): DayParts | null {
  const match = DAY.exec(value);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/** The calendar's `Date` for a day: local midnight, a name and not an instant. */
export function dayToDate(value: string): Date | undefined {
  const parts = parseDay(value);
  if (!parts) return undefined;
  const date = new Date(parts.year, parts.month - 1, parts.day);
  // Years 0–99 would land in the 1900s through the constructor.
  date.setFullYear(parts.year);
  return date;
}

/** The day a calendar's `Date` names, read off the same local clock. */
export function dateToDay(date: Date): string {
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const SHORT = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
});
const LONG = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  weekday: "long",
  month: "long",
  day: "numeric",
  year: "numeric",
});

/** "Sat, Jul 11, 2026" — or, for a screen reader, "Saturday, July 11, 2026". */
export function dayLabel(value: string, style: "short" | "long" = "short"): string {
  const parts = parseDay(value);
  if (!parts) return value;
  const ms = Date.UTC(parts.year, parts.month - 1, parts.day);
  return (style === "long" ? LONG : SHORT).format(ms);
}

/** The day it is at `ms` on a zone's wall clock. */
export function todayIn(ms: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/**
 * The week's first day for a locale, as the calendar counts it (0 = Sunday).
 *
 * The browser's own date picker starts the week where the visitor's locale
 * does, and this keeps that: Monday in the Netherlands, Sunday in the US.
 * A runtime without `Intl.Locale` week data, or a locale it cannot read,
 * gets Monday, the ISO week.
 */
export function weekStartFor(
  locale: string | undefined
): 0 | 1 | 2 | 3 | 4 | 5 | 6 {
  try {
    if (!locale) return 1;
    const info = new Intl.Locale(locale) as Intl.Locale & {
      getWeekInfo?: () => { firstDay: number };
      weekInfo?: { firstDay: number };
    };
    const firstDay = info.getWeekInfo?.().firstDay ?? info.weekInfo?.firstDay;
    if (typeof firstDay !== "number" || firstDay < 1 || firstDay > 7) return 1;
    return (firstDay % 7) as 0 | 1 | 2 | 3 | 4 | 5 | 6;
  } catch {
    return 1;
  }
}

/** The visitor's own week start, read in the browser; Monday on the server. */
export function browserWeekStart(): 0 | 1 | 2 | 3 | 4 | 5 | 6 {
  return weekStartFor(typeof navigator === "undefined" ? undefined : navigator.language);
}

const TIME_24 = /^(\d{1,2})(?:[:.](\d{2}))?$/;
const TIME_DIGITS = /^(\d{1,2})(\d{2})$/;
const TIME_12 = /^(\d{1,2})(?:[:.](\d{2}))?\s*([ap])\.?m?\.?$/;

/**
 * A typed time as `HH:MM` on a 24-hour clock, or null when it is not one.
 * Takes "9:05", "905", "14", "14.30", and a 12-hour "2:30 pm" too, because
 * that is how half the world writes a time down.
 */
export function parseTime(text: string): string | null {
  const value = text.trim().toLowerCase();
  let hour: number;
  let minute: number;
  const twelve = TIME_12.exec(value);
  if (twelve) {
    hour = Number(twelve[1]);
    minute = Number(twelve[2] ?? 0);
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (twelve[3] === "p" ? 12 : 0);
  } else {
    const match = TIME_24.exec(value) ?? TIME_DIGITS.exec(value);
    if (!match) return null;
    hour = Number(match[1]);
    minute = Number(match[2] ?? 0);
  }
  if (hour > 23 || minute > 59) return null;
  return `${pad(hour)}:${pad(minute)}`;
}

/**
 * One hour or one minute on from a time, wrapping round the day and leaving
 * the other part alone, the way the arrow keys step a native time field.
 * A half-typed time steps from what can be read of it, or from midnight.
 */
export function stepTime(text: string, part: "hour" | "minute", delta: number): string {
  const [hour, minute] = (parseTime(text) ?? "00:00").split(":").map(Number) as [number, number];
  if (part === "hour") return `${pad((((hour + delta) % 24) + 24) % 24)}:${pad(minute)}`;
  return `${pad(hour)}:${pad((((minute + delta) % 60) + 60) % 60)}`;
}
