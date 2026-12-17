import { describe, expect, it } from "vitest";
import type { ApiKeySummary } from "@/lib/api";
import {
  LAST_TRACKING_KEY_NOTE,
  isLiveKey,
  keyDisplayName,
  revokeBlock,
  revokeConfirmCopy,
  snippetTrackingKey,
} from "@/lib/api-keys";

/**
 * The keys page's rules, after an owner revoked the site's tracking key by
 * deleting a row called "Untitled key" with one click.
 */

const NOW = new Date("2026-12-17T12:00:00.000Z");

function key(overrides: Partial<ApiKeySummary>): ApiKeySummary {
  return {
    id: "k",
    type: "tracking_write",
    name: null,
    key_prefix: "oa_pk_abcd",
    public_token: "oa_pk_abcdef",
    scopes: null,
    held_by: "site",
    rotation_required_at: null,
    created_at: "2026-05-02T10:12:00.000Z",
    last_used_at: null,
    revoked_at: null,
    expires_at: null,
    ...overrides,
  };
}

describe("keyDisplayName", () => {
  it("names an unnamed tracking key for what it is", () => {
    expect(keyDisplayName(key({ type: "tracking_write" }))).toBe(
      "Tracking snippet key"
    );
  });

  it("names the other unnamed types by their job, never 'Untitled key'", () => {
    expect(
      keyDisplayName(key({ type: "private_read", scopes: ["site:read"] }))
    ).toBe("Read key");
    expect(
      keyDisplayName(key({ type: "server_ingest", scopes: ["ingest:write"] }))
    ).toBe("Server ingest key");
    expect(
      keyDisplayName(key({ type: "server_ingest", scopes: ["ingest:proxy"] }))
    ).toBe("First-party proxy key");
    expect(keyDisplayName(key({ type: "private_read", name: "   " }))).toBe(
      "Read key"
    );
  });

  it("keeps a name somebody gave the key", () => {
    expect(keyDisplayName(key({ name: "Website" }))).toBe("Website");
  });
});

describe("isLiveKey", () => {
  it("is false once revoked or expired", () => {
    expect(isLiveKey(key({}), NOW)).toBe(true);
    expect(isLiveKey(key({ revoked_at: "2026-12-01T00:00:00.000Z" }), NOW)).toBe(
      false
    );
    expect(isLiveKey(key({ expires_at: "2026-12-01T00:00:00.000Z" }), NOW)).toBe(
      false
    );
    expect(isLiveKey(key({ expires_at: "2027-01-01T00:00:00.000Z" }), NOW)).toBe(
      true
    );
  });
});

describe("revokeBlock", () => {
  it("offers no revoke on the site's only live tracking key", () => {
    const tracking = key({ id: "t" });
    const read = key({ id: "r", type: "private_read", scopes: ["site:read"] });
    expect(revokeBlock(tracking, [tracking, read], NOW)).toBe(
      "last_tracking_key"
    );
    // The read key beside it is revocable — it asks first, but it is offered.
    expect(revokeBlock(read, [tracking, read], NOW)).toBeNull();
  });

  it("offers revoke on each tracking key while another live one exists", () => {
    const older = key({ id: "a" });
    const newer = key({ id: "b" });
    expect(revokeBlock(older, [older, newer], NOW)).toBeNull();
    expect(revokeBlock(newer, [older, newer], NOW)).toBeNull();
  });

  it("does not count a revoked or expired tracking key as the replacement", () => {
    const live = key({ id: "live" });
    const gone = key({ id: "gone", revoked_at: "2026-12-01T00:00:00.000Z" });
    const lapsed = key({ id: "lapsed", expires_at: "2026-12-01T00:00:00.000Z" });
    expect(revokeBlock(live, [live, gone, lapsed], NOW)).toBe(
      "last_tracking_key"
    );
    // And a revoked row has nothing left to revoke.
    expect(revokeBlock(gone, [live, gone, lapsed], NOW)).toBe("revoked");
  });
});

describe("revokeConfirmCopy", () => {
  it("names the key and says what revoking does", () => {
    expect(
      revokeConfirmCopy(key({ type: "private_read", name: "Grafana" }))
    ).toEqual({
      question: "Revoke Grafana?",
      consequence: "This stops anything using it immediately.",
    });
    expect(revokeConfirmCopy(key({})).question).toBe(
      "Revoke Tracking snippet key?"
    );
  });

  it("explains the last tracking key's missing button", () => {
    expect(LAST_TRACKING_KEY_NOTE).toMatch(/^Used by your tracking snippet\./);
  });
});

describe("snippetTrackingKey", () => {
  it("is the newest live tracking key, as the API's install block reads it", () => {
    const revokedNewest = key({
      id: "revoked",
      created_at: "2026-12-10T00:00:00.000Z",
      revoked_at: "2026-12-11T00:00:00.000Z",
    });
    const older = key({ id: "older", created_at: "2026-05-02T00:00:00.000Z" });
    const newer = key({ id: "newer", created_at: "2026-11-01T00:00:00.000Z" });
    const read = key({
      id: "read",
      type: "private_read",
      public_token: null,
      created_at: "2026-12-12T00:00:00.000Z",
    });
    // List order is the database's, not an ordering: the revoked row first
    // must not put a dead key in the snippet.
    expect(snippetTrackingKey([revokedNewest, older, newer, read], NOW)?.id).toBe(
      "newer"
    );
  });

  it("is null when the site has no live tracking key", () => {
    expect(
      snippetTrackingKey(
        [key({ revoked_at: "2026-12-01T00:00:00.000Z" })],
        NOW
      )
    ).toBeNull();
  });
});
