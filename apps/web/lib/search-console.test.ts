import { describe, expect, it } from "vitest";

import {
  callbackMessage,
  canManageSearchConsole,
  clicksChange,
  formatChange,
  formatCtr,
  formatPosition,
  historyStatus,
  parseCallbackOutcome,
  propertyLabel,
  reconnectReason,
  searchConsoleRowLabel,
  syncProblem,
} from "./search-console";

describe("who may manage the Search Console connection", () => {
  it("is the owner only", () => {
    expect(canManageSearchConsole("owner")).toBe(true);
    expect(canManageSearchConsole("admin")).toBe(false);
    expect(canManageSearchConsole("viewer")).toBe(false);
  });
});

describe("numbers", () => {
  it("formats CTR as a percentage and position to one decimal, with a dash when unknown", () => {
    expect(formatCtr(0.0423)).toBe("4.2%");
    expect(formatCtr(null)).toBe("—");
    expect(formatPosition(3.456)).toBe("3.5");
    expect(formatPosition(null)).toBe("—");
    expect(formatPosition(0)).toBe("—");
  });

  it("says the change in clicks only when there was something before", () => {
    expect(formatChange(clicksChange({ clicks: 120 }, { clicks: 100 }))).toBe("+20%");
    expect(formatChange(clicksChange({ clicks: 50 }, { clicks: 100 }))).toBe("-50%");
    expect(clicksChange({ clicks: 50 }, { clicks: 0 })).toBeNull();
    expect(clicksChange({ clicks: 50 }, null)).toBeNull();
  });

  it("names rows the way people read them", () => {
    expect(searchConsoleRowLabel("page", "https://www.example.com/a")).toBe("www.example.com/a");
    expect(searchConsoleRowLabel("device", "mobile")).toBe("Mobile");
    expect(searchConsoleRowLabel("query", "open analytics")).toBe("open analytics");
    expect(propertyLabel("sc-domain:example.com")).toBe("example.com (Domain)");
    expect(propertyLabel("https://www.example.com/")).toBe("https://www.example.com/ (URL prefix)");
  });
});

describe("why syncing stopped", () => {
  it("names a Google app left in Testing when the grant died about seven days after it was made", () => {
    const reason = reconnectReason({
      last_error: "unauthorized",
      connected_at: "2026-12-01T10:00:00.000Z",
      last_attempted_at: "2026-12-08T11:00:00.000Z",
    });
    expect(reason).toContain("seven days");
    expect(reason).toContain("Testing");
    expect(reason).toContain("Reconnect");
  });

  it("says revoked or expired otherwise, and names the other categories", () => {
    expect(
      reconnectReason({
        last_error: "unauthorized",
        connected_at: "2026-10-01T10:00:00.000Z",
        last_attempted_at: "2026-12-08T11:00:00.000Z",
      })
    ).toContain("revoked");
    expect(
      reconnectReason({ last_error: "forbidden", connected_at: "", last_attempted_at: null })
    ).toContain("can no longer read the property");
    expect(
      reconnectReason({ last_error: "scope_missing", connected_at: "", last_attempted_at: null })
    ).toContain("ticked");
  });

  it("explains the errors that do not stop syncing, and stays quiet for those that do", () => {
    expect(syncProblem(null)).toBeNull();
    expect(syncProblem("unauthorized")).toBeNull();
    expect(syncProblem("misconfigured")).toContain("GOOGLE_SEARCH_CONSOLE_CLIENT_ID");
    expect(syncProblem("credential_undecryptable")).toContain("OA_CREDENTIAL_KEYRING");
  });
});

describe("coming back from Google", () => {
  it("reads only the outcomes the callback sends", () => {
    expect(parseCallbackOutcome("choose_property")).toBe("choose_property");
    expect(parseCallbackOutcome("<script>")).toBeNull();
    expect(parseCallbackOutcome(null)).toBeNull();
    expect(callbackMessage("denied").tone).toBe("warn");
    expect(callbackMessage("connected").tone).toBe("ok");
  });

  it("describes how much history is stored", () => {
    expect(
      historyStatus({ synced_through: "2026-12-12", history_from: "2025-08-15", history_complete: true })
    ).toContain("sixteen months");
    expect(
      historyStatus({ synced_through: "2026-12-12", history_from: "2026-11-01", history_complete: false })
    ).toContain("Reading history");
    expect(historyStatus({ synced_through: null, history_from: null, history_complete: false })).toBeNull();
  });
});
