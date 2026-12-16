import { describe, expect, it } from "vitest";
import { outboundPathOf, trackerEventLabel } from "@/lib/outbound-links";

describe("outboundPathOf", () => {
  it("prints the path under its host, and the bare origin as /", () => {
    expect(outboundPathOf("github.com/openlabs/openanalytics", "github.com")).toBe(
      "/openlabs/openanalytics"
    );
    expect(outboundPathOf("github.com", "github.com")).toBe("/");
  });

  it("prints a URL that is not under the host whole, rather than mangling it", () => {
    expect(outboundPathOf("gist.github.com/x", "github.com")).toBe("gist.github.com/x");
  });
});

describe("trackerEventLabel", () => {
  it("names the tracker's own events in words", () => {
    expect(trackerEventLabel("oa:outbound_link")).toBe("Outbound link click");
    expect(trackerEventLabel("oa:scroll_25")).toBe("Scrolled 25%");
    expect(trackerEventLabel("oa:scroll_100")).toBe("Scrolled 100%");
  });

  it("names the payment-linking signals as a visitor profile does", () => {
    expect(trackerEventLabel("oa:purchase")).toBe("Returned from a checkout");
    expect(trackerEventLabel("oa:checkout")).toBe("Started a checkout");
  });

  it("leaves every other name alone", () => {
    expect(trackerEventLabel("pricing_seen")).toBeNull();
    expect(trackerEventLabel("oa:scroll_10")).toBeNull();
  });
});
