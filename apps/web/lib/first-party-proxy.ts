/**
 * Setup snippets for serving the tracker through the site's own domain.
 *
 * One source for the docs page and the Installation settings, so the two can
 * never print different code. Every snippet forwards the same four paths and
 * nothing else (`firstPartyProxyRoutes` in the contract): the proxy attaches
 * the site's secret key to what it forwards, so a catch-all would hand that
 * key to anyone who asked for some other path.
 *
 * The key itself never appears in a snippet. Each one reads it from the
 * environment (`OA_PROXY_KEY`) or, for nginx, holds a placeholder to replace —
 * so a snippet copied into a repository or a support thread carries nothing
 * secret.
 */

import {
  FIRST_PARTY_PROXY,
  FIRST_PARTY_PROXY_FORWARDED_HEADERS,
  FIRST_PARTY_PROXY_RETURNED_HEADERS,
  firstPartyProxyRoutes,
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
function routeEntries(): [string, string][] {
  return Object.entries(firstPartyProxyRoutes()).map(([from, to]) => [
    from.slice(1),
    to,
  ]);
}

const quoted = (values: readonly string[]) =>
  values.map((value) => `"${value}"`).join(", ");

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

/** The shared body of the two JavaScript proxies. */
function jsCore(collector: string, indent = ""): string {
  const routes = routeEntries()
    .map(([from, to]) => `${indent}  "${from}": "${to}",`)
    .join("\n");
  return `${indent}const COLLECTOR = "${collector}";

${indent}// Exactly these four paths. This proxy adds your secret key to what it
${indent}// forwards, so it must never forward anything else.
${indent}const ROUTES = {
${routes}
${indent}};
${indent}const FORWARDED = [${quoted(FIRST_PARTY_PROXY_FORWARDED_HEADERS)}];
${indent}const RETURNED = [${quoted(FIRST_PARTY_PROXY_RETURNED_HEADERS)}];`;
}

function nextSnippet(collector: string, prefix: string): string {
  return `// ${nextRouteFile(prefix)}
// Serves OpenAnalytics from ${prefix} on your own domain.
${jsCore(collector)}

async function proxy(
  request: Request,
  { params }: { params: Promise<{ path: string[] }> }
) {
  const target = ROUTES[(await params).path.join("/") as keyof typeof ROUTES];
  if (!target) return new Response(null, { status: 404 });

  const url = new URL(request.url);
  const headers = new Headers();
  for (const name of FORWARDED) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (!headers.has("origin")) headers.set("origin", url.origin);

  // The visitor's address, as your platform saw the connection. On Vercel
  // \`x-real-ip\` is set by the platform and cannot be forged; behind your own
  // proxy, read the header that proxy sets from the connection instead.
  const ip = request.headers.get("x-real-ip");
  if (ip) headers.set("${FIRST_PARTY_PROXY.clientIpHeader}", ip);
  headers.set("${FIRST_PARTY_PROXY.keyHeader}", process.env.${PROXY_KEY_ENV} ?? "");

  const upstream = await fetch(COLLECTOR + target + url.search, {
    method: request.method,
    headers,
    body: request.method === "POST" ? await request.arrayBuffer() : undefined,
    cache: "no-store",
  });

  const returned = new Headers();
  for (const name of RETURNED) {
    const value = upstream.headers.get(name);
    if (value) returned.set(name, value);
  }
  return new Response(upstream.body, { status: upstream.status, headers: returned });
}

export { proxy as GET, proxy as POST };`;
}

function cloudflareSnippet(collector: string, prefix: string): string {
  return `// A Worker on the route \`your-site.com${prefix}/*\`, with the secret
// ${PROXY_KEY_ENV} set as an environment variable (wrangler secret put ${PROXY_KEY_ENV}).
${jsCore(collector)}
const PREFIX = "${prefix}/";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const target = url.pathname.startsWith(PREFIX)
      ? ROUTES[url.pathname.slice(PREFIX.length)]
      : undefined;
    if (!target) return new Response(null, { status: 404 });

    const headers = new Headers();
    for (const name of FORWARDED) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    if (!headers.has("origin")) headers.set("origin", url.origin);

    // Set by Cloudflare from the connection; a visitor cannot forge it.
    const ip = request.headers.get("cf-connecting-ip");
    if (ip) headers.set("${FIRST_PARTY_PROXY.clientIpHeader}", ip);
    headers.set("${FIRST_PARTY_PROXY.keyHeader}", env.${PROXY_KEY_ENV} ?? "");

    const upstream = await fetch(COLLECTOR + target + url.search, {
      method: request.method,
      headers,
      body: request.method === "POST" ? request.body : null,
    });

    const returned = new Headers();
    for (const name of RETURNED) {
      const value = upstream.headers.get(name);
      if (value) returned.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers: returned });
  },
};`;
}

function nginxSnippet(collector: string, prefix: string): string {
  const host = new URL(collector).host;
  // A normalised prefix is letters, digits, `_`, `-` and `/`: nothing in it
  // means anything to a regex outside a character class.
  const escaped = prefix;
  const alternatives = routeEntries()
    .map(([from]) => from.replace(/\./g, "\\."))
    .join("|");
  const scriptFrom = `${escaped}/${FIRST_PARTY_PROXY.scriptName.replace(/\./g, "\\.")}`;
  return `# At http { } level, once: the page's own origin when the browser sent none
# (a same-origin GET carries no Origin header).
map $http_origin $oa_origin {
    ""      $scheme://$host;
    default $http_origin;
}

# Inside your site's server { } block. Exactly these four paths: this location
# adds your secret key, so it must never match anything else.
location ~ ^${escaped}/(${alternatives})$ {
    rewrite ^${scriptFrom}$ /oa.js break;
    rewrite ^${escaped}(/.*)$ $1 break;
    proxy_pass ${collector};
    proxy_ssl_server_name on;
    proxy_http_version 1.1;

    # Send only what the collector reads. Your site's cookies stay here.
    proxy_pass_request_headers off;
    proxy_set_header Host              ${host};
    proxy_set_header Content-Type      $content_type;
    proxy_set_header Content-Encoding  $http_content_encoding;
    proxy_set_header User-Agent        $http_user_agent;
    proxy_set_header Origin            $oa_origin;
    proxy_set_header Sec-GPC           $http_sec_gpc;
    proxy_set_header If-None-Match     $http_if_none_match;

    # The visitor's address. Behind a CDN or load balancer, use the realip
    # module so $remote_addr is the visitor and not that hop.
    proxy_set_header ${FIRST_PARTY_PROXY.clientIpHeader}    $remote_addr;
    proxy_set_header ${FIRST_PARTY_PROXY.keyHeader}    "${PROXY_KEY_PLACEHOLDER}";
}`;
}

function caddySnippet(collector: string, prefix: string): string {
  const paths = routeEntries()
    .map(([from]) => `${prefix}/${from}`)
    .join(" ");
  return `# Inside your site's block. Start Caddy with ${PROXY_KEY_ENV} in its environment.
# Exactly these four paths: this handler adds your secret key, so it must
# never match anything else.
@oa path ${paths}
@oa_no_origin {
	path ${paths}
	not header Origin *
}
request_header @oa_no_origin Origin {scheme}://{host}

handle @oa {
	rewrite ${prefix}/${FIRST_PARTY_PROXY.scriptName} /oa.js
	uri strip_prefix ${prefix}
	reverse_proxy ${collector} {
		header_up Host {upstream_hostport}
		# Your site's cookies and credentials stay here.
		header_up -Cookie
		header_up -Authorization
		# The visitor's address. {client_ip} honours trusted_proxies, so it is
		# the visitor even behind a CDN you have listed there.
		header_up ${FIRST_PARTY_PROXY.clientIpHeader} {client_ip}
		header_up ${FIRST_PARTY_PROXY.keyHeader} {env.${PROXY_KEY_ENV}}
	}
}`;
}

/** The proxy configuration for one platform. */
export function proxySnippet(
  platform: ProxyPlatform,
  options: { collector: string; prefix: string }
): string {
  const collector = options.collector.replace(/\/+$/, "");
  switch (platform) {
    case "nextjs":
      return nextSnippet(collector, options.prefix);
    case "cloudflare":
      return cloudflareSnippet(collector, options.prefix);
    case "nginx":
      return nginxSnippet(collector, options.prefix);
    case "caddy":
      return caddySnippet(collector, options.prefix);
  }
}
