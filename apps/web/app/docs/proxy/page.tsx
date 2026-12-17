import {
  Code,
  DocArticle,
  DocCode,
  DocLink,
  DocList,
  DocNote,
  DocSection,
  DocTable,
} from "@/components/docs/doc-prose";
import { COLLECTOR_BASE_URL } from "@/lib/api";
import {
  CADDY_EXTRA_HOSTS_ENV,
  collectorHostname,
  coolifyCollectorDomains,
  dokployHostMatcher,
  subdomainScriptTag,
} from "@/lib/custom-subdomain";
import { docPage, docsMetadata } from "@/lib/docs";
import {
  DEFAULT_PROXY_PREFIX,
  PROXY_KEY_ENV,
  PROXY_KEY_NAME,
  nextRouteFile,
  proxyScriptTag,
  proxySnippet,
  trustedCollectorOrigin,
} from "@/lib/first-party-proxy";

const page = docPage("proxy");
export const metadata = docsMetadata(page);

/**
 * The collector the snippets forward to. They carry the site's secret key
 * there, so they are printed only for a configured https collector; without
 * one, the page says where to find them instead of printing a guess.
 */
const COLLECTOR = trustedCollectorOrigin(COLLECTOR_BASE_URL);
const PREFIX = DEFAULT_PROXY_PREFIX;

/** The example subdomain, and the collector name its record points at. */
const SUBDOMAIN = "o.example.com";
const COLLECTOR_HOST =
  collectorHostname(COLLECTOR_BASE_URL) ?? "c.analytics.example.com";

function ProxyCode({
  platform,
  caption,
}: {
  platform: Parameters<typeof proxySnippet>[0];
  caption: string;
}) {
  if (COLLECTOR === null) {
    return (
      <DocNote>
        This install has no https collector address configured, so the code is
        not printed here. Settings, Installation prints it for your site.
      </DocNote>
    );
  }
  return (
    <DocCode caption={caption}>
      {proxySnippet(platform, { collector: COLLECTOR, prefix: PREFIX })}
    </DocCode>
  );
}

export default function ProxyDocsPage() {
  return (
    <DocArticle page={page}>
      <DocSection title="Why">
        <p>
          Ad and content blockers (uBlock Origin, AdGuard, Brave Shields, and
          the EasyList and EasyPrivacy lists most of them share) stop
          analytics two ways: by the host a request goes to, from lists of
          known tracking domains, and by generic patterns on hosts, paths and
          script names. One of those patterns,{" "}
          <Code>*$ping,third-party</Code> in EasyPrivacy, drops every{" "}
          <Code>sendBeacon</Code> a page makes to another site, so with the
          ordinary install those visitors lose their realtime presence and
          the events a tab sends as it closes.
        </p>
        <p>
          Serving the tracker through your own domain sidesteps both: the
          script and its requests go to your own domain, either a subdomain
          of it or a path you choose on the site itself. A test on every build
          checks every URL the tracker requests against those lists, in both
          placements, and none of them matches a rule today. It is a smoke test, not a promise: a list can add a rule
          tomorrow, and a blocker can be configured beyond its defaults.
        </p>
        <DocNote>
          This is about your own measurement reaching you, not about getting
          around a visitor&apos;s choice. Global Privacy Control, Do Not Track
          and your consent settings apply exactly as before, on both ends:
          the collector still drops any request that carries{" "}
          <Code>Sec-GPC: 1</Code>.
        </DocNote>
      </DocSection>

      <DocSection title="Two ways">
        <DocTable
          head={["", "Custom subdomain", "Path on your site"]}
          rows={[
            [
              "What you set up",
              <span key="a">
                One DNS record, and the name added to the collector
              </span>,
              <span key="b">
                A small proxy on your site, with a secret key
              </span>,
            ],
            [
              "Looks like",
              <Code key="a">{`https://${SUBDOMAIN}/oa.js`}</Code>,
              <Code key="b">{`https://example.com${PREFIX}/s.js`}</Code>,
            ],
            [
              "Blockers that read DNS",
              "Can see the collector's name behind the alias",
              "Never see the collector at all",
            ],
          ]}
        />
        <p>
          <b>Custom subdomain</b>{" "}is the simplest: a name like{" "}
          <Code>{SUBDOMAIN}</Code>{" "}points at your collector, which answers it
          as a second name of its own. Nothing runs on your site and there is
          no key, because the collector sees each visitor&apos;s connection
          directly, exactly as on its own name.
        </p>
        <p>
          <b>Path on your site</b>{" "}is the strongest. A few blockers (uBlock
          Origin on Firefox is the known one) look up where a subdomain&apos;s
          DNS alias leads and apply their lists to that name too. A
          self-hosted collector&apos;s name is on no list, so this rarely
          matters; the path proxy removes the question entirely, and renames
          the script, at the cost of running the proxy.
        </p>
      </DocSection>

      <DocSection title="Custom subdomain">
        <p>
          Settings, Installation, <b>Serve from your own domain</b>{" "}prints
          these steps with your own names filled in. Here they are with{" "}
          <Code>{SUBDOMAIN}</Code>{" "}for a site on <Code>example.com</Code>.
        </p>

        <h3 className="mt-2 text-sm font-medium">1. Point the name at the collector</h3>
        <DocTable
          head={["Type", "Name", "Target", "Proxy"]}
          rows={[
            [
              "CNAME",
              <Code key="a">{SUBDOMAIN}</Code>,
              <Code key="b">{COLLECTOR_HOST}</Code>,
              "DNS only",
            ],
          ]}
        />
        <p>
          An <Code>A</Code>{" "}record to the collector&apos;s server address works
          as well. If your DNS host proxies records by default, as Cloudflare
          does with its orange cloud, set this one to <b>DNS only</b>{" "}(the grey
          cloud). Proxied, the collector would see the proxy&apos;s addresses
          instead of your visitors&apos;, so every visitor would share a
          location, a visitor count and a rate limit, and the collector could
          not answer the certificate challenge for the name.
        </p>

        <h3 className="mt-2 text-sm font-medium">2. Add the name to the collector</h3>
        <p>
          The name joins the collector&apos;s existing route, so it gets a
          certificate and exactly the same visitor-address handling as the
          collector&apos;s own name. Never give it a route of its own that
          skips those rules.
        </p>
        <DocList
          items={[
            <span key="coolify">
              <b>Coolify.</b>{" "}In <b>Domains</b>, on the <Code>collector</Code>{" "}
              row, add the name after the existing domain, comma-separated, and
              redeploy:{" "}
              <Code>{coolifyCollectorDomains(COLLECTOR_HOST, SUBDOMAIN)}</Code>.
              Keep the existing domain first: Coolify sets{" "}
              <Code>SERVICE_URL_COLLECTOR</Code>{" "}from the first entry, and the
              api&apos;s <Code>COLLECTOR_BASE_URL</Code>{" "}and the
              dashboard&apos;s <Code>NEXT_PUBLIC_COLLECTOR_URL</Code>{" "}come from
              it. Coolify attaches the stack&apos;s header middleware to every
              domain it routes.
            </span>,
            <span key="compose">
              <b>Docker Compose with Caddy.</b>{" "}Set{" "}
              <Code>{`${CADDY_EXTRA_HOSTS_ENV}=${SUBDOMAIN}`}</Code>{" "}in{" "}
              <Code>infra/selfhost/.env</Code>{" "}and run{" "}
              <Code>docker compose up -d caddy</Code>. Several names go
              space-separated. The Caddyfile puts them on the collector&apos;s
              own block, so they share its rules.
            </span>,
            <span key="dokploy">
              <b>Dokploy.</b>{" "}In <b>Domains</b>, add the name on the{" "}
              <Code>edge</Code>{" "}service, port 80, HTTPS on with Let&apos;s
              Encrypt. Then in <b>Advanced</b>, <b>Volumes</b>, edit the
              Caddyfile mount and add the name to both lines that read{" "}
              <Code>{"host {$OA_COLLECTOR_HOST}"}</Code>:{" "}
              <Code>{dokployHostMatcher(SUBDOMAIN)}</Code>. Redeploy.
            </span>,
          ]}
        />

        <h3 className="mt-2 text-sm font-medium">3. Point the tag at the name</h3>
        <p>
          Replace the ordinary snippet. Both the script and{" "}
          <Code>data-collector</Code>{" "}use the new name.
        </p>
        <DocCode caption="<head>">
          {subdomainScriptTag({ key: "YOUR_SITE_KEY", host: SUBDOMAIN })}
        </DocCode>
        <p>
          Then open <Code>{`https://${SUBDOMAIN}/oa.js`}</Code>: it should load
          with a valid certificate, which can take a minute after the record
          first resolves. Load a page and the visit appears in realtime. If
          your site sends a Content-Security-Policy, the name belongs in its{" "}
          <Code>script-src</Code>{" "}and <Code>connect-src</Code>.
        </p>
      </DocSection>

      <DocSection title="Path on your site: how it works">
        <p>
          A small proxy on your site forwards four requests to your
          collector, each with its one method, and nothing else:
        </p>
        <DocTable
          head={["Method", "On your site", "Forwarded to"]}
          rows={[
            [
              "GET",
              <Code key="a">{PREFIX}/s.js</Code>,
              <Code key="b">/oa.js</Code>,
            ],
            [
              "POST",
              <Code key="a">{PREFIX}/v1/events</Code>,
              <Code key="b">/v1/events</Code>,
            ],
            [
              "POST",
              <Code key="a">{PREFIX}/v1/realtime/heartbeat</Code>,
              <Code key="b">/v1/realtime/heartbeat</Code>,
            ],
            [
              "GET",
              <Code key="a">{PREFIX}/v1/tracker/config</Code>,
              <Code key="b">/v1/tracker/config</Code>,
            ],
          ]}
        />
        <p>
          The collector now sees your proxy&apos;s address instead of your
          visitors&apos;. Left like that, every visitor would be one visitor:
          one location, one cookieless visitor count, one rate limit, and an
          IP exclusion would match everyone or no one. So the proxy sends
          each visitor&apos;s address in <Code>X-OA-Client-IP</Code>, together
          with a secret key in <Code>X-OA-Proxy-Key</Code>, and the collector
          believes the address only when that key belongs to the same site.
        </p>
        <p>
          The key goes only with the two <Code>POST</Code>s, the only requests
          that carry a visitor&apos;s address; the script and the config are
          public and travel without it. Every proxy talks only to your
          collector&apos;s https address, checks its certificate, and treats a
          redirect as an error rather than following it, so the key cannot be
          sent anywhere else.
        </p>
      </DocSection>

      <DocSection title="Path, 1. Create a proxy key">
        <p>
          In Settings, Installation, under <b>Serve from your own domain</b>,
          choose <b>Path on your site</b>, then <b>Create proxy key</b>. It is a Server ingest key named
          &ldquo;{PROXY_KEY_NAME}&rdquo; (<Code>oa_ik_…</Code>) with the{" "}
          <Code>ingest:proxy</Code> grant, shown once. Store it as the secret{" "}
          <Code>{PROXY_KEY_ENV}</Code> wherever the proxy runs. It vouches for
          the addresses your proxy forwards and does nothing else: the
          collector&apos;s server routes refuse it, so a copy that leaks from
          your edge platform cannot send a single event. A Server ingest key
          with the full <Code>ingest:write</Code> grant also works, but a
          proxy has no use for the rest of it.
        </p>
        <DocNote>
          The key never goes in your HTML. It lets its holder state a
          visitor&apos;s address for your site, which is why it is a secret
          and why the public tracking key cannot do it.
        </DocNote>
      </DocSection>

      <DocSection title="Path, 2. Add the proxy">
        <p>
          Pick the one that matches where your site runs. Each forwards the
          four paths above with their methods and nothing else, sends the
          collector only the headers it reads (never your site&apos;s cookies),
          returns only the headers the tracker needs, refuses a body larger
          than the collector accepts, and takes the visitor&apos;s address from
          the connection, not from anything the visitor sent.
        </p>

        <h3 className="mt-2 text-sm font-medium">Next.js (App Router)</h3>
        <p>
          A route handler at <Code>{nextRouteFile(PREFIX)}</Code>. Folders
          starting with <Code>_</Code> are private in the App Router, so the
          underscore is written <Code>%5F</Code>, as the Next.js docs
          describe. On Vercel, <Code>x-real-ip</Code> is set by the platform;
          self-hosted behind your own proxy, read the header that proxy sets
          from the connection instead.
        </p>
        <ProxyCode caption={nextRouteFile(PREFIX)} platform="nextjs" />

        <h3 className="mt-2 text-sm font-medium">Cloudflare Worker</h3>
        <p>
          Deploy as a Worker on the route{" "}
          <Code>{`your-site.com${PREFIX}/*`}</Code> and set the secret with{" "}
          <Code>wrangler secret put {PROXY_KEY_ENV}</Code>. The visitor&apos;s
          address comes from <Code>CF-Connecting-IP</Code>, which Cloudflare
          sets and a visitor cannot.
        </p>
        <ProxyCode caption="src/index.js" platform="cloudflare" />

        <h3 className="mt-2 text-sm font-medium">nginx</h3>
        <p>
          The <Code>map</Code> goes at <Code>http</Code> level once; the two{" "}
          <Code>location</Code> blocks in your site&apos;s <Code>server</Code>{" "}
          block. Replace the key placeholder, or include it from a file only
          root can read. <Code>proxy_ssl_trusted_certificate</Code> names
          Debian&apos;s and Alpine&apos;s CA bundle; on RHEL and its kin it is{" "}
          <Code>/etc/pki/tls/certs/ca-bundle.crt</Code>. If a CDN or load
          balancer sits in front of nginx, set up the <Code>realip</Code>{" "}
          module so <Code>$remote_addr</Code> is the visitor.
        </p>
        <ProxyCode caption="nginx" platform="nginx" />

        <h3 className="mt-2 text-sm font-medium">Caddy</h3>
        <p>
          Inside your site&apos;s block, before any catch-all{" "}
          <Code>handle</Code>, with <Code>{PROXY_KEY_ENV}</Code> in
          Caddy&apos;s environment.
        </p>
        <ProxyCode caption="Caddyfile" platform="caddy" />
      </DocSection>

      <DocSection title="Path, 3. Point the tag at your proxy">
        <p>
          Replace the ordinary snippet with this one. <Code>data-collector</Code>{" "}
          is how the tracker learns where to send: it puts the four paths
          after whatever it says.
        </p>
        <DocCode caption="<head>">
          {proxyScriptTag({ key: "YOUR_SITE_KEY", prefix: PREFIX })}
        </DocCode>
        <p>
          Open <Code>{PREFIX}/s.js</Code> on your site to see the proxy
          answer, then load a page: the visit appears in realtime within
          seconds.
        </p>
      </DocSection>

      <DocSection title="Choosing the path">
        <DocList
          items={[
            <span key="a">
              Anything your site does not already use. The default is{" "}
              <Code>{PREFIX}</Code>; set your own in Settings, Installation,
              and the snippets there are printed with it.
            </span>,
            <span key="b">
              Avoid the words generic rules look for: <i>analytics</i>,{" "}
              <i>track</i>, <i>collect</i>, <i>stats</i>, <i>pixel</i>,{" "}
              <i>beacon</i>, <i>event</i> in the prefix itself.
            </span>,
            <span key="c">
              The path is yours, not ours, and that is the point: a list can
              add a rule for one product&apos;s fixed path, but not for a path
              every site picks for itself.
            </span>,
          ]}
        />
      </DocSection>

      <DocSection title="If something is off">
        <DocList
          items={[
            <span key="a">
              <b>Every visitor shows the same location, or visits look
              throttled.</b> The collector is not believing the forwarded
              address: the key is missing, revoked, or belongs to another
              site. It falls back to the proxy&apos;s own address, so a
              misconfigured proxy is held to one visitor&apos;s rate limit
              rather than let through. Self-hosted operators can see it in{" "}
              <Code>collector_proxy_forwarded</Code>, by outcome.
            </span>,
            <span key="b">
              <b>Events are refused with 403.</b> Your site&apos;s domain
              allowlist still applies; the proxy passes the browser&apos;s{" "}
              <Code>Origin</Code> through. See{" "}
              <DocLink slug="install">the origin allowlist</DocLink>.
            </span>,
            <span key="c">
              <b>The script loads but nothing arrives.</b> Check{" "}
              <Code>data-collector</Code> is the prefix (
              <Code>{PREFIX}</Code>), not the collector&apos;s address.
            </span>,
          ]}
        />
      </DocSection>
    </DocArticle>
  );
}
