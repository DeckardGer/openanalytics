// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The account menu offers Billing only where there is a Billing tab.
 *
 * Billing is the hosted build's, contributed to the Account screen through the
 * `accountTabs` slot. A self-hosted install has no such tab, and the menu's
 * Billing row led to `?tab=billing` on a screen that ignored it: a dead row.
 * The menu now asks the same slot the Account screen does.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SLOTS = vi.hoisted(() => ({
  accountTabs: [] as { id: string; label: string }[],
}));

vi.mock("@seam/slots", () => ({
  get accountTabs() {
    return SLOTS.accountTabs;
  },
  UserMenuUsage: undefined,
}));

vi.mock("next/link", async () => {
  const { createElement: h } = await import("react");
  return {
    default: ({ href, children, ...rest }: { href: string; children: unknown }) =>
      h("a", { href, ...rest }, children as never),
  };
});

const { UserMenu } = await import("./user-menu");

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function openMenu(): Promise<void> {
  await act(async () => {
    root.render(
      createElement(UserMenu, {
        user: { id: "u1", name: "Ada", email: "ada@example.com", image: null },
        usage: null,
        onSignOut: () => {},
        signingOut: false,
        signOutError: null,
      })
    );
  });
  const trigger = container.querySelector("button[aria-haspopup='menu']");
  await act(async () => {
    (trigger as HTMLButtonElement).click();
  });
}

const billingLink = () =>
  [...container.querySelectorAll("a")].find((link) =>
    link.getAttribute("href")?.includes("tab=billing")
  );

describe("the account menu's Billing row", () => {
  it("is not there on an install whose Account screen has no Billing tab", async () => {
    SLOTS.accountTabs = [];
    await openMenu();
    expect(container.textContent).toContain("Account");
    expect(billingLink()).toBeUndefined();
    expect(container.textContent).not.toContain("Billing");
  });

  it("is there when the deployment contributes the Billing tab", async () => {
    SLOTS.accountTabs = [{ id: "billing", label: "Billing" }];
    await openMenu();
    expect(billingLink()).toBeDefined();
  });
});
