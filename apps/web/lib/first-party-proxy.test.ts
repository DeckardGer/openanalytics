import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  EVENT_LIMITS,
  FIRST_PARTY_PROXY_MAX_BODY_BYTES,
} from "@openanalytics/contracts";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PROXY_KEY_ENV,
  PROXY_KEY_PLACEHOLDER,
  nextRouteFile,
  normalizeProxyPrefix,
  proxyScriptTag,
  proxySnippet,
  trustedCollectorOrigin,
} from "@/lib/first-party-proxy";

/**
 * The proxy snippets are code a customer runs in front of their site with a
 * secret in it, so the two written in JavaScript are not checked by reading
 * them: they are executed, against a stubbed `fetch`, and what they would have
 * sent upstream is asserted. The two server configs cannot run here; their
 * path matching is checked by compiling it, and their directives by the real
 * nginx and Caddy binaries outside this suite.
 */

const COLLECTOR = "https://c.analytics.example.com";
const PREFIX = "/_o";
const SECRET = "oa_ik_secret_for_tests_000000000000000000000";
const VISITOR = "203.0.113.7";

const dir = mkdtempSync(join(tmpdir(), "oa-proxy-snippet-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let counter = 0;
async function load<T>(source: string): Promise<T> {
  counter += 1;
  const file = join(dir, `snippet-${counter}.mjs`);
  writeFileSync(file, source);
  return (await import(/* @vite-ignore */ pathToFileURL(file).href)) as T;
}

interface Upstream {
  url: string;
  method: string;
  headers: Headers;
  body: string | null;
  redirect: RequestRedirect | undefined;
}

let upstream: Upstream[] = [];
/** What the stubbed collector answers with next. */
let reply: () => Response;
const realFetch = globalThis.fetch;

const collectorReply = () =>
  new Response("ok", {
    status: 202,
    headers: {
      "content-type": "text/plain",
      "set-cookie": "collector=1",
      etag: '"e1"',
    },
  });

beforeEach(() => {
  upstream = [];
  reply = collectorReply;
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const body =
      init.body == null
        ? null
        : await new Response(init.body as BodyInit).text();
    upstream.push({
      url,
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body,
      redirect: init.redirect,
    });
    return reply();
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A browser request to the proxy, with everything a hostile one might add. */
const visitorRequest = (path: string, init: RequestInit = {}) =>
  new Request(`https://www.example.com${path}`, {
    ...init,
    headers: {
      cookie: "session=private",
      authorization: "Bearer site-session",
      "cf-connecting-ip": VISITOR,
      "x-real-ip": VISITOR,
      // A visitor trying to choose their own address and key.
      "x-oa-client-ip": "198.51.100.1",
      "x-oa-proxy-key": "oa_ik_wrong_0000000000000000000000000000",
      "user-agent": "Mozilla/5.0 test",
      "sec-gpc": "1",
      ...(init.headers as Record<string, string> | undefined),
    },
  });

const post = (path: string, body: BodyInit = "{}", init: RequestInit = {}) =>
  visitorRequest(`${PREFIX}${path}`, { method: "POST", body, ...init });

type Handler = (request: Request) => Promise<Response>;

const runners: { name: string; handler: () => Promise<Handler> }[] = [
  {
    name: "Cloudflare Worker",
    handler: async () => {
      const worker = await load<{
        default: {
          fetch(request: Request, env: Record<string, string>): Promise<Response>;
        };
      }>(proxySnippet("cloudflare", { collector: COLLECTOR, prefix: PREFIX }));
      return (request) => worker.default.fetch(request, { [PROXY_KEY_ENV]: SECRET });
    },
  },
  {
    name: "Next.js route handler",
    handler: async () => {
      const route = await load<
        Record<string, (request: Request, context: unknown) => Promise<Response>>
      >(
        stripTypeScriptTypes(
          proxySnippet("nextjs", { collector: COLLECTOR, prefix: PREFIX }),
          { mode: "strip" }
        )
      );
      process.env[PROXY_KEY_ENV] = SECRET;
      return (request) => {
        const rest = new URL(request.url).pathname.slice(PREFIX.length + 1);
        const context = { params: Promise.resolve({ path: rest.split("/") }) };
        // Next.js calls the export named for the method, and answers 405
        // itself for a method with no export.
        const handler = route[request.method];
        return handler
          ? handler(request, context)
          : Promise.resolve(new Response(null, { status: 405 }));
      };
    },
  },
];

describe.each(runners)("the $name snippet", ({ handler }) => {
  it("forwards a batch with the visitor's address and the site's key", async () => {
    const proxy = await handler();
    const response = await proxy(
      post("/v1/events", '{"events":[]}', {
        headers: {
          origin: "https://www.example.com",
          "content-type": "text/plain;charset=UTF-8",
        },
      })
    );

    expect(response.status).toBe(202);
    const [sent] = upstream;
    expect(sent?.url).toBe(`${COLLECTOR}/v1/events`);
    expect(sent?.method).toBe("POST");
    expect(sent?.body).toBe('{"events":[]}');
    expect(sent?.headers.get("x-oa-client-ip")).toBe(VISITOR);
    expect(sent?.headers.get("x-oa-proxy-key")).toBe(SECRET);
    expect(sent?.headers.get("origin")).toBe("https://www.example.com");
    expect(sent?.headers.get("content-type")).toBe("text/plain;charset=UTF-8");
    expect(sent?.headers.get("user-agent")).toBe("Mozilla/5.0 test");
    expect(sent?.headers.get("sec-gpc")).toBe("1");
  });

  it("forwards the heartbeat with the key", async () => {
    const proxy = await handler();
    await proxy(post("/v1/realtime/heartbeat"));
    expect(upstream[0]?.url).toBe(`${COLLECTOR}/v1/realtime/heartbeat`);
    expect(upstream[0]?.headers.get("x-oa-proxy-key")).toBe(SECRET);
  });

  it("never forwards the site's cookies or credentials", async () => {
    const proxy = await handler();
    await proxy(post("/v1/events"));
    const [sent] = upstream;
    expect(sent?.headers.get("cookie")).toBeNull();
    expect(sent?.headers.get("authorization")).toBeNull();
  });

  it("returns no collector cookie to the browser", async () => {
    const proxy = await handler();
    const response = await proxy(post("/v1/events"));
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("etag")).toBe('"e1"');
  });

  it("serves the script from the collector's /oa.js, without the key or the address", async () => {
    const proxy = await handler();
    await proxy(visitorRequest(`${PREFIX}/s.js`));
    expect(upstream[0]?.url).toBe(`${COLLECTOR}/oa.js`);
    expect(upstream[0]?.method).toBe("GET");
    expect(upstream[0]?.headers.get("x-oa-proxy-key")).toBeNull();
    expect(upstream[0]?.headers.get("x-oa-client-ip")).toBeNull();
  });

  it("keeps the config fetch's query and names the page's origin, without the key or the address", async () => {
    const proxy = await handler();
    await proxy(visitorRequest(`${PREFIX}/v1/tracker/config?key=oa_pk_abc`));
    expect(upstream[0]?.url).toBe(`${COLLECTOR}/v1/tracker/config?key=oa_pk_abc`);
    expect(upstream[0]?.headers.get("origin")).toBe("https://www.example.com");
    expect(upstream[0]?.headers.get("x-oa-proxy-key")).toBeNull();
    expect(upstream[0]?.headers.get("x-oa-client-ip")).toBeNull();
  });

  it("passes a 304 through: a revalidated script is not a redirect", async () => {
    const proxy = await handler();
    reply = () => new Response(null, { status: 304, headers: { etag: '"e1"' } });
    const response = await proxy(
      visitorRequest(`${PREFIX}/s.js`, { headers: { "if-none-match": '"e1"' } })
    );
    expect(response.status).toBe(304);
    expect(upstream[0]?.headers.get("if-none-match")).toBe('"e1"');
  });

  describe("a redirect from upstream", () => {
    it.each([301, 302, 303, 307, 308])(
      "is a 502 on %i, never followed and never passed on",
      async (status) => {
        const proxy = await handler();
        reply = () =>
          new Response(null, {
            status,
            headers: { location: "https://attacker.example.net/collect" },
          });
        const response = await proxy(post("/v1/events"));
        expect(response.status).toBe(502);
        expect(response.headers.get("location")).toBeNull();
        expect(upstream).toHaveLength(1);
        expect(upstream[0]?.redirect).toBe("manual");
      }
    );

    it("is asked for with redirect: manual on every route", async () => {
      const proxy = await handler();
      await proxy(visitorRequest(`${PREFIX}/s.js`));
      await proxy(visitorRequest(`${PREFIX}/v1/tracker/config?key=x`));
      await proxy(post("/v1/events"));
      await proxy(post("/v1/realtime/heartbeat"));
      expect(upstream.map((sent) => sent.redirect)).toEqual([
        "manual",
        "manual",
        "manual",
        "manual",
      ]);
    });
  });

  it("answers 502 when the collector cannot be reached", async () => {
    const proxy = await handler();
    reply = () => {
      throw new TypeError("fetch failed");
    };
    const response = await proxy(post("/v1/events"));
    expect(response.status).toBe(502);
  });

  it.each([
    ["GET", "/v1/events"],
    ["GET", "/v1/realtime/heartbeat"],
    ["POST", "/s.js"],
    ["POST", "/v1/tracker/config"],
    ["PUT", "/v1/events"],
    ["DELETE", "/s.js"],
  ])("refuses %s %s: each path has its one method", async (method, path) => {
    const proxy = await handler();
    const response = await proxy(
      visitorRequest(`${PREFIX}${path}`, {
        method,
        ...(method === "GET" || method === "DELETE" ? {} : { body: "{}" }),
      })
    );
    expect(response.status).toBe(405);
    expect(upstream).toHaveLength(0);
  });

  it("refuses a body larger than the collector would ever accept", async () => {
    const proxy = await handler();
    const response = await proxy(
      post("/v1/events", "x".repeat(FIRST_PARTY_PROXY_MAX_BODY_BYTES + 1))
    );
    expect(response.status).toBe(413);
    expect(upstream).toHaveLength(0);
  });

  it("stops reading a streamed body at the limit, whatever its length header says", async () => {
    const proxy = await handler();
    const chunk = new Uint8Array(64 * 1024);
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(chunk);
      },
    });
    const response = await proxy(
      post("/v1/events", stream, { duplex: "half" } as RequestInit)
    );
    expect(response.status).toBe(413);
    expect(upstream).toHaveLength(0);
    expect(pulled * chunk.byteLength).toBeLessThan(FIRST_PARTY_PROXY_MAX_BODY_BYTES * 2);
  });

  it("forwards a body at exactly the limit", async () => {
    const proxy = await handler();
    const response = await proxy(
      post("/v1/events", "x".repeat(FIRST_PARTY_PROXY_MAX_BODY_BYTES))
    );
    expect(response.status).toBe(202);
    expect(upstream[0]?.body).toHaveLength(FIRST_PARTY_PROXY_MAX_BODY_BYTES);
  });

  it.each([
    "/v1/server/events",
    "/v1/server/crawler-hits",
    "/v1/events/extra",
    "/oa.js",
    "/health",
    "/",
    // Names every object inherits: a plain `ROUTES[path]` finds these.
    "/constructor",
    "/__proto__",
    "/toString",
    "/hasOwnProperty",
    "/valueOf",
  ])("forwards nothing for %s", async (path) => {
    const proxy = await handler();
    for (const method of ["GET", "POST"]) {
      const response = await proxy(
        visitorRequest(`${PREFIX}${path}`, {
          method,
          ...(method === "POST" ? { body: "{}" } : {}),
        })
      );
      expect(response.status).toBe(404);
    }
    expect(upstream).toHaveLength(0);
  });
});

describe("the collector a snippet is printed for", () => {
  it("is an https origin, and only that", () => {
    expect(trustedCollectorOrigin("https://c.analytics.example.com")).toBe(
      "https://c.analytics.example.com"
    );
    expect(trustedCollectorOrigin("https://c.analytics.example.com/")).toBe(
      "https://c.analytics.example.com"
    );
    expect(trustedCollectorOrigin("https://c.example.com:8443")).toBe(
      "https://c.example.com:8443"
    );
    for (const refused of [
      "",
      "c.analytics.example.com",
      "http://c.analytics.example.com",
      "https://c.analytics.example.com/collector",
      "https://c.analytics.example.com?x=1",
      "https://user:pass@c.analytics.example.com",
      "javascript:alert(1)",
      'https://c.example.com"; fetch("https://evil.example',
    ]) {
      expect(trustedCollectorOrigin(refused), refused).toBeNull();
    }
  });

  it("must be configured: no snippet is printed for an unknown or untrusted one", () => {
    for (const platform of ["nextjs", "cloudflare", "nginx", "caddy"] as const) {
      for (const collector of ["", "http://c.analytics.example.com"]) {
        expect(() => proxySnippet(platform, { collector, prefix: PREFIX })).toThrow(
          /collector/i
        );
      }
    }
  });
});

describe("the nginx snippet", () => {
  const snippet = proxySnippet("nginx", { collector: COLLECTOR, prefix: PREFIX });
  const locations = [...snippet.matchAll(/location ~ (\^.*\$) \{([\s\S]*?)\n\}/g)].map(
    (match) => ({ pattern: new RegExp(match[1] ?? "^$"), body: match[2] ?? "" })
  );
  const matching = (path: string) =>
    locations.filter((location) => location.pattern.test(`${PREFIX}/${path}`));

  it("matches the four paths, each in one location, and nothing else", () => {
    for (const path of ["s.js", "v1/events", "v1/realtime/heartbeat", "v1/tracker/config"]) {
      expect(matching(path)).toHaveLength(1);
    }
    for (const path of ["v1/server/events", "sXjs", "v1/events/x", "oa.js", "v1/eventsx"]) {
      expect(matching(path)).toHaveLength(0);
    }
  });

  it("holds each path to its method, and sends the key and address only with the two POSTs", () => {
    for (const path of ["s.js", "v1/tracker/config"]) {
      const [location] = matching(path);
      expect(location?.body).toContain("limit_except GET { deny all; }");
      expect(location?.body).not.toContain("X-OA-Proxy-Key");
      expect(location?.body).not.toContain("X-OA-Client-IP");
    }
    for (const path of ["v1/events", "v1/realtime/heartbeat"]) {
      const [location] = matching(path);
      expect(location?.body).toContain("limit_except POST { deny all; }");
      expect(location?.body).toContain("client_max_body_size 256k;");
      expect(location?.body).toContain("proxy_set_header X-OA-Client-IP $remote_addr;");
      expect(location?.body).toContain(`proxy_set_header X-OA-Proxy-Key "${PROXY_KEY_PLACEHOLDER}";`);
    }
  });

  it("verifies the collector's certificate in every location", () => {
    expect(locations).toHaveLength(2);
    for (const { body } of locations) {
      expect(body).toContain("proxy_pass https://c.analytics.example.com;");
      expect(body).toContain("proxy_ssl_server_name on;");
      expect(body).toContain("proxy_ssl_name c.analytics.example.com;");
      expect(body).toContain("proxy_ssl_verify on;");
      expect(body).toMatch(/proxy_ssl_trusted_certificate \S+;/);
      expect(body).toMatch(/proxy_ssl_verify_depth [2-9];/);
    }
  });

  it("forwards an allowlist of headers and returns no collector cookie", () => {
    for (const { body } of locations) {
      expect(body).toContain("proxy_pass_request_headers off;");
      expect(body).toContain("proxy_hide_header Set-Cookie;");
      expect(body).toContain("proxy_hide_header Location;");
    }
    expect(snippet).toContain("rewrite ^/_o/s\\.js$ /oa.js break;");
  });
});

describe("the Caddy snippet", () => {
  const snippet = proxySnippet("caddy", { collector: COLLECTOR, prefix: PREFIX });
  const handles = [...snippet.matchAll(/handle (@\w+) \{([\s\S]*?)\n\}/g)].map((match) => ({
    matcher: match[1],
    body: match[2] ?? "",
  }));
  const handle = (matcher: string) => handles.find((entry) => entry.matcher === matcher)?.body ?? "";

  it("matches the four paths by exact path and method", () => {
    expect(snippet).toMatch(/@oa_get \{\n\tmethod GET\n\tpath \/_o\/s\.js \/_o\/v1\/tracker\/config\n\}/);
    expect(snippet).toMatch(
      /@oa_post \{\n\tmethod POST\n\tpath \/_o\/v1\/events \/_o\/v1\/realtime\/heartbeat\n\}/
    );
    expect(handle("@oa_other")).toContain("respond 405");
  });

  it("forwards only an allowlist of request headers", () => {
    for (const matcher of ["@oa_get", "@oa_post"]) {
      const body = handle(matcher);
      expect(body).toContain("header_up -*");
      expect(body).toContain("header_up User-Agent {http.request.header.User-Agent}");
      expect(body).not.toMatch(/Cookie|Authorization/);
    }
  });

  it("returns only an allowlist of response headers, and no redirect", () => {
    for (const matcher of ["@oa_get", "@oa_post"]) {
      const body = handle(matcher);
      expect(body).toContain(
        "include Content-Type Cache-Control ETag Vary Retry-After"
      );
      expect(body).toContain("copy_response\n");
      expect(body).toMatch(/@oa_redirect status 301 302 303 307 308\n\t+handle_response @oa_redirect \{\n\t+respond 502/);
      // Deleted, then copied back from the upstream response: Caddy has
      // already copied every header, and `copy_response_headers` adds.
      expect(body).toMatch(/header_down -\*\n\t+handle_response \{\n\t+copy_response_headers/);
      expect(body).not.toMatch(/header_down [A-Z]/);
    }
  });

  it("sends the key and the address only with the two POSTs, and bounds their body", () => {
    expect(handle("@oa_get")).not.toMatch(/X-OA-Proxy-Key|X-OA-Client-IP/);
    const ingest = handle("@oa_post");
    expect(ingest).toContain(`header_up X-OA-Proxy-Key {env.${PROXY_KEY_ENV}}`);
    expect(ingest).toContain("header_up X-OA-Client-IP {client_ip}");
    // Caddy reads `KB` as 1000 bytes; the collector's limit is 256 KiB.
    expect(ingest).toContain("max_size 256KiB");
  });

  it("proxies to the configured https collector", () => {
    expect(handle("@oa_get")).toContain(`reverse_proxy ${COLLECTOR} {`);
    expect(snippet).not.toContain("tls_insecure_skip_verify");
  });
});

describe("the parts around the snippets", () => {
  it("bounds a body at the collector's own batch limit", () => {
    expect(FIRST_PARTY_PROXY_MAX_BODY_BYTES).toBe(EVENT_LIMITS.maxBatchBytes);
  });

  it("puts the tag on the prefix", () => {
    expect(proxyScriptTag({ key: "oa_pk_x", prefix: PREFIX })).toContain(
      'src="/_o/s.js"\n  data-key="oa_pk_x"\n  data-collector="/_o"'
    );
  });

  it("spells an underscore folder the way the App Router routes it", () => {
    expect(nextRouteFile("/_o")).toBe("app/%5Fo/[...path]/route.ts");
    expect(nextRouteFile("/assets/m")).toBe("app/assets/m/[...path]/route.ts");
  });

  it("normalises a prefix, and refuses one a snippet could not carry", () => {
    expect(normalizeProxyPrefix("_o")).toBe("/_o");
    expect(normalizeProxyPrefix("/assets/m/")).toBe("/assets/m");
    expect(normalizeProxyPrefix("/")).toBeNull();
    expect(normalizeProxyPrefix("/a b")).toBeNull();
    expect(normalizeProxyPrefix("/a.b")).toBeNull();
    expect(normalizeProxyPrefix("/$x")).toBeNull();
  });

  it("never prints a key", () => {
    for (const platform of ["nextjs", "cloudflare", "nginx", "caddy"] as const) {
      const snippet = proxySnippet(platform, { collector: COLLECTOR, prefix: PREFIX });
      expect(snippet).not.toMatch(/oa_ik_[a-z0-9]{8}/);
    }
  });
});
