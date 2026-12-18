// @vitest-environment happy-dom
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"

import { ImportedGapNote, ProvenanceChips } from "./data-state"
import type { ImportRun } from "@/lib/api"

/*
 * The import review's cutover day, picked in the app's own calendar rather
 * than the browser's date input: the same `YYYY-MM-DD` reaches the publish
 * call, and the day after the site's first live event is still the last
 * one on offer.
 */

const publish = vi.fn<(...args: unknown[]) => Promise<ImportRun>>(async () => run())
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  imports: { publish: (...args: unknown[]) => publish(...args), discard: vi.fn() },
}))

const { ReviewStep } = await import("./import-section")

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function run(): ImportRun {
  return {
    id: "run_1",
    provider: "plausible",
    status: "staged",
    phase: "review",
    summary: {
      date_range: { from: "2025-01-01", to: "2026-06-30" },
      total_rows: 1200,
      reports: {},
      warnings: [],
      proposed_cutover_date: "2026-07-01",
    },
    cutover_date: null,
    error_code: null,
    created_at: "2026-07-01T09:00:00.000Z",
    finished_at: null,
    upload: null,
  } as unknown as ImportRun
}

const props = {
  run: run(),
  siteId: "site_1",
  canWrite: true,
  // The first live event on the 1st: the 2nd is the latest cutover.
  firstEventAt: "2026-07-01T10:00:00.000Z",
  onUpdate: () => {},
  onDiscarded: () => {},
}

let root: Root | null = null
let host: HTMLElement | null = null

afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  root = null
  host = null
  publish.mockClear()
})

const mount = () => {
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  act(() => root?.render(createElement(ReviewStep, props)))
  return host
}

const click = async (target: HTMLElement) => {
  await act(async () => {
    target.click()
    await Promise.resolve()
  })
}

const cutoverButton = (scope: ParentNode) =>
  scope.querySelector<HTMLButtonElement>("#cutover") as HTMLButtonElement
const day = (n: number) =>
  [...document.querySelectorAll<HTMLButtonElement>("td[data-day] button")].find(
    (button) =>
      button.closest("td")?.hasAttribute("data-outside") !== true &&
      button.textContent?.trim() === String(n)
  ) as HTMLButtonElement

describe("the import's cutover day", () => {
  it("is the app's date field, named by its label and the day it holds", () => {
    const html = renderToStaticMarkup(createElement(ReviewStep, props))
    expect(html).not.toContain('type="date"')
    expect(html).toContain('aria-label="Imported history stops on: Wednesday, July 1, 2026"')
    expect(html).toContain('for="cutover"')
    expect(html).toMatch(/<button[^>]*id="cutover"/)
  })

  it("offers no day past the one after the first live event", async () => {
    const el = mount()
    await click(cutoverButton(el))
    expect(day(2).disabled).toBe(false)
    expect(day(3).disabled).toBe(true)
    // The next month is past the bound, so the calendar does not go there.
    const next = document.querySelector<HTMLButtonElement>('button[aria-label*="next month" i]')
    expect(next?.getAttribute("aria-disabled")).toBe("true")
  })

  it("publishes the day picked, as the same YYYY-MM-DD the native field sent", async () => {
    const el = mount()
    await click(cutoverButton(el))
    await click(day(2))
    expect(cutoverButton(el).getAttribute("aria-label")).toBe(
      "Imported history stops on: Thursday, July 2, 2026"
    )
    const publishButton = [...el.querySelectorAll("button")].find(
      (button) => button.textContent === "Publish to the dashboard"
    ) as HTMLButtonElement
    await click(publishButton)
    expect(publish).toHaveBeenCalledWith("site_1", "run_1", "2026-07-02", expect.any(String))
  })
})

it("shows reconstructed events and locks the export midnight for DataFast history", () => {
  const history = run();
  const html = renderToStaticMarkup(createElement(ReviewStep, {
    ...props,
    run: {
      ...history,
      provider: "datafast",
      summary: {
        ...history.summary!,
        joined_visitors: 17,
        crawler_history: { days: 31, requests: 593, crawlers: 24 },
        source_timezone: "Australia/Perth",
        reports: { events: { rows: 100, chunks: 1 }, sessions: { rows: 25, chunks: 1 } },
      },
    },
  }));
  expect(html).toContain("Reconstructed sessions");
  expect(html).toContain("DataFast visitors joined");
  expect(html).toContain("17");
  expect(html).toContain("Crawler days");
  expect(html).toContain("Crawler requests");
  expect(html).toContain("593");
  expect(html).toContain("Distinct crawlers");
  expect(html).toContain("Australia/Perth");
  expect(html).not.toContain('id="cutover"');
  expect(html).not.toContain("Visitor counts add across days");
});

it("reserves missing city and device notes for aggregate imports", () => {
  for (const kind of ["city", "devices"] as const) {
    const meta = { data_sources: ["imported" as const], reconstructed: true }
    expect(renderToStaticMarkup(createElement(ImportedGapNote, { kind, meta }))).toBe("")
    expect(renderToStaticMarkup(createElement(ImportedGapNote, {
      kind, meta: { data_sources: ["imported"] },
    }))).not.toBe("")
  }
})

it("omits badges and tooltips for timeline history alone or blended with live traffic", () => {
  for (const data_sources of [["imported" as const], ["imported" as const, "live" as const]]) {
    const html = renderToStaticMarkup(createElement(ProvenanceChips, {
      meta: { data_sources, accuracy: "estimated", reconstructed: true },
    }));
    expect(html).toBe("");
  }
});

it("keeps daily import badges and explains estimates", () => {
  const html = renderToStaticMarkup(createElement(ProvenanceChips, {
    meta: { data_sources: ["live", "imported"], accuracy: "estimated" },
  }));
  expect(html).toContain("Includes imported data");
  expect(html).toContain("Estimated");
  expect(html).toContain("This range blends imported days");
  const day = renderToStaticMarkup(createElement(ProvenanceChips, {
    meta: { data_sources: ["imported"], accuracy: "provider_defined" },
  }));
  expect(day).toContain("Includes imported data");
  expect(day).toContain("own numbers");
  expect(day).not.toContain("Estimated");
});
