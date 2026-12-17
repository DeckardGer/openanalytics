import { describe, expect, it } from "vitest";
import {
  CADDY_EXTRA_HOSTS_ENV,
  checkSubdomain,
  collectorHostname,
  coolifyCollectorDomains,
  dokployHostMatcher,
  siteBaseDomains,
  subdomainScriptTag,
  suggestedSubdomain,
} from "@/lib/custom-subdomain";

/**
 * The custom-subdomain setup is DNS and a collector setting, not code, so what
 * matters is that the values printed into those steps are the right ones: a
 * name that really is under the site's own domain, the collector's existing
 * domain kept first for Coolify, and a tag whose two URLs agree.
 */

const COLLECTOR = "c.analytics.example.com";

describe("siteBaseDomains", () => {
  it("reduces the allowlist to the domains a subdomain can sit under", () => {
    expect(
      siteBaseDomains(["www.example.com", "*.example.org", "EXAMPLE.net."])
    ).toEqual(["example.com", "example.org", "example.net"]);
  });

  it("drops duplicates, addresses and names with no dot", () => {
    expect(
      siteBaseDomains(["example.com", "www.example.com", "localhost", "192.0.2.4"])
    ).toEqual(["example.com"]);
  });
});

describe("suggestedSubdomain", () => {
  it("is o. on the site's first domain", () => {
    expect(suggestedSubdomain(["www.example.com"])).toBe("o.example.com");
  });

  it("is empty when the site has no domain to sit under", () => {
    expect(suggestedSubdomain([])).toBe("");
  });
});

describe("checkSubdomain", () => {
  const options = { siteDomains: ["www.example.com"], collectorHost: COLLECTOR };

  it("accepts a name under the site's domain", () => {
    expect(checkSubdomain("o.example.com", options)).toEqual({
      ok: true,
      host: "o.example.com",
      base: "example.com",
    });
  });

  it("forgives a pasted scheme, a trailing slash or dot, and capitals", () => {
    expect(checkSubdomain("  https://O.Example.com/ ", options)).toMatchObject({
      ok: true,
      host: "o.example.com",
    });
    expect(checkSubdomain("o.example.com.", options)).toMatchObject({
      ok: true,
      host: "o.example.com",
    });
  });

  it("accepts a deeper name under the same domain", () => {
    expect(checkSubdomain("o.blog.example.com", options)).toMatchObject({
      ok: true,
      base: "example.com",
    });
  });

  it("refuses an empty input", () => {
    expect(checkSubdomain("  ", options)).toEqual({ ok: false, reason: "empty" });
  });

  it("refuses what is not a hostname", () => {
    for (const input of [
      "o example.com",
      "o.example.com/path",
      "o.example.com:8443",
      "-o.example.com",
      "o..example.com",
      "user@o.example.com",
      "o.example.com?x=1",
      `${"a".repeat(64)}.example.com`,
    ]) {
      expect(checkSubdomain(input, options), input).toEqual({
        ok: false,
        reason: "invalid",
      });
    }
  });

  it("refuses a name under somebody else's domain", () => {
    expect(checkSubdomain("o.example.org", options)).toEqual({
      ok: false,
      reason: "not_under_site",
    });
    // A suffix match on the string is not a subdomain.
    expect(checkSubdomain("o.notexample.com", options)).toEqual({
      ok: false,
      reason: "not_under_site",
    });
  });

  it("refuses the site's own domain, which already serves the site", () => {
    expect(checkSubdomain("example.com", options)).toEqual({
      ok: false,
      reason: "is_site",
    });
    expect(checkSubdomain("www.example.com", options)).toEqual({
      ok: false,
      reason: "is_site",
    });
  });

  it("refuses the collector's own name", () => {
    expect(
      checkSubdomain("c.example.com", {
        siteDomains: ["example.com"],
        collectorHost: "c.example.com",
      })
    ).toEqual({ ok: false, reason: "is_collector" });
  });

  it("checks only the shape when the site has no domain to compare with", () => {
    expect(
      checkSubdomain("o.example.com", { siteDomains: [], collectorHost: COLLECTOR })
    ).toEqual({ ok: true, host: "o.example.com", base: null });
    expect(
      checkSubdomain("localhost", { siteDomains: [], collectorHost: COLLECTOR })
    ).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("collectorHostname", () => {
  it("is the host of a configured https collector", () => {
    expect(collectorHostname("https://c.analytics.example.com")).toBe(COLLECTOR);
    expect(collectorHostname("https://c.analytics.example.com/")).toBe(COLLECTOR);
  });

  it("is null for anything a DNS record could not point at", () => {
    expect(collectorHostname("")).toBeNull();
    expect(collectorHostname("http://c.analytics.example.com")).toBeNull();
    expect(collectorHostname("https://192.0.2.10")).toBeNull();
    expect(collectorHostname("https://c.analytics.example.com/ingest")).toBeNull();
  });
});

describe("the collector settings", () => {
  it("keeps the collector's existing domain first for Coolify", () => {
    // Coolify derives SERVICE_URL_COLLECTOR, and from it the dashboard's and
    // the api's collector address, from the first domain in the list.
    expect(coolifyCollectorDomains(COLLECTOR, "o.example.com")).toBe(
      "https://c.analytics.example.com,https://o.example.com"
    );
  });

  it("names the Caddy variable the compose file passes through", () => {
    expect(CADDY_EXTRA_HOSTS_ENV).toBe("OA_COLLECTOR_EXTRA_HOSTS");
  });

  it("adds the name to the Dokploy edge's collector matcher", () => {
    expect(dokployHostMatcher("o.example.com")).toBe(
      "host {$OA_COLLECTOR_HOST} o.example.com"
    );
  });
});

describe("subdomainScriptTag", () => {
  it("loads the script from the subdomain and sends there too", () => {
    expect(subdomainScriptTag({ key: "oa_pk_test", host: "o.example.com" }))
      .toBe(`<script
  async
  src="https://o.example.com/oa.js"
  data-key="oa_pk_test"
  data-collector="https://o.example.com"
></script>`);
  });
});
