/**
 * Google Search Console: the rules the settings panel and the overview card
 * share (Postgres 0053, ClickHouse 0032).
 *
 * Kept free of React and of any runtime import from `./api`, so they are
 * tested here once and the screens only ask.
 */

import type {
  SearchConsoleConnection,
  SearchConsoleError,
  SearchConsoleMetrics,
  SiteRole,
} from "./api";

/** Connecting decides whose Google account's view the site holds: owner only. */
export function canManageSearchConsole(role: SiteRole): boolean {
  return role === "owner";
}

/** CTR as a percentage, one decimal; a dash without impressions. */
export function formatCtr(ctr: number | null): string {
  if (ctr === null || !Number.isFinite(ctr)) return "—";
  return `${(ctr * 100).toFixed(1)}%`;
}

/** Average position, one decimal (Search Console's own precision); a dash without one. */
export function formatPosition(position: number | null): string {
  if (position === null || !Number.isFinite(position) || position <= 0) return "—";
  return position.toFixed(1);
}

/** A count, compacted past ten thousand. */
export function formatCount(value: number): string {
  if (value >= 10_000) {
    return new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(value);
  }
  return new Intl.NumberFormat("en").format(value);
}

/**
 * The change in clicks against the comparison, as a signed percentage, or
 * null when there is nothing honest to say (no comparison, or none before).
 */
export function clicksChange(
  current: Pick<SearchConsoleMetrics, "clicks">,
  previous: Pick<SearchConsoleMetrics, "clicks"> | null | undefined
): number | null {
  if (previous === null || previous === undefined || previous.clicks <= 0) return null;
  return (current.clicks - previous.clicks) / previous.clicks;
}

export function formatChange(change: number | null): string | null {
  if (change === null || !Number.isFinite(change)) return null;
  const pct = Math.round(change * 100);
  return `${pct > 0 ? "+" : ""}${pct}%`;
}

/**
 * A row's name as people read it: a page URL without its scheme, a device
 * capitalised, a query and a country as they are.
 */
export function searchConsoleRowLabel(
  dimension: "query" | "page" | "country" | "device",
  key: string
): string {
  if (dimension === "page") return key.replace(/^https?:\/\//u, "");
  if (dimension === "device") return key.charAt(0).toUpperCase() + key.slice(1);
  return key;
}

/** A property as the settings panel names it. */
export function propertyLabel(property: string): string {
  return property.startsWith("sc-domain:")
    ? `${property.slice("sc-domain:".length)} (Domain)`
    : `${property} (URL prefix)`;
}

const SEVEN_DAYS_MS = 7 * 86_400_000;

/**
 * Why syncing stopped, in words, with what to do. For `unauthorized`, a
 * connection that died about seven days after it was made is almost always a
 * Google app left in Testing (Google expires those grants after seven days),
 * so that is named as the likely cause and the operator's fix is pointed at.
 */
export function reconnectReason(
  connection: Pick<SearchConsoleConnection, "last_error" | "connected_at" | "last_attempted_at">
): string {
  switch (connection.last_error) {
    case "forbidden":
      return "This Google account can no longer read the property. Reconnect with an account that has access, or pick another property.";
    case "scope_missing":
      return "Google did not grant access to Search Console data. Reconnect and leave the Search Console permission ticked.";
    case "unauthorized": {
      const connected = Date.parse(connection.connected_at);
      const failed = Date.parse(connection.last_attempted_at ?? "");
      const age = failed - connected;
      if (Number.isFinite(age) && age >= SEVEN_DAYS_MS - 86_400_000 && age <= SEVEN_DAYS_MS + 2 * 86_400_000) {
        return "Google stopped accepting this connection about seven days after it was made. That is what Google does when the deployment's Google app is in Testing: ask your operator to publish it (SELF-HOSTING.md, Google Search Console). Reconnect to resume until then.";
      }
      return "Google no longer accepts this connection: access was revoked, or it expired. Reconnect to resume syncing.";
    }
    default:
      return "Syncing has stopped. Reconnect to resume.";
  }
}

/** A sync error that does not stop syncing, in words; null when there is none. */
export function syncProblem(error: SearchConsoleError | null): string | null {
  switch (error) {
    case null:
    case "unauthorized":
    case "forbidden":
    case "scope_missing":
      return null;
    case "misconfigured":
      return "Google refused this deployment's OAuth client. The operator needs to check GOOGLE_SEARCH_CONSOLE_CLIENT_ID and _SECRET.";
    case "credential_undecryptable":
      return "This deployment cannot read the stored Google grant (a key was removed from OA_CREDENTIAL_KEYRING). Restore it, or reconnect.";
    case "rate_limited":
      return "Google asked us to slow down. Syncing resumes in a few minutes.";
    case "unavailable":
      return "Google did not answer the last sync. It is retried within the hour.";
    case "invalid_response":
      return "The last sync could not be stored. It is retried within the hour.";
  }
}

export type CallbackOutcome =
  | "connected"
  | "choose_property"
  | "denied"
  | "scope_missing"
  | "expired"
  | "failed";

/** The `?search_console=` the OAuth callback sends the owner back with. */
export function parseCallbackOutcome(value: string | null): CallbackOutcome | null {
  switch (value) {
    case "connected":
    case "choose_property":
    case "denied":
    case "scope_missing":
    case "expired":
    case "failed":
      return value;
    default:
      return null;
  }
}

export function callbackMessage(outcome: CallbackOutcome): { tone: "ok" | "warn"; text: string } {
  switch (outcome) {
    case "connected":
      return { tone: "ok", text: "Google Search Console is connected again. Syncing resumes now." };
    case "choose_property":
      return { tone: "ok", text: "Google is connected. Pick the Search Console property that is this site." };
    case "denied":
      return { tone: "warn", text: "Google access was not granted, so nothing was connected." };
    case "scope_missing":
      return {
        tone: "warn",
        text: "The Search Console permission was unticked on Google's screen. Connect again and leave it ticked.",
      };
    case "expired":
      return { tone: "warn", text: "That connection attempt took too long. Start again." };
    case "failed":
      return { tone: "warn", text: "Connecting Google did not complete. Nothing was stored; try again." };
  }
}

/** How far the history has been read, for the settings panel. */
export function historyStatus(
  connection: Pick<SearchConsoleConnection, "synced_through" | "history_from" | "history_complete">
): string | null {
  if (connection.synced_through === null || connection.history_from === null) return null;
  return connection.history_complete
    ? `Data from ${connection.history_from} to ${connection.synced_through}. Google keeps sixteen months.`
    : `Reading history: ${connection.history_from} to ${connection.synced_through} so far.`;
}
