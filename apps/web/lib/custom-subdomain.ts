/**
 * Serving the tracker from a subdomain of the site's own domain.
 *
 * The simpler of the two ways to serve through your own domain: a name like
 * `o.example.com`, pointed at the collector by DNS, that the collector answers
 * as a second name of its own. Nothing runs on the site and there is no key —
 * the collector sees the visitor's own connection exactly as it does on its
 * primary name, because the name joins the same proxy route with the same
 * client-address rules (`infra/selfhost/Caddyfile`, the Coolify compose file's
 * `oa-client-identity` middleware, the Dokploy edge's Caddyfile).
 *
 * The collector itself does not care which name a request arrived on: nothing
 * it serves reads its own hostname, and its CORS answer is the same `*` for
 * every origin. So the setup is DNS plus one platform setting, and what this
 * module owns is printing those values correctly — one source for the
 * Installation tab and the docs page.
 */

import { trustedCollectorOrigin } from "@/lib/first-party-proxy";

/** The Caddy variable the stock compose file passes to the collector's block. */
export const CADDY_EXTRA_HOSTS_ENV = "OA_COLLECTOR_EXTRA_HOSTS";

/** The label suggested before the owner types one. Short and says nothing. */
export const DEFAULT_SUBDOMAIN_LABEL = "o";

export type SubdomainPlatform = "coolify" | "compose" | "dokploy";

export const SUBDOMAIN_PLATFORMS: readonly {
  id: SubdomainPlatform;
  label: string;
}[] = [
  { id: "coolify", label: "Coolify" },
  { id: "compose", label: "Docker Compose" },
  { id: "dokploy", label: "Dokploy" },
];

/** One DNS label: letters, digits and inner hyphens, at most 63 characters. */
const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/**
 * A plain DNS hostname, lowercased, or `null`. At least two labels, at most
 * 253 characters, and not an address: a record cannot be pointed at a name
 * that is not one.
 */
function hostname(value: string): string | null {
  const host = value.toLowerCase().replace(/\.$/, "");
  if (host.length === 0 || host.length > 253) return null;
  const labels = host.split(".");
  if (labels.length < 2 || !labels.every((label) => LABEL.test(label))) return null;
  // An IPv4 address is four numeric labels; a top-level domain never is numeric.
  if (/^[0-9]+$/.test(labels.at(-1) ?? "")) return null;
  return host;
}

/**
 * The site's allowlisted domains, reduced to the ones a subdomain can sit
 * under: wildcards and a leading `www.` dropped, duplicates and anything that
 * is not a hostname removed.
 */
export function siteBaseDomains(domains: readonly string[]): string[] {
  const bases: string[] = [];
  for (const entry of domains) {
    const host = hostname(entry.trim().replace(/^\*\./, ""));
    if (host === null) continue;
    const base = host.startsWith("www.") && host.split(".").length > 2
      ? host.slice(4)
      : host;
    if (!bases.includes(base)) bases.push(base);
  }
  return bases;
}

/** What the input starts as: `o.` on the site's first domain, if it has one. */
export function suggestedSubdomain(siteDomains: readonly string[]): string {
  const base = siteBaseDomains(siteDomains)[0];
  return base === undefined ? "" : `${DEFAULT_SUBDOMAIN_LABEL}.${base}`;
}

export type SubdomainCheck =
  | {
      ok: true;
      host: string;
      /** The site domain it sits under, or `null` when the site has none. */
      base: string | null;
    }
  | {
      ok: false;
      reason: "empty" | "invalid" | "not_under_site" | "is_site" | "is_collector";
    };

/**
 * Whether the owner's input is a subdomain the steps can be printed for.
 *
 * A pasted `https://` and a trailing `/` are forgiven; anything else that is
 * not a bare hostname is not. It must sit under one of the site's own domains,
 * because that is the point — a name on the site's domain is a request to the
 * site's own domain — and it cannot be the site's own name, which already
 * serves the site. With no domain on the site there is nothing to compare
 * with, and only the shape is checked.
 */
export function checkSubdomain(
  input: string,
  options: { siteDomains: readonly string[]; collectorHost: string | null }
): SubdomainCheck {
  const trimmed = input.trim().replace(/^https?:\/\//i, "").replace(/\/$/, "");
  if (trimmed === "") return { ok: false, reason: "empty" };
  const host = hostname(trimmed);
  if (host === null) return { ok: false, reason: "invalid" };
  if (host === options.collectorHost) return { ok: false, reason: "is_collector" };

  const own = options.siteDomains
    .map((entry) => hostname(entry.trim().replace(/^\*\./, "")))
    .filter((entry): entry is string => entry !== null);
  const bases = siteBaseDomains(options.siteDomains);
  if (bases.length === 0) return { ok: true, host, base: null };
  if (own.includes(host) || bases.includes(host)) {
    return { ok: false, reason: "is_site" };
  }
  const base = bases.find((entry) => host.endsWith(`.${entry}`));
  if (base === undefined) return { ok: false, reason: "not_under_site" };
  return { ok: true, host, base };
}

/**
 * The collector's hostname, which the CNAME points at, or `null` when the
 * configured collector is not a plain https origin on a DNS name.
 */
export function collectorHostname(collectorUrl: string): string | null {
  const origin = trustedCollectorOrigin(collectorUrl);
  if (origin === null) return null;
  const url = new URL(origin);
  if (url.port !== "") return null;
  return hostname(url.hostname);
}

/**
 * The collector's Domains field on Coolify, with the new name added.
 *
 * The existing domain stays first: Coolify sets `SERVICE_URL_COLLECTOR` from
 * the first entry of the list (`applicationParser` in its source), and the
 * compose file hands that to the api as `COLLECTOR_BASE_URL` and to the
 * dashboard as `NEXT_PUBLIC_COLLECTOR_URL`. With the new name first, every
 * snippet the dashboard prints would move to it.
 */
export function coolifyCollectorDomains(collectorHost: string, host: string): string {
  return `https://${collectorHost},https://${host}`;
}

/** The Dokploy edge's collector matcher, with the new name added. */
export function dokployHostMatcher(host: string): string {
  return `host {$OA_COLLECTOR_HOST} ${host}`;
}

/** The tag that goes in the page's `<head>` instead of the ordinary one. */
export function subdomainScriptTag(options: { key: string; host: string }): string {
  return `<script
  async
  src="https://${options.host}/oa.js"
  data-key="${options.key}"
  data-collector="https://${options.host}"
></script>`;
}
