import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { VisitorProfile } from "@/lib/api";
import { MOCK_VISITOR_PROFILE } from "@/lib/visitor-profile";
import { VisitorProfileView } from "./visitor-profile-view";

let query: string;
let profile: VisitorProfile;
vi.mock("next/navigation", () => ({
  useParams: () => ({ site: "demo", visitor: profile.visitor }),
  useSearchParams: () => new URLSearchParams(query),
}));
vi.mock("@/lib/use-api", () => ({
  useApi: () => ({ phase: "ready", data: profile }),
}));

function render(identity: Partial<VisitorProfile["identity"]>, found = true, search = "") {
  query = search;
  profile = {
    ...MOCK_VISITOR_PROFILE,
    found,
    identity: { ...MOCK_VISITOR_PROFILE.identity, ...identity },
  };
  return renderToStaticMarkup(createElement(VisitorProfileView));
}

it.each(["daily", "stable"] as const)("shows an account opened by a %s ID", (id_kind) => {
  const identity = { id_kind, is_account: true };
  for (const found of [true, false]) {
    const html = render(identity, found);
    expect(html).toContain(">Account<");
    expect(html).not.toContain("Cookie ID");
    expect(html).not.toMatch(/cookieless/i);
  }
});

it("keeps the browser label and limits daily notes to cookieless profiles", () => {
  const daily = { id_kind: "daily" as const, is_account: false, identified: false };
  expect(render(daily)).toContain(">Cookieless ID<");
  expect(render(daily)).toContain("first page of this cookieless ID");
  expect(render(daily, false)).toContain("A cookieless ID");
  const stable = { ...daily, id_kind: "stable" as const };
  expect(render(stable)).toContain(">Cookie ID<");
  expect(render(stable, false)).not.toMatch(/cookieless/i);
  const shared = render({ ...stable, identified: true, ambiguous: true });
  expect(shared).toContain(">Cookie ID<");
  expect(shared).not.toContain(">Account<");
});

it("opens on the range selected on the Visitors board", () => {
  expect(render({ is_account: true }, true, "days=30")).toMatch(/aria-pressed="true"[^>]*>30d</);
});

it("opens all time and offers shorter ranges", () => {
  const html = render({}, false);
  expect(html).toMatch(/aria-pressed="true"[^>]*>All time</);
  for (const days of [7, 30, 90]) expect(html).toContain(`>${days}d<`);
  expect(html).not.toContain("Nothing in the last");
});

it("keeps the range when following another browser on the same account", () => {
  const account = { is_account: true, linked_visitors: ["v_other"] };
  expect(render(account)).toContain('href="/dashboard/demo/visitors/v_other"');
  expect(render(account, true, "days=7")).toContain('href="/dashboard/demo/visitors/v_other?days=7"');
});
