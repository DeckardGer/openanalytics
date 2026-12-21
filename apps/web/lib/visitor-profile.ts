import type {
  SourceChannel,
  VisitorProfile,
  VisitorProfileSession,
  VisitorSearchKind,
  VisitorSearchRequest,
  VisitorSearchResponse,
} from "@/lib/api";
import { CHANNEL_LABELS } from "@/lib/source-rows";

/**
 * The Visitors screens' pure half: what a search sends, and the sentences a
 * profile says about itself. The server decides everything that matters —
 * who may see money, how a user id is hashed — and this only words it.
 */

export type SearchMode = "user" | "email" | "visitor";

/** Visitor ids are searched by their start; shorter than this matches noise. */
const MIN_VISITOR_PREFIX = 6;
/** The tracker sends at most this much of an `identify()` id; the server refuses longer. */
const MAX_USER_ID_LENGTH = 128;

/** A search by email matches any part of an address; shorter matches too much. */
const MIN_EMAIL_TERM = 3;
/** An address is at most this long, so a search for one is too. */
const MAX_EMAIL_LENGTH = 254;

/** One page of the list. */
export const VISITOR_PAGE_SIZE = 50;

export function searchBodyFor(input: {
  mode: SearchMode;
  query: string;
  kind: VisitorSearchKind;
  days: number | "all";
  filters?: string | undefined;
  cursor?: string | undefined;
}):
  | { ok: true; body: VisitorSearchRequest }
  | { ok: false; message: string } {
  const query = input.query.trim();
  if (input.days === "all" && (!query || input.filters)) {
    return {
      ok: false,
      message: "To search all time, enter an ID or email and clear overview filters.",
    };
  }
  const base: VisitorSearchRequest = {
    kind: input.kind,
    ...(input.days === "all" ? { all_time: true } : { days: input.days }),
    limit: VISITOR_PAGE_SIZE,
    ...(input.filters ? { filters: input.filters } : {}),
    ...(input.cursor ? { cursor: input.cursor } : {}),
  };
  if (query === "") return { ok: true, body: base };
  if (input.mode === "visitor") {
    if (query.length < MIN_VISITOR_PREFIX) {
      return { ok: false, message: "Type at least 6 characters of a visitor ID." };
    }
    return { ok: true, body: { visitor: query, ...base } };
  }
  if (input.mode === "email") {
    if (query.length < MIN_EMAIL_TERM) {
      return { ok: false, message: "Type at least 3 characters of an email." };
    }
    if (query.length > MAX_EMAIL_LENGTH || /\s/.test(query)) {
      return { ok: false, message: "That is not part of an email address." };
    }
    // In the POST body, like a user ID, so that an address is never in a URL.
    return { ok: true, body: { email: query, ...base } };
  }
  if (query.length > MAX_USER_ID_LENGTH) {
    return { ok: false, message: `A user ID is at most ${MAX_USER_ID_LENGTH} characters.` };
  }
  // The site's own id travels in a POST body; the server hashes it the way
  // ingest stored it and never echoes it back.
  return { ok: true, body: { user_id: query, ...base } };
}

/** What a profile can honestly cover, given the kind of id it is keyed on. */
export function idKindNote(
  kind: VisitorProfile["identity"]["id_kind"] | "account",
  linked: number
): string {
  if (kind === "account") {
    return "This profile follows one signed-in account across its visitor IDs in the selected range.";
  }
  if (kind === "stable") {
    return "Cookie visitor: the same browser across days, with consent.";
  }
  if (linked === 0) {
    return "Cookieless visitor: this ID changes at UTC midnight, so the profile covers one day of one browser.";
  }
  return `This ID changes at UTC midnight. The profile also includes ${linked} other visitor ${
    linked === 1 ? "ID" : "IDs"
  } linked through identify().`;
}

export function sessionSummary(session: VisitorProfileSession): string {
  const events = session.entries.filter(
    (entry) => entry.type === "custom_event" || entry.type === "conversion"
  ).length;
  const parts: string[] = [];
  if (session.pageviews > 0) {
    parts.push(`${session.pageviews} ${session.pageviews === 1 ? "page" : "pages"}`);
  }
  if (events > 0) parts.push(`${events} ${events === 1 ? "event" : "events"}`);
  const minutes = Math.round(
    (Date.parse(session.ended_at) - Date.parse(session.started_at)) / 60_000
  );
  if (Number.isFinite(minutes) && minutes > 0) parts.push(`${minutes} min`);
  return parts.join(" · ");
}

/**
 * A session's rows as the timeline shows them: every stored entry, except that
 * a sign-in appears once, at the first `identify` of the session.
 *
 * A site that calls `identify()` on each full page load — the usual way to
 * wire it — stores one identify event per page, and the response never says
 * which user signed in, so every one of them reads the same "Signed in". The
 * repeats say nothing the first did not. Presentation only: the events are
 * stored, exported and counted as they arrived.
 */
export function timelineEntries(
  session: VisitorProfileSession
): VisitorProfileSession["entries"] {
  // The first sign-in is found in time order, then the session reads newest
  // first, the same way the profile lists its sessions.
  let signedIn = false;
  return session.entries
    .filter((entry) => {
      if (entry.type !== "identify") return true;
      if (signedIn) return false;
      signedIn = true;
      return true;
    })
    .reverse();
}

export function acquisitionLabel(
  acquisition: NonNullable<VisitorProfile["acquisition"]>
): string {
  const channel = CHANNEL_LABELS[acquisition.channel as SourceChannel];
  if (acquisition.channel === "direct") return channel;
  const source = acquisition.referrer_domain || acquisition.utm_source;
  return source === "" ? channel : `${source} · ${channel}`;
}

/**
 * A visitor's profile. From a user-id search row, with its `identity_context`:
 * the profile then follows that user's links even if the visitor ID was
 * shared with someone else. The context is an opaque digest, never the user ID.
 */
export function profileHref(
  slug: string,
  visitor: string,
  context?: string | null,
  days?: number
): string {
  const path = `/dashboard/${encodeURIComponent(slug)}/visitors/${encodeURIComponent(visitor)}`;
  const query = new URLSearchParams();
  if (context) query.set("context", context);
  if (days !== undefined) query.set("days", String(days));
  return query.size ? `${path}?${query}` : path;
}

/** The `context` search parameter, if it is one the server could have issued. */
export function identityContextFrom(value: string | null): string | undefined {
  return value !== null && /^[0-9a-f]{64}$/.test(value) ? value : undefined;
}

// A page boundary may split a session, even between its last pageview and
// a run of events. Reclassify groups only after joining their entries.
export function mergeTimeline(current: VisitorProfile, older: VisitorProfile): VisitorProfile {
  const groups = new Map<string, VisitorProfileSession>();
  for (const part of [current, older]) {
    for (const group of [...part.sessions, ...(part.event_groups ?? [])]) {
      const newer = groups.get(group.session_id);
      groups.set(
        group.session_id,
        newer
          ? {
              ...group,
              ended_at: newer.ended_at,
              pageviews: group.pageviews + newer.pageviews,
              entries: [...group.entries, ...newer.entries],
            }
          : group
      );
    }
  }
  const ordered = [...groups.values()].sort((a, b) =>
    b.started_at.localeCompare(a.started_at) || b.session_id.localeCompare(a.session_id)
  );
  const goals = new Map(current.goals.map((goal) => [goal.name, goal]));
  for (const goal of older.goals) {
    const newer = goals.get(goal.name);
    goals.set(goal.name, newer ? { ...newer, count: newer.count + goal.count } : goal);
  }
  return {
    ...older,
    sessions: ordered.filter((group) => group.pageviews > 0),
    event_groups: ordered.filter((group) => group.pageviews === 0),
    goals: [...goals.values()],
  };
}

/* Mock data — what the screens were designed against (`NEXT_PUBLIC_MOCK_API`). */

export const MOCK_VISITOR_SEARCH: VisitorSearchResponse = {
  meta: {
    requested_range: {
      from: "2026-06-23T15:00:00.000Z",
      to: "2026-07-23T15:00:00.000Z",
    },
    freshness: {
      state: "ok",
      watermark: "2026-07-23T14:59:00.000Z",
      as_of: "2026-07-23T15:00:00.000Z",
    },
    truncated: false,
    provisional: true,
  },
  items: [
    {
      visitor: "v_8f3a2c71d0e94b5a",
      id_kind: "stable",
      identified: true,
      is_account: true,
      // Customer emails on, and the viewer an owner or admin: the address
      // the site passed to identify().
      email: "ana@example.com",
      country: "NL",
      device_type: "desktop",
      browser: "firefox",
      os: "macos",
      first_seen: "2026-07-02T09:14:00.000Z",
      last_seen: "2026-07-23T14:41:00.000Z",
      pageviews: 23,
      sessions: 6,
      events: 9,
      conversions: 1,
      revenue: { amount_minor: 4900, currency: "EUR", transaction_count: 2 },
      identity_context: null,
    },
    {
      visitor: "4c1e9b0a77d2e5f3",
      id_kind: "daily",
      identified: false,
      is_account: false,
      country: "US",
      device_type: "mobile",
      browser: "safari",
      os: "ios",
      first_seen: "2026-07-23T12:02:00.000Z",
      last_seen: "2026-07-23T12:09:00.000Z",
      pageviews: 4,
      sessions: 1,
      events: 2,
      conversions: 0,
      identity_context: null,
    },
  ],
  next_cursor: null,
};

export const MOCK_VISITOR_PROFILE: VisitorProfile = {
  meta: MOCK_VISITOR_SEARCH.meta,
  truncation: { timeline: false, linked_visitors: false, payments: false, subscriptions: false },
  visitor: "v_8f3a2c71d0e94b5a",
  found: true,
  identity: {
    id_kind: "stable",
    identified: true,
    is_account: true,
    email: "ana@example.com",
    linked_visitors: [],
    ambiguous: false,
    first_seen: "2026-07-02T09:14:00.000Z",
    last_seen: "2026-07-23T14:41:00.000Z",
    country: "NL",
    device_type: "desktop",
    browser: "firefox",
    os: "macos",
  },
  activity: { pageviews: 23, sessions: 6, events: 9, conversions: 1 },
  acquisition: {
    first_touch_at: "2026-07-02T09:14:00.000Z",
    referrer_domain: "google.com",
    utm_source: "",
    utm_medium: "",
    utm_campaign: "",
    entry_page: "/blog/privacy-first-analytics",
    channel: "organic_search",
  },
  sessions: [
    {
      session_id: "s-2",
      started_at: "2026-07-23T14:30:00.000Z",
      ended_at: "2026-07-23T14:41:00.000Z",
      pageviews: 3,
      entries: [
        {
          event_id: "e-1",
          occurred_at: "2026-07-23T14:30:00.000Z",
          type: "page_view",
          name: "",
          label: "/pricing",
          page_path: "/pricing",
          page_title: "Pricing",
          referrer_domain: "",
          properties: {},
        },
        {
          event_id: "e-2",
          occurred_at: "2026-07-23T14:33:00.000Z",
          type: "custom_event",
          name: "oa:scroll_75",
          label: "Scrolled 75% of the page",
          page_path: "/pricing",
          page_title: "Pricing",
          referrer_domain: "",
          properties: {},
        },
        {
          event_id: "e-3",
          occurred_at: "2026-07-23T14:36:00.000Z",
          type: "page_view",
          name: "",
          label: "/checkout",
          page_path: "/checkout",
          page_title: "Checkout",
          referrer_domain: "",
          properties: {},
        },
        {
          event_id: "e-4",
          occurred_at: "2026-07-23T14:39:00.000Z",
          type: "conversion",
          name: "purchase",
          label: "Converted: purchase",
          page_path: "/checkout",
          page_title: "Checkout",
          referrer_domain: "",
          properties: { plan: "pro" },
        },
        {
          event_id: "e-5",
          occurred_at: "2026-07-23T14:41:00.000Z",
          type: "page_view",
          name: "",
          label: "/welcome",
          page_path: "/welcome",
          page_title: "Welcome",
          referrer_domain: "",
          properties: {},
        },
      ],
    },
    {
      session_id: "s-1",
      started_at: "2026-07-02T09:14:00.000Z",
      ended_at: "2026-07-02T09:20:00.000Z",
      pageviews: 2,
      entries: [
        {
          event_id: "e-0",
          occurred_at: "2026-07-02T09:14:00.000Z",
          type: "page_view",
          name: "",
          label: "/blog/privacy-first-analytics",
          page_path: "/blog/privacy-first-analytics",
          page_title: "Privacy-first analytics",
          referrer_domain: "google.com",
          properties: {},
        },
        {
          event_id: "e-00",
          occurred_at: "2026-07-02T09:20:00.000Z",
          type: "custom_event",
          name: "oa:outbound_link",
          label: "Clicked a link to github.com/openlabs",
          page_path: "/blog/privacy-first-analytics",
          page_title: "Privacy-first analytics",
          referrer_domain: "",
          properties: { url: "github.com/openlabs" },
        },
      ],
    },
  ],
  goals: [{ name: "purchase", count: 1, last_at: "2026-07-23T14:39:00.000Z" }],
  revenue: { amount_minor: 4900, currency: "EUR", transaction_count: 2 },
  payments: [
    {
      object_id: "ch_mock_2",
      occurred_at: "2026-07-23T14:39:00.000Z",
      status: "succeeded",
      currency: "EUR",
      amount_minor: 2900,
      reporting_currency: "EUR",
      reporting_amount_minor: 2900,
      product_name: "Pro",
      purchase_kind: "new",
      session_id: "s-2",
    },
    {
      object_id: "ch_mock_1",
      occurred_at: "2026-07-05T10:00:00.000Z",
      status: "succeeded",
      currency: "EUR",
      amount_minor: 2000,
      reporting_currency: "EUR",
      reporting_amount_minor: 2000,
      product_name: "Templates pack",
      purchase_kind: "one_off",
      session_id: "",
    },
  ],
  subscriptions: [
    {
      subscription_id: "sub_mock",
      status: "active",
      billing_interval: "month",
      started_at: "2026-07-23T14:39:00.000Z",
      updated_at: "2026-07-23T14:39:00.000Z",
      mrr_minor: 2900,
      currency: "EUR",
    },
  ],
};
