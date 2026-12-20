// @vitest-environment happy-dom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SiteIngestSettings, SiteSummary, UpdateSiteIngestSettings } from "@/lib/api";
import { byRole, click, mount, settle, unmountAll } from "@/lib/testing/dom";

/*
 * Settings → General → Tracking features: the four tracker signals a site can
 * switch off, and the two dials under them. Mounted through the same editor
 * the Visitor identity and Exclusions panels share, against a mocked API, so
 * what is asserted is the PATCH body that leaves the browser.
 */

const world = vi.hoisted(() => ({
  stored: null as SiteIngestSettings | null,
  updates: [] as unknown[][],
  refuse: null as Error | null,
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    LIVE_API: true,
    ingestSettings: {
      get: async () => world.stored,
      update: async (siteId: string, body: UpdateSiteIngestSettings) => {
        world.updates.push([siteId, body]);
        if (world.refuse) throw world.refuse;
        const current = world.stored as SiteIngestSettings;
        world.stored = {
          ...current,
          ...body,
          features: { ...current.features, ...body.features },
          config_version: current.config_version + 1,
        } as SiteIngestSettings;
        return world.stored;
      },
    },
  };
});

// One router for every render: the resource hook depends on it, and a new
// object each time would re-run the read forever.
const NAVIGATION = vi.hoisted(() => ({
  router: { push: () => {}, replace: () => {}, refresh: () => {} },
  params: {},
}));
vi.mock("next/navigation", () => ({
  useRouter: () => NAVIGATION.router,
  useParams: () => NAVIGATION.params,
}));

const { ApiError } = await import("@openanalytics/contracts");
const { mockIngestSettings } = await import("@/lib/mock");
const { IngestSettingsPanels } = await import("./exclusions-panel");

const site = (role: SiteSummary["role"]): SiteSummary =>
  ({ site_id: "site_1", slug: "example", name: "Example", role }) as unknown as SiteSummary;

const panel = (host: HTMLElement) => {
  const section = [...host.querySelectorAll("section")].find(
    (candidate) => candidate.querySelector("h2")?.textContent === "Tracking features"
  );
  if (!section) throw new Error("no Tracking features panel");
  return section as HTMLElement;
};

const open = async (role: SiteSummary["role"] = "owner") => {
  const host = mount(createElement(IngestSettingsPanels, { site: site(role), revealed: true }));
  await settle();
  await settle();
  return panel(host);
};

beforeEach(() => {
  world.stored = {
    ...mockIngestSettings(),
    interaction_sampling: 0.5,
    heartbeat_interval_seconds: 30,
    features: { web_vitals: true, engagement: true, interactions: true, heartbeat: false },
  };
  world.updates = [];
  world.refuse = null;
});

afterEach(() => unmountAll());

describe("the tracking features panel", () => {
  it("shows an unavailable switch when downloads are disabled on this install", async () => {
    world.stored = { ...mockIngestSettings(), datacenter_refresh_enabled: false };
    const host = mount(createElement(IngestSettingsPanels, { site: site("admin"), revealed: true }));
    await settle();
    const toggle = byRole("switch", "Filter data-centre traffic", host);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(host.textContent).toContain("unavailable on this install");
    await click(toggle);
    expect(world.updates).toEqual([]);
  });

  it("shows the UTC filtered signal count even when zero", async () => {
    world.stored = { ...mockIngestSettings(), datacenter_filtered_today: 0 };
    const host = mount(createElement(IngestSettingsPanels, { site: site("admin"), revealed: true }));
    await settle();
    expect(host.textContent).toContain("Filtered today (UTC) · 0 events and heartbeats");
  });

  it("saves the data-centre switch without replacing the exclusion lists", async () => {
    const host = mount(createElement(IngestSettingsPanels, { site: site("admin"), revealed: true }));
    await settle();
    const toggle = byRole("switch", "Filter data-centre traffic", host);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(host.textContent).toContain("Prisma Access");
    await click(toggle);
    expect(world.updates).toEqual([["site_1", { filter_datacenters: false }]]);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });

  it("shows each feature with what it records and where it shows up, set to the stored values", async () => {
    const scope = await open();
    expect(byRole("switch", "Web vitals", scope).getAttribute("aria-checked")).toBe("true");
    expect(byRole("switch", "Engagement time", scope).getAttribute("aria-checked")).toBe("true");
    expect(byRole("switch", "Click positions", scope).getAttribute("aria-checked")).toBe("true");
    expect(byRole("switch", "Live presence", scope).getAttribute("aria-checked")).toBe("false");

    const text = scope.textContent ?? "";
    expect(text).toContain("Web vitals card on the Overview");
    expect(text).toContain("bounce rate and visit duration");
    // Honest about the one signal nothing in the dashboard reads.
    expect(text).toContain("No view in the dashboard shows this yet");
    expect(text).toContain("within about five minutes");

    // Sampling sits under clicks, which are on; the stored half is the one pressed.
    expect(byRole("button", "50%", scope).getAttribute("aria-pressed")).toBe("true");
    expect(byRole("button", "100%", scope).getAttribute("aria-pressed")).toBe("false");
    // Presence is off, so its interval is not offered.
    expect(scope.querySelector('[aria-label="Heartbeat interval"]')).toBeNull();
  });

  it("sends only the flag that changed, and shows what the server confirmed", async () => {
    const scope = await open();
    await click(byRole("switch", "Click positions", scope));
    expect(world.updates).toEqual([["site_1", { features: { interactions: false } }]]);
    expect(byRole("switch", "Click positions", scope).getAttribute("aria-checked")).toBe("false");
    // The sampling dial goes with the feature it tunes.
    expect(scope.querySelector('[aria-label="Interaction sampling"]')).toBeNull();

    await click(byRole("switch", "Live presence", scope));
    expect(world.updates.at(-1)).toEqual(["site_1", { features: { heartbeat: true } }]);
    expect(byRole("button", "30 s", scope).getAttribute("aria-pressed")).toBe("true");
  });

  it("maps the interval and sampling choices to values the API accepts", async () => {
    world.stored = { ...world.stored!, features: { ...world.stored!.features, heartbeat: true } };
    const scope = await open();
    await click(byRole("button", "60 s", scope));
    expect(world.updates.at(-1)).toEqual(["site_1", { heartbeat_interval_seconds: 60 }]);
    await click(byRole("button", "10%", scope));
    expect(world.updates.at(-1)).toEqual(["site_1", { interaction_sampling: 0.1 }]);
    expect(byRole("button", "10%", scope).getAttribute("aria-pressed")).toBe("true");
  });

  it("shows the API's refusal and leaves the switch where the server has it", async () => {
    world.refuse = new ApiError("VALIDATION_FAILED", "The ingest settings patch is not valid", {
      status: 400,
    });
    const scope = await open();
    await click(byRole("switch", "Web vitals", scope));
    expect(byRole("switch", "Web vitals", scope).getAttribute("aria-checked")).toBe("true");
    expect(scope.querySelector('[role="alert"]')?.textContent ?? "").not.toBe("");
  });

  it("gives a viewer no switches, only what the panel is for", () => {
    const html = renderToStaticMarkup(
      createElement(IngestSettingsPanels, { site: site("viewer"), revealed: true })
    );
    expect(html).toContain("Tracking features");
    expect(html).toContain("Only an owner or admin can see and change");
    expect(html).not.toContain('role="switch"');
  });
});
