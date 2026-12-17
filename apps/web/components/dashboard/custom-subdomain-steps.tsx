"use client";

import * as React from "react";
import {
  CopyableCode,
  Mono,
  Note,
  PlatformTabs,
  Step,
  inputClass,
} from "@/components/dashboard/install-steps";
import { CopyButton } from "@/components/ui/copy-button";
import { COLLECTOR_BASE_URL, LIVE_API } from "@/lib/api";
import {
  CADDY_EXTRA_HOSTS_ENV,
  SUBDOMAIN_PLATFORMS,
  checkSubdomain,
  collectorHostname,
  coolifyCollectorDomains,
  dokployHostMatcher,
  siteBaseDomains,
  subdomainScriptTag,
  suggestedSubdomain,
  type SubdomainCheck,
  type SubdomainPlatform,
} from "@/lib/custom-subdomain";

/**
 * Serve the tracker from a subdomain of the site — the "Custom subdomain"
 * choice of the Installation tab's own-domain panel (`own-domain-panel.tsx`).
 *
 * Four things, in the order they are done: a DNS record, the name added to
 * the collector on the platform it runs on, the tag, and a check. Nothing here
 * is stored: the subdomain is only what the steps are printed with, like the
 * path proxy's prefix.
 */

/** Mock mode has no collector, and prints the documentation host. */
const MOCK_COLLECTOR_HOST = "c.analytics.example.com";

function problem(
  check: Extract<SubdomainCheck, { ok: false }>,
  bases: readonly string[]
): string {
  const under = bases.length > 0 ? bases.join(" or ") : "your domain";
  switch (check.reason) {
    case "empty":
      return `Type a name under ${under}, like o.${bases[0] ?? "example.com"}.`;
    case "invalid":
      return "That is not a hostname. Letters, digits and hyphens, separated by dots, like o.example.com.";
    case "not_under_site":
      return `It has to be under your site's own domain (${under}). That is what makes it your own domain to a blocker.`;
    case "is_site":
      return "That name already serves your site. Pick a new one under it, like o." + (bases[0] ?? "example.com") + ".";
    case "is_collector":
      return "That is the collector's own name already. Pick a name under your site's domain.";
  }
}

/** One row of the DNS record: what the field is called, and what goes in it. */
function RecordRow({
  field,
  value,
  copy,
}: {
  field: string;
  value: string;
  copy?: boolean;
}) {
  return (
    <div className="flex min-h-10 items-center gap-3 px-4 py-1.5">
      <span className="w-14 shrink-0 text-xs text-muted-foreground">{field}</span>
      <span className="min-w-0 flex-1 break-all font-mono text-xs">{value}</span>
      {copy ? <CopyButton label={`Copy ${field.toLowerCase()}`} text={value} /> : null}
    </div>
  );
}

export function CustomSubdomainSteps({
  siteKey,
  siteDomains,
}: {
  siteKey: string;
  siteDomains: readonly string[];
}) {
  const bases = siteBaseDomains(siteDomains);
  const [input, setInput] = React.useState(() => suggestedSubdomain(siteDomains));
  const [platform, setPlatform] = React.useState<SubdomainPlatform>("coolify");

  const collectorHost = LIVE_API
    ? collectorHostname(COLLECTOR_BASE_URL)
    : MOCK_COLLECTOR_HOST;
  const check = checkSubdomain(input, { siteDomains, collectorHost });
  // Until the input is valid the steps show the example name rather than
  // half-typed text, and say so.
  const host = check.ok ? check.host : `o.${bases[0] ?? "example.com"}`;
  const tag = subdomainScriptTag({ key: siteKey, host });
  const errorId = React.useId();

  return (
    <div className="flex flex-col gap-5">
      <Step index={1} title="Pick a subdomain">
        <label className="flex flex-col gap-1.5">
          <span className="sr-only">Subdomain</span>
          <input
            aria-describedby={errorId}
            aria-invalid={!check.ok}
            aria-label="Subdomain"
            autoCapitalize="none"
            className={inputClass}
            inputMode="url"
            onChange={(event) => setInput(event.target.value)}
            placeholder={`o.${bases[0] ?? "example.com"}`}
            spellCheck={false}
            value={input}
          />
        </label>
        <p
          className={
            check.ok
              ? "text-sm leading-6 text-muted-foreground"
              : "text-sm leading-6 text-destructive-foreground"
          }
          id={errorId}
        >
          {check.ok
            ? check.base === null
              ? "Any unused name under your site's domain. Add the domain under General and this checks it for you."
              : "Any name your site does not already use. A short, neutral one is best: avoid analytics, track, stats or pixel."
            : `${problem(check, bases)} The steps below use ${host} until then.`}
        </p>
      </Step>

      <Step index={2} title="Point it at your collector">
        {collectorHost === null ? (
          <Note>
            This install has no https collector address configured
            (NEXT_PUBLIC_COLLECTOR_URL), so there is nothing to point the
            record at yet.
          </Note>
        ) : (
          <>
            <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-white">
              <RecordRow field="Type" value="CNAME" />
              <RecordRow copy field="Name" value={host} />
              <RecordRow copy field="Target" value={collectorHost} />
              <RecordRow field="Proxy" value="DNS only" />
            </div>
            <Note>
              On Cloudflare, turn the orange cloud grey (DNS only), and do the
              same on any DNS host that proxies by default. Proxied, the
              collector would see the proxy&apos;s addresses instead of your
              visitors&apos;, and could not answer the certificate check. An{" "}
              <Mono>A</Mono>{" "}record to the collector&apos;s server address
              works too.
            </Note>
          </>
        )}
      </Step>

      <Step index={3} title="Add the name to your collector">
        <PlatformTabs
          onChange={setPlatform}
          options={SUBDOMAIN_PLATFORMS}
          value={platform}
        />
        {platform === "coolify" ? (
          <>
            <Note>
              In <b>Domains</b>, choose <b>Add Domain</b>: service{" "}
              <Mono>collector</Mono>, protocol <Mono>https</Mono>, domain{" "}
              <Mono>{host}</Mono>, port <Mono>8083</Mono>{" "}(the existing
              collector entry&apos;s), no path. Then redeploy. Don&apos;t edit
              the existing entry: that replaces its domain.
            </Note>
            <Note>
              If Coolify adds a <Mono>www.{host}</Mono>{" "}entry by itself,
              remove it, and leave its DNS option unticked. Nothing points that
              name at the server, and asking for its certificate can hold up the
              one for {host}.
            </Note>
            {collectorHost === null ? null : (
              <>
                <Note>
                  On an older Coolify with one Domains field per service, add
                  the name after the existing one, comma-separated, keeping{" "}
                  <Mono>{collectorHost}</Mono>{" "}first: Coolify takes the
                  collector address the dashboard prints from the first domain.
                </Note>
                <CopyableCode caption="collector" copyLabel="Copy domains">
                  {coolifyCollectorDomains(collectorHost, host)}
                </CopyableCode>
                <Note>
                  The new name gets its own certificate and the same
                  visitor-address rules. After the redeploy, check that the
                  Tracking snippet above still names {collectorHost}.
                </Note>
              </>
            )}
          </>
        ) : platform === "compose" ? (
          <>
            <Note>
              Add the name to <Mono>infra/selfhost/.env</Mono>, then recreate
              Caddy from the same folder.
            </Note>
            <CopyableCode caption="infra/selfhost/.env" copyLabel="Copy setting">
              {`${CADDY_EXTRA_HOSTS_ENV}=${host}`}
            </CopyableCode>
            <CopyableCode copyLabel="Copy command">
              docker compose up -d caddy
            </CopyableCode>
            <Note>
              Caddy adds it to the collector&apos;s own block, so it gets a
              certificate, <Mono>oa.js</Mono>{" "}and the same visitor-address
              rules as {collectorHost ?? "the collector's name"}. Several names
              go space-separated. A Caddyfile from before this setting
              needs the upgrade first.
            </Note>
          </>
        ) : (
          <>
            <Note>
              In <b>Domains</b>, add <Mono>{host}</Mono>{" "}on the{" "}
              <Mono>edge</Mono>{" "}service, port 80, HTTPS on with Let&apos;s
              Encrypt. Never on the collector directly: the edge is where the
              visitor-address rules live.
            </Note>
            <Note>
              Then in <b>Advanced</b>, under <b>Volumes</b>, edit the
              Caddyfile mount: both lines that read{" "}
              <Mono>{"host {$OA_COLLECTOR_HOST}"}</Mono>{" "}get the name added.
              Redeploy.
            </Note>
            <CopyableCode caption="Caddyfile, twice" copyLabel="Copy line">
              {dokployHostMatcher(host)}
            </CopyableCode>
          </>
        )}
      </Step>

      <Step index={4} title="Use this tag instead of the one above">
        <CopyableCode copyLabel="Copy subdomain snippet">{tag}</CopyableCode>
      </Step>

      <Step index={5} title="Check it">
        <Note>
          Open{" "}
          <a
            className="font-mono text-foreground underline underline-offset-4"
            href={`https://${host}/oa.js`}
            rel="noreferrer"
            target="_blank"
          >
            https://{host}/oa.js
          </a>
          . It should load the script with a valid certificate and no browser
          warning; a new certificate can take a minute after the DNS record
          resolves. Then open your site: the visit shows up in realtime within
          seconds.
        </Note>
      </Step>
    </div>
  );
}
