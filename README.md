# OpenAnalytics

Privacy-first web analytics you run yourself. One lightweight tracker script,
cookieless by default, with traffic, funnels, revenue attribution, AI crawler
tracking and an MCP server, all on your own hardware under AGPL-3.0.

This repository, `DeckardGer/openanalytics`, is the maintained line of
OpenAnalytics. It started as a fork. It is now developed, released and
self-hosted on its own.

![The Overview screen: visitors, pageviews, bounce rate, average visit and
revenue across a day, with top pages, referrers and revenue
underneath](docs/images/dashboard.png)

## Why this fork exists

OpenAnalytics was created by OpenLabs at
[`OpenLabs-so/openanalytics`](https://github.com/OpenLabs-so/openanalytics),
whose last release is v0.8.0. Upstream has cut no release since, and this
repository continues from there:

- **v0.8.0**: upstream's last release, the base.
- **v0.9.0 to v0.11.1**: the perierhq fork's releases, merged in.
- **v0.12.0 onward**: this repository's own releases, with images published to
  `ghcr.io/deckardger/openanalytics`.

[CHANGELOG.md](CHANGELOG.md) records every release, with the steps an upgrading
operator must take by hand. [RELEASING.md](RELEASING.md) explains what a
version number promises.

Billing, plans, quotas and usage metering are **not** in this repository, by
design. They belong to a hosted service's commercial half, which lives
elsewhere. A self-hosted install has no plan, no quota and no expiry.

## What it does

The base product, inherited from upstream:

- Page views, custom and attribute-driven events, conversions, sessions and web
  vitals.
- Funnels, per-site retention, embeddable widgets and public share links.
- A realtime view of who is on the site now, with a live globe.
- Visitor journeys, session by session.
- Revenue from Stripe and Polar, attributed to the visits that produced it.
- CSV/JSON import and export, an in-app AI assistant (optional), an MCP server
  and the `oa` CLI.

### What this fork adds

**Revenue and attribution**

- Polar subscriptions: MRR, churn, trials, and new versus renewal charges.
  Renewals stay credited to the source that brought the subscriber.
- Customer lifetime value for Stripe and Polar, by acquisition and by cohort.
- Polar payments link to visits with little or no setup, through the
  success-page `checkout_id` or `oa.checkoutRef()`.
- Revenue follows the dashboard's filters. It also adds revenue by source or
  entry page, the events visitors fire before buying, and the most valuable
  traffic segments.
- Only paid charges count as revenue. Pending charges enter when they settle,
  and refunds are reported separately.
- Meta Ads spend and ROAS per campaign.
- Polar webhook signatures verify with both secret encodings, and a signing
  secret can be replaced without reconnecting.

**Visitors**

- A Visitors tab with search by your own `oa.identify()` user ID, and a profile
  for each visitor: identity, sessions newest first, goals and, for owners,
  lifetime value.
- One row per signed-in account where the browser identity is unambiguous.
- A New vs returning card, plus a `visitor_type` filter on every report.
- [Customer emails](SELF-HOSTING.md#customer-emails), off by default. When an
  owner turns them on, addresses are stored in Postgres only. They never reach
  ClickHouse, exports, public dashboards, API keys, MCP or the assistant.

**Reports and acquisition**

- Filters on every dimension (`is`, `is not`, `contains`, `does not contain`).
  A filter is refused where it cannot be applied; it is never silently ignored.
- Channels and referring pages on the Sources card, and outbound link clicks.
- Scroll goals (`data-oa-scroll`) and opt-in scroll depth.
- Funnel steps with wildcards, buyers and revenue per step, and funnels that
  follow the date range and filters.
- Chart notes, sale and mention markers, and period comparison on the overview.
- Exclusions by IP range, path, country or hostname, applied before an event is
  queued.

**Server-side data and AI crawlers**

- `POST /v1/server/events` takes page views, custom events and conversions from
  your own backend, using a dedicated `server_ingest` key.
- `POST /v1/server/crawler-hits` records AI crawlers, which never run the
  tracker. Hits are verified against each vendor's published IP ranges, and
  only the verdict is kept, never the address.
- An AI crawlers card groups hits into AI answers, Indexing and Training. It
  shows the pages crawled beside the visits each company's assistant sent.
- Drop-in senders for Next.js middleware and Cloudflare Workers are in
  [`docs/crawlers/`](docs/crawlers/README.md).

**Integrations and alerts**

- [Google Search Console](SELF-HOSTING.md#google-search-console): queries,
  pages and landing pages beside visitors and revenue.
- [Alerts](SELF-HOSTING.md#alerts) through Telegram, email or webhooks.
- [X mentions](SELF-HOSTING.md#x-mentions) of a site, listed in the dashboard.
- The [MCP server](SELF-HOSTING.md#mcp) gains tools for revenue, lifetime value,
  subscriptions, AI crawlers, Search Console, visitor search and profiles, and
  alert history. It also gains chart-note write tools.

**DataFast import**

- [Import history from DataFast](SELF-HOSTING.md#import-history-from-datafast),
  as either aggregate daily totals or full visitor timelines. Timelines bring
  journeys, reconstructed sessions, funnel inputs and cross-day visitor counts.
- Timelines can also carry payment credit for Polar charges, identified
  visitors' email addresses (when Customer emails is on), goals as conversions,
  and daily AI crawler history.
- Anonymous history can be joined to live cookie-mode visitors across the
  cutover.
- Each import is staged, reviewed, published or rolled back from the worker
  or Settings. A publication replaces the previous import whole.

**Running it**

- Serve the tracker [through a site's own domain](SELF-HOSTING.md#serving-the-tracker-through-a-sites-own-domain),
  on a subdomain or a path, so content blockers keep counting.
- Per-site switches for web vitals, engagement time, click positions and live
  presence.
- [Postgres on Neon](infra/selfhost/NEON.md) as a managed alternative to the
  bundled container.
- One slim `backend` image for all six backend services, and a ClickHouse
  policy tuned for small hosts.

## Privacy model

- **Cookieless by default.** The collector derives a site-scoped keyed hash from
  the address, a coarse browser class and the UTC day, then discards the
  address. The identity rotates at UTC midnight.
- **Do Not Track and Global Privacy Control are honoured by default.** The
  collector drops requests with `Sec-GPC: 1`. An operator can choose to count
  GPC visitors (`INGEST_RESPECT_GPC=false` plus `data-respect-gpc="false"` on
  the tag); some jurisdictions treat GPC as a binding opt-out.
- **Cookie mode is opt-in and consent-gated.** A site can switch to a
  [first-party visitor cookie](SELF-HOSTING.md#visitor-identity) to connect
  visits across days. Each browser gets it only after `oa.visitorConsent(true)`
  or a pre-granted tag. `data-storage="none"` keeps the tracker in memory only.
- **Self-exclusion.** Visiting any page with `#oa-ignore` stops that browser
  from being counted, and `#oa-unignore` reverses it. The flag never leaves
  the browser.
- **Path redaction.** Email addresses, IP addresses and credential-like path
  segments in page URLs are replaced with `[redacted]` before storage, in
  browser events, server events, crawler hits and imports. Canonical UUIDs and
  ordinary slugs stay readable.
- **Local geolocation.** City pins require a City-schema GeoIP database on
  the host. Every dashboard member and OAuth client with `realtime:read` can
  see each live visitor’s city and approximate location from the GeoIP
  database, rounded to 0.1° (about 10 km). Public pages and embeds never show
  individual visitors’ locations. Lookups stay on the host. No database is
  bundled. Run `infra/selfhost/geoip/fetch-dbip.sh` to download one.
- **Automation is skipped.** The tracker sends nothing from a browser that
  reports WebDriver automation.

> IP Geolocation by DB-IP — [https://db-ip.com](https://db-ip.com) — used under
> [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
> The data-centre filter converts selected hosting ranges from
> [IP to ASN Lite by DB-IP](https://db-ip.com/db/download/ip-to-asn-lite)
> to CIDRs under the same licence.

## The tracker

`oa.js` is dependency-free and runs on other people's pages, so its size is a
cost paid on every page load. `pnpm run tracker:build` fails the build when the
bundle exceeds **10,752 bytes gzipped or 25,600 bytes raw**. A feature that
cannot pay for its bytes needs a discussion first.

The tracker is [MIT](apps/tracker/LICENSE), not AGPL, so embedding it on a site
creates no copyleft obligation.

## Architecture

The product is one pnpm monorepo:

| App                  | Role                                                                                                                                         |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/tracker`       | The browser snippet, with a byte budget CI enforces                                                                                          |
| `apps/collector`     | Ingest: validates, sanitizes, rate-limits and enqueues browser and server events                                                             |
| `apps/worker`        | Drains the queue into ClickHouse; sessions, rollups, imports, alerts, exports, mail, deletions                                               |
| `apps/api`           | Control plane: auth, sites, keys, sharing, funnels, widgets, revenue, integrations, AI assistant, MCP                                        |
| `apps/query-gateway` | The only process allowed to read ClickHouse; verifies signed query envelopes                                                                 |
| `apps/realtime`      | The SSE stream behind the live dashboard                                                                                                     |
| `apps/web`           | The dashboard (Next.js)                                                                                                                      |
| `apps/cli`           | `oa`: site setup, stats, device-flow login                                                                                                   |
| `packages/*`         | domain, postgres (+migrations), clickhouse (+migrations), redis, auth, contracts (OpenAPI), observability, integrations, migrations, testkit |

Stores: **Postgres** (control plane), **ClickHouse** (events and rollups), and
**Valkey ×2** (one durable event queue, one losable realtime cache).

CI enforces these rules; they are not conventions:

- `apps/web` imports only `packages/contracts`. The OpenAPI document,
  [`openapi.yaml`](packages/contracts/openapi/openapi.yaml), is the single seam
  between frontend and backend.
- ClickHouse is reachable only through the query gateway, which verifies
  Ed25519-signed query envelopes minted by the api.
- The tracker has a hard byte budget.
- The Postgres schema this repository builds contains no billing tables, and a
  CI job checks that against a real database.

## Self-hosting

**[SELF-HOSTING.md](SELF-HOSTING.md)** is the full guide: a generator script, one
`docker compose up -d`, automatic TLS, and an explanation of every secret and
failure mode. You need a Linux host with Docker, four DNS records, about 4 GB of
RAM and 25 GB of free disk.

**Point four names at the host before you start.** Certificates are issued on
first boot, and issuance fails without the records:

```
app.example.com   api.example.com   c.example.com   rt.example.com
```

```sh
git clone https://github.com/DeckardGer/openanalytics
cd openanalytics
git checkout "$(git tag -l 'v*' --sort=-v:refname | sed '/-/d' | head -1)"   # newest release, not main
cd infra/selfhost
./generate-secrets.sh --domain example.com --email you@example.com --with-geoip
docker compose pull && docker compose up -d
```

Then open `https://app.example.com` and **create the first account straight
away**. Until one exists, that offer is open to anyone who reaches the page.

**Installing is a pull, not a build.** A release publishes ten images to
`ghcr.io/deckardger/openanalytics`. The generator reads the release tag from
your checkout and points `.env` at that release's images. The compose file, env
templates and migrations ship with those images, so the checkout and the images
must be the same version. Images are amd64; on arm64, or to run a branch, build
them from the same compose file instead.

**Other ways to run it:**

- **Coolify and Dokploy.** Blueprints and step-by-step guides are in
  [COOLIFY.md](infra/selfhost/COOLIFY.md) and
  [DOKPLOY.md](infra/selfhost/DOKPLOY.md). Each guide was written from a real
  install, end to end. COOLIFY.md still calls its path a demonstration rather
  than a supported one.
- **Neon for Postgres.** [NEON.md](infra/selfhost/NEON.md) covers new installs
  and moving an existing one.
- **From source.** For development, or to fit the services into infrastructure
  you already run, follow
  [Running from source](SELF-HOSTING.md#running-from-source). The migration
  runners are compiled output, so `pnpm run build` must come before
  `pnpm run migrate:postgres`.

**Upgrades go forward.** `./upgrade.sh` moves between releases and takes the
snapshot `./rollback.sh` needs. There are no down migrations: going back is a
restore, and a restore discards whatever arrived after the upgrade. Read the
release's CHANGELOG entry before upgrading; it opens with any manual steps.

`infra/selfhost/env/*.env.example` documents every variable each service reads,
one file per service. The AI assistant (`OPENAI_API_KEY`), object storage and
each integration are optional. Left unconfigured, they switch themselves off,
and everything else runs.

## Development

```sh
pnpm install --frozen-lockfile
pnpm run test               # unit, contract, tracker and web tests; no infrastructure needed
pnpm run verify             # everything CI checks, including boundaries and the size budget
node scripts/leak-scan.mjs  # credential patterns
```

Integration and migration suites need real Postgres, ClickHouse and Valkey;
`infra/selfhost/docker-compose.yml` brings them up, and the `TEST_*` variables
are in `.github/workflows/ci.yml`.

## Contributing

Pull requests are reviewed and merged here, with your name on the commit. Read
[CONTRIBUTING.md](CONTRIBUTING.md) for setup and the rules CI enforces, and
[AGENTS.md](AGENTS.md) for the rules every change follows. A bot asks
first-time contributors to sign the [CLA](CLA.md) once.

Report security issues as [SECURITY.md](SECURITY.md) describes, not in a
public issue.

## License and trademark

Code: [AGPL-3.0](LICENSE). If you run a modified OpenAnalytics as a network
service, the AGPL requires you to offer your modified source to its users.

The browser tracker is the exception: `apps/tracker/` and the `oa.js` it builds
are [MIT](apps/tracker/LICENSE), because it is the one file that runs on your
site rather than on the server.

The "OpenAnalytics" name and the `getopen.so` domain identify the hosted service
run by its operators and are **not** part of the license grant. A self-hosted
instance runs the software, not the brand.
