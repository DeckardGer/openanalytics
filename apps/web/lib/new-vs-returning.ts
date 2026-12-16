import type { components } from "@openanalytics/contracts";

/**
 * What the New vs returning card makes of
 * `GET /v1/sites/{site_id}/analytics/new-vs-returning`.
 *
 * The definition is the server's and is restated only where a person reads
 * it: over the range, a visitor is **new** when their first visit ever to the
 * site starts inside it, **returning** when they had a visit before it, and
 * **unknown** when the site cannot recognise them from one day to the next.
 * Only a cookie-mode visitor or a signed-in (identified) user can be
 * recognised. A cookieless visitor is a different id every day, so the card
 * says "unknown" rather than calling them new, and says why.
 *
 * Pure, and typed off the contract alone, so it is tested without the client.
 */

export type VisitorTypesResponse = components["schemas"]["VisitorTypesResponse"];
export type VisitorTypeCounts = components["schemas"]["VisitorTypeCounts"];
export type VisitorType = components["schemas"]["VisitorType"];

/** In the order the card lists them and the filter builder offers them. */
export const VISITOR_TYPES: readonly VisitorType[] = [
  "new",
  "returning",
  "unknown",
];

export const VISITOR_TYPE_LABEL: Record<VisitorType, string> = {
  new: "New",
  returning: "Returning",
  unknown: "Unknown",
};

/**
 * The ⓘ beside the card's title: the definition, in the card's own words.
 *
 * The second-last sentence is there because the card and the Visitors figure
 * count different things on purpose: the card, every visitor with a visit
 * starting in the range, a visit with no page view included (a custom event,
 * a sign-in or a payment alone); the Visitors figure, everyone who viewed a
 * page in the range, in a visit that may have started before it. Under
 * "Visitor type is Returning" the two then differ by a few, either way.
 */
export const NEW_VS_RETURNING_CAVEAT =
  "New: their first visit ever starts in this range. Returning: they visited before it. Only a cookie-mode visitor or a signed-in user can be recognised; everyone else is Unknown, never guessed. Counted from visits that start in the range, a visit with no page view included, while Visitors counts who viewed a page, so a row and Visitors under its filter can differ by a few. At most 92 days.";

export type VisitorTypeRow = {
  type: VisitorType;
  label: string;
  visitors: number;
};

/**
 * The card's rows.
 *
 * New and Returning are a pair: once anyone at all is recognised both are
 * drawn, a zero included, because "0 returning" is an answer and a missing
 * row is not. Unknown appears only when somebody is unknown, and is the only
 * row on a site where nobody can be recognised. No visits, no rows.
 */
export function visitorTypeRows(
  response: Pick<VisitorTypesResponse, "types">
): VisitorTypeRow[] {
  const { types } = response;
  const recognised = types.new.visitors + types.returning.visitors > 0;
  return VISITOR_TYPES.filter((type) =>
    type === "unknown" ? types.unknown.visitors > 0 : recognised
  ).map((type) => ({
    type,
    label: VISITOR_TYPE_LABEL[type],
    visitors: types[type].visitors,
  }));
}

/**
 * Which explanation the card owes under its rows, if any.
 *
 * - `cookieless`: the site derives a daily-rotating id, so nearly everyone is
 *   unknown and cookie mode is what would change that.
 * - `partial`: the site is in cookie mode and some visitors are unknown all
 *   the same: no cookie reached the collector (no consent, a blocked cookie,
 *   a server-side event), or the visit predates cookie mode.
 */
export function visitorTypeNote(
  response: Pick<VisitorTypesResponse, "types" | "visitor_identity">
): "cookieless" | "partial" | null {
  if (response.types.unknown.visitors === 0) return null;
  return response.visitor_identity === "cookieless" ? "cookieless" : "partial";
}

const plural = (count: number, one: string, many: string): string =>
  `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;

/** A row's tooltip: what that type's visits amounted to. */
export function visitorTypeDetail(counts: VisitorTypeCounts): string {
  const visits = plural(counts.sessions, "visit", "visits");
  if (counts.sessions === 0) return visits;
  const engaged = Math.round((counts.engaged_sessions / counts.sessions) * 100);
  const pages = Number((counts.pageviews / counts.sessions).toFixed(1));
  return `${visits} · ${engaged}% engaged · ${pages} ${pages === 1 ? "page" : "pages"} per visit`;
}

/** The longest range the read serves, in days (the api's cap). */
export const NEW_VS_RETURNING_MAX_SPAN_DAYS = 92;

export const NEW_VS_RETURNING_TOO_LONG = `New and returning visitors are counted over ${NEW_VS_RETURNING_MAX_SPAN_DAYS} days at most. Pick a shorter range to see them.`;

const QUARTER_HOUR_MS = 15 * 60_000;

/**
 * Whether the range is past the read's cap, measured as the api measures it
 * (rounded outward to quarter hours), so a range it would refuse is never
 * sent. An unparseable range is held too.
 *
 * The rounding is `snappedSpanDays` in `row-revenue.ts`, restated rather than
 * imported: the filter model imports this file for the type names, the public
 * share board imports the filter model, and the share bundle carries no
 * revenue code.
 */
export function newVsReturningSpanTooLong(range: {
  from: string;
  to: string;
}): boolean {
  const from = Date.parse(range.from);
  const to = Date.parse(range.to);
  if (Number.isNaN(from) || Number.isNaN(to)) return true;
  const quarters =
    Math.ceil(to / QUARTER_HOUR_MS) - Math.floor(from / QUARTER_HOUR_MS);
  return (
    (quarters * QUARTER_HOUR_MS) / 86_400_000 > NEW_VS_RETURNING_MAX_SPAN_DAYS
  );
}
