import type { ApiKeySummary } from "@/lib/api";

/**
 * The keys page's rules about a key, apart from how they are drawn.
 *
 * Written after an owner tidied up a row called "Untitled key" — the site's
 * public tracking key, minted unnamed when the site was added — with one click
 * on a trash icon, and the site's tracking stopped. So a key without a name is
 * named for what it is, the site's last live tracking key offers no revoke at
 * all (the API refuses it too, `409 LAST_TRACKING_KEY`), and every other revoke
 * asks first.
 */

type KeyFacts = Pick<
  ApiKeySummary,
  "id" | "type" | "name" | "scopes" | "revoked_at" | "expires_at"
>;

/** What an unnamed key is called: its job, not "Untitled". */
export function keyDisplayName(
  key: Pick<KeyFacts, "type" | "name" | "scopes">
): string {
  const named = key.name?.trim();
  if (named) return named;
  switch (key.type) {
    case "tracking_write":
      return "Tracking snippet key";
    case "private_read":
      return "Read key";
    case "server_ingest":
      return key.scopes?.includes("ingest:proxy")
        ? "First-party proxy key"
        : "Server ingest key";
  }
}

/**
 * Whether a key still authenticates: not revoked and not past its expiry —
 * the same two conditions the API's resolver checks.
 */
export function isLiveKey(
  key: Pick<KeyFacts, "revoked_at" | "expires_at">,
  now: Date = new Date()
): boolean {
  if (key.revoked_at !== null) return false;
  return key.expires_at === null || Date.parse(key.expires_at) > now.getTime();
}

/**
 * Why a key's row offers no revoke, or `null` when it does.
 *
 * - `revoked`: there is nothing left to revoke.
 * - `last_tracking_key`: the site's only live tracking key, which the snippet
 *   on the site carries. Revoking it would stop all tracking, and the API
 *   refuses it; the way to replace it is to create a new tracking key, move the
 *   snippet to it, and then revoke this one.
 */
export type RevokeBlock = "revoked" | "last_tracking_key";

export function revokeBlock(
  key: KeyFacts,
  keys: readonly KeyFacts[],
  now: Date = new Date()
): RevokeBlock | null {
  if (!isLiveKey(key, now)) return "revoked";
  if (key.type !== "tracking_write") return null;
  const another = keys.some(
    (other) =>
      other.id !== key.id &&
      other.type === "tracking_write" &&
      isLiveKey(other, now)
  );
  return another ? null : "last_tracking_key";
}

/** The inline confirmation's question and its one consequence. */
export function revokeConfirmCopy(
  key: Pick<KeyFacts, "type" | "name" | "scopes">
): { question: string; consequence: string } {
  return {
    question: `Revoke ${keyDisplayName(key)}?`,
    consequence:
      key.type === "tracking_write"
        ? "A tracking snippet still using it stops sending immediately."
        : "This stops anything using it immediately.",
  };
}

/** What the last tracking key's row says in place of a revoke button. */
export const LAST_TRACKING_KEY_NOTE =
  "Used by your tracking snippet. To replace it, create a new tracking key, put it in the snippet, then revoke this one.";

/**
 * The tracking key the Installation snippet shows: the newest live one with a
 * public token — what the API's install block reads (`getLiveTrackingToken`),
 * so a key minted to replace an old one is the one the snippet hands out, and a
 * revoked row never is. The list arrives in the database's order, which is no
 * ordering at all.
 */
export function snippetTrackingKey<
  K extends KeyFacts & Pick<ApiKeySummary, "public_token" | "created_at">,
>(keys: readonly K[], now: Date = new Date()): K | null {
  let newest: K | null = null;
  for (const key of keys) {
    if (key.type !== "tracking_write" || !key.public_token) continue;
    if (!isLiveKey(key, now)) continue;
    if (!newest || Date.parse(key.created_at) > Date.parse(newest.created_at)) {
      newest = key;
    }
  }
  return newest;
}
