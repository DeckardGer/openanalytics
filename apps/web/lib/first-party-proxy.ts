/**
 * Setup snippets for serving the tracker through the site's own domain.
 *
 * One source for the docs page and the Installation settings, so the two can
 * never print different code. Every snippet holds to the same rules, because
 * each one carries the site's secret key (`firstPartyProxyRoutes` and the
 * notes beside it in the contract):
 *
 * - the four paths, each with its one method, and nothing else — a catch-all
 *   would hand the key to anyone who asked for some other path;
 * - the key and the visitor's address only on the two ingest POSTs, the only
 *   routes that read them;
 * - only the configured https collector, its certificate verified, and a
 *   redirect treated as an error — never followed with the key on it;
 * - only the headers the collector reads going up, only the headers the
 *   tracker needs coming back, and no body larger than the collector accepts.
 *
 * The key itself never appears in a snippet. Each one reads it from the
 * environment (`OA_PROXY_KEY`) or, for nginx, holds a placeholder to replace —
 * so a snippet copied into a repository or a support thread carries nothing
 * secret.
 */

import {
  FIRST_PARTY_PROXY,
  FIRST_PARTY_PROXY_FORWARDED_HEADERS,
  FIRST_PARTY_PROXY_MAX_BODY_BYTES,
  FIRST_PARTY_PROXY_RETURNED_HEADERS,
  firstPartyProxyRoutes,
  type FirstPartyProxyRoute,
} from "@openanalytics/contracts";

export const PROXY_KEY_ENV = "OA_PROXY_KEY";
/** What the nginx snippet holds where the key goes. */
export const PROXY_KEY_PLACEHOLDER = "oa_ik_REPLACE_WITH_YOUR_PROXY_KEY";
export const DEFAULT_PROXY_PREFIX: string = FIRST_PARTY_PROXY.defaultPrefix;
/** The name a key minted from the Installation tab is given. */
export const PROXY_KEY_NAME = "First-party proxy";

export type ProxyPlatform = "nextjs" | "cloudflare" | "nginx" | "caddy";

export const PROXY_PLATFORMS: readonly {
  id: ProxyPlatform;
  label: string;
}[] = [
  { id: "nextjs", label: "Next.js" },
  { id: "cloudflare", label: "Cloudflare Worker" },
  { id: "nginx", label: "nginx" },
  { id: "caddy", label: "Caddy" },
];

/**
 * A path prefix a site may choose, normalised to `/a/b`, or `null` when it is
 * not one. Letters, digits, `_` and `-` per segment: anything else would need
 * escaping in at least one of the four snippets, and a prefix is not worth it.
 */
export function normalizeProxyPrefix(input: string): string | null {
  const trimmed = input.trim().replace(/^\/+|\/+$/g, "");
  if (trimmed === "") return null;
  const segments = trimmed.split("/");
  if (segments.some((segment) => !/^[A-Za-z0-9_-]{1,32}$/.test(segment))) return null;
  return `/${segments.join("/")}`;
}

/** The proxied paths under the prefix, without their leading slash. */
function routeEntries(): [string, FirstPartyProxyRoute][] {
  return Object.entries(firstPartyProxyRoutes()).map(([from, route]) => [
    from.slice(1),
    route,
  ]);
}

const quoted = (values: readonly string[]) =>
  values.map((value) => `"${value}"`).join(", ");

/**
 * The collector a snippet may forward to, as an origin, or `null`.
 *
 * Only `https:` and only an origin — no path, query, fragment or credentials
 * — because the snippet sends the site's secret key there, and it is pasted
 * into code as a string literal. Anything less is not printed at all rather
 * than printed with a placeholder someone might deploy.
 */
export function trustedCollectorOrigin(input: string): string | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (url.search !== "" || url.hash !== "") return null;
  if (url.pathname !== "/" && url.pathname !== "") return null;
  // The origin goes into four languages' string literals: plain DNS
  // characters only, so none of them needs escaping.
  if (!/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/.test(url.origin)) return null;
  return url.origin;
}

/** The tag that goes in the page's `<head>` instead of the ordinary one. */
export function proxyScriptTag(options: { key: string; prefix: string }): string {
  return `<script
  async
  src="${options.prefix}/${FIRST_PARTY_PROXY.scriptName}"
  data-key="${options.key}"
  data-collector="${options.prefix}"
></script>`;
}

/**
 * Where the Next.js route handler lives. A folder that starts with `_` is a
 * private folder to the App Router and never routes, so `_o` is spelled with
 * the URL-encoded underscore Next.js documents for exactly this.
 */
export function nextRouteFile(prefix: string): string {
  const folders = prefix
    .slice(1)
    .split("/")
    .map((segment) => (segment.startsWith("_") ? `%5F${segment.slice(1)}` : segment));
  return `app/${folders.join("/")}/[...path]/route.ts`;
}

export function proxySnippetFile(platform: ProxyPlatform, prefix: string): string {
  switch (platform) {
    case "nextjs":
      return nextRouteFile(prefix);
    case "cloudflare":
      return "src/index.js (a Worker on a route for your site)";
    case "nginx":
      return "your site's server { } block";
    case "caddy":
      return "your site's block in the Caddyfile";
  }
}

/**
 * The shared body of the two JavaScript proxies: the route table, and one
 * `forward` that both call. With `ts`, annotated for a TypeScript project.
 */
function jsCore(collector: string, ts: boolean): string {
  const t = (annotation: string) => (ts ? annotation : "");
  const routes = routeEntries()
    .map(
      ([from, route]) =>
        `  "${from}": { target: "${route.target}", method: "${route.method}", vouched: ${route.vouched} },`
    )
    .join("\n");
  return `const COLLECTOR = "${collector}";

// Exactly these four paths, each with its one method. This proxy adds your
// secret key to the two "vouched" ones, so it must never forward anything else.
const ROUTES${t(
    ': Record<string, { target: string; method: "GET" | "POST"; vouched: boolean }>'
  )} = {
${routes}
};
const FORWARDED = [${quoted(FIRST_PARTY_PROXY_FORWARDED_HEADERS)}];
const RETURNED = [${quoted(FIRST_PARTY_PROXY_RETURNED_HEADERS)}];
// The collector's own limit on a batch: nothing larger is read.
const MAX_BODY_BYTES = ${FIRST_PARTY_PROXY_MAX_BODY_BYTES};

// The request body, or null once it passes MAX_BODY_BYTES — whatever its
// Content-Length claims, it is read only that far.
async function readBody(request${t(": Request")})${t(": Promise<BodyInit | null>")} {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return null;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks${t(": Uint8Array[]")} = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

async function forward(
  request${t(": Request")},
  path${t(": string")},
  key${t(": string | undefined")},
  visitorIp${t(": string | null")}
)${t(": Promise<Response>")} {
  // Own properties only: "constructor" or "__proto__" is not a route.
  const route = Object.hasOwn(ROUTES, path) ? ROUTES[path] : undefined;
  if (!route) return new Response(null, { status: 404 });
  if (request.method !== route.method) {
    return new Response(null, { status: 405, headers: { allow: route.method } });
  }

  const url = new URL(request.url);
  const headers = new Headers();
  for (const name of FORWARDED) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (!headers.has("origin")) headers.set("origin", url.origin);

  let body${t(": BodyInit | undefined")};
  if (route.method === "POST") {
    const read = await readBody(request);
    if (read === null) return new Response(null, { status: 413 });
    body = read;
  }
  // The visitor's address, and the key that vouches for it: only on the two
  // routes that read them. The script and the config are public.
  if (route.vouched && key) {
    if (visitorIp) headers.set("${FIRST_PARTY_PROXY.clientIpHeader}", visitorIp);
    headers.set("${FIRST_PARTY_PROXY.keyHeader}", key);
  }

  let upstream${t(": Response")};
  try {
    upstream = await fetch(COLLECTOR + route.target + url.search, {
      method: route.method,
      headers,
      body,
      // Never follow a redirect: it would carry your key wherever it pointed.
      redirect: "manual",${ts ? '\n      cache: "no-store",' : ""}
    });
  } catch {
    return new Response(null, { status: 502 });
  }
  const redirected =
    upstream.type === "opaqueredirect" ||
    (upstream.status >= 300 && upstream.status < 400 && upstream.status !== 304);
  if (redirected) return new Response(null, { status: 502 });

  const returned = new Headers();
  for (const name of RETURNED) {
    const value = upstream.headers.get(name);
    if (value) returned.set(name, value);
  }
  return new Response(upstream.body, { status: upstream.status, headers: returned });
}`;
}

function nextSnippet(collector: string, prefix: string): string {
  return `// ${nextRouteFile(prefix)}
// Serves OpenAnalytics from ${prefix} on your own domain, with the secret
// ${PROXY_KEY_ENV} in the server's environment (never a NEXT_PUBLIC_ variable).
${jsCore(collector, true)}

type Context = { params: Promise<{ path: string[] }> };

async function proxy(request: Request, { params }: Context) {
  // The visitor's address, as your platform saw the connection. On Vercel
  // \`x-real-ip\` is set by the platform and cannot be forged; behind your own
  // proxy, read the header that proxy sets from the connection instead.
  return forward(
    request,
    (await params).path.join("/"),
    process.env.${PROXY_KEY_ENV},
    request.headers.get("x-real-ip")
  );
}

export { proxy as GET, proxy as POST };`;
}

function cloudflareSnippet(collector: string, prefix: string): string {
  return `// A Worker on the route \`your-site.com${prefix}/*\`, with the secret
// ${PROXY_KEY_ENV} set as an environment variable (wrangler secret put ${PROXY_KEY_ENV}).
${jsCore(collector, false)}
const PREFIX = "${prefix}/";

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith(PREFIX)) return new Response(null, { status: 404 });
    // Set by Cloudflare from the connection; a visitor cannot forge it.
    return forward(
      request,
      pathname.slice(PREFIX.length),
      env.${PROXY_KEY_ENV},
      request.headers.get("cf-connecting-ip")
    );
  },
};`;
}

/** `256k`: nginx's spelling of the body limit. */
const nginxBodyLimit = `${FIRST_PARTY_PROXY_MAX_BODY_BYTES / 1024}k`;

function nginxSnippet(collector: string, prefix: string): string {
  const host = new URL(collector).hostname;
  const hostport = new URL(collector).host;
  // A normalised prefix is letters, digits, `_`, `-` and `/`: nothing in it
  // means anything to a regex outside a character class.
  const pathsOf = (vouched: boolean) =>
    routeEntries()
      .filter(([, route]) => route.vouched === vouched)
      .map(([from]) => from.replace(/\./g, "\\."))
      .join("|");
  const scriptFrom = `${prefix}/${FIRST_PARTY_PROXY.scriptName.replace(/\./g, "\\.")}`;

  // What both locations share: the upstream, verified, and the request
  // headers the collector reads — nothing else.
  const upstream = `    proxy_pass ${collector};
    proxy_http_version 1.1;
    # Verify the collector's certificate: this location sends it your key.
    # The bundle is Debian's and Alpine's path; RHEL and its kin keep it at
    # /etc/pki/tls/certs/ca-bundle.crt.
    proxy_ssl_server_name on;
    proxy_ssl_name ${host};
    proxy_ssl_verify on;
    proxy_ssl_verify_depth 3;
    proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;

    # Send only what the collector reads. Your site's cookies stay here.
    proxy_pass_request_headers off;
    proxy_set_header Host ${hostport};
    proxy_set_header Content-Type $content_type;
    proxy_set_header Content-Encoding $http_content_encoding;
    proxy_set_header User-Agent $http_user_agent;
    proxy_set_header Origin $oa_origin;
    proxy_set_header Sec-GPC $http_sec_gpc;
    proxy_set_header If-None-Match $http_if_none_match;
    proxy_hide_header Set-Cookie;
    # nginx never follows a redirect; without its Location, neither does the
    # browser.
    proxy_hide_header Location;`;

  return `# At http { } level, once: the page's own origin when the browser sent none
# (a same-origin GET carries no Origin header).
map $http_origin $oa_origin {
    ""      $scheme://$host;
    default $http_origin;
}

# Inside your site's server { } block. Exactly these four paths, each with its
# one method. Only the second location carries your secret key, so neither
# may ever match anything else.

# The script and the config: public, GET only, no key.
location ~ ^${prefix}/(${pathsOf(false)})$ {
    limit_except GET { deny all; }
    rewrite ^${scriptFrom}$ /oa.js break;
    rewrite ^${prefix}(/.*)$ $1 break;
${upstream}
}

# The event batch and the heartbeat: POST only, with the visitor's address and
# your key.
location ~ ^${prefix}/(${pathsOf(true)})$ {
    limit_except POST { deny all; }
    client_max_body_size ${nginxBodyLimit};
    rewrite ^${prefix}(/.*)$ $1 break;
${upstream}

    # The visitor's address. Behind a CDN or load balancer, use the realip
    # module so $remote_addr is the visitor and not that hop.
    proxy_set_header ${FIRST_PARTY_PROXY.clientIpHeader} $remote_addr;
    proxy_set_header ${FIRST_PARTY_PROXY.keyHeader} "${PROXY_KEY_PLACEHOLDER}";
}`;
}

/** The headers the collector reads, as Caddy copies them from the request. */
const caddyRequestHeaders = (indent: string) =>
  FIRST_PARTY_PROXY_FORWARDED_HEADERS.map(caddyHeaderName)
    .map((name) => `${indent}header_up ${name} {http.request.header.${name}}`)
    .join("\n");

/**
 * The response headers the browser gets back, and the only ones. `header_down`
 * alone cannot express an allowlist — a placeholder for a header the collector
 * did not send is left in as literal text — so every header is deleted and the
 * allowed ones are copied back from the upstream response. Checked against the
 * real Caddy binary: `copy_response_headers` alone *adds* to the copy Caddy
 * already made, and `256KB` is 256,000 bytes to Caddy.
 */
const caddyResponse = (indent: string) => `${indent}# Never follow a redirect, and never pass one on: it is an error.
${indent}@oa_redirect status 301 302 303 307 308
${indent}handle_response @oa_redirect {
${indent}	respond 502
${indent}}
${indent}# Back to the browser: these headers and the body, nothing else. Caddy has
${indent}# already copied every upstream header by now; -* clears that copy, and
${indent}# copy_response_headers takes the allowed ones from the original.
${indent}header_down -*
${indent}handle_response {
${indent}	copy_response_headers {
${indent}		include ${FIRST_PARTY_PROXY_RETURNED_HEADERS.map(caddyHeaderName).join(" ")}
${indent}	}
${indent}	copy_response
${indent}}`;

/** `cache-control` → `Cache-Control`, as a Caddyfile reads best. */
function caddyHeaderName(name: string): string {
  return name === "etag"
    ? "ETag"
    : name.replace(/(^|-)([a-z])/g, (_all, dash: string, letter: string) => dash + letter.toUpperCase());
}

function caddySnippet(collector: string, prefix: string): string {
  const pathsOf = (vouched: boolean) =>
    routeEntries()
      .filter(([, route]) => route.vouched === vouched)
      .map(([from]) => `${prefix}/${from}`)
      .join(" ");
  const all = routeEntries()
    .map(([from]) => `${prefix}/${from}`)
    .join(" ");
  const proxy = (extra: string) => `	reverse_proxy ${collector} {
		header_up Host {upstream_hostport}
		# Only what the collector reads: your site's cookies, credentials and
		# every other header stay here.
		header_up -*
${caddyRequestHeaders("\t\t")}${extra}
${caddyResponse("\t\t")}
	}`;
  return `# Inside your site's block. Start Caddy with ${PROXY_KEY_ENV} in its environment.
# Exactly these four paths, each with its one method. Only the POST handler
# carries your secret key, so neither may ever match anything else.
@oa_get {
	method GET
	path ${pathsOf(false)}
}
@oa_post {
	method POST
	path ${pathsOf(true)}
}
@oa_other path ${all}
@oa_no_origin {
	path ${all}
	not header Origin *
}
request_header @oa_no_origin Origin {scheme}://{host}

# The script and the config: public, no key.
handle @oa_get {
	rewrite ${prefix}/${FIRST_PARTY_PROXY.scriptName} /oa.js
	uri strip_prefix ${prefix}
${proxy("")}
}

# The event batch and the heartbeat, with the visitor's address and your key.
handle @oa_post {
	request_body {
		max_size ${FIRST_PARTY_PROXY_MAX_BODY_BYTES / 1024}KiB
	}
	uri strip_prefix ${prefix}
${proxy(`
		# The visitor's address. {client_ip} honours trusted_proxies, so it is
		# the visitor even behind a CDN you have listed there.
		header_up ${FIRST_PARTY_PROXY.clientIpHeader} {client_ip}
		header_up ${FIRST_PARTY_PROXY.keyHeader} {env.${PROXY_KEY_ENV}}`)}
}

# Any other method on those paths.
handle @oa_other {
	respond 405
}`;
}

/**
 * The proxy configuration for one platform.
 *
 * Throws unless `collector` is a configured https origin and `prefix` a
 * normalised prefix: a snippet that forwards a secret key somewhere is not
 * printed with a guess in it.
 */
export function proxySnippet(
  platform: ProxyPlatform,
  options: { collector: string; prefix: string }
): string {
  const collector = trustedCollectorOrigin(options.collector);
  if (collector === null) {
    throw new Error(
      "A proxy snippet needs the collector's https origin (NEXT_PUBLIC_COLLECTOR_URL)"
    );
  }
  const prefix = normalizeProxyPrefix(options.prefix);
  if (prefix === null || prefix !== options.prefix) {
    throw new Error(`Not a proxy prefix: ${options.prefix}`);
  }
  switch (platform) {
    case "nextjs":
      return nextSnippet(collector, prefix);
    case "cloudflare":
      return cloudflareSnippet(collector, prefix);
    case "nginx":
      return nginxSnippet(collector, prefix);
    case "caddy":
      return caddySnippet(collector, prefix);
  }
}
