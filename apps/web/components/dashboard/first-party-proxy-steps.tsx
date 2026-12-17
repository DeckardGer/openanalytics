"use client";

import * as React from "react";
import {
  CopyableCode,
  Note,
  PlatformTabs,
  Step,
  inputClass,
} from "@/components/dashboard/install-steps";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import {
  COLLECTOR_BASE_URL,
  keys as apiKeys,
  LIVE_API,
  type ApiKeySummary,
} from "@/lib/api";
import {
  DEFAULT_PROXY_PREFIX,
  PROXY_KEY_ENV,
  PROXY_KEY_NAME,
  PROXY_PLATFORMS,
  normalizeProxyPrefix,
  proxyScriptTag,
  proxySnippet,
  proxySnippetFile,
  trustedCollectorOrigin,
  type ProxyPlatform,
} from "@/lib/first-party-proxy";
import { useAction } from "@/lib/use-api";

/**
 * Serve the tracker from a path on the site itself — the "Path on your site"
 * choice of the Installation tab's own-domain panel (`own-domain-panel.tsx`).
 *
 * Three things a site owner needs, in the order they need them: a path on
 * their domain, a key their proxy proves itself with, and the code for their
 * platform. The key is a `server_ingest` key with the narrower `ingest:proxy`
 * grant — the collector accepts a forwarded visitor address only under a key
 * of the same site, and `/v1/server/*` refuses this one, so a key leaked from
 * the edge cannot post events — shown exactly once, masked until asked, like
 * every secret key.
 *
 * The prefix is not stored anywhere: it is only what the snippets are printed
 * with. The tracker learns it from the tag's `data-collector`.
 */

const dateFmt = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

export function FirstPartyProxySteps({
  siteId,
  siteKey,
  keys,
  onKeysChanged,
}: {
  siteId: string;
  siteKey: string;
  keys: readonly ApiKeySummary[];
  onKeysChanged: () => void;
}) {
  const [prefixInput, setPrefixInput] = React.useState(DEFAULT_PROXY_PREFIX);
  const [platform, setPlatform] = React.useState<ProxyPlatform>("nextjs");
  /** The minted secret, held only while this panel is mounted. */
  const [minted, setMinted] = React.useState<string | null>(null);
  const [revealed, setRevealed] = React.useState(false);
  /** Mock mode keeps its minted rows here, as the API tab does. */
  const [localKeys, setLocalKeys] = React.useState<ApiKeySummary[]>([]);

  const prefix = normalizeProxyPrefix(prefixInput);
  const shownPrefix = prefix ?? DEFAULT_PROXY_PREFIX;

  const proxyKeys = [...keys, ...localKeys].filter(
    (entry) =>
      entry.type === "server_ingest" &&
      entry.scopes?.includes("ingest:proxy") === true &&
      entry.revoked_at === null
  );

  const mint = useAction(async () => {
    if (LIVE_API) {
      const created = await apiKeys.create(siteId, {
        type: "server_ingest",
        name: PROXY_KEY_NAME,
        scopes: ["ingest:proxy"],
      });
      setMinted(created.raw_token);
      setRevealed(false);
      onKeysChanged();
      return;
    }
    const raw = `oa_ik_${crypto.randomUUID().replaceAll("-", "")}`;
    setLocalKeys((rows) => [
      ...rows,
      {
        id: crypto.randomUUID(),
        type: "server_ingest",
        name: PROXY_KEY_NAME,
        key_prefix: raw.slice(0, 12),
        public_token: null,
        scopes: ["ingest:proxy"],
        held_by: "site",
        rotation_required_at: null,
        created_at: new Date().toISOString(),
        last_used_at: null,
        revoked_at: null,
        expires_at: null,
      },
    ]);
    setMinted(raw);
    setRevealed(false);
  });

  // The proxy sends the site's secret key to this address, so it is printed
  // only for a configured https collector — never with a guess in its place.
  // Mock mode has no collector, and prints the documentation host.
  const collector = LIVE_API
    ? trustedCollectorOrigin(COLLECTOR_BASE_URL)
    : "https://c.analytics.example.com";
  const snippet =
    collector === null
      ? null
      : proxySnippet(platform, { collector, prefix: shownPrefix });
  const tag = proxyScriptTag({ key: siteKey, prefix: shownPrefix });

  return (
    <div className="flex flex-col gap-5">
      <Step index={1} title="Pick a path on your site">
        <label className="flex flex-col gap-1.5">
          <span className="sr-only">Path prefix</span>
          <input
            aria-invalid={prefix === null}
            aria-label="Path prefix"
            className={inputClass}
            onChange={(event) => setPrefixInput(event.target.value)}
            spellCheck={false}
            value={prefixInput}
          />
        </label>
        <Note>
          {prefix === null
            ? `Letters, digits, - and _ only, one or more segments. The snippets below use ${DEFAULT_PROXY_PREFIX} until this is valid.`
            : `Anything your site does not already use. Avoid words blockers look for, like analytics, track, collect, stats or pixel.`}
        </Note>
      </Step>

      <Step index={2} title="Create a proxy key">
        {minted ? (
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-1 rounded-xl border border-border bg-white py-1 pl-4 pr-1">
              <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap py-2 font-mono text-xs">
                {revealed ? minted : `${minted.slice(0, 12)}${"•".repeat(24)}`}
              </code>
              <Button
                aria-label={revealed ? "Hide proxy key" : "Show proxy key"}
                onClick={() => setRevealed((value) => !value)}
                size="xs"
                variant="ghost"
              >
                {revealed ? "Hide" : "Show"}
              </Button>
              <CopyButton label="Copy proxy key" text={minted} />
            </div>
            <Note>
              Shown once. Store it as the secret {PROXY_KEY_ENV} where your
              proxy runs; it cannot be retrieved again. It must never reach
              a browser.
            </Note>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-3">
              <Button
                loading={mint.busy}
                onClick={() => mint.run()}
                size="xs"
                variant="secondary"
              >
                {proxyKeys.length > 0
                  ? "Create another proxy key"
                  : "Create proxy key"}
              </Button>
              {proxyKeys.length > 0 ? (
                <span className="text-xs text-muted-foreground">
                  {proxyKeys
                    .map(
                      (entry) =>
                        `${entry.key_prefix}… created ${dateFmt.format(new Date(entry.created_at))}`
                    )
                    .join(", ")}
                </span>
              ) : null}
            </div>
            <Note>
              A secret key named &ldquo;{PROXY_KEY_NAME}&rdquo;, good for one
              thing: the collector trusts a forwarded address only when it
              arrives with a key of this site, and this key can do nothing
              else &mdash; it cannot send events of its own. Without one,
              every visitor behind your proxy counts as one. Revoke old keys
              on the API tab.
            </Note>
            {mint.error ? (
              <p className="text-xs leading-5 text-destructive-foreground">
                {mint.error.body}
              </p>
            ) : null}
          </div>
        )}
      </Step>

      <Step index={3} title="Add the proxy">
        <PlatformTabs
          onChange={setPlatform}
          options={PROXY_PLATFORMS}
          value={platform}
        />
        {snippet === null ? (
          <Note>
            This install has no https collector address configured
            (NEXT_PUBLIC_COLLECTOR_URL), so there is no proxy to print: the
            proxy sends your key to that address, and must name it exactly.
          </Note>
        ) : (
          <>
            <CopyableCode
              caption={proxySnippetFile(platform, shownPrefix)}
              copyLabel="Copy proxy code"
            >
              {snippet}
            </CopyableCode>
            <Note>
              It forwards exactly four paths, each with its one method, and
              nothing else. Your key goes only with the two that send
              events, only to {collector}, and never follows a redirect.
              Your visitors&apos; cookies never leave your site.
            </Note>
          </>
        )}
      </Step>

      <Step index={4} title="Use this tag instead of the one above">
        <CopyableCode copyLabel="Copy proxied snippet">{tag}</CopyableCode>
        <Note>
          Open {shownPrefix}/s.js on your site to check the proxy answers.
          Then open the site: the visit shows up in realtime within seconds.
        </Note>
      </Step>
    </div>
  );
}
