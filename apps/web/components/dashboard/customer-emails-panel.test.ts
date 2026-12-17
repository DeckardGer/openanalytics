// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The customer-emails panel belongs to one site. Its confirmation, and the
 * "Deleted N addresses" line that stands in front of the count after a
 * delete, are about that site: carried over to the next site they would say
 * another site's addresses were deleted, or leave a "Yes, delete them" open
 * over a site nobody asked about.
 *
 * `@/lib/api` is mocked whole.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const world = vi.hoisted(() => ({
  stored: { "site-a": 3, "site-b": 5 } as Record<string, number>,
  deletes: [] as string[],
}));

vi.mock("@/lib/api", () => ({
  LIVE_API: true,
  isUnauthenticated: () => false,
  presentError: (raised: unknown) => ({
    kind: "unavailable",
    title: raised instanceof Error ? raised.message : "Error",
    body: "",
    retryable: true,
  }),
  customerEmails: {
    get: async (siteId: string) => ({ enabled: true, stored: world.stored[siteId] ?? 0 }),
    removeAll: async (siteId: string) => {
      world.deletes.push(siteId);
      const deleted = world.stored[siteId] ?? 0;
      world.stored[siteId] = 0;
      return { deleted };
    },
  },
}));

// One router object for every render: the read's effect depends on it.
const NAVIGATION = vi.hoisted(() => ({ router: { replace: () => {}, push: () => {} } }));
vi.mock("next/navigation", () => ({ useRouter: () => NAVIGATION.router }));

import { CustomerEmailsPanel } from "./customer-emails-panel";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  world.stored = { "site-a": 3, "site-b": 5 };
  world.deletes = [];
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
}

async function show(siteId: string): Promise<void> {
  await act(async () => {
    root.render(
      createElement(CustomerEmailsPanel, {
        siteId,
        enabled: true,
        busy: false,
        error: null,
        onToggle: () => {},
      })
    );
  });
  await flush();
}

const button = (label: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);

async function click(label: string): Promise<void> {
  const target = button(label);
  if (!target) throw new Error(`no ${label} button`);
  await act(async () => {
    target.click();
  });
  await flush();
}

describe("the customer-emails panel, from one site to the next", () => {
  it("does not carry an open confirmation over to another site", async () => {
    await show("site-a");
    await click("Delete stored emails");
    expect(button("Yes, delete them")).toBeDefined();

    await show("site-b");
    expect(button("Yes, delete them")).toBeUndefined();
    expect(container.textContent).toContain("5 addresses stored");
    expect(world.deletes).toEqual([]);
  });

  it("does not report one site's delete on another", async () => {
    await show("site-a");
    await click("Delete stored emails");
    await click("Yes, delete them");
    expect(world.deletes).toEqual(["site-a"]);
    expect(container.textContent).toContain("Deleted 3 addresses");

    await show("site-b");
    expect(container.textContent).not.toContain("Deleted 3 addresses");
    expect(container.textContent).toContain("5 addresses stored");
    expect(button("Delete stored emails")?.hasAttribute("disabled")).toBe(false);
  });

  it("says who sees addresses where: Revenue is the owner's", async () => {
    await show("site-a");
    const copy = container.textContent ?? "";
    expect(copy).not.toContain("owners and admins see them on Visitors and Revenue");
    expect(copy).toContain("Owners and admins see them on Visitors");
    expect(copy).toContain("only owners can open");
  });
});
