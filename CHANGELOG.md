# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the numbers mean what [RELEASING.md](RELEASING.md) says they mean: while
the major is `0`, a minor is anything you might have to read this file before
taking.

Releases before 0.6.0 have their notes on the
[GitHub releases page](https://github.com/OpenLabs-so/openanalytics/releases).

## [0.25.0] - 2026-12-22

**Upgrade notes for 0.25.0 (minor).** No migrations and no configuration. This
is a minor because the tracker (`oa.js`) changed. `upgrade.sh`, Coolify and
Dokploy need no manual steps. On manual deployments recreate `tracker-build`.
Cached trackers can take an hour to update. If your site uses First-party
cookie, add `data-visitor-id="cookie"` to its script tag. Tags without it keep
working as before.

### Added

- `data-visitor-id="cookie"` on the script tag says that the site uses the
  first-party cookie. A visitor with permission then has their ID from the
  first event, and the first page view no longer waits for site settings.
  Without it, a tab hidden early or a failed settings request records those
  events under a separate one-day visitor. It is not permission by itself, and
  the site setting still overrules it. Remove it if you switch a site back to
  Cookieless.

### Fixed

- The DataFast loader in `SELF-HOSTING.md` sets the collector address. Copies
  of the old example send events to the site's own address, so add
  `script.dataset.collector` to them.

## [0.24.0] - 2026-12-22

**Upgrade notes for 0.24.0 (minor).** No migrations and no configuration. This
is a minor because the tracker (`oa.js`) changed. `upgrade.sh`, Coolify and
Dokploy need no manual steps. On manual deployments recreate `tracker-build`.
Cached trackers can take an hour to update.

### Fixed

- In cookie mode with advance consent, a returning visitor is no longer
  recorded as a new one for as long as a tab stays open. It happened when the
  tab was hidden before the site's settings arrived, or the settings failed to
  load or took over 10 seconds. The page now goes back to the browser's existing
  ID once the settings arrive. Views sent before that stay cookieless. A new
  visitor still keeps one identity for the whole page and gets an ID on the next
  page load. Visits already split this way are not merged.

## [0.23.0] - 2026-12-22

**Upgrade notes for 0.23.0 (minor).** Take this one promptly: it closes a hole
that let any website get an OAuth token from a signed-in user without the
consent page. Then check Connected apps and pending owner invites, as described
under Security.
`upgrade.sh`, Coolify and Dokploy apply ClickHouse migration 0043 themselves.
On manual deployments apply it at any point, since old and new gateways both
work with it. Recreate `tracker-build`. Cached trackers can take an hour to
update.

### Added

- The live globe has an activity feed: page views, your own events and goals,
  and clicks on links that leave the site, as they happen. A visitor's marker
  shows what they just did. Only an event's name and page reach the live
  stream, never its properties. Reload dashboard tabs that were open during the
  upgrade, or their live screens stay paused.

### Security

- An OAuth client can no longer get a token without the consent page. The
  login library's `/api/auth/mcp/authorize` endpoint, and the hook that resumes
  an authorization after login, both skipped it. Any website could register a
  client and take every scope it named from a signed-in user who followed one
  link. The endpoint is gone, and discovery now names
  `/api/auth/oauth2/authorize`. After upgrading, check Connected apps for
  anything you do not recognise and revoke it. A client that remembers the old
  address gets a 404 until it reads discovery again. Reconnecting fixes it.
- The API, collector and query gateway stop reading a request at its size
  limit. They used to buffer all of it first, so one large anonymous upload
  could use up the container's memory. The API accepts up to 2 MiB.
- A failed database query no longer writes its values to the log. They could
  include sign-in links, OAuth tokens and email addresses. The log line now
  names the database's error code instead. The login library's own messages go
  to the same redacted log, as `auth_library`.
- An admin can no longer invite someone as owner, resend such an invite, or
  remove an owner. Only an owner can. If your sites have admins, check for
  pending owner invites you did not send, and revoke them.
- An invite takes one plain email address of at most 254 characters. A very
  long one could stall the worker for minutes, and a list reached every address
  on it.

### Fixed

- A Postgres restart or a dropped connection no longer crashes the API, worker
  and collector. They log `postgres_connection_lost` and reconnect.
- Events are no longer moved to the dead-letter stream because ClickHouse was
  down for more than a minute and refused connections. The batch waits and is
  written when ClickHouse is back.
- Two events about a second and a half apart, followed by silence, could stay
  unwritten until the next event arrived, and could hang a worker's shutdown.
- One queued event older than a day no longer makes the tracker lose every
  other event it sends with it. Cached trackers can take an hour to update.
- A filter value containing a double quote, backslash, tab or line break now
  matches. It used to match nothing, or exclude nothing.
- A full event queue no longer stops tracking for days. Above 70% of its memory
  the worker drops the oldest payloads it has already stored, which shortens the
  disaster-replay window. `QUEUE_EARLY_TRIM_MEMORY_RATIO` changes the threshold,
  and `1` turns it off.
- A worker restarted while the queue is full or unavailable keeps retrying. It
  used to exit, so nothing emptied the queue.
- Queue cleanup never deletes an event the worker has not read yet.
- The hourly cleanup removes every expired batch record, not 500 of them.
- `snapshot.sh` and `rollback.sh` accept absolute paths, and check every archive
  before stopping the stack or replacing any data. An absolute path used to
  empty the Postgres volume. `OA_BACKUP_DIR` can be an absolute path too.
- Redeploying with keys already generated no longer needs Alpine's package
  server.

### Changed

- Clicking someone on the live globe opens a preview with their current page,
  visits, goals, source and device. The full profile opens from there.
- Identical dashboard reads that arrive together share one ClickHouse query.
- Filtered revenue, funnels and lifetime value use about a third less database
  time on sites with a DataFast import. The numbers are the same. ClickHouse
  migration 0043 replaces one view and moves no data. Old and new versions of
  the query gateway both work with it.

## [0.22.1] - 2026-12-21

### Changed

- The `collector_bot_filtered` metric and its log line now include `rule_id`
  and `ruleset_version` for browser events, heartbeats and server events.
  Bot filtering is unchanged. This patch needs no migration or operator action.
  The new labels start new `collector_bot_filtered` series, so alerts that
  match an exact label set should be updated.

## [0.22.0] - 2026-12-21

**Upgrade notes for 0.22.0 (minor).** On manual deployments apply
ClickHouse migration 0042 before starting the new gateway or worker.
Update workers before collectors so they understand the optional event
field. An older worker rejects a marked event permanently. `upgrade.sh`
stops the stack first. On Coolify or Dokploy, stop the collector before
redeploying, because those platforms can start the new collector while the
old worker still runs. Recreate `tracker-build`. Cached trackers can take an hour to update.
Remove any `BOT_RULESET_VERSION` override or set it to `4` before startup.
Finish any DataFast staging job before upgrading. For missing browser links,
stage the complete original timeline ZIP again with the same site, timezone
and cutover, verify the new run, then publish it. See
[the import procedure](SELF-HOSTING.md#verify-datafast-timelines).
Existing published imports gain no new links automatically.

### Changed

- Hosting network matches now count in reports and live presence by default.
  The old site-wide ingest switch is retired. Exclusions shows today's marked
  events and heartbeats and opens reversible report filters for these visits.
  Previously discarded traffic cannot be recovered. Update monitoring from
  `collector_datacenter_filtered` to `collector_datacenter_marked`. API
  clients must read `datacenter_marked_today` instead of
  `datacenter_filtered_today` in ingest settings. A request that sets
  `filter_datacenters: true` now returns 400 `use_report_filter`.
- The tracker checks additional browser automation markers. The collector
  rejects short, undefined and scripted user agents under ruleset v4.
- SPA pageviews follow pathname changes on push and back/forward navigation.
  A 100 ms debounce captures the destination of a quick redirect.
  A standalone `replaceState` starts no pageview or checkout check.

### Added

- Dashboard visitor lookups by ID or email can search all retained history.
  Profiles load older activity in 1,000-entry pages, including sessions that
  cross page boundaries.
- DataFast timeline imports retain browser links for signed-in profiles.
  Visitor reads refuse links when retained sign-ins name different accounts.

## [0.21.0] - 2026-12-20

**Upgrade notes for 0.21.0 (minor).** The tracker changed. On manual deploys,
stop the worker before applying ClickHouse migration 0041, then start the
updated services and recreate `tracker-build`. The standard upgrade handles
these steps. Allow time for two scans of the session facts. The migration
writes corrected generations for affected 15-minute and daily rollups.
Large aggregations can use temporary disk space. If interrupted, let any
running insert finish and retry with the worker still stopped. The migration
skips buckets whose six measures already match.
No separate recompute or history re-import is needed. Previously collected
query-only pageviews remain in history. Cached trackers can take an hour
to update.

### Fixed

- The tracker counts SPA pathname changes as pageviews. Calling
  `oa.pageview()` on the same pathname does not add a pageview. Query and
  fragment edits keep the original pageview's attribution. Later events use the
  current sanitized URL. A tab that was previously hidden now sends buffered
  goals on departure.
- A consenting page keeps its first visitor token across cookie reordering
  and changes in storage availability. Withdrawal and an explicit switch to
  cookieless mode still clear it.
- A visit requires a pageview. Event-only activity no longer adds visits,
  bounces or duration to live or imported totals. Profiles show that activity
  separately in `event_groups`. Realtime requires a pageview to open presence.
- The Visitor Types card and its filters now agree when an account has
  event-only activity on a known browser and a visit on a new one.

### Added

- Data-centre filter metrics and logs include the site, endpoint and matching
  range source. Settings → General → Exclusions shows today's filtered events
  and heartbeats in UTC when the realtime store is available.

## [0.20.0] - 2026-12-20

**Upgrade notes for 0.20.0 (minor).** Apply Postgres migration 0070 before
updating the services. The normal upgrade runs it. Data-centre filtering turns
on for **existing and new sites**. Check that your proxy forwards the visitor
address. A cloud proxy that forwards its own address can hide every visit.
Allow the worker outbound HTTPS to the [eight range sources](SELF-HOSTING.md#data-centre-filtering)
or set `DATACENTER_RANGE_REFRESH_ENABLED=false` on all workers to disable
filtering and downloads. No new volume, tracker update or `BOT_RULESET_VERSION` change is needed.

### Added

- Settings → General → Exclusions now has **Filter data-centre traffic**.
  It drops browser events, heartbeats and server events with visitor addresses
  on known hosting networks. This includes commercial VPNs, corporate
  secure gateways such as Palo Alto Prisma Access, remote browser isolation
  services such as Menlo, and cloud desktops such as AppStream or Citrix
  when they exit through those ranges. WorkSpaces gateways are exempt.
  **B2B sites can lose many real employee visits.** Turn off the per-site
  switch to count them. Azure is omitted because its Service Tags URL
  changes weekly. Hosting feeds expire independently after seven days.
  Missing or expired Apple or AWS exemptions let all visits through.
  Crawler hits and stored history are unaffected.

## [0.19.0] - 2026-12-18

**Upgrade notes for 0.19.0 (minor).** Apply ClickHouse migration 0040.
Do not publish DataFast timeline runs staged before upgrading. They have
the old visitor IDs. Re-stage the original ZIP with the same cutover,
verify and publish the new run. Install the consent-gated cookie loader
before the tracker. Keep alias reporting for earlier random cookies until
the final re-stage. See [visitor timelines](SELF-HOSTING.md#visitor-timelines-worker-file-only).

### Added

- DataFast timeline imports share browser IDs with seeded first-party
  cookies from the first live pageview. Visitor profiles link earlier random
  cookies to a returning seed without creating a sign-in. The joined count
  includes only aliases that changed the imported ID. A read-only worker
  command checks staged or published history and live visits against private
  profiles, excludes tracker-only events and reports split or missing visitors
  without revealing cookie prefixes.

- With a City-schema GeoIP database on the host, every dashboard member can
  see each live visitor’s city on the Live Globe. Pins use the approximate
  location from the GeoIP database, rounded to 0.1° (about 10 km). OAuth
  and MCP clients with `realtime:read` receive the same city and location
  in private snapshots. Public share links and embeds never expose these
  per-visitor details. If a dashboard tab was open before the upgrade,
  refresh it once to keep the live board and globe updating.

## [0.18.0] - 2026-12-18

**Upgrade notes (minor, 0.18.0)**

1. Back up before upgrading. Remove any explicit `BOT_RULESET_VERSION`
   override or set it to `3`. Services reject a mismatched version at startup.
2. Apply Postgres migrations 0067, 0068 and 0069, plus ClickHouse
   migrations 0038 and 0039.
   Recreate ClickHouse with the matching image. Custom installs need INSERT
   for ingest, SELECT for the reader and SELECT plus ALTER DELETE for
   maintenance on `history_crawler_hits`. Upgrade all services before
   importing. Older workers retry site deletions until they support
   deletion vocabulary 6.
3. The worker automatically recomputes both historical revenue rollup
   grains using paid charges and replays attribution in batches. Allow
   this to finish before comparing totals.
4. To add DataFast crawler history, repeat the timeline export with
   `--crawlers`. To recover redacted visitor UUID paths or slugs, rerun
   with `--rebuild-offline` using the original options and private raw
   profiles. Keep `--crawlers` for a combined ZIP once all crawler days
   are cached. For referrer corrections alone, reuse the existing ZIP.
   Stage the ZIP as a new run, review it and publish it.
5. The tracker (`oa.js`) changed. On manual deploys, recreate `tracker-build`.

### Security

- **Privacy fix.** Browser events, server events and crawler hits redact email
  addresses and credential-like path segments before storage. DataFast
  timelines use the same rule, including signed tokens joined by `.` or `~`.
  Canonical UUIDs and ordinary slugs containing dates, versions, product
  numbers, CamelCase names, `+`, CVE ids or package versions
  (`react@18.3.1`) remain visible.
  Existing live data is unchanged.

### Added

- Add `--crawlers` to a DataFast visitor timeline export to include daily
  requests by path, crawler and verification. The same review, publication
  and rollback cover both histories. Busy days use hourly crawler counts
  to skip empty hours and verify paged results. Existing visitor caches can
  be reused. Charts use days across the cutover. Error counts by crawler or
  verification are proportional estimates.
- DataFast timeline exports support `--rebuild-offline` to recover UUID paths
  and slugs from private raw profiles and rebuild the ZIP without network access.

### Changed

- A visitor profile reads newest first throughout: each session's events now
  run latest at the top, like the sessions themselves, instead of oldest first.
- The AI crawlers card, read API and MCP tools count IP-verified hits by
  default. See all offers Unknown and Unverified separately. API clients
  that need the old totals can pass `verdicts=verified,unknown`.
- Googlebot and Bingbot now count under Indexing, including existing hits.
  Applebot remains under Indexing even when DataFast labels it Training.
- Visitors shows one row per unambiguous signed-in account, with the same
  totals and date range as its profile. Anonymous and shared browsers keep
  separate rows. Visitor search API and MCP rows now include `is_account`.
- Selecting a visitor on the Live Globe opens their profile directly.
- The tracker skips events and realtime presence when the browser explicitly
  reports WebDriver automation. Use a regular browser to verify an installation.
- Revenue now counts only paid charges across visitor and site reports,
  payments, attribution and sale alerts. Pending charges previously counted
  before the provider confirmed payment, overstating revenue. They now enter
  on settlement. Refunds remain separate. Postgres and ClickHouse migrations
  run on upgrade. The worker automatically rebuilds both historical rollup
  grains and replays attribution in batches.
- Visitor profiles default to all retained history, including published
  DataFast timelines. Each timeline starts at the first event across linked
  IDs. Live-only profiles no longer report imported activity. Links from
  Visitors keep the selected range. Search keeps its 92-day limit. On
  `/v1/read`, omitting `days` on a profile uses the configured read range
  ceiling.
- The README describes this repository as the maintained line of
  OpenAnalytics and lists what it adds over upstream.
- Charts fade a narrower band at their edges (8% instead of 15%) and keep the
  ends faintly visible instead of fading them out, so the newest day reads.

### Fixed

- The tab bar's lit buttons use a solid fill, so a hovered button next to the
  active one no longer shows a brighter sliver where their circles overlap.
- Overview figures fit their columns, and share posters no longer carry the Open Analytics signature.
- DataFast exports and staging use live referrer hosts for visits and payment
  sources. Re-stage an existing ZIP to merge `www.` variants in Sources.
- Live and imported traffic treat Google Accounts country domains as sign-in
  returns. Checkout exclusions still match only the listed Stripe and Polar
  hosts.
- With advance visitor consent, the tracker waits up to 10 seconds for site
  configuration. A slow response can now put the landing page, campaign and
  later conversions under one cookie ID. An early exit, timeout or failed
  request sends the view cookieless and a late response keeps that identity.
- The collector counts visits from TikTok and Douyin in-app browsers.
  Bot ruleset v3 still filters Bytespider and other known crawlers.

## [0.17.0] - 2026-12-18

**Upgrade notes (minor)** — No migrations and no required configuration.
This is a minor because the tracker (`oa.js`) changed: on an install that set
`INGEST_RESPECT_GPC=false` and a site whose tag sets `data-respect-gpc="false"`,
consenting visitors whose browser sends Global Privacy Control now get the
first-party visitor cookie in cookie mode, where 0.15.1 kept them cookieless.
Check that your privacy notice covers it before upgrading. Defaults are
unchanged. Optional: set `OA_GOOGLE_SEARCH_CONSOLE_CLIENT_ID` and
`_SECRET` on Coolify or Dokploy to turn on Google Search Console, and rerun a
DataFast timeline export from its private cache to update imported payment
sources.

### Changed

- Dashboard panels omit import and estimate badges for visitor timelines.
  Daily totals keep their badges, and API metadata is unchanged.
- Visitor profiles show **Account** when they follow one signed-in user
  on an unambiguous browser ID. The new `identity.is_account` flag leaves
  the browser ID and `id_kind` unchanged.

### Fixed

- DataFast imports use the payer's goal-search referrer and campaign for
  matched Polar charges and inherited renewals. Revenue filters use the
  same source. The payment search leaves traffic and journey visits intact.
  Older ZIPs still work. To update published credit, rerun the export from
  the same private profile cache, then stage, review and publish the new ZIP.
- New live events and DataFast imports ignore known Polar and Stripe
  checkout and account redirects and Google sign-in as referrers.
  Stored live data keeps its referrers. No rollup rebuild is needed.
- In cookie mode, visitors who grant storage consent and send GPC now
  receive the first-party cookie when both the tag and collector have GPC
  enforcement disabled. The defaults still honour GPC and DNT.
- Google Search Console can be turned on from Coolify and Dokploy: their
  blueprints now pass `OA_GOOGLE_SEARCH_CONSOLE_CLIENT_ID` and
  `OA_GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET` to the api and the worker. An empty
  value now reads as unset instead of failing the env check at boot.

## [0.16.0] - 2026-12-18

**Upgrade notes (minor)** — Back up first. Apply Postgres 0066
and ClickHouse 0037. Recreate the ClickHouse container with the new image so
`oa-entrypoint.sh` renders the new grants. A restart keeps the old image.
Postgres 0066 raises the site-deletion vocabulary to 5, so older workers
retry site deletions until upgraded. Upgrade the gateway, API and workers
before importing. See [DataFast history](SELF-HOSTING.md#import-history-from-datafast)
for custom grants.

For historical Polar credit, enable **Attributed revenue** before syncing
the orders and wait for the live attribution worker to process them. Rerun
the export from the private profile cache and restage. To import addresses,
enable **Show customer emails** before staging and through publication.
Protect the ZIP as personal data. It now includes identified visitors'
valid addresses and payment references.

### Added

- DataFast timeline imports can file addresses on publish and credit
  unmatched Polar charges and their renewals to historical journeys.
  Review shows counts. Live matches and addresses take precedence.
  Rollback and replacement switch the imported data together.
- Visitor profiles and **With revenue** include buyers identified by an
  exact external user hash when a charge has no journey.

### Fixed

- Revenue segments count pre-cutover visits from the published history once,
  while purchases can still use a live session from the overlap.
- Polar webhooks signed under a `whsec_` secret's decoded key are accepted.
  The verifier tried only the secret's literal bytes, so every delivery to such
  an endpoint was refused with a 400 and payments arrived only through the
  scheduled sync. It now tries both keys, as Polar's own SDK does. Nothing to
  do: redeliver any failed deliveries from Polar's dashboard if you want them
  sooner than the next sync.
- A stored webhook signing secret can be replaced from Settings → Integrations
  (**Replace signing secret**) without disconnecting. Before, a wrong secret
  could only be corrected by reconnecting, which mints a new webhook address.
  Polar's placeholder now shows its current `whsec_…` format.
- Installation → **Serve from your own domain** uses the dashboard's standard
  radio and selection colours for choosing between a custom subdomain and a
  path, and for its platform pills, instead of the focus-ring blue. So do the
  key type cards under API keys and the role cards when inviting a teammate.

### Changed

- Dashboard owners and admins with Customer emails enabled can see and
  search a single identified user's address across DataFast and live history.
- The timeline export validates payment references and normalizes provider
  names. Export and staging keep the first valid occurrence of each order.
- The DataFast timeline export also keeps each fetched profile whole in its
  private directory (`*.profile.json`, never in the ZIP), so a later import can
  use fields this one does not without fetching every visitor again.

## [0.15.1] - 2026-12-17

**Upgrade notes:** none required, no migrations. Optional: set
`OA_INGEST_RESPECT_GPC=false` (Coolify) or `INGEST_RESPECT_GPC=false` to count
Global Privacy Control visitors; read the note below before you do. Coming
from 0.14.x, take 0.15.0's notes too.

### Added

- Server events take `type: "conversion"`, stored as the browser's
  `oa.conversion()` is: an outcome such as a sign-up, counted as a goal on the
  visitor profile and in conversion counts. Revenue still comes from the
  payment provider.
- The DataFast history exporter takes `--conversions=goal,goal`: those goals
  are imported as conversions, so they count as goals in OpenAnalytics the way
  the same names sent live with `oa.conversion()` do.
- **`INGEST_RESPECT_GPC`, an operator switch for Global Privacy Control.** On
  by default, as before: the collector discards a request carrying
  `Sec-GPC: 1` and hands that browser a cookieless configuration. An operator
  who decides to count GPC visitors on their own install sets it to `false`
  (`OA_INGEST_RESPECT_GPC` on the Coolify blueprint), and the site adds
  `data-respect-gpc="false"` to its snippet. GPC is a legally binding opt-out
  in some places. A GPC browser still never gets a persistent cookie id from
  the tracker.

### Changed

- **A refused origin is named in the collector's log.** When a page outside a
  site's allowed domains sends events or heartbeats, the collector now logs a
  `collector_origin_rejected` warning with the page's host name (or `missing`,
  `null`, `unparseable`, `ip-address`), so a steady stream of refusals can be
  traced to the page sending it. Never a path, a port or an address.

## [0.15.0] - 2026-12-17

### Added

- DataFast visitor history can now be exported with
  `scripts/datafast-history.ts` and reviewed, published or rolled back using
  the worker file command. It supplies hourly traffic, distinct visitors,
  journeys, filtered reports, reconstructed sessions and funnel inputs.
  Revenue continues to come from live integrations.
- DataFast timeline imports can join anonymous history to live cookie
  visitors across cutover. Send the optional [browser signal](SELF-HOSTING.md#optional-anonymous-visitor-matching)
  and check the join count before publishing. Stage and publish the same
  ZIP again for later matches. The reserved `datafast_alias` event is hidden
  from event reports, visitor timelines, filters, funnels, goal alerts and
  raw event exports.
- **Upgrade** — Apply Postgres 0065 and ClickHouse 0036. Workers through v0.14.0
  cannot finish site deletions until upgraded. Update the ClickHouse
  image for the two history insert grants. Upgrade the query gateway before
  the API. See [the import guide](SELF-HOSTING.md#import-history-from-datafast)
  for custom grants, identity keys, privacy and reconstruction limits.

### Fixed

- A visitor profile names browsers, operating systems and devices the way the
  cards do ("macOS", "iOS"), not by title-casing the stored value ("Macos").

## [0.14.0] - 2026-12-17

**Upgrade notes.** One Postgres migration (0064), applied by the upgrade as
usual. It raises the site-deletion vocabulary, as 0060 did: between the
migration and the new worker starting, a site deletion already in progress
waits at its last step and then finishes by itself. Nothing about email
addresses changes until a site owner turns the new setting on.

The tracker and the collector change together, so the new `oa.js` never
reaches a collector that does not know `email`: on Coolify and the other
one-click platforms the collector serves `oa.js` from its own image, and
`upgrade.sh` stops and starts the whole stack as one. A browser keeps `oa.js`
for up to an hour, which is the harmless direction, since the older tracker
sends no address. The one case to plan for is going back. A collector from
0.13.x or earlier refuses an `identify` that carries `email`, and the batch it
travels in, with a 400. If you roll back after your site started calling
`oa.identify(id, { email })`, take the second argument out first, or accept
that browsers holding the newer `oa.js` lose those batches for up to an hour.

### Added

- **Settings › General › Tracking features.** Web vitals, engagement time,
  click positions and live presence can each be switched off per site from the
  dashboard, with the click sampling rate (100, 50 or 10%) and the presence
  interval (15, 30 or 60 s) under their switch. Each row says what it records
  and where it shows up; click positions are stored but no dashboard view
  shows them yet. Owners and admins only, through the existing
  `PATCH /v1/sites/{site_id}/ingest-settings`; browsers pick a change up
  within about five minutes.
- [Show customer emails](SELF-HOSTING.md#customer-emails): a per-site setting,
  off by default, that stores the email address a site passes to
  `oa.identify(userId, { email })` and the customer email Polar or Stripe
  sends, and shows it to owners and admins on Visitors, visitor profiles and
  the paying-visitors list, and to owners on Revenue transactions. A browser
  two people signed in on shows no address, on any of them. Visitors can be
  searched by email. Turning it on means storing personal data, and the
  site's privacy notice has to say so. Addresses live in Postgres only;
  ClickHouse, exports, public dashboards, API keys, MCP and the assistant
  never carry one. Settings › General has the switch and a "Delete stored
  emails" action, which also discards the addresses that were still on their
  way in when it was pressed. Between two addresses a payment provider sent
  for one customer, the newer payment's is kept, so a backfill does not end
  on an old one.

### Changed

- `oa.identify()` takes an optional second argument, `{ email }`. The
  one-argument call is unchanged. The tracker is 27 bytes larger gzipped.

### Fixed

- **SPA pageviews carry their own page's title.** After an in-app navigation
  the tracker recorded the new URL with the previous page's `document.title`,
  because a router sets the title only after it renders the new route. A
  route-change pageview now takes the URL and time at the route change and
  reads the title 500 ms later. A page left sooner — the next navigation, a
  redirect, `pagehide`, the tab hidden — is still recorded with its own URL
  straight away, with its title only if it had set one by then. Full page
  loads are unchanged.
- A visitor profile's session shows "Signed in" once, at the session's first
  `identify`, instead of once per page for a site that calls `oa.identify()` on
  every page load. Only the timeline changed; the stored events did not.

## [0.13.1] - 2026-12-17

**Upgrade notes:** no migrations. If your Polar webhook was created with API
version `2027-01`, change it to `2026-10` in Polar. API clients: revoking a
site's last live tracking key now answers `409 LAST_TRACKING_KEY` instead of
`204`.

### Fixed

- **Polar requests name their API version.** Polar answers a request that
  names none with its newest version, and that becomes `2027-01` on
  2027-01-11; the adapter reads `2026-10` payloads, so every request now sends
  `polar-version: 2026-10`. Point the Polar webhook at version `2026-10` too.
- Settings › API keys no longer lets one click stop a site's tracking. The
  site's tracking key is listed as "Tracking snippet key" instead of "Untitled
  key", and while it is the site's only live tracking key it has no revoke
  button and the API refuses to revoke it (`409 LAST_TRACKING_KEY`). To replace
  it, create a new tracking key, update the snippet, then revoke the old one.
  Every other revoke now asks first, and Installation shows the newest live
  tracking key rather than whichever one the list returned first.

## [0.13.0] - 2026-12-17

**Upgrade notes: none required.** No migrations. Two optional settings:
`OA_REVENUE_BACKFILL_DAYS` on Coolify (set it before connecting Polar if you
want more than 90 days of orders), and `OA_COLLECTOR_EXTRA_HOSTS` on Docker
Compose (only to serve the tracker from a site's own subdomain). The release
also lets "All time" reach imported history from before the site was created.

### Added

- [Serve the tracker from a subdomain](SELF-HOSTING.md#serving-the-tracker-through-a-sites-own-domain)
  of your site, such as `o.example.com`, set up from Settings › Installation.
  On Docker Compose, list the names in the new `OA_COLLECTOR_EXTRA_HOSTS`.

- [Import a ZIP in the worker](SELF-HOSTING.md#import-history-from-datafast)
  without object storage. Review, publish and roll back from the command line or Settings.
- [Import DataFast history](SELF-HOSTING.md#import-history-from-datafast) from a
  local export, choose the first live day and see published history in All time.
- `OA_REVENUE_BACKFILL_DAYS` on the Coolify blueprint sets how far back a newly
  connected Polar account's orders are fetched (default 90 days). The worker
  read `REVENUE_BACKFILL_DAYS` already; the blueprint never passed it.

### Fixed

- **"All time" includes imported history from before the site was created.**
  It started at the site's creation date, so a published import of older
  days counted for nothing there.

## [0.12.1] - 2026-12-17

**Upgrade notes:** none beyond 0.12.0's. Coming from before 0.12.0, take
0.12.0's notes below and install this version instead: 0.12.0's dashboard
image does not start.

### Fixed

- **The 0.12.0 dashboard image starts.** The published image is built against
  placeholder origins and swaps this deployment's in at start. The
  first-party proxy docs page also prints the collector's bare host, for
  nginx's `proxy_ssl_name` and `Host`, and the swap only replaced whole
  origins, so the image's own check found a placeholder left and refused to
  start. Bare hosts are now swapped too, for the host name without its port.

## [0.12.0] - 2026-12-16

The first release of `DeckardGer/openanalytics` on its own line: upstream
v0.8.0, the perierhq fork's v0.9.0–v0.11.1 (the entries below), and this
release's own work — Polar subscriptions and customer lifetime value, Google
Search Console, server-side events and AI crawler tracking, filters on every
dimension, cookie mode, outbound links and scroll goals. Images publish to
`ghcr.io/deckardger/openanalytics`.

It also links Polar payments to the visits that produced them with little or
no setup, and revenue follows the dashboard's filters. Alerts reach Telegram,
email and webhooks. The overview splits new and returning visitors, and
`visitor_type` filters every report, revenue included. A Visitors tab finds a
visitor and opens their profile. A site can serve the tracker through its own
domain. And funnels follow the range and the filters.

A minor release: it adds migrations and settings. The sections below carry
each feature's own upgrade notes; this list is all of them, in the order to
take them.

**Upgrading to this release — the whole list. Each section below repeats its
own in detail.**

1. **Back up first** (`upgrade.sh` does), as for every migration.
2. **Migrations run on the upgrade**, all additive: Postgres 0047–0063 and
   ClickHouse 0030–0035.
   - Postgres **0047–0055**: perierhq's, then this release's 0053 Search
     Console, 0054 server ingest and crawler ranges, 0055 visitor identity.
   - Postgres **0056** (attribution history replay state, and
     `revenue_credentials.renormalized_generation`; it enqueues nothing) and
     **0057** (alerts: seven `alert_*` tables, DDL only, milliseconds).
   - Postgres **0058** and **0059** each build one index for the revenue
     alerts' scan, on `revenue_objects` and then `revenue_subscriptions`.
     Each blocks writes (not reads) to that one table while it builds:
     seconds on most installs, a quiet hour on one with millions of charges.
   - Postgres **0060** adds the site-deletion vocabulary fence (milliseconds).
   - Postgres **0061**, **0062** and **0063** each build one index for the
     revenue alerts' lookups: two on `revenue_invoices` (a row per invoice;
     milliseconds to seconds) and one on `revenue_objects`, which blocks
     writes (not reads) to that table while it builds, as 0058 does.
   - ClickHouse **0030–0033**: perierhq's, then 0032 Search Console and 0033
     crawler hits.
   - ClickHouse **0034** (`revenue_events.checkout_reference`,
     `revenue_attributions.subscription_id` and its skip index) and **0035**
     (`visitor_first_seen` and its materialized view). These two need no new
     grant of their own; the recreate in step 3 is for 0030–0033's.
3. **Recreate ClickHouse, do not restart it**, when upgrading from 0.11.1 or
   earlier, so its entrypoint renders the new grants (subscription lifecycle,
   `search_console_rows`, `crawler_hits`) and the per-read ceilings of the
   dashboard's user (see "Fixes before release"). `upgrade.sh` and a platform
   redeploy both recreate it.
4. **Upgrade every service together**, as `upgrade.sh` does. If you roll by
   hand: the query gateway before or with the api, the collector before or
   with the api and the tracker, the collector with the worker, and every
   worker. A worker from before this release cannot advance the attribution
   replay or keep first-seen exact, and costs repeated work while it runs.
5. **The registry moved.** `upgrade.sh`, `generate-secrets.sh` and every
   blueprint default to `ghcr.io/deckardger/openanalytics`; an install that
   pinned `OA_IMAGE_REPO` elsewhere keeps pulling from there until changed.
6. **Settings.** New compose files and blueprints carry all of these; an
   existing hand-written env needs them added.
   - `APP_BASE_URL` on the **worker** (the api's value), so alerts link to
     the dashboard.
   - `COLLECTOR_INTERNAL_URL: http://collector:8086` on the **api**, and the
     api's public query-signing key (`QUERY_SIGNING_PUBLIC_KEY`) on the
     **collector**, for visitor search by your own user id. If you had set
     `COLLECTOR_INTERNAL_URL` by hand, change `:8083` to `:8086`. Never
     publish 8086, and have your own proxy, if any, refuse `/internal/*`.
   - Optional: `ALERTS_ENABLED`, `ALERTS_TELEGRAM_BOT_TOKEN`,
     `ALERTS_WEBHOOK_ALLOW_PRIVATE_NETWORKS` (api and worker);
     `QUERY_VISITOR_LOOKUP_MAX_CONCURRENCY` and
     `QUERY_HEAVY_MAX_CONCURRENCY` (gateway, default `2` each);
     `OA_CLICKHOUSE_READ_MAX_THREADS`, `OA_CLICKHOUSE_READ_MAX_MEMORY_USAGE`
     and `OA_CLICKHOUSE_READ_SPILL_BYTES` (ClickHouse; `2`, 600 MB, 250 MB);
     `IDENTIFY_LOOKUP_PORT`, `IDENTIFY_LOOKUP_HOSTNAME`,
     `IDENTIFY_LOOKUP_ALLOW_PUBLIC_URL`. Each service's example env and the
     Coolify and Dokploy blueprints list the ones that service reads.
   - **`BOT_RULESET_VERSION`**, if you set it yourself: set it to `2` or
     remove it.
   - **Mentions off:** set `MENTIONS_ENABLED=false` on the api as well as the
     worker (the Coolify blueprint does both).
7. **Polar:** give the access token `subscriptions:read`, subscribe the
   webhook to `subscription.created` and `subscription.updated` at least, and
   reconnect Polar to backfill history.
8. **Optional features, off until configured:** Google Search Console (Google
   OAuth client on the api and worker), cookie mode (per site, with a consent
   setup), server-side events and AI crawler tracking (a server ingest key per
   site; the worker then fetches vendors' published crawler IP ranges daily —
   `CRAWLER_RANGE_REFRESH_ENABLED=false` stops it). Email alerts need a mail
   transport (a relay stored in Account → Deployment, or `RESEND_API_KEY` /
   `SMTP_HOST` on the worker); without one, Telegram and webhook alerts still
   work and email alerts are recorded as not delivered.
9. **Backfills run themselves.** The `migrate` container fills
   `visitor_first_seen` from session history (`backfill-first-seen
--if-needed`, once, recorded in `backfill_ledger`); if you run migrations
   yourself, run it once after ClickHouse 0035. Every site's revenue
   attribution is replayed in the background in bounded chunks (watch
   `worker_revenue_attribution_replay`). Existing Polar connections have
   their stored subscription orders re-read once by the upgraded worker,
   within an hour of its start; only a 0.12.0 worker can complete that.
10. **API changes to read:** event names starting with `oa:` are refused
    except the tracker's own; a read that cannot apply a filter now answers
    `400 VALIDATION_FAILED` instead of ignoring it; ingest settings and
    tracker config carry `visitor_identity`. Revenue reads take `filters`
    (including `visitor_type`) instead of refusing it;
    `SubscriptionPurchaseKind` gains `trial`; the MCP `visitor` tool returns
    a profile; `READ_MAX_RANGE_DAYS` now holds the visitor reads on
    `/v1/read`.
11. **Old ClickHouse system logs** an existing install already wrote stay on
    disk; `infra/selfhost/clickhouse/config.d/small-host.xml` lists the
    `DROP` statements that free them.

12. **Start the 0.12.0 worker with the migrations.** Until it runs, site
    deletions are accepted and worked but cannot finish: an older worker's
    final step fails with `OA003` in its log. A deletion left that way for
    about an hour is marked failed with the site still `deleting`; delete the
    site again to resume it.

### Polar linking and revenue under a filter

Polar payments link to the visits that produced them with little or no setup,
a subscription's renewals stay with the source that brought the subscriber,
and revenue follows the dashboard's filters.

**Upgrade notes (revenue).**

1. **Migrations.** Postgres 0056 and ClickHouse 0034 run on the upgrade.
   - ClickHouse 0034 adds `revenue_events.checkout_reference` and
     `revenue_attributions.subscription_id` with a skip index. No new grant,
     so a restart is enough.
   - Postgres 0056 adds two columns to `revenue_attribution_state` and
     `revenue_credentials.renormalized_generation`. It enqueues nothing: the
     upgraded worker re-lists a Polar credential's stored subscription orders
     once, within an hour of start, and only a backfill run by a 0.12.0
     worker marks that done. It does **not** move any watermark.
2. **Attribution is recomputed in the background, in bounded steps.** The
   linking rules changed (attribution model 2), so every site's older payments
   are replayed under them: one chunk per attribution pass, oldest first, at
   most 31 days and 5,000 payments each. A site with three years of history
   takes about three dozen passes (roughly a minute apart); totals do not
   change while it runs, only which visit a payment is credited to. The
   ordinary attribution and the revenue rollup keep running beside it, and a
   chunk that fails is retried without holding them back. Watch
   `worker_revenue_attribution_replay` (labelled `outcome`): `chunk` while it
   walks, `completed` once per site, and a steady `failed` or `rewound` is
   worth a look (`rewound` means a worker from before this release is still
   running).
3. **Upgrade every worker.** A worker from before this release cannot finish
   or advance the replay, but while one is still running it recomputes recent
   payments under the old rules and the new workers correct them, so mixed
   versions cost repeated work until the old one is gone. `upgrade.sh`
   upgrades every service together.
4. **Upgrade the query gateway before or with the api**, as always: the api
   asks the gateway for operations and columns an older gateway does not have.
   Upgrade the collector before or with the tracker it serves: the tracker
   sends two reserved event names, `oa:purchase` and `oa:checkout`, which an
   older collector refuses.
5. **Two API behaviours change**, both below: revenue reads take `filters`
   instead of refusing it, and `SubscriptionPurchaseKind` gains `trial`.
6. **Nothing to do by hand.** To link Polar payments, a site owner sets a
   success URL with `checkout_id={CHECKOUT_ID}`, or passes `oa.checkoutRef()`
   into the checkout's metadata (see "Revenue from Polar" in SELF-HOSTING.md).

### Linking Polar payments

#### Added

- **Polar success pages link payments with no code.** For a site with
  Attributed revenue on, a page whose address carries Polar's `checkout_id`
  sends one `oa:purchase` signal with that id, and the order Polar creates
  carries the same id. The `@polar-sh/nextjs` Checkout handler adds the
  parameter by default; on a checkout you create or a checkout link, set the
  success URL to `…?checkout_id={CHECKOUT_ID}`.
  - It is a **linking signal, not a conversion**. `oa:purchase` and
    `oa:checkout` are left out of the custom-events report and of
    events-before-purchase, so a site that also sends its own purchase event
    sees each sale once.
  - A site that **redacts `checkout_id`** (redacted query keys) sends no
    `oa:purchase`, and the collector stores no id on one from an older
    bundle. `data-auto-purchase="false"` on the script tag turns the
    success-page link off outright.
  - `checkout_id` is removed from every page address and referrer, in the
    script and again in the collector, with Attributed revenue on or off.
- **`oa.checkoutRef()`** returns a checkout reference (`oa_` and a UUIDv7, one
  per page load: every call on a page returns the same value, so it is not a
  one-time token) and records it against the visitor as an `oa:checkout`
  signal. Put it in a Polar checkout's metadata as `oa_ref`, or in a checkout
  link's `reference_id`, and the payment links even when the buyer never
  reaches the success page. The Polar adapter reads only a value of exactly
  that shape. Tracker bundle: 9,931 → 10,168 bytes gzipped of 10,240.
- **Renewals keep the visitor who subscribed.** A subscription's later
  payments (renewals, plan changes, the first paid cycle after a trial) take
  the attribution of the payment that anchors the subscription: its earliest
  linked payment that has a visit, and failing that its earliest linked
  payment. Recurring revenue counts toward that payment's source, campaign
  and entry page. The transaction's `matched_via` reads `subscription` (a new
  value in the API's `RevenueMatchedVia`).
- A Polar order with no checkout of its own (a renewal, the first payment
  after a trial) carries the checkout that started its subscription, so the
  success-page link reaches it when no earlier payment can.
- **A trial is listed as a trial.** Polar writes a paid order of zero when a
  trial starts and bills the first real payment as a cycle when it ends. The
  trial's order is now purchase kind `trial` (not revenue, not a conversion)
  and the first paid cycle after it is `new`. Before, the trial start read as
  a new conversion worth nothing and the conversion as a renewal with no
  order or buyer. Later cycles, and the cycles of an old subscription whose
  first orders were never imported, stay renewals.

#### Changed

- **The signal that has a visit wins.** A payment can be named by more than
  one signal (the checkout reference, the success page, an identified
  customer). The matcher now takes the first one whose visitor has a visit at
  or before the payment, trying the checkout reference first because it was
  recorded on the browser that started the checkout. A success page opened on
  another device (a confirmation link on a phone) no longer wins with an
  empty journey that every renewal then inherited. When no signal has a visit
  the payment is still matched to its visitor, with no touch.
- **A checkout reference recorded days before the payment keeps linking.**
  The matcher looked for linking signals one day before the oldest payment it
  was reading, so a reference from a checkout started last week linked on the
  first pass and was lost on a later one. It now looks back the whole 30-day
  attribution window.
- **What is kept of a client reference.** A Polar `reference_id` that is not
  one of the script's own is your id for a person. It is stored as received
  in the payment record in Postgres only; ClickHouse now holds a site-scoped
  hash of it instead of the value. Rows projected before this release keep
  the raw value until the payment is next projected. The revenue docs said it
  is never stored raw; they now say exactly where it is.

#### Fixed

- **A fresh connect no longer strands its older payments.** When the first
  attribution pass ran before the backfill had been projected, it moved the
  watermark past the backfilled payments, and every one older than the 31-day
  rolling window stayed unattributed for good. The watermark now stops short
  of a payment the projection has not reached, and the replay repairs the
  sites it already happened to.
- **Large sites no longer fail an attribution pass on its id lists.** A pass
  over tens of thousands of payments bound more ids than one Postgres
  statement accepts and more than one ClickHouse request can carry, and a
  failed pass held the revenue rollup back with it. Id lists are now sent in
  slices.
- **A Polar id in `order_id` is no longer partly redacted.** Polar's ids are
  UUIDs, and about one in seven has nine digits in a row, which the
  digit-run rule redacted, in the collector and in the script. A whole UUID
  under `order_id` is now kept in both.

### Revenue follows the filters

#### Added

- **Revenue under a filter.** While a filter is on, revenue is the revenue of
  the visits it selects. The rule is one sentence and every read shares it:
  **a payment belongs to the visit it is attributed to at last touch, and a
  filtered revenue read counts the payments of the visits the filter
  selects.** So a filter on Germany is the revenue of payments made from a
  German visit, and a filter on the page `/pricing` the revenue of payments
  whose buying visit viewed it.
  - **The visit is found from the payment, however old it is.** A renewal is
    credited to the visit that started its subscription, months before the
    range, and it is filtered by that visit. A month's days add up to the
    month.
  - A refund or a dispute follows its charge, in its own period.
  - A payment the filter **cannot check** is left out and **counted**, never
    guessed in, in two kinds: with **no visit** (it matched no visitor, its
    attribution names no visit, or its visit was retracted), and
    **attributed but beyond the lookup reach** (a page, hostname, event or
    channel filter is answered from the range and the 31 days before it, so
    it cannot be checked for an older visit; a session-attribute filter has
    no reach).
  - **This is incomplete coverage, not a floor.** A payment left out would
    raise the figure and a refund or dispute left out would lower it, so
    they are counted and shown separately.
  - Lifetime value selects **customers** by the visit of their first payment;
    their later payments are still theirs.
  - Rates divide like by like: visitors, where a read reports them, are the
    visitors of the selected visits.
- **`meta.revenue.filter`** on every revenue response: `null` when the read
  was not filtered, otherwise `{ basis: "last_touch_visit", left_out,
left_out_unit, adjustments_left_out, outside_reach,
adjustments_outside_reach }`. `left_out` counts payments, or customers on the
  lifetime-value reads. The counts are for the exact range the read used.
- **On the overview**, the Revenue tile, its bars and sale markers on the
  chart, the Revenue card, the revenue on Sources and Entry pages rows and
  the most valuable traffic card all follow the chips, and print what was
  left out ("Incomplete: 3 payments not attributed, left out · 1 refund or
  dispute left out"). The "not filtered" badge is gone from them. Revenue per
  visitor is back in the chart tooltip under a filter, since both halves are
  now the same visits.
- **The Revenue page follows the filters too, and shows the chips.** Its
  totals, revenue by source, segments, lifetime value and transaction list
  are the payments of the visits the chips select. Subscriptions and the
  cohort grid cannot be filtered and wear a "whole site" badge while a filter
  is on. The overview Revenue card's "See all" list says it is the whole
  site's last 24 hours rather than the card's range and filters.
- **`filters` on the MCP revenue tools**: `revenue_summary`,
  `revenue_timeseries`, `revenue_by_source`, `events_before_purchase`,
  `revenue_segments`, `lifetime_value`, `lifetime_value_acquisition` and
  `lifetime_value_cohorts`.

#### Changed

- **Revenue reads take `filters` instead of refusing it.** `summary`,
  `timeseries`, `transactions`, `attribution`, `events-before-purchase`,
  `segments`, `lifetime-value`, `lifetime-value/acquisition` and
  `lifetime-value/cohorts`, under `/v1/sites/{site_id}/revenue/` and (all but
  `transactions`, which is not on that surface) `/v1/read/revenue/`. Until
  now each answered `400 VALIDATION_FAILED` "Revenue does not take a filter".
  A client that relied on that refusal now gets a filtered `200`.
- **A filtered revenue read covers at most 92 days** of money movements, like
  every filtered read, and a longer one is `400 RANGE_TOO_LARGE`. That is
  shorter than the same read unfiltered (ten years for `summary`,
  `timeseries`, `transactions` and lifetime value; 400 days for
  `attribution`), because a filter is answered from the payments and the
  visits rather than from the revenue rollup. Filtered lifetime-value cohorts
  are therefore about three months. Unfiltered reads issue the statements
  they always did, with the two exceptions under Fixed.
- **A filtered funnel's `buyers` and `revenue_minor`** count only the
  payments whose last-touch visit is one of the selected sessions. They used
  to count every attributed payment of a visitor who reached the step, from
  whichever visit.
- **Still refused, by name.** `revenue/subscriptions/summary` and
  `/timeseries` ("Subscriptions does not take a filter"): MRR is a running
  total over every subscription since it began, and the visit that began most
  of them is older than a filter can check. `revenue/transactions/{id}/journey`
  ("A transaction's journey does not take a filter"). Ad campaigns, as before:
  spend is the ad platform's, per campaign, and the card stays greyed.

#### Fixed

- **Events before purchase: the non-buyer baseline is counted, not
  subtracted.** It was the range's visitors less its payers, and a payer need
  not be a visitor of the range (a renewal, a purchase from a visit that
  began the day before), so the difference came out at zero or below and
  every `non_buyer_rate` went `null`. The gateway now counts the range's
  visitors who are not payers.
- **A filtered funnel with money on its steps resolves a channel filter over
  the 31 days its payments reach**, not the funnel's own day of lookback.
- **A renewal shows its visitor on the transactions list.** The lookup
  assumed a payment's visit began within 31 days before the range.
- **The most valuable traffic card uses about half the memory** on a busy
  site: its session read streams the fact table in order instead of holding
  five aggregate states per session. Same rows.

### Alerts

#### Added

- **Alerts** (Settings → Alerts). Per-site alerts, each on or off with its own
  options, delivered to the channels a site's owners and admins choose:
  - **Sales and subscriptions** — a new sale, subscription or trial, or a
    cancellation, with the amount, the plan and the source once attribution
    knows it (renewals and plan changes off by default). Owner-only.
  - **Tracking stopped** — no events for 6 hours (configurable) on a site that
    normally has them, and a message when they resume.
  - **Traffic spikes and drops** — an hour's visitors against the median of
    the same local hour over the previous four weeks, with a sensitivity and a
    minimum volume, and the spike's top referrer.
  - **Goals** — chosen custom events, conversions or `oa:` events, as they
    happen or once a day's count reaches a number (off until events are
    picked).
  - **Summaries** — weekly on Monday morning (daily optional) in the site's
    reporting timezone: visitors and the change, top sources and pages,
    revenue, new and churned MRR.
- **Channels:** Telegram (a private chat or a group, connected with a one-time
  `t.me` link), email (each owner or admin opts in for themselves) and a
  signed webhook (`X-OpenAnalytics-Signature`, HMAC-SHA256; deduplicate on the
  signed body's `delivery_id`). One incident sends one alert; a channel takes
  at most 30 an hour; failed deliveries are retried with backoff; every alert
  and each channel's delivery status is kept for 90 days and readable over MCP
  (`alert_history`). Revenue goes only to channels an owner allowed and, by
  email, only to owners; only an owner can change where a revenue-enabled
  webhook sends; an MCP client reads revenue alerts only with `revenue:read`.
  No alert carries anything about a visitor. Slack is still "coming soon".
- **Safe with several workers.** A rule's alerts and its read position are
  committed together; a delivery is claimed just before its own send and
  settled only by the worker holding the claim; one worker at a time polls
  Telegram. Email is authorized again, and its address read, when it is
  actually sent.

**Upgrade notes (alerts).** A minor release: it adds a migration and variables.

1. **Migrations.** Postgres 0057 runs on the upgrade: seven new `alert_*`
   tables and one widened CHECK on `deployment_settings` (milliseconds).
   Postgres 0058 and 0059 each build one index for the revenue alerts' scan,
   on `revenue_objects` and then `revenue_subscriptions`; each blocks writes
   (not reads) to that one table while it builds — seconds on most installs;
   with millions of stored charges, upgrade in a quiet hour. Additive;
   nothing is evaluated or sent until a site adds a channel.
2. **Set `APP_BASE_URL` on the worker** (the same value as on the api) so
   alerts link to the dashboard. The Coolify and Dokploy blueprints and
   `env/worker.env.example` now do; an existing `worker.env` needs the line
   added. Without it alerts carry no link.
3. **Telegram (optional):** create a bot with @BotFather and paste its token in
   Account → Deployment → Telegram alerts as the operator — or set
   `ALERTS_TELEGRAM_BOT_TOKEN` on the api and the worker (a stored token wins;
   the screen says which is in use). Needs `OA_CREDENTIAL_KEYRING` on the api
   and the worker, outbound HTTPS to `api.telegram.org`, and a bot with no
   webhook set. See SELF-HOSTING.md → Alerts.
4. **Email** uses the mail transport you already have (stored relay,
   `RESEND_API_KEY` or `SMTP_*`, and `EMAIL_FROM`).
5. Tracking, traffic, goal and summary alerts read ClickHouse on the worker's
   existing `CLICKHOUSE_MAINTENANCE_*` credential; no new grant. Without it,
   only the revenue alerts run.
6. Optional: `ALERTS_ENABLED=false` turns alerts off, and
   `ALERTS_WEBHOOK_ALLOW_PRIVATE_NETWORKS=true` lets webhooks reach your LAN
   (and plain `http`). Set either on the api **and** the worker.

### New and returning visitors

**Operator steps.**

1. **ClickHouse migration 0035 runs on the upgrade** (`visitor_first_seen` and
   its view over `session_facts_versions`). Additive. No new grant, so
   ClickHouse does not need recreating for it.
2. **History is filled for you** on a Compose, Coolify or Dokploy install: the
   migrate container runs `backfill-first-seen --if-needed` after the
   migrations. It fills each site under that site's finalizer lease and leaves
   out a site that is being deleted, so it is safe with the worker running.
   Once a fill has completed it is recorded in `backfill_ledger`, and every
   later start reads that one row and no session history. If it fails, or a
   site's lease was held by a finalizer run at that moment, the stack starts
   anyway, the log says `history fill backfill-first-seen failed or has a site
left`, and the next start comes back for it.
3. **If you run migrations yourself**, run it once after 0035, in the migrate
   image, with the migration credentials for both stores:
   `node apps/worker/dist/sessions/backfill-first-seen.js --dry-run` counts
   what it would write, and the same command without `--dry-run` writes it
   (`--site <uuid>` limits it to one site). It exits 2 when a site was left
   for later. Until it has run, every visitor the install already knew counts
   as new on their next visit. Run it again without `--if-needed` if a
   worker older than this release kept running after 0035 was applied: only
   this release's finalizer keeps the record exact when a session changes
   owner, and the plain run is what repairs anything the old one left.
4. **Upgrade the query gateway before or with the api**, as always: the api
   asks for two new gateway operations.
5. **Cookieless sites see mostly "Unknown".** That is the feature being honest,
   not a fault: turning on the first-party cookie (Settings → General) is what
   makes visitors recognisable, from that day on.
6. **One new setting, optional.** `QUERY_VISITOR_LOOKUP_MAX_CONCURRENCY`
   (query gateway, default `2`) is how many new-vs-returning reads run at
   once; the rest of a burst wait their turn inside the request's own timeout.
   Lower it to `1` if ClickHouse has under 2 GB and a site has more than a
   million sessions a quarter, raise it on a larger host. See Cost below.

#### Added

- **A New vs returning card on the overview.** Over the range, a visitor is
  **new** when their first visit ever to the site starts inside it and
  **returning** when they had a visit before it. "First visit ever" is read
  from a per-visitor first-seen record, not from the range, so a longer range
  does not change who is new. Each row shows its share, and on hover its
  visits, engagement and pages per visit.
- **A type belongs to a visitor, once.** It is decided over all of a visitor's
  sessions in the range and by nothing else, so every one of their sessions
  carries it, and another filter does not change it. A row of the card and
  the list its click opens are the same visitors and the same sessions.
- **Only recognisable visitors are classified.** A cookie-mode visitor or an
  identified user can be told apart across days. A cookieless visitor is a
  different id every day, so they are counted as **Unknown** and never guessed
  to be new; on a cookieless site the card says so and points at the
  first-party cookie setting. A cookie visitor who signs up is not new that
  day, and neither is a known user on a new browser: either identity seen
  before the range makes the visitor returning.
- **`visitor_type` is a filter on every filterable read**, with `is` and
  `is_not` over `new`, `returning` and `unknown`. Click a row of the card, or
  pick Visitor type in the Filter builder, and pages, sources, locations,
  devices, sessions, custom events, outbound links and funnels describe that
  group. It is relative to the range being read, so a comparison period is
  classified against its own start. Not accepted on a public share.
  - **Revenue follows it too.** A payment is typed by the visitor of the
    visit it is credited to (its last touch), against the range's start. A
    payment credited to a visit from before the range, such as a renewal of
    a subscription started months ago, is a returning visitor's when the
    visitor is recognisable, and unknown when not.
- **`GET /v1/sites/{site_id}/analytics/new-vs-returning`** and
  **`GET /v1/read/analytics/new-vs-returning`** (a private key may read it:
  counts only), and the MCP tool **`new_vs_returning`**, also offered to the
  assistant. Per type: visitors, sessions, engaged sessions and page views;
  `visits` reads the same sessions as first, repeat and unknown visits (a
  first visit is counted only when the filter set kept it); and
  `visitor_identity` says which identity mode the site is in. At most 92
  days, with or without filters (`RANGE_TOO_LARGE` past it), live data only.
- **`backfill-first-seen`**, a worker script
  (`apps/worker/dist/sessions/backfill-first-seen.js`), and
  `visitor_first_seen` as a site deletion target (a deleted site's first-seen
  rows go with it). The fill is a reconcile: it writes what the session facts
  hold and the record does not, retracts what the facts no longer vouch for,
  and writes nothing on a second run.
- **The first-seen record can take a sighting back.** It holds one row per
  identity and session, last version wins, so a session that is retracted or
  changes owner stops dating the visitor it left, and the record always
  agrees with a rebuild from the session facts. The finalizer writes a
  tombstone before a session changes owner, which is what lets a view keep it.

#### Cost

Measured on a synthetic cookie-mode site: 3.6M sessions of history, 1.2M of
them in the last 92 days (742k visitors), and a first-seen record of 4.2M rows
for 1.36M identities (189 MiB on disk). ClickHouse 26.3 in a 1.5 GB container
with the small-host config, warm, best of three:

| Read                                  | 7 days        | 30 days        | 92 days        |
| ------------------------------------- | ------------- | -------------- | -------------- |
| New vs returning                      | 0.10 s, 63 MB | 0.25 s, 169 MB | 0.66 s, 413 MB |
| New vs returning, with a filter       | 0.13 s, 69 MB | 0.30 s, 174 MB | 1.3 s, 427 MB  |
| Sessions filtered by `visitor_type`   | 0.15 s, 72 MB | 0.29 s, 182 MB | 0.78 s, 318 MB |
| Sessions filtered by country (before) | 0.04 s, 24 MB | 0.07 s, 62 MB  | 0.81 s, 99 MB  |

The last row is an existing filtered read, for scale. A filter set that does
not name `visitor_type` leaves the lookup closed: that read touched the session
facts and not one first-seen row.

- **A read that does name it reads the site's first-seen rows once**, three
  narrow columns, whatever the range: the record is keyed by a hash, so even a
  one-day range touches most of it. That was 0.1 to 0.2 s here and is linear
  in the site's sessions by recognisable visitors.
- **Memory is the window's visitors, not the site's.** At 92 days one such read
  peaks near 400 MB, and on the 1.5 GB container two at once fit and four did
  not. That is what `QUERY_VISITOR_LOOKUP_MAX_CONCURRENCY` is for: a dashboard
  filtered by visitor type asks for a dozen reads together, and they now run
  two at a time instead of all at once.
- **The view adds a row per session of a recognisable visitor to every fact
  insert.** On 400 inserts of 500 rows, all cookie visitors, that was about
  3 ms an insert (roughly +60% on a workload that is nothing but tiny fact
  inserts; the finalizer makes one such insert per site every five minutes).
  A cookieless site with no `identify()` writes no row at all.
- **The history fill** took 5.0 s for the 3.6M sessions, a repeat run that
  finds nothing to do 2.2 s, and a start after it completed 16 ms.

### Visitor search and profiles

**Upgrade notes (visitor search and profiles).**

1. **Give the collector the api's public query-signing key** if you want to
   search visitors by your own user id. The Coolify and Dokploy blueprints and
   `docker-compose.keys.yml` mount it (the gateway's key volume, read-only); a
   plain Compose install whose `docker-compose.override.yml` predates this
   release needs a `collector:` block with the same `QUERY_SIGNING_PUBLIC_KEY`
   as the `gateway:` block (`generate-secrets.sh` now writes it). Without it
   only that one search answers `503`; everything else works.
2. **The api reaches that lookup on the collector's internal port, 8086,
   never through the public collector URL.** The lookup has a listener of its
   own (`IDENTIFY_LOOKUP_PORT`, default `8086`) that no proxy routes to; the
   collector's public port answers `404` for `/internal/*`. Every blueprint
   and `docker-compose.yml` now set `COLLECTOR_INTERNAL_URL:
http://collector:8086` on the api — redeploy from the new blueprint (and
   for Dokploy, re-import or re-apply the template: its Caddyfile refuses
   `/internal/*` too). **If you set `COLLECTOR_INTERNAL_URL` by hand, change
   `:8083` to `:8086`.** The api no longer falls back to `COLLECTOR_BASE_URL`:
   unset, user-id search answers `503`. A proxy of your own in front of the
   collector (nginx, a CDN) should refuse `/internal/*` as
   `infra/selfhost/nginx.conf.example` now does, and must not route to 8086.
   On a bare host with a public address, bind the listener to the private
   interface with `IDENTIFY_LOOKUP_HOSTNAME`.
3. **Upgrade the collector with the api**, as `upgrade.sh` does: the api's
   user-id search calls a collector route this release adds.
4. **`READ_MAX_RANGE_DAYS` now holds the visitor reads on `/v1/read` too**,
   default `days` included: under a ceiling below 90, a profile needs an
   explicit narrower `days`.
5. **MCP:** the `visitor` tool now returns the visitor's profile (`hash`,
   `days` up to 92) instead of the hours-deep trail, and `visitor_search` is
   new. No migration.

#### Added

- **A Visitors tab.** Find a visitor by the ID your site passes to
  `identify()` or by visitor ID, or browse everyone, signed-in visitors, or
  (owners) visitors with revenue — over 7, 30 or 90 days, paged, and narrowed
  by the overview's filters when they are on.
- **Visitor profiles.** Identity (signed in or not, first and last seen,
  latest country, device, browser and OS — never an IP), acquisition (first
  referrer, tags, entry page, channel), every session with its pages and
  events, tracker events in words ("Scrolled 75% of the page", "Clicked a link
  to …"), and goals. A profile includes every other visitor ID the same
  `identify()` user was seen under; a cookieless ID without `identify()` is one
  UTC day, and the profile says so. A visitor ID that signed in as more than
  one of your users (a shared device, or cookieless visitors behind one
  network) is marked as shared and never merged with any of them; opened from
  a user-id search, it follows only the user you searched for.
- **Money on a profile, owner-only:** lifetime value to date (every
  attributed charge, however many), the newest 200 attributed payments and up
  to 50 subscriptions behind them, each list saying when it was cut. On `/v1/read` and
  MCP only the summed lifetime value travels, to an owner whose token carries
  `revenue:read`.
- **API:** `POST /v1/sites/{site_id}/analytics/visitors/search` and
  `GET /v1/sites/{site_id}/analytics/visitor-profile`, and the same two on
  `/v1/read` for a person's credential (a site API key gets `403`). Search is a
  `POST` so a user id is never in a URL; it is hashed on the collector — the api
  still never holds `ANONYMOUS_IDENTITY_SECRET` — and never stored or logged.
- **MCP:** `visitor_search`; `visitor` returns the profile. Neither reaches the
  in-app assistant.
- **Order and checkout references never leave in a read.** A profile's events,
  a custom event's sample properties and its property breakdown drop
  `order_id`, checkout, payment and reference ids, `oa_*` keys and checkout
  references — for every reader, stored rows included — and an event
  definition that declares its properties is an allowlist on all three. They
  are still stored, for attribution. The sample properties and the breakdown
  showed `order_id` before this release.
- The realtime board's visitor card and a transaction's journey link to the
  visitor's profile.

### First-party proxy

#### Added

- **Serve the tracker through your own domain.** A site can serve `oa.js` and
  forward its requests from a path on its own origin (default `/_o/s.js`,
  `/_o/v1/…`), so content blockers that match analytics hosts, generic path
  and file-name patterns, or third-party beacons (EasyPrivacy's
  `*$ping,third-party`, which today drops every cross-site heartbeat and
  page-exit flush) no longer stop it. Settings › Installation and the new docs
  page _Serve OpenAnalytics through your own domain_ print the proxy for
  Next.js, a Cloudflare Worker, nginx and Caddy, and mint its key. The tracker
  is unchanged: it learns the path from `data-collector`.
- **The collector believes a proxy's forwarded visitor address under a key of
  the same site.** `X-OA-Client-IP` is used for geo, rate limits, the
  cookieless visitor hash and IP exclusions only with a live `server_ingest`
  key of that site in `X-OA-Proxy-Key`, and only when the address is one bare
  IP, used in its canonical spelling; otherwise the connecting address is used
  as before. New metric `collector_proxy_forwarded{outcome}`.
- **A proxy-only key grant, `ingest:proxy`.** A `server_ingest` key can be
  minted with `scopes: ["ingest:proxy"]` (the Installation tab does), which
  vouches for a proxy and nothing else: `/v1/server/events` and
  `/v1/server/crawler-hits` answer it with `403` (`proxy_only_key`). Keys
  minted before keep `ingest:write`, unchanged.
- **The proxy snippets send the key only where it is read, and only to the
  collector.** Each forwards its four paths with one method each, sends the
  key and visitor address only with the two ingest POSTs, verifies the
  collector's certificate (nginx: `proxy_ssl_verify on`), never follows a
  redirect, bounds the request body at the collector's batch limit and
  forwards and returns only allowlisted headers. They are printed only for a
  configured https collector.
- **A CI smoke test checks every tracker URL against the real blocklists** —
  EasyList, EasyPrivacy, uBlock Origin's filters and privacy list, AdGuard
  Tracking Protection, as the list sets uBlock Origin, Adblock Plus and AdGuard
  load them — as a third party, on a same-site subdomain, at a site's root and
  behind the proxy (`node scripts/blocklist-check.mjs`). A surviving rule that
  names a path or file name of ours fails the build. None does today; no path
  was renamed. It is a compatibility check with a matcher for the network-rule
  subset of the filter syntax, not a guarantee that no blocker stops the
  tracker.

**Upgrade notes (first-party proxy).** No migration, no new setting, nothing
to do on upgrade. The proxy is opt-in per site, and a collector that receives
no proxy headers behaves exactly as before.

### Dashboard

#### Added

- **Funnels follow the filters.** The Funnels screen reads the same filter
  set as the overview: the same Filter button, the same chips in the tab
  bar's tray, the same `filters` value in the URL, which now survives moving
  between the two screens. Opening a funnel computes it over the filtered
  visits only, and the funnel says which filter it was read through. A
  filtered funnel the api refuses shows the refusal with a way to clear the
  filters, like the overview's filtered cards. Revenue, which follows the
  filters too as of this release, is the third such screen: its chips, its
  `filters` in the URL and Back and Forward behave as on the other two.
- **Pinned date ranges.** The range menu's ranges can be pinned, per user
  and per site: pinned ranges lead the menu in your own order, and "Pinned
  only" folds the rest behind a "More". From the keyboard, the arrow keys walk
  the menu, P pins or unpins a range and Alt+↑/↓ moves a pinned one, and a
  screen reader hears what each did. On a touchscreen the pin buttons are
  always shown. Pins are kept in the browser, per site rather than per
  address, so renaming a site keeps them and a second browser starts with
  none.

#### Fixed

- **Funnels use the picked date range.** A funnel was computed over the last
  30 days whatever the range said, and its modal said "Last 30 days". The
  Funnels screen now has the overview's range picker and timezone pill,
  shares the picked range with the overview (moving between the two keeps
  it), and recomputes when the range or the timezone changes. A funnel covers
  at most 92 days, so a longer range offers the last 90 days instead of
  sending a request the api would refuse.
- **Back and Forward bring the filters back.** Walking the browser history
  back to a filtered overview or funnels view now restores that view's
  filters, instead of keeping the chips of the page you left while the
  address said otherwise.
- **Even cohort columns.** The month columns of the Revenue page's cohort
  table are all the same width; the recent months, empty in most rows, no
  longer come out narrower than the full ones. A figure too long for its
  column is shown compact ("€1.2M"), with the exact amount on hover.

### Images, ClickHouse and mentions

#### Added

- **`backend`, one slim image for all six backend services.** ~107 MB of
  app instead of six ~1 GB images that share no layers; the Coolify blueprint
  runs it, selecting each service with `APP_MAIN`. The release fails if it
  cannot resolve an import the same release's full `api` image resolves.

#### Changed

- **ClickHouse ships a small-host server policy.** No server-wide profiler,
  none of the diagnostic `system.*_log` tables nothing reads, `query_log` and
  `text_log` kept for seven days, a 256 MiB mark cache. Stock, an idle install
  grew 7.8 GB of system logs in six weeks and spent up to half a core merging
  them. The Coolify blueprint's ClickHouse healthcheck is HTTP `/ping` every
  30 s instead of a `clickhouse-client` process every 10 s, and ClickHouse and
  Postgres have memory caps there.
- **Mentions disappear from the dashboard when the install turns them off.**
  The api now reads `MENTIONS_ENABLED` too and reports it as `available` on
  the mention settings. With it `false`, the Mentions tab and settings panel
  are hidden and turning watching on for a site is refused with
  `mentions_unavailable`, instead of a screen that never fills. The Coolify
  blueprint turns mentions off: fxtwitter's search, which the poller depends
  on, answers 503 to every query.

#### Removed

- `infra/hermes/`, the perierhq fork's own host profile.

### Polar subscriptions and lifetime value

**Upgrade notes (Polar connections only).** No migration and no new setting.
Three things an operator may have to do, all in Polar and in Settings ›
Integrations, none on the server:

1. **Token scope.** The Polar Organization Access Token now needs
   `subscriptions:read` beside `orders:read` and `refunds:read`. A token
   without it keeps syncing and labelling payments; the worker logs
   `revenue_lifecycle_sync_failed` (`reason: unauthorized`) and does not mark
   the connection degraded, and subscriptions then come from webhooks alone.
2. **Webhook events.** If the Polar endpoint is subscribed narrowly, add
   `subscription.created` and `subscription.updated` at least (the full list
   is in the Integrations panel and in SELF-HOSTING.md under "Revenue from
   Polar"). An endpoint subscribed to every event needs no change: the
   subscription events were already being received and ignored.
3. **History.** An existing connection labels payments from its next sync
   onwards and within the sync window, and lists only subscriptions started or
   canceled inside it. To label every past payment and load every existing
   subscription, disconnect Polar and connect it again: a disconnect keeps the
   revenue history, and the new connection runs the full backfill. It has a new
   webhook address, so update the Polar endpoint and paste its secret again.

#### Added

- **Polar subscriptions: MRR, churn, and new vs renewal.** A Polar connection
  now reads subscriptions as well as orders and refunds, from webhooks and
  from the scheduled sync. The Subscriptions card and the
  `subscription_summary` / `subscription_timeseries` reads (API and MCP) work
  for a Polar site: MRR at both ends of a range, new, expansion, contraction
  and churned MRR, active and trialing counts, trial conversions and
  cancellations scheduled or undone. Each Polar payment gets a
  `purchase_kind` (`new`, `renewal`, `plan_change`, `one_off`) from the
  order's own billing reason.
- The Integrations panel shows Polar's scopes and webhook events when
  connecting Polar.
- **Customer lifetime value (Stripe and Polar).** A new card on the Revenue
  page, three reads on the API (`GET /v1/sites/{site_id}/revenue/lifetime-value`,
  `…/lifetime-value/acquisition`, `…/lifetime-value/cohorts`, and the same
  three under `/v1/read/revenue/`, owner-only with `revenue:read`) and three
  MCP tools (`lifetime_value`, `lifetime_value_by_acquisition`,
  `lifetime_value_cohorts`). It takes the customers whose first payment fell
  in the range and reports what they have paid since, up to now: average and
  median lifetime value, orders per customer, average lifetime, and for
  subscribers the MRR still coming in and the share who churned. Lifetime
  value is realised revenue to date (charges minus refunds and disputes,
  renewals included, before fees), never a projection. The acquisition read
  groups those customers by the first touch of their first payment: channel,
  referrer, UTM source, medium or campaign, entry page, country or device,
  with the customer count beside every average, the average also smoothed
  toward the site's own (k = 10 customers) and a confidence band. The cohort
  read is cumulative revenue per customer by first-purchase month, in the
  site's timezone, for up to 24 months. Counts and sums only: no customer
  identifier is returned anywhere. No migration and no setting.

#### Changed

- **Polar renewals and plan changes are revenue, not conversions.** For a
  Polar site, revenue by source, revenue segments and events before purchase
  now count only new subscriptions and one-off purchases as orders and
  buyers, as they already did for Stripe. A site with
  recurring Polar revenue will see fewer orders and a lower conversion rate
  than before for the same payments; revenue totals do not change.
- **A renewal is not a funnel buyer (Stripe and Polar).** A funnel step's
  `buyers` now counts visitors with a new subscription or a one-off purchase
  in the range. A visitor whose only payment in the range was a renewal or a
  plan change used to count; they no longer do. The step's `revenue_minor`
  still includes every attributed payment, so it can be above zero where
  `buyers` is zero. Funnels on sites with recurring revenue will show fewer
  buyers than before.
- Polar `subscription.*` webhook events are stored and settle `processed`.
  They used to be acknowledged as `ignored`.

#### Fixed

- The Integrations panel showed Stripe's permission list and key format to
  somebody connecting Polar.

#### Known limits

- MRR is list price, as for Stripe: discounts are not subtracted, metered
  usage is not included, and for tax-inclusive Polar prices it includes the
  tax. A paused Polar subscription counts as active with zero MRR.
- Without a webhook, a plan, seat or pause change on a subscription older
  than the sync window is not seen until a reconnect.
- The Polar subscription code was written from Polar's published API
  description (version 2026-10) and its open-source server, and has not been
  run against a live Polar organization.
- Lifetime value leaves out payments with no customer at all (a guest
  checkout without a provider customer), and customers whose earliest payment
  on record is a renewal or plan change, who were paying before the history
  the install holds. Both are counted in the response's `excluded` block.
  Reconnecting a provider loads its full history.
- Lifetime value reads every payment the site has ever had on each call
  (cached like every analytics read), because a first payment is only first
  against everything before it. A first-touch session that started more than
  92 days before the range reads as an unknown country and device.

### Google Search Console

**Upgrade notes.** Postgres migration 0053 adds one table
(`search_console_connections`) and one row trigger on `site_members`, which
does nothing until a connection exists, and ClickHouse migration 0032 adds one
table (`search_console_rows`); neither changes a column or a row that exists,
and both apply with the usual `./upgrade.sh`. Search Console stays **off** until you set it up,
and nothing is sent to Google until an owner connects. To turn it on:

1. In Google Cloud, enable the Google Search Console API, configure the OAuth
   consent screen with the `webmasters.readonly` scope, and create a Web
   application OAuth client with the redirect URI
   `{AUTH_BASE_URL}/v1/marketing/search-console/oauth/callback`.
2. **Publish the app** (or use the Internal user type): a Google app left in
   Testing with External users issues tokens that expire after seven days,
   and every connection then stops a week after it is made.
   SELF-HOSTING.md, Google Search Console, has the details.
3. Set `GOOGLE_SEARCH_CONSOLE_CLIENT_ID` and
   `GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET` in **both** `env/api.env` and
   `env/worker.env` (`OA_CREDENTIAL_KEYRING` must be set too), and restart
   the api and the worker.
4. **Recreate the ClickHouse container** (`docker compose up -d
--force-recreate --no-deps clickhouse`) so `oa_ingest` gets INSERT and
   SELECT on `search_console_rows`; a restart does not re-render the grants.
   Until then the sync logs `search_console_sync_store_failed` and retries.
   On an install whose ClickHouse image is built from another repository's
   entrypoint, that image must carry the two grant lines first.

Once an owner connects, the api and the worker make outbound HTTPS requests to
`oauth2.googleapis.com` and `www.googleapis.com`.

#### Added

- **Google Search Console.** A site's owner connects a Google account
  (Settings → Integrations → Google Search Console: OAuth, read-only scope)
  and picks the Search Console property that is the site; the matching one is
  preselected. The worker reads Search Analytics day by day into ClickHouse:
  per-day totals, queries, pages, query-and-page pairs, countries and devices,
  sixteen months back and then every day, waiting for Google's final data
  (two to three days behind) and backing off on Google's quotas. A new
  overview card shows top queries, top pages and landing pages with clicks,
  impressions, CTR and average position, date-range and compare aware; the
  landing pages sit beside the site's own entry visitors and, for the owner,
  last-touch revenue. When Google stops accepting a connection (revoked, or
  seven days old on an app in Testing) syncing stops, the card says so, and
  the settings panel explains why and offers Reconnect, which keeps the
  property and the history already read. The refresh token is stored
  encrypted and never returned or logged. New routes under
  `/v1/sites/{site_id}/marketing/search-console/` (`connection`, `authorize`,
  `properties`, `report`, `landing-pages`), the OAuth callback
  `/v1/marketing/search-console/oauth/callback`,
  `/v1/read/search-console/report` and `/landing-pages`, and the
  `search_console` and `search_console_landing_pages` MCP tools under
  `analytics:read`.

### Server-side events and AI crawler tracking

**Upgrade notes. Read these before upgrading.**

1. **Recreate the ClickHouse container, do not restart it.** ClickHouse
   migration 0033 adds `crawler_hits` and `crawler_hits_15m`, and the worker
   needs `INSERT` and `SELECT` on `crawler_hits`. On the Docker Compose profile
   the grant is rendered when the container starts
   (`infra/selfhost/clickhouse/oa-entrypoint.sh`), so after the upgrade run
   `docker compose up -d --force-recreate clickhouse`. Until then a batch that
   carries crawler hits fails its insert and is retried; visitor events are
   not affected, and nothing is lost.
2. **Upgrade the collector and the worker together.** Crawler hits travel on
   the same queue as events. A worker older than this release does not know
   the payload and drops it as invalid, so a new collector in front of an old
   worker loses crawler hits (never visitor events). `upgrade.sh` already
   upgrades both.
3. **If you set `BOT_RULESET_VERSION` yourself, set it to `2` or remove it.**
   The bot ruleset is now version 2, and a service refuses to start when the
   variable names a version the build does not ship. It is unset in the
   shipped examples, so most installs do nothing.
4. **The worker makes new outbound requests, once a site uses the feature.**
   When any site has a server ingest key, the worker fetches the address
   ranges AI vendors publish for their crawlers: one anonymous `GET` per file
   per day to `openai.com`, `claude.com`, `www.perplexity.ai`,
   `developers.google.com`, `www.bing.com`, `search.developer.apple.com`,
   `amzndevresources.com`, `mistral.ai`, `duckduckgo.com` and
   `index.commoncrawl.org`. Nothing about a site or a visitor is sent. Set
   `CRAWLER_RANGE_REFRESH_ENABLED=false` in `env/worker.env` to stop it;
   crawler hits are then recorded with the verdict `unknown`.

Postgres migration 0054 widens the `api_keys.type` check to admit
`server_ingest` and adds `crawler_ip_ranges`; it changes no existing row and is
safe to run ahead of the code. Nothing to do by hand.

#### Added

- **Server-side events.** `POST /v1/server/events` on the collector takes page
  views and custom events from a site's own backend: batched (100 per
  request), idempotent on a caller-chosen `event_id` (an order number works; a
  retry answers `duplicate`, a reused id with different content answers `409`),
  and run through the same validation, rate ceilings, bot filter, exclusions
  and queue as tracker events. A backend may forward the visitor's user agent,
  address, URL, referrer and an opaque `visitor_id`. The forwarded address is
  used for geography, exclusions and the anonymous visitor hash and then
  dropped; it is never stored or logged.
- **A third API key type, `server_ingest`** (`oa_ik_…`, scope `ingest:write`).
  A secret, shown once, minted under Settings → API keys. It is accepted on the
  two `/v1/server/*` routes and on no read endpoint; the tracking key and read
  keys are not accepted in its place. Like a site-held read key, it is flagged
  for rotation rather than revoked when the member who created it leaves.
- **AI crawler tracking.** `POST /v1/server/crawler-hits` takes the requests AI
  crawlers made to a site, as the site's server or edge saw them. Each hit is
  classified against a directory of documented crawlers (company, product and
  purpose: answer, index, train or other), and where the vendor publishes its
  crawlers' address ranges the hit is marked verified or unverified. Only that
  verdict is stored, never the address or the user-agent string. Hits are a
  table of their own and never part of any visitor figure.
- **An AI crawlers card on the overview**, with AI answers / Indexing /
  Training tabs and their counts, hits over time per crawler, the crawler list
  with company icons, the most-crawled pages, and each page's crawler hits
  beside the visitors the same company's assistant sent. Verified and
  unverifiable hits are shown by default; spoofed hits are counted separately
  and can be shown instead. The empty state carries the setup steps.
- **Drop-in senders** in `docs/crawlers/`: one dependency-free file for a
  Next.js middleware or proxy, and a Cloudflare Worker example. Both report
  after the response and never throw.
- **Reads.** `GET /v1/sites/{site_id}/analytics/crawlers`, `…/crawlers/pages`
  and `…/crawlers/referrals`, the same three under `/v1/read/analytics/` for a
  read key or an OAuth token with `analytics:read`, and three MCP tools:
  `ai_crawlers`, `ai_crawled_pages` and `ai_crawled_vs_referred`.

#### Changed

- **The bot filter is ruleset version 2.** Every crawler in the new directory
  is now also filtered out of visitor analytics. Version 1 already caught most
  of them through its generic `…bot` rule, but not user-triggered fetchers
  whose names end in `-User` or `-Agent` (`Claude-User`, `Amzn-User`,
  `MistralAI-User`, `Google-Agent`, `Google-GeminiNotebook`). None of those
  runs the tracker, so no existing number changes; it matters for server-side
  events, where a site forwards every request's user agent.
- **`/v1/read` refuses a tracking key or a server ingest key by its prefix**,
  before any lookup. Both were already refused; this only makes it cheaper.

### Filters on every dimension

**Upgrade notes: none for filters.** No migration, no new environment variable
and no backfill: every filter dimension reads a column the session facts and
raw events already carry. Deploy the query gateway before (or with) the API —
the API asks for operations only the new gateway registers.

#### Added

- **Filters on every dimension, with is / is not / contains / does not
  contain.** A filter can now name the source, channel, any UTM tag (source,
  medium, campaign, term, content), country, city, device, browser, OS, entry
  page, exit page, a page viewed, a hostname viewed, or a custom event fired —
  optionally with one property condition (`event is signup where plan = pro`).
  Values within one filter are OR, filters combine with AND, up to 10 filters
  (4 of them on page, hostname and event together) and 20 values each.
- **The rule is unchanged and now covers pages and events: a filter selects
  sessions, and the report shows everything those sessions did.** `page is
/pricing` is the sessions that viewed `/pricing` at least once, with every
  other page they viewed still listed. `page is not /pricing` is the sessions
  that **never** viewed it. `contains` is a case-insensitive substring; `%` and
  `_` in a value are ordinary characters.
- **More reports take a filter:** session totals (bounce rate, visit
  duration), custom events, a custom event's property breakdown and funnels,
  on the dashboard, `/v1/sites/{site_id}/analytics/*`, `/v1/read/analytics/*`
  and the MCP tools. The overview, chart, comparison, pages, sources,
  referring pages, locations and devices reports already did.
- **A Filter button on the overview, and Alt-click to exclude.** Clicking a
  breakdown row still keeps the visits that match it; Alt-click (Option-click)
  now leaves them out instead. The Filter button beside the date range builds
  what a row cannot say: a value that is not on screen, `contains`, a second
  page the same visit must have viewed, an event with a property. Rows of
  every cut are now filter doors — pages, entry and exit pages, channels,
  campaigns, UTM source and medium, browsers, operating systems and custom
  events, as well as sources, countries, cities and devices.
- **Bounce rate and average visit follow the filter.** Those two tiles, their
  comparison and their chart lines used to go blank while a filter was on.
- **Cards a filter cannot reach say so.** Revenue, most valuable traffic, ad
  campaigns, AI crawlers, Google Search Console, web vitals and realtime are
  marked "not filtered" while a filter is on, and web vitals and realtime grey
  out.
- **A public share can be filtered by what it publishes.** A share accepts a
  filter on a dimension only when its owner has opted in to the surface that
  shows that dimension (sources, geography, devices or pages), and never by
  city or by custom event.

#### Changed

- **The filter operators are `is`, `is_not`, `contains` and `not_contains`.**
  `eq` and `in` are still read, as `is`, so a link or an integration written
  before this release keeps working.
- **A filter is refused where it cannot be applied, never ignored.** Web
  vitals, every revenue read (subscriptions and lifetime value included), ad
  campaigns, the AI crawler reports, Google Search Console, the recent-visitor
  feed and a visitor trail answer `400 VALIDATION_FAILED` to a `filters`
  parameter. Web vitals, custom events and ad campaigns used to ignore one. The realtime stream takes no parameters
  and stays unfiltered.
- **Under a filter the custom-events report's `last_seen_at`,
  `sample_page_path` and `sample_properties` are `null`**: a sample is stored
  per event name with no session in it.
- A filter value may be 256 characters (was 128), and all the values of one
  request together at most 4096.

#### Known limits

- A filtered read still covers at most 92 days and live data only.
- A `channel` filter is refused over a range with more than 1000 distinct
  source / UTM-source / UTM-medium combinations; filter by source instead.
- There is no region dimension: the pipeline stores a country and a city.

### Cookie mode, outbound links and scroll goals

**Upgrade notes.** Apply Postgres migration 0055 (it was 0053 on the branch
that introduced it; it is renumbered after Search Console's 0053 and server
ingest's 0054) with the normal upgrade and
rebuild the tracker alongside the services. No backfill, ClickHouse migration
or new secret is needed. Strict API clients should accept `visitor_identity`
on ingest settings and tracker config, and `anonymous_stable` on revenue
journeys. To opt in, follow [the consent setup](SELF-HOSTING.md#visitor-identity)
and select **First-party cookie** in Settings → General → Visitor identity.

The Outbound links read needs no migration and no new setting: it uses the
custom-event property rollup that migration 0030 already built.

**Event names starting with `oa:` are now refused** (in any case), except the
ones the tracker emits itself: `oa:outbound_link`, `oa:scroll_25`,
`oa:scroll_50`, `oa:scroll_75` and `oa:scroll_100`. A server-side or custom
client that sends another `oa:` name gets `400` for that batch, as for any
invalid name. Rename the event if you use one.

#### Added

- **Optional first-party visitor identity.** Consenting browsers can keep the
  same site-scoped pseudonym across days for visitor counts, funnels, realtime
  and first-touch attribution. Existing sites remain cookieless.
- **Outbound links.** A new card on the overview lists the sites visitors
  left for by a link, ranked by visitors, and its See all list opens each
  host onto the pages they went to. It follows the filter chips like the
  other breakdowns (filtered, it covers at most 92 days). The same read is
  `GET /v1/sites/{site_id}/analytics/outbound-links`,
  `GET /v1/read/analytics/outbound-links` (a person's credential, like the
  custom-event reads; a site API key gets `403`) and the MCP tool
  `outbound_links`. A click is the reserved custom event `oa:outbound_link`,
  so it also counts as a goal and a funnel step.
- **The collector stores an outbound click as host and path only.** The host
  is spelled like a referrer (`www.` and the port dropped); the path loses
  its query string, fragment and `;` parameters, and any segment shaped like
  a token, an email address or a long number becomes `[redacted]`. It has
  its own pass because the generic property rule stores any long value that
  mixes letters and digits as `[redacted]` whole, which is most URLs; every
  other event keeps that rule. The read redacts again on the way out.
- **The tracker records outbound-link clicks** — any way of following a link
  to another site, middle clicks and new tabs included — and sends each one
  at once so navigation cannot lose it. Only host and path leave the browser.
  `data-outbound-links="false"` on the script tag turns it off.
- **Scroll goals.** `data-oa-scroll="pricing_seen"` on an element sends that
  custom event once per pageview when the element is in view, with
  `data-oa-scroll-threshold` (default `0.5`), `data-oa-scroll-delay` (ms,
  default none) and `data-oa-prop-*` properties.
- **Scroll depth**, opt-in with `data-scroll-depth` on the script tag:
  `oa:scroll_25`, `oa:scroll_50`, `oa:scroll_75` and `oa:scroll_100`, once
  each per pageview.
- The tracker refuses `oa:` names from `oa.track()`, `oa.conversion()` and
  `data-oa-event`, so a site's events cannot collide with its own.
- The Custom events card names the tracker's own events in words
  ("Outbound link click", "Scrolled 50%").
- **Server-side events join cookie-mode visitors.** On a site in cookie mode, a
  server event whose `visitor_id` is the tracker's own token (the value of the
  `oa_v_<tracking key>` cookie, forwarded by the site's backend) is stored
  under the same visitor as that browser's tracker events, on any day and
  from any address, and its `session_id` bridges the same way. The token is
  hashed like the browser's and never stored. Any other `visitor_id`, and any
  on a cookieless site, keeps today's cookieless derivation.
- **Outbound links take every filter.** The Outbound links card, read and MCP
  tool accept every filter the other breakdowns do (a channel, the UTM tags,
  page, hostname, event with a property, is / is not / contains / does not
  contain), under the same 92-day cap; a channel is resolved to the range's
  entry sources first, as on every other card. An `event` filter can name the
  tracker's own events, `oa:outbound_link` (with a property such as
  `host = github.com`) or `oa:scroll_50`, and its chip reads in words
  ("Scrolled 50%"), as the Custom events row it came from does.

### Fixes before release

Found in review of the release candidate, in features this release adds.

#### Changed

- **The Revenue tab is back for site owners.** “See all” on the overview
  Revenue card opens it with the same date range and filters. Gross and net
  revenue share a chart above subscriptions, with separate views for sources,
  visitor segments, customer lifetime value and transactions. The last 24
  hours of paying visitors are under Transactions.
- **Switch sections inside an overview card’s “See all”.** Move between
  Devices, Browsers and OS, for example, without closing the list. The same
  tabs work for pages, sources, locations, Search Console and AI crawlers.
  Search longer lists, rank locations, technology and AI referrals by views
  or visitors, and change the order of campaigns and search results. Long
  names and the figures beside them have room on a phone.
- **Web vitals shows the spread for each device.** See the full metric names,
  good thresholds and shares of good, needs-improvement and poor samples
  alongside the percentiles. Pick a device to see just its measurements.
- **The overview chart, reworked after review in the browser.** The revenue
  bars are one green in both views, round at every corner whatever parts they
  stack, and fade at the plot's ends like the lines. Hovering dims the lines
  and bars alike and lights the day under the cursor at full strength, with
  the days either side halfway, crossfading as the cursor moves; it no longer
  keeps everything left of the cursor bright. The first and last days sit half
  a day in from the card's edges, so a day's point, bar and note marker centre
  on it there too. A left-hand axis gives the traffic counts. The dates have
  room under the bars, with the hovered day's pill on their line. A note opens
  on click, not hover, so it no longer fights the chart's tooltip.
- **A list's hover highlight is one element under every row.** It lived in
  the hovered row and glided there from the last one, so moving down painted
  it over the row being left; and once it stayed put it was left behind when
  a row expanded. It now sits under all the rows and follows its row when
  rows above it open, close or move, including when one click closes the
  open row above and opens another.
- **Every list of rows lights up with the same gliding highlight.** The
  Custom events, Web vitals and Paying visitors "See all" lists, the pages
  under an expanded source or outbound link, and the Visitors, Realtime and
  Funnels lists lit each row up on its own, instantly, or not at all. They
  now share the one highlight that slides between rows and fades, grey on
  the white pages.

- **The tracker's gzip budget is 10,752 B (10.5 KiB), up from 10,240.** The
  bundle is 10,262 B gzipped on the Node version in `.nvmrc` after the consent
  and scroll fixes below; a newer Node compresses it about 40 bytes smaller,
  so the budget is measured on the pinned one.
- **A Google Search Console connection belongs to the owner who connected
  it.** The stored grant can read every property that person's Google account
  can read, so only they list the account's properties and pick or change the
  site's; another owner sees the status (`authorized_by_you: false`) and can
  disconnect, or connect their own Google account, which replaces the grant.
  `GET .../search-console/properties` and `PUT .../search-console/connection`
  answer `403` to an owner who did not connect. When the owner who connected
  is removed, demoted, replaced by a successor or deletes their account, the
  connection and its token are deleted in the same transaction and another
  owner connects again to resume. The token is deleted here, not revoked at
  Google. Postgres 0053 carries this (`authorized_by_user_id` and a trigger on
  `site_members`); nothing to do by hand.

- **Person-level revenue reads are never cached.** The revenue transaction
  list and a transaction's journey answer `Cache-Control: private, no-store`,
  as the visitor reads already did, and the MCP endpoint keeps that policy on
  the envelope it wraps a visitor read in.

- **A filter or funnel step may not compare against a linking hint.** A
  filter `where` condition or a funnel step condition on an order, checkout,
  payment, invoice, subscription, customer or reference id — or on a value
  that is a checkout reference — is refused with `400 VALIDATION_FAILED`,
  naming the property and never the value. Output already hid these; a
  predicate could still find which visitor matched a known order. A funnel
  saved before 0.12.0 with such a step answers 400 until edited.
- **Site deletion targets: 86 → 87** (`alert_email_outbox`).
- **A dashboard read has a ceiling in ClickHouse.** The `oa_read` profile
  carried an execution time and a row cap and nothing else, so one read was
  bounded only by the container. It now has 2 threads, 600 MB of memory, and
  GROUP BY / ORDER BY state that moves to disk past 250 MB
  (`OA_CLICKHOUSE_READ_MAX_THREADS`, `OA_CLICKHOUSE_READ_MAX_MEMORY_USAGE`,
  `OA_CLICKHOUSE_READ_SPILL_BYTES` on the ClickHouse container). A read that
  needs more fails alone (`503` on that card, code 241 in ClickHouse's log)
  instead of the kernel killing the server. Takes a container **recreate**,
  which the upgrade is. Raise them on a host with more than 2 GB for
  ClickHouse.
- **Visitor search, profiles and funnels run two at a time.** They and
  lifetime value under a filter aggregate the raw events of their whole
  range, and ran behind the door limit alone (16). The gateway now gives them
  their own limit, `QUERY_HEAVY_MAX_CONCURRENCY` (default `2`), and queues the
  rest inside the request's timeout, as it does new-vs-returning reads.
- **A dashboard page no longer sheds its own reads at the query gateway.**
  `QUERY_MAX_CONCURRENCY` defaults to `64`, up from `16`: one Overview load
  asks for about 33 reads at once and a Revenue filter change for 24. A read
  whose browser request was dropped (a filter changed) now stops in the api,
  the gateway and ClickHouse and frees its slot; a read waiting for its
  admission class no longer holds a door slot; and the api retries a shed
  read twice, with jittered backoff, inside its deadline. An install that set
  `QUERY_MAX_CONCURRENCY` keeps its value.
- **A filtered read holds one table of sessions, however many page and
  event clauses it has.** Tying each event to the visit it happened in (see
  Fixed, below) built a hash table of every session of the window per clause,
  and one more for the report's own events, none of which can move to disk.
  Under the `oa_read` ceiling (2 threads, 600 MB), on 2.36M events and 550,000
  sessions over 90 days, one page clause was refused with code 241 on the
  overview, the visitor search, a funnel and events before purchase, and two
  clauses on every filtered read measured. All clauses now share one pass over
  the events and one join, keyed on a 16-byte hash of the session id the
  browser sent, and both joins hold only the sessions an answer can depend
  on. The same reads: 139 MiB for one page clause on the overview, 181 MiB
  for four, 207 MiB on the visitor search, 311 MiB for purchase population
  with four; lifetime value with a page clause 2,036 ms to 355 ms. The answers
  are the same rows. What it costs: a read with a single page or event clause
  on a small site is up to 80 ms slower (332 ms against 258 ms for purchase
  population on 257,000 events), because the events are scanned twice.
  Still refused at that size: a visitor search under a clause that matches
  nearly every event of a quarter (a hostname every page is on), which needs
  about 770 MiB. Narrow the range, or raise
  `OA_CLICKHOUSE_READ_MAX_MEMORY_USAGE`. No migration and nothing to do by
  hand. `tests/migration/query-gateway-rich-filter-memory.test.ts` holds the
  reads to a memory budget in CI and measures any other size
  (`OA_BENCH_SESSIONS`).
- **An idle worker asks Postgres less.** The alert delivery loop, the
  Telegram connect poller and the subscription projection asked at a fixed
  interval whether there was anything to do. They now wait longer after each
  turn that found nothing. Measured over five minutes on a worker with one
  site, one alert channel and nothing to do: 1,163 statements before, 891
  after; the four loops this touches went from 330 to 59. What it costs: a
  **Send test**, another worker's alert or a retry can wait up to 30 seconds
  for an idle worker (an alert the worker itself records still goes at
  once); connecting a Telegram chat starts within 15 seconds; the first
  subscription movement after a quiet spell reaches the dashboard within two
  minutes instead of thirty seconds.
- **The revenue alert rule of a site with no payment provider reads
  nothing.** It asks once every five minutes whether a provider has been
  connected, where it read both fact tables every minute and wrote its state
  every five. The first sale alert after connecting can be five minutes late;
  nothing in between is skipped.
- **The dashboard's dropdowns and date pickers are its own.** The eight native
  selects (the filter builder, funnel window, alert sensitivity and summary
  hour, reporting currency, widget surface and window, excluded countries)
  are the house select, and Filter by and the country picker are searchable.
  A chart note's time and an import's cutover day are picked in the app's
  calendar, with a typed 24-hour time for the note. The values stored are
  the same; nothing to do by hand.

- **The overview chart's refunds and notes look like the rest of it.** A day
  with refunds is one revenue bar: the kept revenue solid, the refunded part
  continuing on top in a light green behind a dashed outline. A note is the
  app's flag icon, centred on its day, and on a stem like a mention's face.
- **A day's revenue bar splits new from recurring.** From the bottom up: new
  revenue (one-off purchases and first subscription payments) in the solid
  green, recurring revenue (renewals and plan changes) in a lighter green,
  then the refunded part. The bar is as tall as before; the tooltip prints
  New, Recurring, Refunded and Fees under net. The revenue timeseries
  (`/v1/sites/{site_id}/revenue/timeseries` and `/v1/read`) gains
  `recurring_gross_minor` per bucket, by the same purchase-kind rule as
  revenue by source's `recurring_revenue_minor`, following the filters; it
  is `null` on a range over 400 days or when its read failed.
- **The overview chart no longer marks sales.** The revenue bars are the
  money; a sale's face on most days crowded them and led nowhere. Mentions
  and notes stay.
- **A day's notes read first in its popover.** One quiet line names the day
  and what it holds ("Wed, Nov 18 · 1 note"); each note is its author's
  initials, name and time, then the text at reading size, with a hairline
  between notes. Edit and delete are a pencil and a trash at the end of the
  note's line, shown on hover or focus and always on a touch screen; delete
  asks "Delete this note?" in place. "Add note" is a full-width button under
  the notes.

#### Fixed

- **The tab bar's label no longer shows two names at once.** On an install
  with no OpenAI key the AI button's label, "Add an OpenAI key in Settings",
  is wider than the old label used to slide, so moving to More left
  "…n Settings" over "More", and moving back left "More" inside it. The old
  label now slides further than the widest one.

- **The chart tooltip slides to the other side of the cursor.** Near the
  chart's right edge it moves left of the cursor, and the switch re-created
  the panel, so it blinked out and grew back in. The same panel now slides
  across on the follow spring.

- **A request its caller abandoned is not a server error.** Changing a
  filter stops the old reads, and the api answered each with a 503, logged
  `request_failed` with a stack and counted it in `http_errors`, so ordinary
  filter clicks read as a 5xx rate. It now answers 499 (client closed
  request), logs one `request_abandoned` info line and counts no error.

- **A note saved now shows on today's bucket.** The chart's markers and
  revenue stopped at the traffic read's `as_of`, a few minutes behind the
  clock, so a note saved at the current minute fell just after it and was
  dropped from the bucket the chart already drew. They now run to the end of
  the last drawn bucket; anything past it is still left out.

- **Hovering a note popover on the overview chart no longer throws the
  crosshair back to the chart's first day.**
- **A saved note always says where it went.** A note saved for a day the
  chart did not show used to vanish without a word. Now, after adding a note
  (from the legend or a day's popover) or moving one: if the chart draws its
  moment, its marker rings once (still, and fading, under reduced motion);
  if not, a notice under the legend says so ("Saved for Nov 18, outside this
  range") with a button for the smallest range that shows it ("Show last 30
  days"). It also says when the note is after the chart's latest data, or
  when notes are hidden on the chart, with "Show notes".
- **An unsigned request to the collector's identify lookup logs one line.**
  It was logged as `request_failed` with the error's stack; it is now a
  warning, `identify_lookup_refused`, with its `code` and `reason`.
- **The OpenAPI document says a webhook channel needs its secret.**
  `CreateAlertChannelRequest` marked only `kind` required, while the api
  refuses a webhook without `url` or `signing_secret`. It is now one schema
  per kind, chosen by `kind`; the api's behaviour is unchanged.
- **A revenue alert is dated by the payment.** A sale, renewal or new
  subscription alert, a trial and a cancellation carried the time the worker
  evaluated it — minutes after the payment, while it waited for the invoice
  and source — in the alert feed and the webhook's `occurred_at`. They now
  carry the payment's, the trial's or the cancellation's own time.
- **Crawler hits are verified from the first minutes of a fresh install.**
  The worker fetched the vendors' address ranges up to an hour after the
  first server ingest key was created, and the collector reloaded them up to
  five minutes later; every crawler hit in between was recorded `unknown`
  for good. The worker now notices the first key within a minute, and a
  collector holding no ranges looks again every 30 seconds.
- **Revenue by source names a source once.** `facebook.com` and
  `l.facebook.com`, or `reddit.com` and `old.reddit.com`, were two rows both
  labelled Facebook or Reddit, each with part of the money. Revenue by source
  and lifetime value by referrer now fold a source's hosts into one row, as
  the Sources card does, under the host that earned the most.
- **Hovering a breakdown row no longer flickers.** The white highlight and the
  row's bar answered two different hovers (React state and CSS `:hover`), so
  crossing the gap between rows or leaving the list showed one without the
  other, and the highlight vanished instead of fading. Both now follow one
  state and fade together, and the bar is a thin line under the row instead
  of a fill behind it, so the white highlight is the row's only background
  and no bar changes colour as it glides past.
- **A visitor profile shows a Polar payment as paid.** Its badge took only
  Stripe's word for money that moved (`succeeded`); a Polar order says
  `paid`, and was drawn as a grey, not-yet-settled payment.
- **An application reads revenue only when its authorization carries
  `revenue:read`.** The Search Console landing pages on
  `/v1/sites/{site_id}/marketing/search-console/landing-pages` open to an
  OAuth grant under `analytics:read` and filled the revenue column from the
  owner's role alone. Revenue beside an analytics read now needs the owner
  role **and** the scope on every door (the dashboard routes a grant can
  reach, `/v1/read` and the MCP tools); without the scope the column is `null`
  with `revenue_available: false`.
- **Google Search Console cannot write a deleted site's rows back.** A site
  deleted while the worker was syncing another one could have its rows
  purged before the worker reached it, and the rows written then stayed. The
  sync now takes the site's lease around every insert, the one a deletion
  holds while it purges, and asks first whether the site and connection are
  still live; a sync in progress stops at the next insert.
- **A page or event filter selects the visit it happened in.** A tab left
  open and returned to after half an hour is two visits under one client
  session id. A filter for a page viewed on the second visit selected the
  first too, "did not view" excluded both, and a filtered report counted the
  events of every visit that shared the id. Events are now tied to the visit
  running when they happened, in every filtered report, funnel, the visitor
  search and events before purchase.
- **Search Console landing pages show the revenue of the pages Google
  returned.** Revenue was read as the site's own top 500 entry pages and
  joined afterwards, so a page outside that list showed `0` whatever it sold.
- **Comparing one page's queries no longer shows a rising query as new.**
  The previous period was read as its own top N; it is read for the queries
  the current period returned, as the other Search Console reports are.
- **A Search Console day that Google now returns nothing for reads as
  empty.** A re-read with no rows wrote nothing, so the rows of the read
  before it kept being reported.

- **A trial's start is not a payment in lifetime value.** The zero-value
  order Polar writes when a trial starts was read as the customer's first
  payment: a trial started in March and converted in April made a March
  customer with two orders and no April acquisition. It is now no first
  payment, order, paying month or guest payment.
- **A visitor profile names a trial's start order a trial**, not a one-off
  sale, and the MCP subscriptions tool lists `trial` among its purchase
  kinds.
- **Alert email is never reported sent when it was not.** With no mail
  transport configured, an alert email is not handed to the log transport
  and recorded as delivered: it ends **failed** with `email_not_configured`,
  in the history and on the channel, and the Email row under Settings →
  Alerts says email is not set up on this install. Alert email still queued
  when `ALERTS_ENABLED=false` is set is not sent; it ends **not sent** with
  `alerts_disabled`.
- **Linking hints stay out of property reads in more spellings.** A key that
  runs the words together (`orderid`, `checkoutsessionid`) is dropped like
  `order_id`, and a value is dropped when a checkout reference appears
  anywhere in it (a note, a thank-you URL), not only as the whole value.
- **A rate limit during the first Polar sync no longer leaves MRR short for
  good.** A subscription read that failed transiently let the backfill finish,
  and the reconcile sweep never reads subscriptions older than its window; the
  backfill now retries (honouring `Retry-After`) until the subscriptions are
  read, and the sweep backs off without marking the connection synced.
- **The revenue cards never show a previous range's figures as the current
  one's.** A failed read for a new range or filter shows an error instead of
  the old totals, MRR or chart; a slow transaction list for an old filter no
  longer replaces or extends the new one; Most valuable traffic on the Revenue
  page follows the filter chips; and a pending Visitors "Load more" no longer
  holds or overwrites another selection's list.
- **The subscriptions card says when MRR leaves subscriptions out** because
  their currency had no usable rate.
- **The Search Console property picker asks Google once.** A failed property
  read was re-sent on every render; it now shows the error with Try again (or,
  for a `403`, why not), and a failed or empty list offers Reconnect and
  Disconnect.
- **Hostname exclusions apply to crawler hits from the recommended helper.**
  `docs/crawlers/openanalytics-crawlers.ts` sent only the path; it now sends
  the URL without its query string. A sender that posts a bare `path` gets no
  hostname exclusion.
- **Checkout linking respects consent at the time of checkout.** Granting
  consent later cannot replay an earlier confirmation page or checkout
  reference. Withdrawing consent drops links still waiting for site settings.
- **Completed scroll goals no longer cancel a site's own timer** when a
  single-page app changes routes or the tracker stops.
- **Scroll tracking does less work.** Depth checks share one document height
  per frame and stop at 100%. New scroll goals are found in inserted elements
  without rescanning the page.

- **Deleting a site removes its alert emails** from the shared outbox,
  queued and sent, and an alert in flight when the deletion starts queues
  nothing.
- **A deletion started or partly worked by a pre-0.12.0 api or worker is
  completed and redone by the 0.12.0 worker** before the site is marked
  deleted: missing targets are added, untrusted completions reopened, and an
  older worker can no longer mark the request completed (Postgres 0060).
- **The Polar re-list can no longer be consumed by an older worker** with
  the old adapter; only a 0.12.0 backfill marks it done.
- **Alerts' revenue indexes build outside the alerts migration**, so
  `sites` and `site_members` are no longer locked while they build.

- **The revenue alerts' lookups use an index.** Every charge an alert rule
  read was matched to its invoice by scanning every invoice of the site, and
  every subscription found its product name by walking the site's charges.
  Postgres 0061–0063 add the three indexes: on 5,000 invoices a page of 100
  charges went from 44.6 ms and 499,900 discarded rows to 0.9 ms.
- **The first-seen fill on upgrade no longer re-reads what it just wrote.**
  It compared each month against every row the site already had, so a long
  history was quadratic. A month the table holds nothing for is now written
  straight from the session facts: a 400k-session site over eight months read
  2.68M rows before and 0.91M after, for the same rows. Its statements also
  keep to 600 MB and spill past 240 MB, instead of 1 GB.
- **Opening a visitor profile reads the identify rows once, not five times**
  (967,958 rows read before on 200k events, 200,000 after, the same answer).
- **A projected batch of subscriptions or invoices is marked in one
  statement** instead of up to 500.
- **A failed read no longer makes a dashboard card disappear.** The
  Subscriptions card and "Most valuable traffic" hid themselves on any failed
  read, so a shed `503` looked like a site with no subscriptions or no
  provider. They now keep their frame with the error and Try again; the
  Subscriptions card asks a retryable failure again once by itself first. A
  `403` or `404` still hides them.
- **The transaction list says what a row is.** A trial's zero-value start
  order read "€0.00 Charge · paid"; it reads "Trial started". A refund row
  showed the provider's object id; it names the refunded product when that
  charge is in the list ("Refund of …") and says "Refund" when it is not.
- **Funnel steps name the tracker's own events in words.** A step on
  `oa:purchase` read as its reserved name; it reads "Returned from a
  checkout", as in a visitor profile, and `oa:checkout`, `oa:outbound_link`
  and `oa:scroll_*` likewise, in the readings and the editor's suggestions.
- **The account menu has no Billing row on a self-hosted install.** It led to
  an Account tab that only the hosted build has; the row now shows only where
  that tab exists.
- **Two visitors in one list no longer share a generated name.** The names
  were 256 (16 adjectives by 16 animals), so a list of fifty nearly always
  held a pair; they are now 4,096, and two visitors who still share one in a
  list each get a short tag from their own id ("Wandering Ibis · K3"). Names
  stay fixed per visitor id, but every visitor's name changes once with this
  release.
- **"New vs returning" says how it counts.** Its rows count visitors with a
  visit starting in the range, a visit with no page view included, while
  Visitors counts who viewed a page, so "Returning 700" can sit beside 698
  Visitors under that filter. The ⓘ now says so; the numbers are unchanged.

## [0.11.1] - 2026-11-23 (perierhq fork)

**Upgrade notes: none.** Run `OA_IMAGE_REPO=ghcr.io/perierhq/openanalytics
./upgrade.sh --to v0.11.1` from the `v0.11.1` checkout.

### Fixed

- **The Meta Ads card works with content blockers.** Its API paths contained
  `/ads/`, which browser ad and content blockers drop before the request is
  sent, so the card always showed an error for most visitors. The routes are
  now `/v1/sites/{site_id}/marketing/meta/connection` and
  `/v1/sites/{site_id}/marketing/campaigns`; the `/ads/` paths keep working for
  server-side clients and are deprecated.

## [0.11.0] - 2026-11-23 (perierhq fork)

New: channels and referring pages on the Sources card, Meta Ads spend and ROAS
per campaign, and the most valuable traffic by segment. The Coolify and Dokploy
blueprints now follow the fork's releases.

**Upgrade notes.** Run `OA_IMAGE_REPO=ghcr.io/perierhq/openanalytics
./upgrade.sh --to v0.11.0` from the `v0.11.0` checkout.

Postgres migration 0052 adds two tables for Meta Ads (the ad account
connection and the daily spend per campaign) and changes nothing that exists;
nothing to do by hand. No new setting: Meta Ads uses the existing
`OA_CREDENTIAL_KEYRING`, and it stays off for every site until the site's owner
connects an ad account. Once one is connected, the worker and the API make
outbound HTTPS requests to `graph.facebook.com`.

**Coolify and Dokploy installs.** The blueprints now pull the fork's images
(`ghcr.io/perierhq/openanalytics`) at `v0.11.0` by default. An install created
from an earlier blueprint keeps pulling `v0.8.0` from OpenLabs' registry until
you set `OA_IMAGE_REPO=ghcr.io/perierhq/openanalytics` and
`OA_IMAGE_TAG=v0.11.0` in its Environment tab and redeploy.

**API clients.** `SourceRow` has a new required `channel` field; a client that
validates responses with `additionalProperties: false` must update.

### Added

- **Channels on the Sources card.** A Channels cut groups visits into Paid,
  Email, Affiliate, AI, Organic search, Social, Referral and Direct, each with
  its own mark. The server decides the channel from each source's referrer
  and utm tags, so every sources row of the dashboard, `/v1/read` and the MCP
  `top_sources` tool now carries a `channel` field, and `group_by=channel`
  returns one row per channel. The AI referrals card counts the same visits
  the Channels cut calls AI. An ad click with only a click id and no utm tag
  counts as Organic search or Social, because the sources data does not keep
  click ids; tag ad links with a paid `utm_medium` to count them as Paid.
  Channels show no revenue.
- **Referring pages.** In the Referrers list under See all, a site that sent
  visits from a particular page opens to show those pages, without their
  query string, for ranges up to 92 days. Also at
  `GET /v1/sites/{site_id}/analytics/sources/referrer-paths`,
  `GET /v1/read/analytics/sources/referrer-paths` and the MCP
  `referrer_paths` tool. Each page is shown without its query string,
  fragment or `;` parameters, and a path segment shaped like a token or an
  email address is shown as `[redacted]`.

- **Meta Ads spend and ROAS per campaign.** A site's owner connects a Meta ad
  account with a System User token that has `ads_read` (Settings →
  Integrations → Meta Ads). The worker reads daily spend per campaign every
  six hours, 90 days back on the first sync (resumable if Meta throttles it),
  and the overview gets an Ad campaigns card with spend, revenue and ROAS per
  campaign, sortable by spend or ROAS. Revenue is last-touch revenue whose `utm_campaign` matches the
  campaign's name or id, case-insensitively. Spend is converted to the
  reporting currency at each day's ECB rate; without a rate, ROAS shows a dash
  and says why. The token is stored encrypted and never returned. New routes
  `GET/PUT/DELETE /v1/sites/{site_id}/ads/meta/connection` (owner-only,
  session only) and `GET /v1/sites/{site_id}/ads/campaigns` (owner-only), and
  an `ads_campaigns` MCP tool under `revenue:read`.

- **Most valuable traffic.** For a site's owner with revenue connected, visitor
  segments, one per source (referrer domain, Direct for none), country and
  device, ranked by what a visit is worth: conversion rate, average order
  value (over the orders whose currency converted) and value per visitor over
  the range, from new subscriptions and one-off purchases at the last touch.
  Small segments are pulled toward the site's average (an additive prior worth
  200 visitors) so a handful of visits can't look like a sure thing; both raw
  and smoothed figures are returned, the list is sorted by smoothed value per
  visitor, and each segment carries a low, medium or high confidence band,
  whose edges the response states and the card's ⓘ explains. A buyer counts only when their last
  visit was in the range, so every buyer is one of the visitors the rate
  divides by; those whose last visit came earlier are counted separately.
  Segments under 20 visitors are left out and counted (with only one, the
  smallest shown segment is left out too), and under 10 attributed buyers the
  answer is `insufficient_data` with the counts. Segment-level only: no
  visitor is scored. A "Most valuable traffic" card on the overview shows the top five,
  the Revenue page the full sortable table. Read it at
  `GET /v1/sites/{site_id}/revenue/segments`, `GET /v1/read/revenue/segments`
  (`revenue:read`, owners only) and the MCP tool `revenue_segments`, which the
  assistant also gets. Ranges of at most 92 days. No migration and no new
  setting.

### Changed

- **The Coolify and Dokploy blueprints follow the fork's releases.** They were
  still pinned to upstream `v0.8.0`, so a platform install missed every release
  since. They now default to `ghcr.io/perierhq/openanalytics` at `v0.11.0`, the
  Dokploy import blob is regenerated, and `meta.json` and the guides link to
  this repository.

- **AI referrals.** The AI referrals card now counts exactly the visits the
  Channels cut calls AI. A visit from an assistant whose link is also tagged
  paid, email or affiliate (`utm_medium=cpc`, `newsletter`, `partner`, …) is
  counted under that channel instead and no longer appears on the AI card, and
  an assistant's subdomains (`www.perplexity.ai`, `labs.perplexity.ai`) now
  count as that assistant.
- **`SourceRow` has a new required `channel` field** on
  `/v1/sites/{site_id}/analytics/sources`, `/v1/read/analytics/sources`, the
  public share and the MCP `top_sources` tool. A client that validates
  responses against the previous schema with `additionalProperties: false`
  rejects the new field and must update to the new schema.

## [0.10.1] - 2026-11-22 (perierhq fork)

**Upgrade notes: none.** Dashboard only; no migration and no new setting. Run
`OA_IMAGE_REPO=ghcr.io/perierhq/openanalytics ./upgrade.sh --to v0.10.1` from
the `v0.10.1` checkout.

### Changed

- **Chart markers sit on the line.** Sales, mentions and notes are pinned to
  their day's point on the chart's line with a thin stem, and follow whichever
  metric the chart shows, instead of a row along the bottom. Busy charts show
  small icons on the line without stems, opened with a click rather than on
  hover so they stay out of the way while scrubbing.

## [0.10.0] - 2026-11-22 (perierhq fork)

New on the overview: X mentions, sales, buyer faces and notes on the chart,
revenue bars, previous-period comparison with chartable tiles, bars behind
breakdown rows, and server-side exclusions.

**Upgrade notes.** Run `OA_IMAGE_REPO=ghcr.io/perierhq/openanalytics
./upgrade.sh --to v0.10.0` from the `v0.10.0` checkout. Migrations run on their
own with the rest, all additive:

Postgres migration 0048 adds two tables for X mentions and changes nothing
that exists. It runs with the usual `pnpm run migrate:postgres`; there is
nothing to do by hand.

Postgres migration 0049 adds one table, for the profile pictures of mention
authors, and changes nothing that exists; nothing to do by hand.

Postgres migration 0050 adds one table, for chart notes, and changes nothing
that exists; nothing to do by hand. Existing `analytics:read` grants (MCP
clients, the CLI) can now read the text of a site's chart notes and their
authors' display names. Writing notes needs the new `notes:write` scope, which
no existing grant has, so an MCP client has to connect again before it can
add, edit or delete notes.

Postgres migration 0051 adds four empty list columns to `site_ingest_settings`,
for exclusions, and changes nothing that exists; nothing to do by hand.

Mention watching is off for every site until an owner or admin turns it on. The
worker's new settings all have defaults: `MENTIONS_X_API_URL` (default
`https://api.fxtwitter.com`; point it at your own fxtwitter), `MENTIONS_ENABLED`
(`false` stops mention polling for the whole install) and
`MENTIONS_POLL_MINUTES` (default 60). Mention author pictures load in the
dashboard when the dashboard and the API are on the same site, as
`SELF-HOSTING.md` describes.

### Added

- **Revenue on the overview chart.** For owners with a payment provider
  connected, net revenue per day (or hour) is drawn as bars on their own axis
  behind the visitors line, with refunds as a dashed outline so they never read
  as income. The day tooltip is now sectioned: traffic, then revenue (net,
  gross, refunds, revenue per visitor), then that day's sales, mentions and
  notes. Hovering dims everything to the right of the cursor, and the axis pill
  says how long ago the hovered day was.

- **Bars behind breakdown rows.** Every breakdown card (pages, sources,
  countries, devices, AI referrals, custom events, their "See all" lists and the
  public share board) draws a proportional bar behind each row. For owners, the
  Sources card and Entry pages show each row's revenue, credited to the last
  source before the purchase, can sort by it, and add a Revenue column to "See
  all"; the row tooltip gives revenue per visitor and buyers.

- **Compare and chartable tiles on the overview.** A Compare toggle next to the
  range picker shows the previous period on every tile (as a change chip and the
  previous value; bounce rate in points) and as dashed lines on the chart. Each
  tile, Visitors, Pageviews, Bounce rate, Avg. visit and Revenue (owners), now
  switches the chart to that metric. Both are kept in the URL (`?compare=1`,
  `?metric=`). The public share board is unchanged.

- **Exclusions.** An owner or admin can stop counting visits from IP addresses
  or ranges (an office, their own devices), page paths (`/admin/*`), countries
  and hostnames (a staging site; `*.example.com` covers its subdomains), in
  Settings › General. The collector drops matching events before they are
  queued, so they appear in no report, in no usage count and not in Realtime.
  `POST /v1/events` answers an excluded event as it answers the same event
  counted: a retry is a `duplicate`, a changed body under the same `event_id`
  is a `409`, and a queue outage is a `503`. For that, the collector keeps a
  payload hash and a time for each excluded event, under a hashed key, for the
  dedup window (`INGEST_DEDUP_TTL_DAYS`); it never keeps the address or the
  payload. What still differs: a request made only of excluded events can
  answer faster, and an excluded heartbeat is a `204` even while the realtime
  store is down. Hostnames are stored in their ASCII form (`bücher.de` becomes
  `xn--bcher-kva.de`), country codes must name a country (`XX` and `T1` are
  refused), an IPv6 range that covers `::ffff:0:0/96` is refused because IPv6
  rules never match IPv4 visitors, and a path takes at most 10 `*`. A change applies
  once the collector's ingest-config cache refreshes
  (`INGEST_CONFIG_CACHE_TTL_SECONDS`, 30 seconds by default). The lists are
  `exclusions` on `GET`/`PATCH /v1/sites/{site_id}/ingest-settings`; a `PATCH`
  replaces all four. They are never part of the public tracker config.
  Address exclusions use the same client address as geo, so they need the
  trusted proxy headers `SELF-HOSTING.md` describes; country exclusions need a
  country source, and `exclusions_country_active` says whether this install's
  GeoIP database has resolved one in the last seven days. A country taken from
  a platform header does not count toward it, because the collector cannot
  tell a proxy's header from a visitor's, so behind such a platform it can read
  `false` while country exclusions apply. Dropped events are counted in
  `collector_events_excluded`, by reason only (`ip`, `country`, `hostname`,
  `path`).

- **X mentions.** An owner or admin can turn on mention watching for a site.
  The worker then searches X for the site's domain and up to five extra terms
  through an fxtwitter-compatible service, and stores the public posts it finds
  (`GET /v1/sites/{site_id}/mentions`, and the `list_mentions` MCP tool). It is
  off for every site until someone turns it on, because it sends the domain and
  the terms to that service; nothing about visitors is sent.
  `MENTIONS_X_API_URL` points it at your own fxtwitter, `MENTIONS_ENABLED=false`
  stops it for the whole install, and `MENTIONS_POLL_MINUTES` (default 60) sets
  how often each site is searched.

- **Mention author pictures.** The mentions list shows each author's profile
  picture. The worker downloads the small version from `pbs.twimg.com` (once a
  week at most per author), stores it in Postgres, and the API serves it at
  `GET /v1/sites/{site_id}/mentions/avatars/{platform}/{handle}`; each
  mention's `author.avatar_url` points there. Viewers' browsers never contact X.

- **Sales and mentions on the overview chart.** Days with sales or mentions get
  a marker under the chart; opening one lists that day's sales (owners only,
  since revenue is owner-only) and posts. A legend above the chart hides
  either kind. The new Mentions tab lists every post in the period, and the
  Integrations settings turn watching on and set the terms. Author pictures
  are not loaded from X, so viewing the dashboard sends nothing to X. Sales
  show the buyer's generated face, the same one the realtime views use. For
  that, each item of `GET /v1/sites/{site_id}/revenue/transactions` has a new
  `visitor` field: the anonymous id the buyer had in the purchase's last-touch
  session, the same id the visitor surfaces show, for drawing the same
  generated face. It rotates daily; two charges share it only when they share
  a last-touch session. Null when the charge matched no visitor. Never the
  `identify()` hash.

- **Notes on the overview chart.** Owners and admins can pin a short note
  (up to 280 characters) to a moment on the chart, such as a launch or a
  pricing change, with "Add note" beside the chart's legend or from a
  marker's popover. Every member sees notes as a small flag under the chart,
  in the popover with the author's name and time, and as a line in the day
  tooltip; the legend hides them like sales and mentions. Owners and admins
  edit and delete them in the popover. The API is
  `GET`/`POST /v1/sites/{site_id}/notes` and
  `PATCH`/`DELETE /v1/sites/{site_id}/notes/{note_id}`; a note names its
  author by display name only. MCP gains `list_notes` (`analytics:read`) and
  `create_note`, `update_note` and `delete_note` under the new `notes:write`
  scope. `delete_note` is the one MCP tool that deletes something, so it is
  marked destructive and clients ask before running it. Deleting a site
  deletes its notes.

### Changed

- **`compare=true` uses an equal-length previous window for a period still in
  progress.** The overview, timeseries and revenue summary reads used to set an
  unfinished range against the whole period before it, so at 09:00 "today"
  was compared with all of yesterday. The previous period now starts where it
  did and is cut at the same point the current one has reached by
  `meta.freshness.as_of` (rounded up to the read's bucket): 00:00–09:00 today
  against 00:00–09:00 yesterday. A finished range compares exactly as before,
  and `meta.comparison_range` names the window either way. No operator action.

## [0.9.0] - 2026-11-13 (perierhq fork)

The perierhq fork's first release on its own version line, tagged `v0.9.0` and published to
`ghcr.io/perierhq/openanalytics`. It is 0.8.1-perier.1 plus the fork's
Revenue analytics work: revenue by source and entry page, events before purchase,
custom-event property breakdowns, funnel step kinds with revenue per step, and
subscription MRR and churn.

**Upgrade notes.** Run `OA_IMAGE_REPO=ghcr.io/perierhq/openanalytics
./upgrade.sh` from the `v0.9.0` checkout, as for 0.8.1-perier.1. Then:

1. **Migrations run on their own** with the rest: ClickHouse 0030
   (`custom_event_properties_15m` / `_1d` and their views) and 0031
   (`subscription_lifecycle`, `subscription_invoices`), and Postgres 0047
   (`revenue_subscriptions`, `revenue_subscription_changes`,
   `revenue_invoices`, and `subscriptions` / `invoices` in the sync state).
   All additive. The worker writes the two 0031 tables, so ClickHouse needs
   new `oa_ingest` grants. They are rendered when its container is created,
   and the new image tag recreates it, so `./upgrade.sh` delivers them. If you
   run your own ClickHouse image, recreate it
   (`docker compose up -d --force-recreate clickhouse`). Until then the
   lifecycle projection logs and retries, and nothing else is affected.
2. **Fill the property breakdowns' history by hand.** 0030 only rolls up
   events from the moment it runs. In the migrate image, run
   `node packages/clickhouse/dist/cli.js backfill-event-properties --dry-run`
   first, which counts what it would write, then the same command without
   `--dry-run`. It fills the last 92 days, only for (site, bucket) pairs with
   no row yet, so it can run with the worker up and a second run writes
   nothing.
3. **Subscriptions come from the Stripe sync.** There is no separate
   backfill command. A Stripe connection made after the upgrade walks every
   subscription since the account began (and 90 days of invoices) in its
   first backfill, within the usual page budget. An existing connection's
   regular sync only lists subscriptions created in its reconcile window
   (`REVENUE_RECONCILE_WINDOW_HOURS`, 48 by default), and the webhook adds
   others as they change. To load every existing subscription at once,
   disconnect Stripe in Settings › Integrations and connect it again with the
   same key: a disconnect keeps the revenue history, and the new connection
   runs the full backfill. The new connection has a new webhook URL, so point
   the Stripe endpoint at it and paste its new signing secret. For live
   updates, add `invoice.paid`,
   `invoice.payment_succeeded` and `invoice_payment.paid` to the Stripe
   webhook endpoint's events (the `customer.subscription.*` events were
   already on the list). The key needs `Invoices` and `Subscriptions` read,
   which the connect guide already asked for.
4. **Visitor-scope funnel counts change** (see Changed). Funnels counted per
   visitor will show different numbers from the same data after the upgrade.

### Changed

- **Renewals are revenue, not conversions.** In revenue by source, `orders`,
  `buyers` and the conversion rate count only new subscriptions and one-off
  purchases. `revenue_minor` still includes every charge, so the rows add up
  to the summary, and the new `recurring_revenue_minor` says how much of it
  came from renewals and plan changes. Events before purchase measures the
  window before a buyer's first new or one-off charge, and a customer who only
  renewed is neither a buyer nor in the non-buyer baseline. A charge whose
  invoice has not arrived yet counts as a one-off until it does.
- **The in-app assistant gets the aggregate reads**: `custom_events`,
  `custom_event_properties`, `performance`, `funnel_results`,
  `revenue_by_source`, `events_before_purchase`, `subscription_summary` and
  `subscription_timeseries`. The per-visitor reads (`recent_visitors`,
  `visitor`) stay MCP-only, because the assistant's model provider is a third
  party.
- **Visitor-scope funnel numbers change.** A funnel counted per visitor now
  treats someone who signed in (`identify()`) as one visitor across the days
  they were signed in. Before, the anonymous id rotating at UTC midnight made
  each of those days a separate visitor. Step counts for multi-day journeys
  can go down, and conversion across days can go up. Session-scope funnels
  are unchanged.

### Added

- **Revenue by source or entry page.**
  `GET /v1/sites/{site_id}/revenue/attribution` and
  `/v1/read/revenue/attribution` group revenue, orders and buyers by the first
  or last touch's referrer domain, UTM source, medium or campaign, or entry
  page, with the unattributed row first. For ranges up to 92 days each row
  also has visitors (sessions that entered with that value), conversion rate
  and revenue per visitor. Owner-only, like the other revenue reads. The
  revenue page gains a card for it, and the MCP tool is `revenue_by_source`.
- **Events before purchase.** `GET /v1/sites/{site_id}/revenue/events-before-purchase`
  and its `/v1/read` twin list the custom events buyers fired in a window
  (1 minute to 30 days, 7 by default) before their first purchase, beside the
  share of non-buyers who fired them. Up to 92 days, owner-only. MCP tool
  `events_before_purchase`.
- **Subscription MRR and churn.** The Stripe connection now also reads
  subscriptions and invoices. `GET /v1/sites/{site_id}/revenue/subscriptions/summary`
  and `/timeseries` (and their `/v1/read` twins) return MRR, paying and
  trialing subscriptions at both ends of a range, new, expansion, contraction
  and churned MRR, trial and cancellation counts, and the range's charges
  split into new, renewal, plan change and one-off. Each transaction carries
  a `purchase_kind`. The revenue page shows a subscriptions card after the
  overview, and the MCP tools are `subscription_summary` and
  `subscription_timeseries`. All owner-only. Five new site deletion targets
  hold the data (three Postgres, two ClickHouse), and a deleted site loses
  them with everything else.
- **Funnel step kinds.** A page step can use `*` (`/discount/*`), and an
  event step can require property values (`plan=yearly`, up to three). Both
  are stored as JSON step objects inside the existing step strings, so funnels
  saved earlier run exactly as before. The funnels editor writes them.
- **Buyers and revenue per funnel step, for owners.** Each step carries
  `buyers` (visitors who reached it and have an attributed charge in the
  range) and `revenue_minor`, plus the response's `currency`, on the
  dashboard route and on `/v1/read/analytics/funnel`. Anyone else gets no
  such fields, and the revenue facts are not read for them. On `/v1/read` the
  credential also needs `revenue:read`. The funnels board shows them under
  each step.
- **Custom-event property breakdowns.**
  `GET /v1/sites/{site_id}/analytics/custom-events/properties` and the
  person-only `GET /v1/read/analytics/custom-events/properties` return, for
  one event, the top values per property key with an `other` row, and the MCP
  tool `custom_event_properties` reads the latter. When the event's
  definition declares properties, only those keys are returned. `order_id`
  and `oa_*` keys never are. ClickHouse migration 0030 adds the rollup, and
  both of its tables are deletion targets.
- **MCP has 38 tools** (26 reads, 12 writes): the five above are new.
  `SELF-HOSTING.md` lists them.

## Perier fork: [0.8.1-perier.1] - 2026-11-13

The perierhq fork's build, tagged `v0.8.1-perier.1` and published to
`ghcr.io/perierhq/openanalytics`. Upstream has not released 0.8.1; this build
is upstream `main` after 0.8.0, which is everything under **Unreleased**
below, plus the fork's own changes listed here.

**Upgrade notes: name the fork's registry.** Run
`OA_IMAGE_REPO=ghcr.io/perierhq/openanalytics ./upgrade.sh` from the
`v0.8.1-perier.1` checkout; without it `upgrade.sh` points `.env` at
upstream's registry, which has no such tag. A host that hand-served
`/.well-known/oauth-protected-resource` to work around the issuer mismatch
drops that workaround with this upgrade. The Unreleased notes below apply
too: only the `object-storage` profile has a manual step.

### Added

- **Five more MCP tools**: `custom_events`, `performance`, `funnel_results`
  (a stored funnel by id, or ad-hoc steps), `recent_visitors` and `visitor`.
  They read new `/v1/read/analytics/*` routes that serve the dashboard's own
  responses to an OAuth token or a session; a private API key gets `403`
  there. The visitor reads show the revenue marker only to an owner whose
  grant includes `revenue:read`, and never return individual payments. The
  in-app assistant's tools are unchanged.
- **`SELF-HOSTING.md` lists the MCP tools**, and a test keeps the list in step
  with the server.
- **`infra/hermes/`**: the fork's production host profile (Cloudflare Tunnel
  Caddyfile, ClickHouse and Valkey tuning, a compose overlay). It takes effect
  only where `.env` names it.
- **`release.yml` publishes to the `OA_IMAGE_REPO` repository variable** when
  it is set; unset, the registry is upstream's as before.

The issuer-mismatch fix is listed under Unreleased, where it would land
upstream.

## Upstream after 0.8.0 (shipped in perierhq 0.9.0)

**Upgrade notes: only if you enabled the `object-storage` profile.** Create
`env/rustfs.env` from `env/rustfs.env.example`, start the profile, and create
the bucket and its CORS rule as `SELF-HOSTING.md`, "Object storage", shows.
Everyone else has nothing to do.

### Added

- **Postgres on Neon.** `infra/selfhost/NEON.md` walks a new install, and
  moving an existing one, onto [Neon](https://neon.com);
  `docker-compose.neon.yml` takes the bundled `postgres` service out of the
  stack. `snapshot.sh` and `rollback.sh` now handle a Postgres that is not on
  the host: the snapshot holds ClickHouse only and records the instant the
  stack stopped, and a restore stops with the stack down so Postgres can be
  restored to that instant first.

### Changed

- **The optional object storage is RustFS, not MinIO.** MinIO stopped
  publishing images — Docker Hub on 2026-09-16, then Quay on 2026-09-25 —
  so `docker compose --profile object-storage up` could no longer pull it.
  RustFS (`rustfs/rustfs:1.0.0`) passes the same object-storage suite CI runs.
  Unlike MinIO it does not open CORS to every origin, which is why the setup
  now includes a bucket CORS rule. The old `minio-data` volume is left in
  place and nothing reads it.

### Fixed

- **MCP and OAuth clients no longer stop at "issuer mismatch".** The api's
  `/.well-known/oauth-protected-resource` advertised `<api origin>/api/auth` as
  its authorization server, while Better Auth's metadata names the api origin
  (`AUTH_BASE_URL`) as the issuer, so a client that checks the two — RFC 8414
  says it must — refused to sign in. The document now advertises the issuer
  Better Auth uses. `/.well-known/oauth-authorization-server/api/auth` still
  answers for clients that cached the old value.

## [0.8.0] - 2026-09-19

**Upgrade notes: nothing by hand — and going back is a restore.**
`./upgrade.sh` as always. ClickHouse migration 0029 drops the ten hourly
rollup tables 0.7.0 stopped writing, so **returning to 0.7.0 is not a matter
of changing the image tag**: the older images would find those tables gone.
Go back with `./rollback.sh` to the snapshot the upgrade took. Skipping 0.7.0
(0.6.0 → 0.8.0) is supported: migrations 0025–0029 run in one pass and the
migrate container fills the fifteen-minute rollups from your raw events
afterwards, exactly as in 0.7.0. Details in `SELF-HOSTING.md`, "Upgrades and
going back".

### Fixed

- **No more false "history fill failed".** The fill that builds the
  fifteen-minute rollups from history now checks its result against the raw
  events instead of the frozen hourly tables. In 0.7.0, an event the worker
  delivered from its queue after the switch — with a timestamp inside the
  filled history — reached the new tables and the raw events but not the
  hourly ones, and the first start logged `history fill backfill-15m failed`
  with `additive_mismatch` over data that was correct. The check now fails
  only when the filled history disagrees with the raw events, and still
  allows the one quarter hour per site that the views had already started
  writing when the fill ran. The session rollups are checked against the
  session facts in the same way.
- **A site deletion started before an upgrade finishes after it.** A deletion
  records its list of tables when it starts; a table dropped by a later
  migration is now settled as empty instead of being retried forever.

### Removed

- **The hourly rollup tables.** `metrics_1h`, `pages_1h`, `sources_1h`,
  `geography_1h`, `devices_1h`, `custom_events_1h`, `performance_1h`,
  `custom_event_samples_1h`, `session_rollups_1h` and `revenue_1h`
  (ClickHouse migration 0029), with their ClickHouse grants and their entries
  in site deletion. Nothing has read them since 0.7.0; the daily tables stay.

## [0.7.0] - 2026-09-18

**Upgrade notes: nothing by hand, but the first start takes longer.**
`./upgrade.sh` as always. The migrate container then fills the new
fifteen-minute rollups from your history by itself — once, reading every raw
event, so on a large install the migrate step runs noticeably longer than
usual. A fill that fails is logged as `oa-migrate: history fill … failed`,
does not stop the stack, and is retried on the next `docker compose up -d`.
If the worker keeps running through the switch (a platform redeploy, or
`pull` and `up -d` without `./upgrade.sh`), the quarter hour in which the new
views are created counts only the events that arrived after that moment, and
the first start can log one `history fill backfill-15m failed` with
`additive_mismatch` (late events reach the new tables but not the frozen
hourly ones the fill checks against; the history is complete and the line
does not repeat; fixed in 0.8.0). The new rollups take up to four rows for
every hourly one.
The new ClickHouse grants arrive with the new image. Details in `SELF-HOSTING.md`, "Upgrades and
going back".

### Added

- **Every timezone.** Reports are assembled from fifteen-minute rollups
  instead of hourly ones, so a site can report on any IANA timezone,
  including those whose offset is not a whole hour — India (+05:30), Nepal
  (+05:45), Chatham (+12:45) — with local days, hours and daylight-saving days
  cut exactly. 0.6.0 refused those zones.
- **Every site has a reporting timezone.** It is set under Settings, General,
  and the dashboard, widgets, the share page, the MCP server and the assistant
  all read on it, so "today" means the same day to everyone on the team. A
  reader switches their own view from a timezone button in the dashboard
  header, which changes nothing for anybody else. Existing sites get their
  owner's account timezone, or UTC.
- **Site cards carry numbers.** The sites grid shows each site's all-time
  visitors, pageviews and, for an owner with a provider connected, revenue,
  with a line of weekly visitors. `GET /v1/sites` carries them, from one
  gateway query for all listed sites, cached for five minutes; three optional
  variables tune it (`SITES_CARD_*`).
- **A tag that cannot count says so.** A tag loaded on a host the site's
  allowed domains refuse — localhost, a preview or staging deployment — writes
  one line in the browser console naming the host, and the dashboard's waiting
  screens name the host it was seen on, with "Allow this domain" for a preview
  or staging host. `GET /v1/sites/{id}` carries `tag_sightings`.
- **Waiting for events.** A site that has never received an event says so: a
  badge beside the overview's heading opens the install itself, and Funnels
  and Realtime show the same state instead of zeros.

- **Five share posters.** The share button's poster is no longer only the
  overview: sources, countries, the people on the site right now and the top
  pages each have one, picked at the top of the preview, on the same card and
  in the same two themes. Each card hands the poster the rows it is showing,
  so the picture never disagrees with the screen. The site's name and its icon
  are separate switches; a list can drop its figures, its summary line or, on
  pages, its rank numbers.
- **Sharing from the poster.** Share copies the image and turns into X,
  Bluesky and LinkedIn, each opening a composer with a sentence about the
  poster; on a phone the system share sheet carries the image itself. `S`
  opens the share dialog from the overview.
- **AI referrals.** A card on the overview for the visits AI assistants
  send: ChatGPT, Claude, Perplexity, Gemini, Copilot and the rest, one row
  each, with their share of all visitors beside the title and the total in
  See all. A visit counts when the assistant is its referrer, or, when it
  arrived with no referrer at all, when the utm tag the assistant added names
  it, which is how a click from the ChatGPT apps is counted rather than
  filed under Direct. The public share board has the same card.
- **Devices, Browsers and OS in one card.** The three cuts of the devices
  read share one card with a picker in its header; it opens on Devices, which
  keeps its filter door. The freed slot is where AI referrals sits.

### Changed

- **`PATCH /v1/sites/{id}` refuses `reporting_timezone: null`** with a 400.
  Every site has a zone now, so there is no unset state to return to.
- The reporting timezone moved from the Widgets tab to Settings, General.
- The hourly rollup tables are no longer written. They stay as frozen
  history; a later release drops them.
- **Every service's log has a ceiling**: 3 files of 100 MB, in all three
  compose files. Docker's default never rotates.
- **Fewer metric lines.** Without a remote-write backend, an unchanged gauge
  is logged at most once a minute rather than on every tick; with one, the
  exporter is the only sink. The tracker's gzip budget is 10,240 B (+454 B for
  the host check).
- **The tracker is MIT.** `apps/tracker/` and the `oa.js` it builds now carry
  the MIT licence ([`apps/tracker/LICENSE`](apps/tracker/LICENSE)); the rest of
  the product stays AGPL-3.0. It is the one file that runs on your visitors'
  browsers rather than on the server, so embedding it should never have raised
  a copyleft question. The served bundle opens with a `/*! … MIT licensed … */`
  line saying so; +69 bytes gzipped.
- The poster's chart is drawn on a smooth curve with the dashboard's own glow,
  and the two brands no longer share one line: the site is the headline, the
  period sits in the corner, and Open Analytics signs on a small tab at the
  bottom edge. The dark poster is the tab bar's charcoal rather than black.
- The public share board folds Browsers and OS into one card with a picker,
  keeps Devices as its own card, and wears the dashboard's own live badge
  beside its heading.

### Fixed

- **The ClickHouse migration CLI reads `*_FILE` variables.** It parsed the
  environment itself, so `CLICKHOUSE_MIGRATION_PASSWORD_FILE` read as no
  password at all.
- **MinIO is pulled from Quay.** The `minio/minio` repository stopped
  resolving on Docker Hub, so `docker compose --profile object-storage up`
  failed with "pull access denied". The compose file now names
  `quay.io/minio/minio` at the same pinned tag. Only installs that enable the
  optional object-storage profile were affected; on 0.6.0 you can change the
  `image:` line in `infra/selfhost/docker-compose.yml` yourself.
- The add-site dialog no longer grows a beat after opening.
- **Sources rows are ranked by the number they show.** Referrers and the utm
  cuts were ordered by pageviews underneath while printing visitors, so a
  list could read 27, 2, 27, 18. They are ordered by visitors now, on the
  card, in See all, on the public board and on the poster.
- **Top pages reads in order.** The pages read ranks by views and the card
  shows visitors; when the gateway returns the whole set, the card now orders
  it by visitors. A capped set keeps the server's order until the server can
  rank by visitors.
- **The Coolify and Dokploy blueprints pin `v0.6.0`.** Both went out with the
  0.6.0 release still pinning the `v0.5.0` images, so a platform install of
  this release ran the previous one. `RELEASING.md` now lists every pin a
  release has to move.
- **Why every country can be Unknown, written down.** `SELF-HOSTING.md` still
  said the Coolify geo volume stays empty until you fill it, which stopped
  being true in 0.4.2. And no guide said that a visitor arriving over IPv6
  reaches the collector as the Docker bridge gateway and so gets no country;
  the troubleshooting section and both platform guides now do.
  ([#6](https://github.com/OpenLabs-so/openanalytics/issues/6))

### Coming later

The hourly rollup tables this release stops writing are dropped in a later
release; its notes will say what it asks of an install that skipped 0.7.0.

## [0.6.0] - 2026-09-05

**Upgrade notes: none.** `./upgrade.sh` and nothing else. The two ClickHouse
migrations in this release only add columns, and the migrate container applies
them while the upgrade runs.

### Added

- **Filters.** Clicking a row in Sources, Locations or the device cards keeps
  only the sessions that match it, and the overview re-reads with that filter
  applied. Four dimensions — source, country, city, device — combined with
  `and` across dimensions and `or` within one. What you picked shows as marks
  on the tab bar, each clearing on its own. A filtered view is rebuilt from raw
  events rather than read off a rollup, so it covers at most 92 days; past that
  the cards offer to shorten the range or drop the filters. The same grammar
  serves the dashboard, `/v1/read` and MCP, so they cannot drift.
- **Entries and exits.** Top Pages carries entrances, exits and a bounce rate
  per path, and can be ranked by any of them. The ranking is a question put to
  the server rather than a re-sort of the rows on screen.
- **Click ids as sources.** `gclid`, `fbclid`, `msclkid` and their companions
  name the ad network a visit came from when the referrer does not.
- **`?ref=` names a source.** A link you control can carry `?ref=twitter` or
  `?ref=newsletter`, and visits that would have read as Direct get that name
  instead. Known names fold onto the site they mean; anything else is kept as
  written. A referrer the browser did send always wins.
- **Polar as a revenue provider.** A second provider a site can connect
  alongside Stripe, with Standard Webhooks signature verification.
- **Umami import.** An adapter for Umami exports, and one archive entry may now
  fill several reports.
- **Overview poster.** A share button turns the numbers on screen into an
  image — the site's mark, the period, the headline figures and the traffic
  curve — as a PNG or on the clipboard. It draws from what the board already
  has, so it cannot disagree with the screen it was made from.
- **Realtime names who is here.** The overview's realtime card lists the
  visitors present rather than the paths that are busy, and a live badge sits
  beside the Overview and Realtime titles.
- **MCP hints.** Every tool spells out its hints, native-app redirect URIs are
  accepted, and a root `.mcp.json` points at the hosted server.
- **Dokploy.** The blueprint ships with an import config and a copyable raw
  link beside it.
- Documentation for the dashboard: what each headline metric counts, what each
  breakdown is a cut of, how filters behave, and how to tag your own links.

### Changed

- **The tracker stands down for a site that is gone.** A `404` from the config
  read is a gone-marker, and `collection_paused` carries a body and an ETag;
  the tracker obeys both and stops asking.
- Squircle cards fall back to rounder corners on engines without
  `corner-shape`, and to a plain radius where even that is unsupported.

### Fixed

- **Email.** A rate limit is retryable and a bad address is not, so a `429` no
  longer burns an address; a stranger's typo no longer becomes a page. A
  terminal failure is recorded as `failed`.
- **Ingest.** The finalizer window is bounded, the outbox is leased and
  reclaimed rather than raced, the backlog carries an `available_at`, and the
  queue publishes its own metrics.
- **Realtime.** A refusal is believed only once a fresh token has been refused
  too, so an expired token no longer reads as a revoked one.
- **Shared reports.** Percentages are shares of the total rather than of the
  biggest row.

### Coming in 0.7.0

Fifteen-minute rollups, which serve every timezone including the half- and
quarter-hour ones (+05:30, +05:45), with a one-time backfill the upgrader runs
for you.
