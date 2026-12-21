/**
 * The session filter model, shared by the chip row, the filter builder, the
 * URL and every filtered read.
 *
 * The one sentence that decides every number under a filter: **a filter
 * selects sessions, and the report then describes everything those sessions
 * did.** A visitor who arrives from YouTube and reads five pages shows five
 * pages under `Source: youtube.com`, not one: only the landing pageview
 * carries the referrer, and filtering pageviews would report that YouTube
 * sends people who bounce, which is the opposite of the truth.
 *
 * Two kinds of dimension follow that one rule differently. A **session
 * attribute** (source, country, device, entry page…) is one value per visit,
 * and a clause compares it. An **event-scoped** dimension (`page`,
 * `hostname`, `event`) is something that happened inside the visit, so a
 * clause is existential: `page is /pricing` is the visits that viewed
 * `/pricing` at least once, and `page is not /pricing` is the visits that
 * NEVER viewed it. Not "viewed something else", which is nearly all of them.
 *
 * The wire format is a URL-encoded JSON array on one `filters` parameter:
 *
 *     [{"dimension":"country","operator":"is","values":["US","CA"]}]
 *
 * JSON rather than a compact `dimension:op:value` string because a city name
 * can contain a comma, a colon and an apostrophe (N'Djamena), and a delimiter
 * syntax would need an escaping rule the dashboard, `/v1/read` and MCP would
 * each have to implement identically.
 *
 * Values within one clause are an OR. Clauses are an AND. This file is the
 * dashboard's copy of the grammar the server defines
 * (`packages/domain/src/analytics-filters.ts`): the dashboard may not import
 * the server package, so the vocabulary is restated here and the server is
 * the one that refuses what this copy gets wrong.
 */

import { DATACENTER_SOURCES } from "@openanalytics/contracts";
import { VISITOR_TYPE_LABEL, VISITOR_TYPES } from "./new-vs-returning";
import { trackerEventLabel } from "./outbound-links";

export const FILTER_DIMENSIONS = [
  "referrer_domain",
  "channel",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "country",
  "city",
  "device_type",
  "browser",
  "os",
  "entry_page",
  "exit_page",
  "page",
  "hostname",
  "event",
  "visitor_type",
  "datacenter",
] as const;

export const DATACENTER_VALUES: readonly string[] = ["marked", ...DATACENTER_SOURCES];

export type FilterDimension = (typeof FILTER_DIMENSIONS)[number];

/** Matched against the events inside a session, not one value of it. */
export const EVENT_FILTER_DIMENSIONS: readonly FilterDimension[] = [
  "page",
  "hostname",
  "event",
  "datacenter",
];

export const FILTER_OPERATORS = [
  "is",
  "is_not",
  "contains",
  "not_contains",
] as const;

export type FilterOperator = (typeof FILTER_OPERATORS)[number];

export const CHANNELS = [
  "paid",
  "email",
  "affiliate",
  "ai",
  "organic_search",
  "social",
  "referral",
  "direct",
] as const;

/** The server's own caps. */
export const MAX_FILTER_CLAUSES = 10;
export const MAX_EVENT_FILTER_CLAUSES = 4;
export const MAX_VALUES_PER_CLAUSE = 20;
export const MAX_VALUE_LENGTH = 256;

export type FilterClause = {
  dimension: FilterDimension;
  operator: FilterOperator;
  /** `is` matches exactly; `contains` case-insensitively. `""` is Direct. */
  values: string[];
  /** Only on an `event` clause: one property the event must also carry. */
  where?: { key: string; value: string };
};

const isDimension = (value: unknown): value is FilterDimension =>
  FILTER_DIMENSIONS.includes(value as FilterDimension);

export function isEventDimension(dimension: FilterDimension): boolean {
  return EVENT_FILTER_DIMENSIONS.includes(dimension);
}

export function isNegative(operator: FilterOperator): boolean {
  return operator === "is_not" || operator === "not_contains";
}

export function isSubstring(operator: FilterOperator): boolean {
  return operator === "contains" || operator === "not_contains";
}

/**
 * The dimensions whose value is one of a few fixed names, picked from a list
 * rather than typed: a channel (eight) and a visitor type (three).
 */
export function isFixedValueDimension(dimension: FilterDimension): boolean {
  return dimension === "channel" || dimension === "visitor_type" || dimension === "datacenter";
}

/**
 * The operators a dimension takes: all four, except a channel and a visitor
 * type, which are fixed names with no substring worth asking for.
 */
export function operatorsFor(
  dimension: FilterDimension
): readonly FilterOperator[] {
  return isFixedValueDimension(dimension) ? ["is", "is_not"] : FILTER_OPERATORS;
}

/** What the chip row and the builder call each dimension. */
export const DIMENSION_LABEL: Record<FilterDimension, string> = {
  referrer_domain: "Source",
  channel: "Channel",
  utm_source: "UTM source",
  utm_medium: "UTM medium",
  utm_campaign: "UTM campaign",
  utm_term: "UTM term",
  utm_content: "UTM content",
  country: "Country",
  city: "City",
  device_type: "Device",
  browser: "Browser",
  os: "OS",
  entry_page: "Entry page",
  exit_page: "Exit page",
  page: "Page",
  hostname: "Hostname",
  event: "Event",
  visitor_type: "Visitor type",
  datacenter: "Data-centre traffic",
};

/** The builder's groups, in the order a visit happens. */
export const DIMENSION_GROUPS: readonly {
  label: string;
  dimensions: readonly FilterDimension[];
}[] = [
  {
    label: "Acquisition",
    dimensions: [
      "referrer_domain",
      "channel",
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "utm_term",
      "utm_content",
    ],
  },
  {
    label: "Visitor",
    dimensions: ["visitor_type", "datacenter", "country", "city", "device_type", "browser", "os"],
  },
  {
    label: "Behaviour",
    dimensions: ["entry_page", "exit_page", "page", "hostname", "event"],
  },
];

/**
 * How an operator reads in a sentence. For an event-scoped dimension the
 * verb is spelled out, because "Page is not /pricing" invites the wrong
 * reading and "never viewed /pricing" does not.
 */
export function operatorLabel(
  dimension: FilterDimension,
  operator: FilterOperator
): string {
  if (dimension === "event") {
    return {
      is: "fired",
      is_not: "never fired",
      contains: "fired one containing",
      not_contains: "never fired one containing",
    }[operator];
  }
  if (dimension === "page" || dimension === "hostname") {
    return {
      is: "viewed",
      is_not: "never viewed",
      contains: "viewed one containing",
      not_contains: "never viewed one containing",
    }[operator];
  }
  return {
    is: "is",
    is_not: "is not",
    contains: "contains",
    not_contains: "does not contain",
  }[operator];
}

export const CHANNEL_LABEL: Record<(typeof CHANNELS)[number], string> = {
  paid: "Paid",
  email: "Email",
  affiliate: "Affiliate",
  ai: "AI",
  organic_search: "Organic search",
  social: "Social",
  referral: "Referral",
  direct: "Direct",
};

/**
 * Region names for the country chips, resolved lazily: `Intl.DisplayNames`
 * can throw where ICU data is missing, and a chip that says `DE` in that
 * one environment beats a chip row that crashes in it.
 */
let regionNames: Intl.DisplayNames | null | undefined;
function countryLabel(code: string): string {
  if (regionNames === undefined) {
    try {
      regionNames = new Intl.DisplayNames(["en"], { type: "region" });
    } catch {
      regionNames = null;
    }
  }
  if (regionNames === null) return code;
  try {
    return regionNames.of(code.toUpperCase()) ?? code;
  } catch {
    return code;
  }
}

/**
 * What a chip shows for one value. The wire value is what the session entry
 * stores (the ISO code, the raw token, the canonical host) and never changes;
 * this is only how the chip spells it, which is why a country reads
 * "Germany" while the filter still says `DE`. The empty value is the absence
 * the report already names: Direct for a source, "(none)" for a tag.
 *
 * `exact` is false for a substring operator, where the value is a fragment
 * the person typed and must be shown as typed: `de` is not Germany there.
 */
export function filterValueLabel(
  dimension: FilterDimension,
  value: string,
  exact = true
): string {
  if (!exact) return value;
  if (value === "") return dimension === "referrer_domain" ? "Direct" : "(none)";
  if (dimension === "country") return countryLabel(value);
  if (dimension === "datacenter") {
    const labels: Record<string, string> = {
      marked: "Any hosting network",
      aws: "AWS",
      gcp: "Google Cloud",
      digitalocean: "DigitalOcean",
      oracle: "Oracle Cloud",
      linode: "Linode",
      vultr: "Vultr",
      dbip: "DB-IP",
    };
    return labels[value] ?? value;
  }
  // The tracker's own events read as the Custom events card names them
  // ("Scrolled 50%"), so a chip says what the row it came from said.
  if (dimension === "event") return trackerEventLabel(value) ?? value;
  if (dimension === "channel") {
    return CHANNEL_LABEL[value as (typeof CHANNELS)[number]] ?? value;
  }
  if (dimension === "visitor_type") {
    return VISITOR_TYPE_LABEL[value as keyof typeof VISITOR_TYPE_LABEL] ?? value;
  }
  if (dimension === "device_type") {
    const device: Record<string, string> = {
      desktop: "Desktop",
      mobile: "Mobile",
      tablet: "Tablet",
      unknown: "Other",
    };
    return device[value] ?? value;
  }
  return value;
}

/** A clause as a sentence, for a chip's title and a screen reader. */
export function describeClause(clause: FilterClause): string {
  const exact = !isSubstring(clause.operator);
  const values = clause.values
    .map((value) => filterValueLabel(clause.dimension, value, exact))
    .join(" or ");
  const where =
    clause.where === undefined
      ? ""
      : ` with ${clause.where.key} = ${clause.where.value}`;
  const subject =
    isEventDimension(clause.dimension) ? "" : `${DIMENSION_LABEL[clause.dimension]} `;
  const verb = operatorLabel(clause.dimension, clause.operator);
  const sentence = `${subject}${verb} ${values}${where}`;
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

/**
 * Whether two clauses on one dimension and operator are one clause: the
 * server's own rule. A negative pair always is ("never A" and "never B" is
 * "never either"). A positive `is` pair is one only on a session attribute,
 * where the AND could match nothing; on a page or an event it is two
 * requirements — viewed both — and `contains` pairs are two everywhere.
 */
export function mergesOnRepeat(clause: FilterClause): boolean {
  if (isNegative(clause.operator)) return true;
  return clause.operator === "is" && !isEventDimension(clause.dimension);
}

const whereKey = (where: FilterClause["where"]): string =>
  where === undefined ? "" : `${where.key}\u0000${where.value}`;

/** Two clauses that would land in the same chip. */
function sameSlot(a: FilterClause, b: FilterClause): boolean {
  return (
    a.dimension === b.dimension &&
    a.operator === b.operator &&
    whereKey(a.where) === whereKey(b.where)
  );
}

function sameClause(a: FilterClause, b: FilterClause): boolean {
  return (
    sameSlot(a, b) &&
    a.values.length === b.values.length &&
    a.values.every((value) => b.values.includes(value))
  );
}

/**
 * The `filters` query value for a clause set, or `undefined` for none. And
 * `undefined` matters: an absent parameter is the unfiltered read at its
 * unfiltered cost, while an empty array would still be a parameter to parse.
 * The clause and value order is left as-is; the server normalizes internally,
 * so two orders of the same chips are one cache entry without the client
 * sorting anything.
 */
export function serializeFilters(
  clauses: readonly FilterClause[]
): string | undefined {
  if (clauses.length === 0) return undefined;
  return JSON.stringify(
    clauses.map((clause) => ({
      dimension: clause.dimension,
      operator: clause.operator,
      values: clause.values,
      ...(clause.where === undefined
        ? {}
        : { where: { [clause.where.key]: clause.where.value } }),
    }))
  );
}

function parseOperator(
  raw: unknown,
  dimension: FilterDimension
): FilterOperator | null {
  // No operator, `eq` and `in` are what links written before the operators
  // existed carry. They all meant "is".
  const operator = raw === undefined || raw === "eq" || raw === "in" ? "is" : raw;
  return operatorsFor(dimension).includes(operator as FilterOperator)
    ? (operator as FilterOperator)
    : null;
}

function parseWhere(raw: unknown): FilterClause["where"] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length !== 1) return undefined;
  const [key, value] = entries[0] as [string, unknown];
  if (key === "" || typeof value !== "string") return undefined;
  return { key, value: value.slice(0, MAX_VALUE_LENGTH) };
}

/**
 * Clauses from a raw `filters` query value (already URL-decoded by
 * `URLSearchParams`). Anything malformed folds to no filters rather than
 * throwing: the string arrives from a shared or hand-edited URL, and a page
 * that crashes on a bad link is worse than one that opens unfiltered.
 * Unknown dimensions and operators are dropped clause by clause, so a link
 * written against a future build still applies the clauses this one knows.
 */
export function parseFilters(raw: string | null): FilterClause[] {
  if (raw === null || raw === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  let clauses: readonly FilterClause[] = [];
  for (const entry of parsed) {
    if (typeof entry !== "object" || entry === null) continue;
    const { dimension, operator: rawOperator, values, where } = entry as {
      dimension?: unknown;
      operator?: unknown;
      values?: unknown;
      where?: unknown;
    };
    if (!isDimension(dimension) || !Array.isArray(values)) continue;
    const operator = parseOperator(rawOperator, dimension);
    if (operator === null) continue;
    const clean = [
      ...new Set(
        values
          .filter((value): value is string => typeof value === "string")
          .map((value) => value.slice(0, MAX_VALUE_LENGTH))
          .filter((value) => isValueAllowed(dimension, operator, value))
      ),
    ].slice(0, MAX_VALUES_PER_CLAUSE);
    if (clean.length === 0) continue;
    const condition = dimension === "event" ? parseWhere(where) : undefined;
    clauses = withClause(clauses, {
      dimension,
      operator,
      values: clean,
      ...(condition === undefined ? {} : { where: condition }),
    });
  }
  return [...clauses];
}

/**
 * Whether a value can be asked for at all. The empty value is a real stored
 * value for a session attribute (no referrer is Direct) and names nothing as
 * a page, an event or a fragment to search for. A channel is one of eight,
 * a visitor type one of three.
 */
export function isValueAllowed(
  dimension: FilterDimension,
  operator: FilterOperator,
  value: string
): boolean {
  if (dimension === "datacenter") return DATACENTER_VALUES.includes(value);
  if (value === "") return !isSubstring(operator) && !isEventDimension(dimension);
  if (dimension === "channel") {
    return (CHANNELS as readonly string[]).includes(value);
  }
  if (dimension === "visitor_type") {
    return (VISITOR_TYPES as readonly string[]).includes(value);
  }
  return true;
}

/** Whether the set has room for one more clause on `dimension`. */
export function canAddClause(
  clauses: readonly FilterClause[],
  dimension: FilterDimension
): boolean {
  if (clauses.length >= MAX_FILTER_CLAUSES) return false;
  if (!isEventDimension(dimension)) return true;
  return (
    clauses.filter((clause) => isEventDimension(clause.dimension)).length <
    MAX_EVENT_FILTER_CLAUSES
  );
}

/**
 * The set with one whole clause added: the builder's operation.
 *
 * Where the server would merge it into an existing clause (`mergesOnRepeat`)
 * it is merged here too, so the chips show the query that will run. Otherwise
 * it is a second requirement and gets its own chip. A clause the set has no
 * room for returns the set unchanged (same reference).
 */
export function withClause(
  clauses: readonly FilterClause[],
  clause: FilterClause
): readonly FilterClause[] {
  if (clause.values.length === 0) return clauses;
  if (clauses.some((existing) => sameClause(existing, clause))) return clauses;
  const target = mergesOnRepeat(clause)
    ? clauses.findIndex((existing) => sameSlot(existing, clause))
    : -1;
  if (target === -1) {
    return canAddClause(clauses, clause.dimension) ? [...clauses, clause] : clauses;
  }
  return clauses.map((existing, index) =>
    index === target
      ? {
          ...existing,
          values: [...new Set([...existing.values, ...clause.values])].slice(
            0,
            MAX_VALUES_PER_CLAUSE
          ),
        }
      : existing
  );
}

/**
 * A clause set with `value` added under `operator`: the row-click operation.
 *
 * A row press means "this one too", so the value joins the chip that already
 * holds its dimension and operator as an OR — including on a page or an
 * event, where a second requirement is something only the builder states.
 * Adding what is already there returns the set unchanged (same reference),
 * and a clause at the value cap stays as it is rather than dropping one.
 *
 * The value is taken out of the opposite chip first: a row cannot be both
 * "is" and "is not", and pressing the other way is how a person changes
 * their mind.
 */
export function withFilterValue(
  clauses: readonly FilterClause[],
  dimension: FilterDimension,
  value: string,
  operator: FilterOperator = "is"
): readonly FilterClause[] {
  const clean = value.slice(0, MAX_VALUE_LENGTH);
  if (!isValueAllowed(dimension, operator, clean)) return clauses;
  if (hasFilterValue(clauses, dimension, clean, operator)) return clauses;

  const opposite: FilterOperator = operator === "is" ? "is_not" : "is";
  const cleared =
    operator === "is" || operator === "is_not"
      ? clauses.flatMap((clause) => {
          if (
            clause.dimension !== dimension ||
            clause.operator !== opposite ||
            clause.where !== undefined ||
            !clause.values.includes(clean)
          ) {
            return [clause];
          }
          const kept = clause.values.filter((existing) => existing !== clean);
          return kept.length === 0 ? [] : [{ ...clause, values: kept }];
        })
      : [...clauses];

  const target = cleared.findIndex(
    (clause) =>
      clause.dimension === dimension &&
      clause.operator === operator &&
      clause.where === undefined
  );
  if (target === -1) {
    return canAddClause(cleared, dimension)
      ? [...cleared, { dimension, operator, values: [clean] }]
      : clauses;
  }
  const existing = cleared[target] as FilterClause;
  if (existing.values.length >= MAX_VALUES_PER_CLAUSE) return clauses;
  return cleared.map((clause, index) =>
    index === target ? { ...clause, values: [...clause.values, clean] } : clause
  );
}

/** Whether a value is already in a chip for its dimension and operator. */
export function hasFilterValue(
  clauses: readonly FilterClause[],
  dimension: FilterDimension,
  value: string,
  operator: FilterOperator = "is"
): boolean {
  return clauses.some(
    (clause) =>
      clause.dimension === dimension &&
      clause.operator === operator &&
      clause.where === undefined &&
      clause.values.includes(value)
  );
}

/**
 * The set without some values of the clause at `index`: a single chip's
 * remove while its clause still holds others. A clause emptied this way is
 * dropped whole, because a clause with no values is not "match nothing", it
 * is a parameter the server would refuse.
 */
export function withoutFilterValues(
  clauses: readonly FilterClause[],
  index: number,
  values: readonly string[]
): readonly FilterClause[] {
  return clauses.flatMap((clause, at) => {
    if (at !== index) return [clause];
    const kept = clause.values.filter((value) => !values.includes(value));
    return kept.length === 0 ? [] : [{ ...clause, values: kept }];
  });
}

/** The set without the clause at `index`: the folded chip's remove. */
export function withoutClause(
  clauses: readonly FilterClause[],
  index: number
): readonly FilterClause[] {
  return clauses.filter((_, at) => at !== index);
}

/**
 * The clauses a screen may show, for a screen that filters by less than the
 * whole vocabulary (a public share filters only by what it publishes). The
 * rest are dropped rather than sent: the server would refuse the request,
 * and a link from the owner's dashboard should open, not error.
 */
export function restrictClauses(
  clauses: readonly FilterClause[],
  allowed: readonly FilterDimension[]
): readonly FilterClause[] {
  const kept = clauses.filter((clause) => allowed.includes(clause.dimension));
  return kept.length === clauses.length ? clauses : kept;
}
