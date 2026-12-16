// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SearchConsoleProperties, SiteSummary } from "@/lib/api";

/**
 * The Search Console panel's property read, mounted for real.
 *
 * The picker asks Google for the account's properties once per connection.
 * A failed read is shown with an explicit "Try again", not re-sent by the
 * render it causes: before this, the loader changed identity on every render
 * and the busy/error updates of a failed read re-fired it (ten requests in
 * 200 ms against a 503). A 403 — the listing is the authorizing user's — is a
 * sentence and a way out, not a retry. Either way the owner can reconnect or
 * disconnect from the picker, which is the only screen they are on.
 *
 * `@/lib/api` is mocked whole; its `ApiError` is the contract's own.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const world = vi.hoisted(() => ({
  propertiesCalls: 0,
  answer: "fail" as "fail" | "forbidden" | "empty",
  disconnects: 0,
}));

vi.mock("@/lib/api", async () => {
  const { ApiError } = await import("@openanalytics/contracts");
  return {
    ApiError,
    LIVE_API: true,
    isUnauthenticated: () => false,
    presentError: () => ({
      kind: "unavailable",
      title: "Google did not answer.",
      body: "Try again in a moment.",
      retryable: true,
    }),
    searchConsole: {
      state: async () => ({
        status: "needs_property",
        authorized_by_you: true,
        property: null,
        permission_level: null,
        connected_at: "2026-12-01T10:00:00.000Z",
        last_attempted_at: null,
        last_synced_at: null,
        next_sync_at: null,
        synced_through: null,
        history_from: null,
        history_complete: false,
        last_error: null,
      }),
      properties: async (): Promise<SearchConsoleProperties> => {
        world.propertiesCalls += 1;
        await Promise.resolve();
        if (world.answer === "fail") {
          throw new ApiError("PROVIDER_UNAVAILABLE", "Google did not answer", { status: 503 });
        }
        if (world.answer === "forbidden") {
          throw new ApiError("FORBIDDEN", "Forbidden", { status: 403 });
        }
        return { properties: [], suggested: null, selected: null };
      },
      disconnect: async () => {
        world.disconnects += 1;
        await Promise.resolve();
        return null;
      },
    },
  };
});

vi.mock("@/lib/mock", () => ({
  mockSearchConsoleConnection: () => ({ status: "not_connected" }),
  mockSearchConsoleProperties: () => ({ properties: [], suggested: null, selected: null }),
}));

const NAVIGATION = vi.hoisted(() => ({ router: { replace: () => {}, push: () => {} } }));
vi.mock("next/navigation", () => ({ useRouter: () => NAVIGATION.router }));

const { SearchConsolePanel } = await import("./search-console-settings");

const SITE = { site_id: "site-1", role: "owner" } as unknown as SiteSummary;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  world.propertiesCalls = 0;
  world.disconnects = 0;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function settle(ms = 200): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function mount(): Promise<void> {
  await act(async () => {
    root.render(createElement(SearchConsolePanel, { site: SITE }));
  });
  await settle();
}

function button(label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
}

describe("Search Console panel: reading the properties", () => {
  it("asks once after a failure and retries only when asked", async () => {
    world.answer = "fail";
    await mount();
    expect(world.propertiesCalls).toBe(1);
    expect(container.textContent).toContain("Google did not answer.");

    const retry = button("Try again");
    expect(retry).toBeDefined();
    await act(async () => {
      retry?.click();
    });
    await settle();
    expect(world.propertiesCalls).toBe(2);
  });

  it("offers reconnect and disconnect when the read fails", async () => {
    world.answer = "fail";
    await mount();
    expect(button("Reconnect with Google")).toBeDefined();
    const disconnect = button("Disconnect");
    expect(disconnect).toBeDefined();
    await act(async () => {
      disconnect?.click();
    });
    await settle(20);
    expect(world.disconnects).toBe(1);
  });

  it("explains a 403 instead of retrying it", async () => {
    world.answer = "forbidden";
    await mount();
    expect(world.propertiesCalls).toBe(1);
    expect(container.textContent).toContain("Only the person who connected");
    expect(button("Try again")).toBeUndefined();
    expect(button("Reconnect with Google")).toBeDefined();
  });

  it("offers reconnect and disconnect when the account has no usable property", async () => {
    world.answer = "empty";
    await mount();
    expect(world.propertiesCalls).toBe(1);
    expect(container.textContent).toContain("no verified Search Console property");
    expect(button("Reconnect with Google")).toBeDefined();
    expect(button("Disconnect")).toBeDefined();
  });
});
