import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PROXY_KEY_ENV,
  PROXY_KEY_PLACEHOLDER,
  nextRouteFile,
  normalizeProxyPrefix,
  proxyScriptTag,
  proxySnippet,
} from "@/lib/first-party-proxy";

/**
 * The proxy snippets are code a customer runs in front of their site with a
 * secret in it, so the two written in JavaScript are not checked by reading
 * them: they are executed, against a stubbed `fetch`, and what they would have
 * sent upstream is asserted. The two server configs cannot run here; their
 * path matching is checked by compiling it.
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
}

let upstream: Upstream[] = [];
const realFetch = globalThis.fetch;

beforeEach(() => {
  upstream = [];
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const body =
      init.body == null
        ? null
        : init.body instanceof ArrayBuffer
          ? new TextDecoder().decode(init.body)
          : await new Response(init.body as BodyInit).text();
    upstream.push({
      url,
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body,
    });
    return new Response("ok", {
      status: 202,
      headers: {
        "content-type": "text/plain",
        "set-cookie": "collector=1",
        etag: '"e1"',
      },
    });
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

type Handler = (request: Request) => Promise<Response>;

const runners: { name: string; handler: () => Promise<Handler> }[] = [
  {
    name: "Cloudflare Worker",
    handler: async () => {
      const worker = await load<{
        default: { fetch(request: Request, env: Record<string, string>): Promise<Response> };
      }>(proxySnippet("cloudflare", { collector: COLLECTOR, prefix: PREFIX }));
      return (request) => worker.default.fetch(request, { [PROXY_KEY_ENV]: SECRET });
    },
  },
  {
    name: "Next.js route handler",
    handler: async () => {
      const route = await load<{
        GET: (request: Request, context: unknown) => Promise<Response>;
        POST: (request: Request, context: unknown) => Promise<Response>;
      }>(
        stripTypeScriptTypes(
          proxySnippet("nextjs", { collector: COLLECTOR, prefix: PREFIX }),
          { mode: "strip" }
        )
      );
      process.env[PROXY_KEY_ENV] = SECRET;
      return (request) => {
        const rest = new URL(request.url).pathname.slice(PREFIX.length + 1);
        const context = { params: Promise.resolve({ path: rest.split("/") }) };
        return request.method === "POST"
          ? route.POST(request, context)
          : route.GET(request, context);
      };
    },
  },
];

describe.each(runners)("the $name snippet", ({ handler }) => {
  it("forwards a batch with the visitor's address and the site's key", async () => {
    const proxy = await handler();
    const response = await proxy(
      visitorRequest(`${PREFIX}/v1/events`, {
        method: "POST",
        body: '{"events":[]}',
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

  it("never forwards the site's cookies or credentials", async () => {
    const proxy = await handler();
    await proxy(visitorRequest(`${PREFIX}/v1/events`, { method: "POST", body: "{}" }));
    const [sent] = upstream;
    expect(sent?.headers.get("cookie")).toBeNull();
    expect(sent?.headers.get("authorization")).toBeNull();
  });

  it("returns no collector cookie to the browser", async () => {
    const proxy = await handler();
    const response = await proxy(
      visitorRequest(`${PREFIX}/v1/events`, { method: "POST", body: "{}" })
    );
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("etag")).toBe('"e1"');
  });

  it("serves the script from the collector's /oa.js", async () => {
    const proxy = await handler();
    await proxy(visitorRequest(`${PREFIX}/s.js`));
    expect(upstream[0]?.url).toBe(`${COLLECTOR}/oa.js`);
    expect(upstream[0]?.method).toBe("GET");
  });

  it("keeps the config fetch's query, and names the page's origin when the browser did not", async () => {
    const proxy = await handler();
    await proxy(visitorRequest(`${PREFIX}/v1/tracker/config?key=oa_pk_abc`));
    expect(upstream[0]?.url).toBe(`${COLLECTOR}/v1/tracker/config?key=oa_pk_abc`);
    expect(upstream[0]?.headers.get("origin")).toBe("https://www.example.com");
  });

  it("forwards the heartbeat", async () => {
    const proxy = await handler();
    await proxy(
      visitorRequest(`${PREFIX}/v1/realtime/heartbeat`, { method: "POST", body: "{}" })
    );
    expect(upstream[0]?.url).toBe(`${COLLECTOR}/v1/realtime/heartbeat`);
  });

  it.each([
    "/v1/server/events",
    "/v1/server/crawler-hits",
    "/v1/events/extra",
    "/oa.js",
    "/health",
    "/",
  ])("forwards nothing for %s", async (path) => {
    const proxy = await handler();
    const response = await proxy(
      visitorRequest(`${PREFIX}${path}`, { method: "POST", body: "{}" })
    );
    expect(response.status).toBe(404);
    expect(upstream).toHaveLength(0);
  });
});

describe("the nginx snippet", () => {
  const snippet = proxySnippet("nginx", { collector: COLLECTOR, prefix: PREFIX });
  const location = new RegExp(/location ~ (\^.*\$) \{/.exec(snippet)?.[1] ?? "^$");

  it("matches the four paths and nothing else", () => {
    for (const path of ["s.js", "v1/events", "v1/realtime/heartbeat", "v1/tracker/config"]) {
      expect(location.test(`${PREFIX}/${path}`)).toBe(true);
    }
    for (const path of ["v1/server/events", "sXjs", "v1/events/x", "oa.js", "v1/eventsx"]) {
      expect(location.test(`${PREFIX}/${path}`)).toBe(false);
    }
  });

  it("forwards an allowlist of headers, the connection's address and a key placeholder", () => {
    expect(snippet).toContain("proxy_pass_request_headers off;");
    expect(snippet).toContain("proxy_set_header X-OA-Client-IP    $remote_addr;");
    expect(snippet).toContain(`"${PROXY_KEY_PLACEHOLDER}"`);
    expect(snippet).toContain("rewrite ^/_o/s\\.js$ /oa.js break;");
  });
});

describe("the Caddy snippet", () => {
  const snippet = proxySnippet("caddy", { collector: COLLECTOR, prefix: PREFIX });

  it("matches the four paths by exact path", () => {
    expect(snippet).toContain(
      "@oa path /_o/s.js /_o/v1/events /_o/v1/realtime/heartbeat /_o/v1/tracker/config"
    );
  });

  it("drops the site's cookies and reads the key from the environment", () => {
    expect(snippet).toContain("header_up -Cookie");
    expect(snippet).toContain(`header_up X-OA-Proxy-Key {env.${PROXY_KEY_ENV}}`);
    expect(snippet).toContain("header_up X-OA-Client-IP {client_ip}");
  });
});

describe("the parts around the snippets", () => {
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
      expect(snippet).not.toMatch(/oa_ik_[A-Za-z0-9]{8}/);
    }
  });
});
