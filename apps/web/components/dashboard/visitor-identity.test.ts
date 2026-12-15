import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { VisitorIdentityChoice } from "./visitor-identity";
import { mockIngestSettings } from "@/lib/mock";

it("defaults to daily identity and explains cookie consent before opting in", () => {
  expect(mockIngestSettings().visitor_identity).toBe("cookieless");
  for (const mode of ["cookieless", "cookie"] as const) {
    const html = renderToStaticMarkup(
      createElement(VisitorIdentityChoice, {
        mode,
        busy: false,
        onChange: () => {},
      })
    );
    expect(html).toContain("UTC midnight");
    expect(html).toContain("consent");
    expect(html).toContain("365 days");
    expect(html).toContain('value="' + mode + '"');
    expect(html).toContain("/docs/privacy");
  }
});
