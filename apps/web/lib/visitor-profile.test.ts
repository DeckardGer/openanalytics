import { describe, expect, it } from "vitest";
import {
  acquisitionLabel,
  idKindNote,
  identityContextFrom,
  profileHref,
  mergeTimeline,
  MOCK_VISITOR_PROFILE,
  searchBodyFor,
  sessionSummary,
  timelineEntries,
} from "@/lib/visitor-profile";

describe("searchBodyFor", () => {
  it("puts the site's own user id in the body, trimmed, and nothing else that identifies", () => {
    expect(
      searchBodyFor({ mode: "user", query: "  ana@example.com ", kind: "recent", days: 30 })
    ).toEqual({ ok: true, body: { user_id: "ana@example.com", kind: "recent", days: 30, limit: 50 } });
  });

  it("searches a visitor id by its start, and refuses one too short to mean anything", () => {
    expect(
      searchBodyFor({ mode: "visitor", query: "v_abc123", kind: "recent", days: 30 })
    ).toEqual({ ok: true, body: { visitor: "v_abc123", kind: "recent", days: 30, limit: 50 } });
    expect(searchBodyFor({ mode: "visitor", query: "v_ab", kind: "recent", days: 30 })).toEqual({
      ok: false,
      message: "Type at least 6 characters of a visitor ID.",
    });
  });

  it("puts an email search in the body, trimmed, and refuses what cannot be part of an address", () => {
    expect(
      searchBodyFor({ mode: "email", query: "  ana@example.com ", kind: "recent", days: 30 })
    ).toEqual({ ok: true, body: { email: "ana@example.com", kind: "recent", days: 30, limit: 50 } });
    // Any part of an address is a search; two characters match too much.
    expect(searchBodyFor({ mode: "email", query: "@example", kind: "recent", days: 7 })).toEqual({
      ok: true,
      body: { email: "@example", kind: "recent", days: 7, limit: 50 },
    });
    expect(searchBodyFor({ mode: "email", query: "a@", kind: "recent", days: 30 })).toEqual({
      ok: false,
      message: "Type at least 3 characters of an email.",
    });
    expect(searchBodyFor({ mode: "email", query: "ana smith", kind: "recent", days: 30 })).toEqual({
      ok: false,
      message: "That is not part of an email address.",
    });
  });

  it("browses when the box is empty, carrying the kind, the filters and the cursor", () => {
    expect(
      searchBodyFor({
        mode: "user",
        query: "   ",
        kind: "identified",
        days: 7,
        filters: '[{"dimension":"country","operator":"is","values":["NL"]}]',
        cursor: "abc",
      })
    ).toEqual({
      ok: true,
      body: {
        kind: "identified",
        days: 7,
        limit: 50,
        filters: '[{"dimension":"country","operator":"is","values":["NL"]}]',
        cursor: "abc",
      },
    });
  });
});

describe("idKindNote", () => {
  it("says a cookieless profile is one UTC day unless identify() linked more", () => {
    expect(idKindNote("daily", 0)).toBe(
      "Cookieless visitor: this ID changes at UTC midnight, so the profile covers one day of one browser."
    );
    expect(idKindNote("daily", 3)).toBe(
      "This ID changes at UTC midnight. The profile also includes 3 other visitor IDs linked through identify()."
    );
    expect(idKindNote("stable", 0)).toBe(
      "Cookie visitor: the same browser across days, with consent."
    );
  });
});

describe("sessionSummary", () => {
  it("keeps goals without pageviews out of the session count", () => {
    expect(sessionSummary({
      session_id: "event",
      started_at: "2026-07-23T14:00:00.000Z",
      ended_at: "2026-07-23T14:00:00.000Z",
      pageviews: 0,
      entries: [{ type: "custom_event" }] as never,
    })).toBe("1 event");
  });

  it("counts pages and events and says how long the session lasted", () => {
    expect(
      sessionSummary({
        session_id: "s",
        started_at: "2026-07-23T14:00:00.000Z",
        ended_at: "2026-07-23T14:12:30.000Z",
        pageviews: 3,
        entries: [
          { type: "page_view" },
          { type: "page_view" },
          { type: "page_view" },
          { type: "custom_event" },
          { type: "identify" },
        ] as never,
      })
    ).toBe("3 pages · 1 event · 13 min");
    expect(
      sessionSummary({
        session_id: "s",
        started_at: "2026-07-23T14:00:00.000Z",
        ended_at: "2026-07-23T14:00:00.000Z",
        pageviews: 1,
        entries: [{ type: "page_view" }] as never,
      })
    ).toBe("1 page");
  });
});

describe("timelineEntries", () => {
  const entry = (event_id: string, type: string, occurred_at: string) =>
    ({ event_id, type, occurred_at, label: type === "identify" ? "Signed in" : event_id }) as never;
  const session = (entries: never[]) => ({
    session_id: "s",
    started_at: "2026-07-23T14:00:00.000Z",
    ended_at: "2026-07-23T14:12:30.000Z",
    pageviews: 3,
    entries,
  });

  it("shows a session's sign-in once, at the first identify, however often the site repeated it", () => {
    // A site calls identify() on every full page load, so one visit stores
    // several identify events that all read "Signed in".
    const ids = timelineEntries(
      session([
        entry("p1", "page_view", "2026-07-23T14:00:00.000Z"),
        entry("i1", "identify", "2026-07-23T14:00:01.000Z"),
        entry("p2", "page_view", "2026-07-23T14:05:00.000Z"),
        entry("i2", "identify", "2026-07-23T14:05:01.000Z"),
        entry("c1", "custom_event", "2026-07-23T14:06:00.000Z"),
        entry("i3", "identify", "2026-07-23T14:12:30.000Z"),
      ])
    ).map((row) => (row as { event_id: string }).event_id);
    // Newest first, like the sessions around it.
    expect(ids).toEqual(["c1", "p2", "i1", "p1"]);
  });

  it("lists a session's events newest first, the same order as the sessions", () => {
    const entries = [
      entry("p1", "page_view", "2026-07-23T14:00:00.000Z"),
      entry("i1", "identify", "2026-07-23T14:00:01.000Z"),
    ];
    expect(timelineEntries(session(entries))).toEqual([...entries].reverse());
  });
});

describe("acquisitionLabel and profileHref", () => {
  it("names the first source with its channel, and direct as direct", () => {
    expect(
      acquisitionLabel({
        first_touch_at: "2026-07-01T10:00:00.000Z",
        referrer_domain: "google.com",
        utm_source: "",
        utm_medium: "",
        utm_campaign: "",
        entry_page: "/",
        channel: "organic_search",
      })
    ).toBe("google.com · Organic search");
    expect(
      acquisitionLabel({
        first_touch_at: "2026-07-01T10:00:00.000Z",
        referrer_domain: "",
        utm_source: "newsletter",
        utm_medium: "email",
        utm_campaign: "",
        entry_page: "/",
        channel: "email",
      })
    ).toBe("newsletter · Email");
    expect(
      acquisitionLabel({
        first_touch_at: "2026-07-01T10:00:00.000Z",
        referrer_domain: "",
        utm_source: "",
        utm_medium: "",
        utm_campaign: "",
        entry_page: "/",
        channel: "direct",
      })
    ).toBe("Direct");
  });

  it("links a visitor's profile under the site's slug, encoded", () => {
    expect(profileHref("my site", "v_a/b")).toBe("/dashboard/my%20site/visitors/v_a%2Fb");
  });

  it("carries a user-id search row's identity context, so the profile follows that user", () => {
    const context = "c".repeat(64);
    expect(profileHref("s", "v_1", context)).toBe(`/dashboard/s/visitors/v_1?context=${context}`);
    expect(profileHref("s", "v_1", context, 7)).toBe(`/dashboard/s/visitors/v_1?context=${context}&days=7`);
    expect(profileHref("s", "v_1", null)).toBe("/dashboard/s/visitors/v_1");
  });
});

describe("identityContextFrom", () => {
  it("takes only a well-formed context from the address", () => {
    const context = "0123456789abcdef".repeat(4);
    expect(identityContextFrom(context)).toBe(context);
    for (const bad of [null, "", "abc", "Z".repeat(64), `${context}0`]) {
      expect(identityContextFrom(bad)).toBeUndefined();
    }
  });
});

describe("searchBodyFor and the user id's length", () => {
  it("refuses a user id longer than the tracker ever sends", () => {
    expect(
      searchBodyFor({ mode: "user", query: "u".repeat(129), kind: "recent", days: 30 })
    ).toEqual({ ok: false, message: "A user ID is at most 128 characters." });
    expect(
      searchBodyFor({ mode: "user", query: "u".repeat(128), kind: "recent", days: 30 }).ok
    ).toBe(true);
  });
});

it("requests all history only for a lookup", () => {
  const args = { mode: "visitor", kind: "recent", days: "all" } as const;
  expect(searchBodyFor({ ...args, query: "v_older" })).toMatchObject({
    body: { all_time: true },
  });
  expect(searchBodyFor({ ...args, query: "" }).ok).toBe(false);
});

it("reunites a session split across timeline pages", () => {
  const profile = MOCK_VISITOR_PROFILE;
  const session = profile.sessions[0]!;
  const older = {
    ...session,
    pageviews: 0,
    entries: [{ ...session.entries[0]!, type: "identify" as const, event_id: "older" }],
  };
  const result = mergeTimeline(profile, { ...profile, sessions: [], event_groups: [older] });
  expect(result.sessions[0]?.entries[0]?.event_id).toBe("older");
  expect(result.sessions).toHaveLength(profile.sessions.length);
  expect(result.event_groups).toHaveLength(0);
});
