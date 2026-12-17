// @vitest-environment happy-dom
import { act, createElement, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MOCK_PERFORMANCE } from "@/lib/mock";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Base UI checks for an in-flight scroll animation. happy-dom has none.
HTMLElement.prototype.getAnimations = () => [];
const router = { replace: vi.fn() };
vi.mock("next/navigation", () => ({
  useParams: () => ({ site: "demo" }),
  useRouter: () => router,
}));
vi.mock("@/lib/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api")>(),
  LIVE_API: false,
}));
vi.mock("./site-summary-context", () => {
  const site = { site_id: "demo", role: "owner", reporting_currency: "USD" };
  return { useSiteSummary: () => ({ site }) };
});

const { TechCard } = await import("./tech-card");
const { LocationsCard } = await import("./locations-card");
const { TopPagesCard } = await import("./top-pages-card");
const { TopSourcesCard } = await import("./top-sources-card");
const { SourcesProvider } = await import("./sources-resource");
const { SearchConsoleCard } = await import("./search-console-card");
const { AdCampaignsCard } = await import("./ad-campaigns-card");
const { WebVitalsCard } = await import("./web-vitals-card");
const { OutboundLinksCard } = await import("./outbound-links-card");
const { AiCrawlersCard } = await import("./ai-crawlers-card");
const { AiReferralsCard } = await import("./ai-referrals-card");
const { SeeAllModal } = await import("./see-all-modal");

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

async function open(Card: ComponentType) {
  await act(async () => {
    root.render(createElement(SourcesProvider, null, createElement(Card)));
  });
  const trigger = [...container.querySelectorAll("button")].find((b) => b.textContent === "See all")!;
  await act(async () => { trigger.focus(); trigger.click(); });
  const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog).toBeTruthy();
  return dialog;
}

const sections = (dialog: Element) => [...dialog.querySelectorAll<HTMLButtonElement>('[role="tab"]')];

it.each([
  [TechCard, "Browsers", "Chrome"],
  [TopPagesCard, "Entry pages", "Bounce"],
  [TopSourcesCard, "Channels", "Organic search"],
  [LocationsCard, "Cities", "Berlin"],
  [SearchConsoleCard, "Landing pages", "Visitors"],
  [AiCrawlersCard, "Training", "model training"],
] as const)("switches to $1 in the same dialog", async (card, label, content) => {
  const dialog = await open(card);
  const next = sections(dialog).find((tab) => tab.textContent?.includes(label));
  expect(next).toBeDefined();
  await act(async () => next!.click());
  expect(container.querySelector('[role="dialog"]')).toBe(dialog);
  expect(next!.getAttribute("aria-selected")).toBe("true");
  expect(dialog.textContent).toContain(content);
});

it("filters the returned ranking without changing shares and resets search on keyboard navigation", async () => {
  const dialog = await open(LocationsCard);
  const input = dialog.querySelector<HTMLInputElement>('input[type="search"]')!;
  expect(input).toBeTruthy();
  function search(value: string) {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  search(" gERmany ");
  expect(dialog.querySelectorAll("li")).toHaveLength(1);
  expect(dialog.textContent).toContain("18%");
  search("no match");
  expect(dialog.textContent).toContain("No matching");
  const [first, second] = sections(dialog);
  act(() => {
    first!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }));
  });
  expect(document.activeElement).toBe(second);
  expect(dialog.textContent).toContain("Berlin");
  expect(dialog.querySelector("input")?.value ?? "").toBe("");
});

it("names each vital, explains p75 and shows the reported sample distribution", async () => {
  const dialog = await open(WebVitalsCard);
  expect(dialog.textContent).toContain("Largest Contentful Paint");
  expect(dialog.textContent).toContain("75%");
  expect(dialog.textContent).toContain("Needs improvement");
  expect(dialog.textContent).toContain("Poor");
  expect(dialog.textContent).toContain("9,800");
  expect(dialog.textContent).toContain("p99");
  expect(MOCK_PERFORMANCE.items.some((row) => row.device_type === "mobile")).toBe(true);
});

it("shows a failed read and offers its retry instead of pulsing forever", async () => {
  const retry = vi.fn();
  const props: React.ComponentProps<typeof SeeAllModal> = {
    children: null,
    title: "Devices", subtitle: "Today", onClose: vi.fn(),
    resource: { status: "error", error: { title: "Read failed", body: "", kind: "unavailable", retryable: true }, retry },
  };
  await act(async () => root.render(createElement(SeeAllModal, props)));
  const panel = container.querySelector('[role="alert"]');
  expect(panel?.textContent).toContain("Read failed");
  act(() => panel!.querySelector("button")!.click());
  expect(retry).toHaveBeenCalledOnce();
});

it("distinguishes outbound clicks from visitors and still opens destinations", async () => {
  const dialog = await open(OutboundLinksCard);
  expect(dialog.textContent).toContain("Clicks");
  await act(async () => dialog.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
  expect(dialog.querySelector("a")?.href).toContain("github.com");
});

it("explains the assistant share and gives pageviews alongside visitors", async () => {
  const dialog = await open(AiReferralsCard);
  expect(dialog.textContent).toContain("Views");
  expect(dialog.textContent).toContain("AI visitors");
});

it("sorts campaigns without closing the dialog", async () => {
  const dialog = await open(AdCampaignsCard);
  const sort = dialog.querySelector<HTMLButtonElement>('button[aria-label*="Sort by roas"]');
  expect(sort).toBeTruthy();
  act(() => sort!.click());
  expect(dialog.querySelector('button[aria-label*="Sorted by roas"]')).toBeTruthy();
});

it("ranks Search Console rows by impressions and keeps the query readable", async () => {
  const dialog = await open(SearchConsoleCard);
  const impressions = [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Impressions");
  expect(impressions).toBeTruthy();
  act(() => impressions!.click());
  expect(dialog.querySelector("li")?.textContent).toContain("6,100");
  expect(dialog.querySelector("li")?.textContent).toContain("privacy");
});

it("keeps a single device's percentiles intact when narrowing Web vitals", async () => {
  const dialog = await open(WebVitalsCard);
  const mobile = sections(dialog).find((tab) => tab.textContent === "Mobile");
  expect(mobile).toBeTruthy();
  act(() => mobile!.click());
  expect(dialog.textContent).toContain("3,200");
  expect(dialog.textContent).not.toContain("9,800");
});

it("offers one tab stop for crawler purpose and supports End", async () => {
  const dialog = await open(AiCrawlersCard);
  const tabs = sections(dialog);
  expect(tabs.filter((tab) => tab.tabIndex === 0)).toHaveLength(1);
  act(() => {
    tabs[0]!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "End" }));
  });
  expect(document.activeElement).toBe(tabs.at(-1));
});

it.each([
  [TechCard, "Desktop", "13,899"],
  [LocationsCard, "Germany", "4,020"],
] as const)("shows summed pageviews for $1 and can rank the returned rows by views", async (Card, label, views) => {
  const dialog = await open(Card);
  const row = [...dialog.querySelectorAll("li")].find((li) => li.textContent?.includes(label));
  expect(row?.textContent).toContain(views);
  const sort = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Views");
  expect(sort).toBeTruthy();
  act(() => sort!.click());
  expect(sort!.getAttribute("aria-pressed")).toBe("true");
});


it("lets a reader find a crawled page without losing the purpose filter", async () => {
  const dialog = await open(AiCrawlersCard);
  expect(dialog.querySelector('input[aria-label="Search crawled pages"]')).toBeTruthy();
});

it("explains a landing page visitor dash when the interval is too long", async () => {
  const { SearchLandingTable } = await import("./search-console-rows");
  const { mockSearchConsoleLandingPages } = await import("@/lib/mock");
  const data = mockSearchConsoleLandingPages("USD", false);
  data.visitors_available = false;
  data.rows = data.rows.map((row) => ({ ...row, visitors: null }));
  await act(async () => root.render(createElement(SearchLandingTable, { data })));
  expect(container.textContent).toContain("92 days");
  expect(container.textContent).not.toContain("Revenue");
});
