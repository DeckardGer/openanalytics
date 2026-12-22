# Self-hosting OpenAnalytics

Everything needed to run the whole product — tracker, ingest, worker, control
plane, query gateway, realtime stream and dashboard — on your own hardware.

Two ways in:

- **[Docker Compose](#docker-compose)** — the supported path. One generator
  script, one `docker compose up -d`, TLS issued automatically.
- **[From source](#running-from-source)** — for development, or for slotting the
  services into infrastructure you already run.

Requirements for the compose path: a Linux host with Docker and the Compose
plugin, four DNS records pointing at it, about 4 GB of RAM and **25 GB of free
disk**. A release is about 13 GB of images, and an upgrade holds two generations
at once until the old one is cleared, which is where the second figure comes
from. Everything else is built from this repository.

---

## What you are actually running

| Piece           | Job                                                                | Public? |
| --------------- | ------------------------------------------------------------------ | ------- |
| `collector`     | Ingest: validates, sanitizes, rate-limits, enqueues                | yes     |
| `worker`        | Drains the queue into ClickHouse, sessions, rollups, mail, deletes | no      |
| `api`           | Control plane: auth, sites, keys, sharing, MCP                     | yes     |
| `query-gateway` | The only process allowed to read ClickHouse                        | no      |
| `realtime`      | The SSE stream behind the live dashboard                           | yes     |
| `web`           | The dashboard (Next.js)                                            | yes     |
| `oa.js`         | The browser tracker, served as a static file by the proxy          | yes     |

Stores: **Postgres** (control plane), **ClickHouse** (events and rollups),
**Valkey ×2** — one durable queue, one losable cache. They are two instances
rather than two databases on one, because they need opposite eviction policies
and one process cannot have both.

**Postgres: bundled, or on Neon.** The stack runs its own Postgres container by
default. For a managed database we recommend [Neon](https://neon.com), which is
what getopen.so runs on; see [Using Neon](#using-neon) below and the
step-by-step [infra/selfhost/NEON.md](infra/selfhost/NEON.md). ClickHouse and
Valkey stay on the host either way.

### Four names, and why it is four

| Name           | Serves              | Also                                |
| -------------- | ------------------- | ----------------------------------- |
| `app.<domain>` | the dashboard       |                                     |
| `api.<domain>` | the api             | OAuth callbacks, share links        |
| `c.<domain>`   | the collector       | **and `oa.js`**, from the same host |
| `rt.<domain>`  | the realtime stream |                                     |

`oa.js` lives beside the collector because it is what a site owner pastes into
their page: one host to point at, and one fewer certificate to own.

---

## Docker Compose

### 1. DNS first

Point all four names at the host. Certificates are issued by Let's Encrypt on
first start, and issuance fails without the records — Caddy will keep retrying,
but nothing is served on 443 until they resolve.

### 2. Generate the configuration

**Check out a release, not `main`.** `main` is where work lands; a tag is a tree
whose images were built, published and smoke-tested together. The compose file,
the env templates and the migrations all ship with those images, so the tag is
what keeps them the same version.

```sh
git clone https://github.com/OpenLabs-so/openanalytics
cd openanalytics
git checkout "$(git tag -l 'v*' --sort=-v:refname | sed '/-/d' | head -1)"
cd infra/selfhost
./generate-secrets.sh --domain analytics.example --email admin@analytics.example
```

That checkout line resolves the newest **final** release, and the `sed` is the
part doing the work: a candidate publishes images under its own tag and sorts
_above_ the release it is a candidate for, so `git tag --sort=-v:refname` lists
`v0.1.0-rc.1` before `v0.1.0` and `git describe` would hand you the candidate.
Dropping every tag with a `-` in it leaves only releases. To take a specific
one, name it instead: `git checkout v0.8.0`.

Add `--with-geoip` to that last command to download the country and city
database in the same pass — see [GeoIP](#geoip). It is the one thing in the
generator that reaches the network, so it is opt-in; if the download fails, the
generator says so and finishes anyway.

That writes, in one pass so the values that must match actually do:

- `.env` — the four names, the compose network, and which images to run. No
  secrets. The images are read back out of the checkout: stand on a release tag
  and it points at that release's published images, stand anywhere else and it
  writes the defaults that build them here. It prints which it chose.
- `env/*.env` — **one file per service**, with generated passwords.
- `docker-compose.override.yml` — three Ed25519 key pairs as YAML block
  scalars, split across the services entitled to each half.

All three are git-ignored. **Back them up off this machine before going
further** — see [Losing a secret](#losing-a-secret).

### 3. Bring it up

A release publishes **ten images**: `migrate`, `tracker-build`, `api`,
`collector`, `worker`, `query-gateway`, `realtime`, `web`, and the two stores
that carry configuration, `clickhouse` and `valkey`. An install pulls them
instead of compiling them. The generator has already pointed `.env` at them,
because you checked out the tag before running it:

> **New in v0.3.0, and it changes one habit.** `clickhouse` and `valkey` used to
> be upstream's images plus files bind-mounted out of this directory. They are
> now our own images with those files baked in, because a bind mount works in a
> checkout and nowhere else, and the one-click platforms have no checkout. The
> files have not moved: `clickhouse/oa-entrypoint.sh`, its config drop-in and the
> three under `valkey/` are still here and are what the images are built from.
> What changed is that **editing one in place no longer takes effect**. To change
> one, either build instead of pull (`./upgrade.sh --from-source`) or bind-mount
> your version over the baked one, which still wins.

```sh
grep OA_IMAGE .env                 # ghcr.io/deckardger/openanalytics, v0.8.0
docker compose pull
docker compose up -d
docker compose logs -f migrate     # schemas, both stores, from empty
docker compose ps                  # everything but migrate/tracker-build healthy
```

If that `grep` says `openanalytics` and `local` instead, the generator did not
find a release tag on `HEAD` — it says so when it runs — and wrote the build
defaults. Either build (below), or edit those two lines by hand: they are the
whole of what this decision touches, and nothing else in `.env` depends on them.
Do **not** re-run the generator to fix it. That needs `--force`, and `--force`
replaces every secret it wrote.

**The image tag and the checkout are one version, which is why the generator
derives one from the other.** Running a release's images from a different
release's tree is not a supported configuration: the migrations and the env
templates belong to the version too.

Images are published for **amd64 only**. On arm64 — a Hetzner CAX box, an Apple
Silicon machine — build them instead, which is what the paragraph below is
about. Everything else is identical.

#### Building instead of pulling

`OA_IMAGE_REPO=openanalytics` and `OA_IMAGE_TAG=local` name images no registry
serves, which is what makes compose build all ten here:

```sh
docker compose up -d --build
```

On a branch or on `main` the generator already wrote those two — building is
what a tree with no published images can do. On a release checkout it wrote the
registry instead, so set them back by hand first, or `./upgrade.sh
--from-source`, which does the same and takes a snapshot before it starts.

**On a 4 GB host, add swap first.** TypeScript and Next both want more memory
than a 4 GB box has spare while the stores are already running. Without it a
build is killed part way through, and the symptom — a container that exits `137`
with no error of its own — points nowhere near the cause.

```sh
fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab   # survive a reboot
```

Swap is needed for the **build**, not to run the product: a 4 GB host serves an
ordinary install comfortably once the images exist. Leaving it on costs a file
and rescues you the next time you build. Building all ten takes about ten
minutes on that box, most of it compiling.

Either way, the order is enforced by the compose file and is not cosmetic:

1. stores start and become healthy;
2. `migrate` runs Postgres migrations, then ClickHouse migrations, then fills
   any rollup history that is missing (a no-op on an empty install), and exits;
3. every application service waits for that exit — a failed migration stops the
   deploy instead of producing a fleet of services against a half-built schema;
4. `tracker-build` compiles `oa.js` into a volume Caddy serves read-only;
5. Caddy starts and requests certificates.

Later, to move to a newer release, use `./upgrade.sh` — it takes a snapshot
first, because that snapshot is the only way back. See
[Upgrades and going back](#upgrades-and-going-back).

### 4. Claim it

Open `https://app.<domain>`. A deployment nobody has signed into yet does not
ask you to sign in — it offers to **create the first account**, with an email
address and a password, and signs you in the moment you do.

**Do this immediately.** The offer is open to whoever asks first, and your four
DNS records are public. It closes permanently the instant one account exists:
from then on the same screen is an ordinary sign-in, and the route behind it
answers `409` forever. There is no flag to turn off afterwards.

The address is recorded as verified, because the account exists precisely
because no mail transport is configured and there is nothing to verify it with.
That is also what makes it the _same_ account later: configure a provider or a
mail transport, sign in with the same address, and you land here rather than on
a second account.

Password sign-in stays available afterwards — `AUTH_PASSWORD_SIGNIN=enabled`,
which `generate-secrets.sh` writes into `env/api.env` for you. It is a normal
door for an install that runs on its owner's hardware, not a bootstrap flag.

**The two other doors, once you want them:**

- **OAuth** — register an app with Google or GitHub, set the callback to
  `https://api.<domain>/api/auth/callback/google` (or `/github`), and put the id
  and secret in `env/api.env`. A provider is offered only when both are present,
  so a deployment with neither pair simply has no buttons.
- **Magic link** — needs a working mail transport, which the next step is about.
  Mail is a worker job: the api only writes the send to an outbox. With no
  transport, nothing is sent, and the log records only that a message existed —
  its subject and the recipient's domain. The link itself is deliberately
  written nowhere, because a sign-in link in a log file is a credential in
  something every operator tails and pastes into issues, so **the log is not a
  way in**.

`docker compose run --rm create-admin --email you@example.com` still exists and
still works. It predates the first-run screen and is now the tool for the case
that screen cannot serve: writing an account on a deployment that already has
one, from the host, with no browser.

### 5. Mail, and the model provider

**Account → Deployment**, in the dashboard. It is where you configure the two
things this install needs from somebody else, and it exists so that neither is
an edit to a file on the host followed by a restart:

- **Email** — a relay's host, port, TLS mode, credential and From address.
  Saved settings win over `env/worker.env`, are stored encrypted under
  `OA_CREDENTIAL_KEYRING`, and take effect on the worker's next drain — a few
  seconds. **Send a test** puts a message in your own inbox and reports back
  what the relay said: `unauthorized` is a wrong username or password,
  `unavailable` is a host or port the container cannot reach, and `invalid` is
  almost always a From address the relay will not send as.
- **Assistant** — an OpenAI key, or any endpoint speaking the same API. It wins
  over `OPENAI_API_KEY` and takes effect on the next question. Without one the
  chat button is drawn disabled rather than offering an error.

Two things worth knowing about the screen:

- **Only the account that claimed the deployment sees it** — the oldest one.
  There is no role above a site membership yet, so this is the rule, and it is
  the same sentence the first-run screen makes.
- **A stored secret is never shown again.** The forms report the last four
  characters and nothing else, and leaving a password field empty keeps what is
  stored.

The env blocks stay, and they stay first-class: `SMTP_HOST` alone activates SMTP
with port 587, STARTTLS, no credential and `EMAIL_FROM` as the sender, and the
worker logs `email_transport_selected` at boot naming what it resolved and where
from. A deployment that would rather keep its configuration in files can set
`DEPLOYMENT_SETTINGS=disabled` on both the api and the worker, and the screen
never appears.

If a stored password ever stops being readable — the keyring was rotated without
keeping the old version, say — the worker logs
`deployment_setting_secret_unreadable` and **falls back to the environment** for
that send rather than trying the relay without a credential. Mail keeps moving;
re-enter the password on the settings screen to go back to the stored relay.

> **Set `DEPLOYMENT_SETTINGS` on both services, and delete the rows before you
> turn it off.** They are two independent variables and nothing reconciles them.
> With it enabled on the api and disabled on the worker, you can save a relay
> that is never delivered through. With it disabled on the api and enabled on
> the worker, the screen disappears but **the worker keeps preferring whatever
> is already stored** — turning the feature off does not remove the row. To go
> back to configuring mail and the assistant from files, clear the settings in
> the dashboard first (which returns the deployment to its environment), then
> set `DEPLOYMENT_SETTINGS=disabled` on both and recreate them.

### 6. Add a site and check the pipeline

Create a site in the dashboard, paste the snippet it gives you, then:

```sh
curl -s https://c.<domain>/oa.js -o /dev/null -w '%{http_code} %{size_download}\n'
curl -s https://api.<domain>/health | head -c 200
docker compose logs --tail=50 worker | grep -i batch
```

An event should reach ClickHouse within a couple of seconds of a page view.

---

## The configuration, in detail

### Why there is no single `.env`

Each service validates its own environment at startup, and **a service handed a
secret it must not hold exits rather than starting**. That is the boundary the
architecture rests on:

- the internet-facing collector holds no ClickHouse credential, no Stripe key
  and no mail credential;
- the query gateway holds the public verify key and never the private one, so it
  cannot forge the requests it exists to authenticate;
- only the worker holds the credential that can delete analytics rows;
- only the collector holds the HMAC that turns a visitor's address into an
  anonymous id, because it is the only service that ever sees an address.

One shared environment would hand every service every secret, and nothing would
boot. Hence `env/api.env`, `env/collector.env`, and so on.

**An empty value is not an absent one.** `FOO=` sets `FOO` to the empty string
and the schema rejects it — an optional variable is optional when it is
_missing_. (`PORT=` coerces to `0` and fails the same way.) Leave what you do not
use commented out. This is the single most common way to get a service that
refuses to boot with a puzzling message.

### Secrets you generate

`generate-secrets.sh` writes all of these. Generate them by hand only if you are
wiring this into something else:

```sh
openssl rand -hex 32     # AUTH_SECRET, ANONYMOUS_IDENTITY_SECRET,
                         # TRIAL_IDENTITY_SECRET, CREDENTIAL_SOURCE_SECRET,
                         # and every store password

# OA_CREDENTIAL_KEYRING — one line of JSON
node -e "console.log(JSON.stringify({active:'k1',keys:{k1:require('node:crypto').randomBytes(32).toString('base64')}}))"
```

Four of them are **independent by design** and must not be derived from one
another: they protect different things, and a derivation would make rotating one
force rotating the other.

Two must be **byte-identical across two files**, and a mismatch does not fail
loudly — it produces joins that match nothing while looking exactly like values
that should:

| Secret                      | Must match between                    |
| --------------------------- | ------------------------------------- |
| `ANONYMOUS_IDENTITY_SECRET` | `env/collector.env`, `env/worker.env` |
| `OA_CREDENTIAL_KEYRING`     | `env/api.env`, `env/worker.env`       |

### The two key pairs, and why they are not in an env file

| Pair            | Private half (api mints) | Public half (verifies only) |
| --------------- | ------------------------ | --------------------------- |
| Query signing   | api                      | query gateway, collector    |
| Realtime tokens | api                      | realtime                    |

```sh
openssl genpkey -algorithm ed25519 -out private.pem
openssl pkey -in private.pem -pubout -out public.pem
```

**A PEM cannot live in an env file.** It is multi-line, and writing it with an
escaped `\n` does not help: Docker passes those through as two literal
characters and `createPrivateKey` rejects the result with
`ERR_OSSL_UNSUPPORTED`. A YAML block scalar is the shape that survives, which is
why the generator writes them into `docker-compose.override.yml` — a filename
`docker compose` merges automatically, so there is no `-f` to forget. Forgetting
it would boot an api with the analytics and realtime surfaces silently unmounted.

**Rotating a pair is one window, not two steps.** Neither side supports a key
_set_, so signer and verifier change together: generate the pair, replace both
halves in the override file (the query public half appears twice: the gateway's
and the collector's), bump `QUERY_SIGNING_KEY_ID` in **both**
`env/api.env` and `env/gateway.env`, then
`docker compose up -d gateway collector api realtime`. Bumping the id is what turns a stale
signer into `Unknown signing key` rather than a signature failure — the more
diagnosable of the two. Generate keys **on the host**, not on a workstation
whose shell history or agent transcript can see them.

### Or hand the services a file instead

Every variable the services read also accepts a path: set `X_FILE` and the value
is read from the file it names. `QUERY_SIGNING_PRIVATE_KEY_FILE=/keys/query.pem`
is the same thing as `QUERY_SIGNING_PRIVATE_KEY=<the PEM>`, and it sidesteps the
multi-line problem above entirely — a file is already the shape a PEM wants.

This exists for installs that never get a shell: the one-click catalogues can
generate a random string into a variable, but none of them can produce a keypair
whose halves must match across two services, and `./generate-secrets.sh` is not
something they can run. `infra/selfhost/docker-compose.keys.yml` is the worked
example — a one-shot `keygen` step writes the three pairs into four separate
volumes and each service mounts only its own, read-only:

```sh
docker compose -f docker-compose.yml -f docker-compose.keys.yml up -d
```

Four rules worth knowing before you use it:

- **A path is a promise.** An absent variable can mean "this feature is off";
  a path pointing at a missing or empty file is a refusal to start. That is the
  whole point — the alternative is a stack that comes up green with the
  analytics read surface silently unmounted.
- **Not both.** Setting `X` and `X_FILE` together is a startup error rather than
  a silent winner, so nobody ends up running on a key they cannot name.
- **The boundary still holds.** Paths are resolved before the least-privilege
  check, so pointing the gateway at the api's private key fails exactly the way
  pasting that key into the gateway's env has always failed.
- **Ownership.** The services run as uid 1000 (`node`). A key file written by a
  root process on a fresh volume must be `chown`ed to it, or the service cannot
  read its own key. The `keygen` step does this; a hand-rolled equivalent must
  too.

Trailing newlines are stripped, which is what `openssl` writes and what no key
parser wants. A `_FILE` variable whose base name no service declares —
`SSL_CERT_FILE`, say — is left alone.

It has been run on a real host. Keys are generated once and a redeploy does not
rotate them, the modes and the ownership hold on fresh volumes, and a service
started before its key exists refuses to start with the reason on the line and
then recovers on its own rather than wedging.

Expect one thing on the first `up -d`. The services that wait on `keygen` can be
left `Created` rather than started once it finishes, so `docker compose ps` shows
a stack that is half up. Run `docker compose up -d` a second time and they start.
It costs a command, not a reset, and it is worth knowing before you go looking
for the cause in the logs.

**On a platform that owns the proxy** (Coolify, Dokploy, CapRover) the whole
compose file is different rather than overlaid, because the differences are
removals and an overlay cannot remove: `infra/selfhost/docker-compose.coolify.yml`,
with [infra/selfhost/COOLIFY.md](infra/selfhost/COOLIFY.md) for what that install
looks like and what has been verified on it.

### Using Neon

[Neon](https://neon.com) is the managed Postgres we recommend, and the one the
hosted service runs on. Postgres is the control plane only — users, sites, keys,
settings — so moving it is small, and it takes the one store whose loss locks
you out of everything else off your disk. The full walkthrough, including moving
an existing install's data across, is
**[infra/selfhost/NEON.md](infra/selfhost/NEON.md)**. The shape of it:

1. Create a Neon project in the region nearest your server. Neon's default
   Postgres version is fine (the schema was built on its Postgres 18).
2. Copy its connection string **with pooling off** — the host must not contain
   `-pooler`. The migration runner holds a session-level advisory lock, and
   session state does not survive Neon's transaction-mode pooler.
3. Put that string in four places, all the same:

   | File                | Variable                 |
   | ------------------- | ------------------------ |
   | `env/api.env`       | `DATABASE_URL`           |
   | `env/collector.env` | `DATABASE_URL`           |
   | `env/worker.env`    | `DATABASE_URL`           |
   | `env/migrate.env`   | `POSTGRES_MIGRATION_URL` |

   ```sh
   DATABASE_URL=postgresql://neondb_owner:<password>@ep-example-123456.eu-central-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require
   ```

4. Add `docker-compose.neon.yml` to the files compose reads, through `.env`
   (not `-f`, which would drop the key-pair override):

   ```sh
   echo 'COMPOSE_FILE=docker-compose.yml:docker-compose.override.yml:docker-compose.neon.yml' >> .env
   ```

   It moves the `postgres` service behind a profile and stops `migrate` waiting
   for it. `env/postgres.env` is then unused.

5. `docker compose up -d`. The `migrate` container builds the schema on Neon.

Two things change afterwards. The `pg_dump` line under [Backups](#backups) talks
to the local container; with Neon, restore is point-in-time on the branch, and
`pg_dump "$DATABASE_URL"` works from anywhere with a `pg_dump` at least as new
as Neon's Postgres (the NEON.md backups note has the one-liner). And `./upgrade.sh`'s snapshot then
holds ClickHouse only: it prints the instant the stack stopped, and
`./rollback.sh` stops before starting so you can restore the Neon branch to that
instant first.

### The Valkey URLs are IP addresses on purpose

The connection factory refuses a plaintext `redis://` URL whose host it cannot
prove is private, because that hop can hold the only copy of a customer event.
It recognises loopback, `10/8`, `192.168/16`, `172.16-31/12`, and a **single-label
name** such as `valkey-queue`, which has no TLD and so no public resolver that
can answer it. A host with a dot in it that is not one of those ranges is the
public wire and is refused with "this hop crosses the public internet". AUTH is
required on that hop whatever the address.

So the compose network pins `172.28.0.0/16` and gives each Valkey a fixed
address in it, which is what it did before the name rule existed and what it
still does. If that subnet collides with something on your host, change
`OA_SUBNET`, both `ipv4_address` values and the URLs in `env/*.env` together —
any private range works, none of the public ones do.

**A recreate can collide with itself.** Because the address is pinned rather than
allocated, a replacement container sometimes asks for it while the container it
replaces is still holding it, and compose stops with `Address already in use`.
Run the same command again: the old one is gone by then and the new one takes
the address.

To put the queue on a wire you do not control, terminate TLS in Valkey and use
`rediss://` with AUTH. The check accepts that from any host.

### GeoIP

Country and city come from a local City-schema `.mmdb`. Without one every event
carries null geo, which is why a fresh install shows every country as unknown
and an empty globe.

The generator does both steps if you ask it to, which is the easiest time to do
it:

```sh
./generate-secrets.sh --domain analytics.example --email admin@analytics.example --with-geoip
```

It downloads the database and uncomments `GEOIP_DB_PATH` in
`env/collector.env`. **A failed download is not a failed install**: the generator
reports it, leaves the variable commented out, and finishes — null geo is a
degradation, and a half-written set of secrets would be a deployment that cannot
start at all. Retry whenever.

By hand, or later:

```sh
cd infra/selfhost/geoip && ./fetch-dbip.sh
# then in env/collector.env:
GEOIP_DB_PATH=/geoip/dbip-city-lite.mmdb
docker compose up -d --force-recreate collector
```

**DB-IP City Lite is CC BY 4.0** — no account, direct download, and
redistributable with attribution, which is the whole reason a script can fetch
it for you. The attribution is a licence condition rather than a courtesy: keep
**IP Geolocation by DB-IP (https://db-ip.com)** wherever the data is shown. It
is in this repository's README for the same reason.

[IP to ASN Lite by DB-IP](https://db-ip.com/db/download/ip-to-asn-lite)
also uses [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
The worker converts selected hosting networks to CIDRs for
[data-centre filtering](#data-centre-filtering). Keep the DB-IP attribution
and link when displaying results.

MaxMind's GeoLite2-City.mmdb works equally well if you already have one — the
schemas are interchangeable, so drop it in the same directory and point
`GEOIP_DB_PATH` at it. Nothing here fetches it: it needs a MaxMind account and
its EULA forbids redistribution.

**Re-run the fetch monthly, and recreate the collector afterwards.** The
database goes stale, and the collector opens it once at boot — a new file on
disk changes nothing until the process restarts.

**On a one-click platform the download is a step of the deploy.** Coolify and
its peers write the rendered compose file and nothing beside it, so there is no
directory to fetch into. `docker-compose.coolify.yml` and the Dokploy blueprint
run a `geoip` one-shot instead: on the first deploy it fetches DB-IP City Lite
into a named volume, and every later deploy leaves the file alone. A failed
download fails that deploy on purpose, because the collector refuses to start
on a path that names no file. To refresh the database, or to use your own
MaxMind file, copy it into the volume and restart the collector:

```sh
docker cp dbip-city-lite.mmdb <collector-container>:/geoip/
docker restart <collector-container>
```

The database is never committed: a 60 MB download that unpacks to about 125 MB,
out of date within a month, and a database in git history is in git history
forever.

With a City-schema GeoIP database, every dashboard member can see each live
visitor’s city on the **Live Globe**. Pins use the approximate location from
the GeoIP database, rounded to 0.1° (about 10 km). The database estimates
the location of the visitor’s network block. The collector discards the
client address and keeps the rounded coordinates only in short-lived realtime
presence. OAuth clients with `realtime:read` receive the same details.
Public share links and embeds never show individual visitors’ locations.

If the city or either coordinate is missing, the globe shows a country pin.
Visitors without a known country appear in the location unknown count.
Existing pins update on the next event or heartbeat.

### Putting your own proxy in front

`infra/selfhost/Caddyfile` is what the compose file uses.
`infra/selfhost/nginx.conf.example` is the same shape for nginx.

**Read the header of whichever you use before changing it.** The
`client_identity_hygiene` block is a security control:

The collector reads the visitor's address from headers a fronting platform is
expected to set from the connection itself — `X-Real-IP`, `CF-Connecting-IP`,
`Fly-Client-IP`, `True-Client-IP` — plus country and city headers of the same
kind. On a platform like Vercel or Cloudflare that is safe, because the platform
overwrites them on every request. **Behind your own proxy nothing overwrites them
unless you do.** A visitor who simply sends `CF-Connecting-IP: 203.0.113.10` then
chooses:

- their own rate-limit bucket — a fresh address per request and the per-IP
  limiter never fires, which is the whole of the ingest flood defence;
- their own cookieless visitor identity, since the daily-rotating hash is derived
  from that address — so one client can appear as any number of visitors;
- their own country and city in your analytics;
- whether a site's IP and country exclusions (Settings › General ›
  Exclusions) apply to them. Those match the same address and country, so an
  office range only works when `X-Real-IP` is the visitor's real address.

The fix is two directives: assert `X-Real-IP` from the real connection, and
**delete every other header in that list**. Both configs do it; keep both parts.

If you add a CDN or load balancer _in front_ of the proxy, the snippet becomes
wrong as written — it would assert that layer's address for every visitor.
Configure the outer layer to set `X-Real-IP` from its own connection, keep the
deletions, and drop the assertion.

### Object storage

[Server imports](#import-history-from-datafast) work without object storage.
For browser uploads and data exports, use any S3-compatible bucket or start
the bundled [RustFS](https://rustfs.com) service.

```sh
docker compose --profile object-storage up -d
```

Then, once, create the bucket and let the dashboard upload into it. The browser
PUTs an import archive straight to the bucket, so the bucket needs a CORS rule
naming your dashboard's origin — without it the upload fails in the browser and
nowhere else:

```sh
S3_KEY="$(grep ^RUSTFS_SECRET_KEY env/rustfs.env | cut -d= -f2)"
aws_cli() {
  docker run --rm --network openanalytics_oa -v "$PWD:/w" -w /w     -e AWS_ACCESS_KEY_ID=openanalytics -e AWS_SECRET_ACCESS_KEY="$S3_KEY"     -e AWS_DEFAULT_REGION=us-east-1 amazon/aws-cli --endpoint-url http://rustfs:9000 "$@"
}
aws_cli s3 mb s3://openanalytics
cat > cors.json <<'JSON'
{"CORSRules":[{"AllowedOrigins":["https://app.example.com"],"AllowedMethods":["PUT","GET"],"AllowedHeaders":["*"],"ExposeHeaders":["ETag"],"MaxAgeSeconds":600}]}
JSON
aws_cli s3api put-bucket-cors --bucket openanalytics --cors-configuration file://cors.json
```

Replace `app.example.com` with your dashboard's name. Then fill in the five
`OBJECT_STORAGE_*` variables in **both** `env/api.env` and `env/worker.env` —
the api mints signed URLs and the worker moves the bytes. The access key is
`openanalytics` and the secret is `RUSTFS_SECRET_KEY` from `env/rustfs.env`. A
partial block disables browser uploads and exports. Server imports, review
and rollback remain available.

**Upgrading from a release that shipped MinIO.** MinIO stopped publishing
images, so the `minio` service is gone. Only installs that enabled the
`object-storage` profile are affected: create `env/rustfs.env` from
`env/rustfs.env.example` with a secret of your own, start the profile, and run
the two commands above. The old `minio-data` volume is left where it was and
nothing reads it; import archives and exports are transient by design, so
nothing durable lived there.

### Import history from DataFast

Choose **visitor timelines** for journeys, funnels and cross-day visitor
counts, or **daily totals** for a smaller, aggregate-only import. Each
publication replaces the previous import in full. Do not combine the ZIPs.

Dashboard panels show **Includes imported data** for daily totals and
**Estimated** when totals are approximate, such as across the cutover.
Visitor timelines show neither badge, including in ranges with live data.
The API still reports `reconstructed: true` and `accuracy: estimated` for
these timelines because sessions and acquisition are inferred.

#### Visitor timelines (worker file only)

**Upgrading to 0.19.0 (minor).** Apply ClickHouse migration 0040 before
upgrading the worker and query gateway. **Do not publish a timeline run
staged before this upgrade.** It has the old visitor IDs. Discard pending
runs and re-stage the original ZIP as a new run with the same site, timezone
and cutover. Verify it before publishing. Already published generations
keep their old IDs until replaced. Install the consent-gated loader below
before collecting seeded visits. A retry with an old snapshot or changed
identity key fails as `upload_unverifiable`. Start a fresh run.

**Upgrading for crawler history (0.18.0).** Back up, migrate through Postgres
0069 and ClickHouse 0039, then recreate ClickHouse with the matching image
(`docker compose up -d --force-recreate clickhouse`). For custom grants on
`history_crawler_hits`, give ingest INSERT, the reader SELECT, and maintenance
SELECT and ALTER DELETE. Postgres 0067 raises the site-deletion vocabulary
to 6. Older workers retry site deletions until upgraded. Upgrade the gateway,
API, collector and workers before staging a new archive.

**Upgrading to 0.16.0 (minor).** Back up and apply migrations through
Postgres 0066 and ClickHouse 0037. Recreate the ClickHouse container with
the matching image so `oa-entrypoint.sh` renders the new grants. In the
updated Compose installation, run `docker compose up -d --force-recreate clickhouse`
if the upgrade did not already recreate it. A restart uses the old image
and environment. Postgres 0066 raises the site-deletion vocabulary to 5.
Older workers retry site deletions until upgraded. Upgrade the gateway,
API and workers before staging or publishing.

On custom ClickHouse installations, grant the ingest user INSERT on
`history_events`, `history_sessions` and `history_attributions`, the reader
SELECT on all three, and maintenance SELECT and ALTER DELETE on all three.
Ingest and reader also need SELECT on `history_payment_credits`,
`history_attributions`, `revenue_events` and `revenue_attributions`.

Keep the worker's `ANONYMOUS_IDENTITY_SECRET` and key
version (`ANONYMOUS_IDENTITY_KEY_VERSION`) identical to the collector's.
Stable browser IDs use the collector's HMAC over the derivation version,
visitor purpose, key version, site UUID and seeded token. Session, hint
and event keys remain scoped to the full DataFast digest and purpose.
Keep the secret, both versions and site UUID fixed across collection,
retries and reimports. Rotating any of them splits existing browser IDs.
A public tracking key rotation also changes the cookie name. Preserve
the existing token under the new name with permission, or a browser
may get another ID. Identify hashes use the trimmed external ID, site,
secret and derivation version, independently of the key version.

Confirm you can retain visitor history under your privacy policy. The
[visitor API](https://datafa.st/docs/api/website/visitors/retrieve) is designed
for individual lookups. Check provider guidance before a large migration.
Use a credential with analytics access. Choose the site's **reporting
timezone** to match DataFast, independently of the tracker settings. Start
tracking before the first local midnight you want to keep from OpenAnalytics,
but no earlier than the UTC day before it: the cut-over can be at most one day
after the UTC date of the site's first live event, so tracking started two or
more days early makes the import refuse that cut-over (`too_late`). Keep
DataFast installed after the cut-over too: most
[anonymous visitor matching](#optional-anonymous-visitor-matching) signals
arrive while both trackers run after it, and staging the same ZIP again picks
them up. Wait until that midnight has passed. For example, to import January through
June and keep live traffic starting July 1, use Node 24 and a private folder
outside the checkout.

```sh
pnpm install --frozen-lockfile
pnpm run build
datafast websites list
node scripts/datafast-history.ts example.org 2026-01-01 2026-07-01 \
  "$HOME/example-history" WEBSITE_ID
scp "$HOME/example-history/datafast-history.zip" USER@HOST:~/datafast.zip
ssh USER@HOST
```

The command uses `DATAFAST_API_KEY` or the CLI login. Omit the website ID
and website list for a website key. Never put the key in the command. DataFast calls every custom event a goal, while OpenAnalytics counts only
conversions as goals. To import some as conversions, add
`--conversions=signup,first_bookmark_saved` (comma-separated goal names); the
rest stay custom events. The list is applied as the archive is written, so
changing it reuses the cached profiles.

**Optional AI crawler history.** Add `--crawlers` to the same command, keeping
any conversion flags. For example, run this before copying the ZIP.

```sh
node scripts/datafast-history.ts example.org 2026-01-01 2026-07-01 \
  "$HOME/example-history" WEBSITE_ID --crawlers
```

The exporter reuses visitor profiles. It fetches the [bot traffic summary and
pages](https://datafa.st/docs/api/website/bot-traffic) for each local date,
up to 100 paths per page, and checks the pagination and daily request total.
Allow at least two extra requests per day. Busy days are split by crawler
and then by hour. The exporter uses hourly counts to skip empty hours
when available. Otherwise it checks every hour. If one hour needs multiple
pages, the exporter removes duplicates and checks the total against DataFast
before saving the day. Rerun to resume from completed
`crawlers-YYYY-MM-DD.json` files. A mismatch stops before replacing the ZIP.
Use the same worker commands below. Review lists days, distinct crawlers and
requests across **all** verification levels. Publish and roll back both
histories together. A visitor-only archive leaves crawler reads live.

- DataFast supplies daily counts by path and crawler. Queries and fragments
  are removed. IP-verified requests are verified and user-agent-only requests
  are unknown. OpenAnalytics uses its own directory for recognized names,
  including Applebot under Indexing. Other names retain the DataFast category
  and label. See [crawler verification](#server-side-events-and-ai-crawlers)
  for the default filter.
- Each day uses the midpoint between local midnights. Whole days in the
  export timezone have exact request counts. Partial days and other timezones
  can shift counts. Charts reaching before the cutover use daily buckets.
  The archive keeps status counts per page. The worker splits status classes
  proportionally across crawlers and verification groups with integer rounding.
  Per-crawler and filtered error counts are estimates. Missing statuses stay
  unknown.

The exporter pages visitor search at 250 rows, includes visitors found by goal search,
and makes one GET per distinct visitor. It waits at least 1.05 seconds
between requests and backs off on rate limits and temporary failures.
Budget at least three hours per 10,000 visitors plus network time. Repeat
the identical command to resume. It reuses the completed discovery list and
cached profiles. A separate `completedGoal=payment` visitor search covers
the same range and saves payer acquisitions in private `payment-sources.json`.
With a complete 0.16.0 cache, only this search needs network access. Later
runs reuse it too. Use the same website credentials and range. To correct a
published import, rerun the exporter, copy the new ZIP, stage it as a new
run, review and publish. Use a fresh directory to pick up provider corrections.
A mismatch between a profile's reported page count and its returned
timeline stops the export with both counts. Check for provider truncation before retrying. Treat the directory
and ZIP as sensitive. Discovery stores visitor IDs locally. The ZIP contains
paths, locations, external user IDs, identified visitors' valid email
addresses and payment references. The full profiles stay outside the ZIP
in private `*.profile.json` files. Rerun the export in the same directory
to include these fields without fetching profiles again. Older cache entries
without a profile file contribute neither field. Delete private copies,
including the ZIP, when you finish checking the import.

DataFast traffic and payment sources use the same host as live tracking.
For example, `www.google.com` and `google.com` share one Sources row and
filter. To correct referrers in existing history, stage the original ZIP
as a new run, review it and publish. A new export is unnecessary for
referrer changes alone.

**Rebuild a cached timeline offline.** To recover UUID paths or ordinary
slugs that an earlier export replaced with `[redacted]`, build the updated
checkout and repeat the original command with `--rebuild-offline`. Keep the
original domain, dates, directory, website ID (if supplied) and conversion
choices.
To include crawler history, keep `--crawlers` as well. Each day needs its
cached `crawlers-YYYY-MM-DD.json` file. Fetch missing days first by running
the export with `--crawlers` online.

```sh
pnpm run build
node scripts/datafast-history.ts example.org 2026-01-01 2026-07-01 \
  "$HOME/example-history" WEBSITE_ID --rebuild-offline
```

This mode needs no credentials and makes no network requests. It requires
`history.json`, `discovery.json`, `payment-sources.json` and each private
`<digest>.profile.json`. It replaces the converted `<digest>.json` files
and publishes the ZIP only after a complete rebuild. A missing raw profile
stops the rebuild. A redacted path cannot be recovered from the ZIP alone.
Copy the rebuilt ZIP, stage it as a new run, review and publish.

For historical Polar credit, enable **Attributed revenue** before syncing
the orders. Wait for the sync and the live attribution worker to process
them before staging. Each charge needs a live attribution row, even when
the worker found no match. Sync alone cannot supply that row. Turning the
setting on later does not itself backfill skipped orders.

Enable **Show customer emails** before staging if you want the addresses.
Keep it enabled through publication. Review shows eligible user and payment
counts, including subscription payments. Run `--review` again to refresh
the counts after changes to live matches, addresses or settings. Restage if
the original orders arrived after staging.

Continue with **steps 5–8 below** using the same site and cutover as above.
The worker reads one `datafast-history.ndjson` ZIP member with a versioned
range header, a header and ordered activity lines per visitor, optional daily crawler
headers and page counts, and a closing
event count. Check the staged events, reconstructed sessions and daily sums.
The event count includes an identity link per identified session. Daily
visitors still sum in the review. The dashboard deduplicates across days.

- Pageviews and custom goals use the provider's timestamps. URLs lose
  queries and fragments. Goals inherit the preceding page in that visit
  when available. Goal properties are available only as aggregate
  breakdowns and are omitted. Recreate saved funnel definitions separately.
- Sessions split at 30 minutes of inactivity or 24 hours elapsed. Entry and
  exit come from the first and last page. Duration spans the observed
  activity. Only sessions with a pageview count as visits. Two pages or
  a goal make a visit engaged. Active time is unknown and contributes zero.
  Bounce, duration and session counts can differ.
- Locations, device, browser, OS and acquisition repeat the known visitor
  dimensions. Region is retained on staged events but has no report.
  Referrer and campaign changes within a journey are unavailable. Channels
  use OpenAnalytics rules. Historical user IDs link to live identify hashes
  when available. Anonymous visitors can link through the optional signal below.
  New and returning use earliest known visits and stable identities.
- DataFast supplies one account per visitor, so a profile cannot rule out
  a shared browser. With customer emails enabled, an owner or admin can
  see and search the address of the single user identified on a visitor
  row or profile, including one with reconstructed history.
- Publication freezes the boundary at midnight in the export timezone,
  including when viewed from another zone. Events before it and sessions
  starting before it come from the published generation. Later traffic
  comes from live tracking. Revenue segments use the same boundary for
  visitor counts. A live purchase can still refer to a visit before it.
  A visit crossing midnight can be split.
  Crawler history, when included, replaces live crawler counts before that
  same boundary. Live performance, realtime and payment records continue
  independently.
- Only a matching Polar order can credit an existing charge. The DataFast
  export skips invalid payment references and lowercases provider names.
  For a repeated order, export and staging keep the first valid reference
  in archive order, even across visitors. The reference links sessions in the 30
  days up to and including the charge. The visits supply entry pages and
  journey touchpoints. The [visitor search](https://datafa.st/docs/api/website/visitors/list)
  uses journey analytics for goal filters. Neither it nor the
  [goals API](https://datafa.st/docs/api/website/goals/analyze) specifies
  which touch `acquisition` represents. Based on DataFast's referrer report,
  OpenAnalytics treats it as the source DataFast credits for that visitor's
  conversion. It applies to every matched order for that visitor.
- Payment referrer and UTM fields supply both first and last revenue sources
  and payment filters, including an explicit Direct. Older archives and
  visitors without a payment acquisition use the reconstructed visits.
  Traffic and segment visitor counts always use the visits' own acquisition.
  A credited source can therefore have revenue without a visit in that
  segment. The usual minimum visitor count still applies to segment rows.
  An unmatched renewal or plan change inherits the subscription's earliest
  credited journey and source, even after cutover. An
  earlier live match prevents a later import from taking over renewals.
  Live matches always win. An exact external user hash can show an unmatched
  payment on the buyer's profile without assigning a traffic source.
- Imports never create charges or billable events. Publishing switches
  journey credit and imported addresses with the visitor history. Replacing
  or rolling back the import removes its credit and addresses and restores
  the selected generation, subject to the current setting and deletions.
  The live payment facts and attribution records stay intact.

##### Seed the visitor cookie

For **First-party cookie** sites, replace the normal tracker tag with this
loader. Set the real tracking key and script URL. Supply `hasVisitorConsent()`
from your consent manager. It must return `true` only while this visitor
permits measurement, persistent storage and linking the two histories.
Run once when permission is known, before any tracker or server event.
Keep the normal [withdrawal handling](#visitor-identity). Skip this in
cookieless or strict storage mode.

```js
async function startAnalytics() {
  const key = 'oa_pk_example'
  const allowed = () =>
    hasVisitorConsent() === true &&
    !navigator.globalPrivacyControl &&
    ![navigator.doNotTrack, navigator.msDoNotTrack, window.doNotTrack].some(
      (v) => v === '1' || v === 'yes',
    )
  if (!allowed()) return
  try {
    const name = 'oa_v_' + encodeURIComponent(key) + '='
    const read = (prefix) =>
      document.cookie
        .split(/;\s*/)
        .find((c) => c.startsWith(prefix))
        ?.slice(prefix.length) || ''
    const valid = () => /^[a-f0-9]{32}$/.test(read(name))
    if (!valid()) {
      const value = decodeURIComponent(read('datafast_visitor_id='))
      if (value) {
        const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
        const token = Array.from(new Uint8Array(hash, 0, 16), (b) =>
          b.toString(16).padStart(2, '0'),
        ).join('')
        if (!allowed() || decodeURIComponent(read('datafast_visitor_id=')) !== value) return
        const host = location.hostname
        const labels = /\.\d+$/.test(host) ? [host] : host.split('.')
        for (let i = 2; i <= labels.length + 1 && !valid(); i++) {
          const domain = i > labels.length ? '' : ';Domain=' + labels.slice(-i).join('.')
          document.cookie =
            name +
            token +
            ';Path=/;SameSite=Lax;Max-Age=31536000' +
            domain +
            (location.protocol === 'https:' ? ';Secure' : '')
        }
      }
    }
  } catch {
    // Unavailable storage, malformed escape or no Web Crypto. Let oa.js handle it.
  }
  if (!allowed()) return
  const script = document.createElement('script')
  script.src = 'https://c.example.org/oa.js'
  script.dataset.key = key
  script.dataset.collector = 'https://c.example.org'
  script.dataset.visitorConsent = 'granted'
  script.dataset.visitorId = 'cookie'
  document.head.append(script)
}
startAnalytics()
```

The token is the first 32 lowercase hex digits of SHA-256 over the UTF-8
bytes of the decoded, untrimmed cookie. The export assumes the same string
is the DataFast visitor ID. The tracker takes a valid cookie first and
does not renew it. Only if a cookie cannot be set does it try a separate,
origin-local token in localStorage. That fallback cannot recreate the seed.
Offline retries and events sent before consent can be cookieless.

For signed-in visitors, call `oa.identify` with the same external ID as
DataFast. The import puts that account hash on identify events and session
ownership, and the seed on the browser's events. Visitors and profiles
can follow unambiguous identify links across browsers within the selected
range. Pageview uniques count browsers. An email is searchable when enabled
and permitted, never a substitute for an identify link.

A visitor who never returns retains their imported activity. Without the
same cookie, consent and a successful write, anonymous continuity is not
guaranteed. A cleared DataFast cookie or a new device without sign-in also
lacks that browser link in DataFast. DataFast may still recognize a visitor
when only OpenAnalytics storage or consent is missing. Clearing only the
OpenAnalytics cookie can recreate the seed while the DataFast cookie
survives and permission remains. Respect withdrawal before running the
loader again. Shared browsers, different tracker coverage and session
boundaries can prevent exact parity. Keep the loader while returning
DataFast cookies can still be recognized.

##### Optional anonymous visitor matching

Use this signal when the OpenAnalytics token differs from the seed.
Preserve existing tokens. This includes new visitors during parallel
tracking when DataFast sets its cookie after OpenAnalytics starts. Run on
HTTPS once both trackers have loaded and both cookies exist, with cookie
mode active and explicit linking permission. Use the same consent and
privacy checks and tracking key as the loader. Keep the signal through
the last day you want to compare. Remove it and its local marker after
browsers have reported and you have published a final re-stage. Clear the
marker on withdrawal. Late returners with an old random cookie cannot
recover their anonymous history automatically once the signal is gone.

```js
async function linkDataFastVisitor() {
  const allowed = () =>
    hasVisitorConsent() === true &&
    !navigator.globalPrivacyControl &&
    ![navigator.doNotTrack, navigator.msDoNotTrack, window.doNotTrack].some(
      (v) => v === '1' || v === 'yes',
    )
  if (!allowed() || !window.oa?.track || !crypto.subtle) return
  const prefix = 'oa_v_' + encodeURIComponent('oa_pk_example') + '='
  const current = () =>
    document.cookie
      .split(/;\s*/)
      .find((part) => part.startsWith(prefix))
      ?.slice(prefix.length)
  const token = current()
  if (!token || !/^[a-f0-9]{32}$/.test(token)) return
  const cookie = document.cookie
    .split(/;\s*/)
    .find((part) => part.startsWith('datafast_visitor_id='))
  if (!cookie) return
  const value = decodeURIComponent(cookie.slice('datafast_visitor_id='.length))
  if (!value) return
  const marker = 'oa_datafast_alias_sent'
  try {
    if (localStorage.getItem(marker)) return
  } catch {
    // Repeated signals are safe when storage is unavailable.
  }
  const bytes = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)),
  )
  const seed = Array.from(bytes.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('')
  if (!allowed() || token !== current() || token === seed) return
  const alphabet = 'abcdefghijklmnop'
  const digest = Array.from(bytes, (byte) => alphabet[byte >> 4] + alphabet[byte & 15]).join('')
  window.oa.track('datafast_alias', { df_sha256: digest })
  try {
    localStorage.setItem(marker, '1')
  } catch {}
}
linkDataFastVisitor().catch(() => {})
```

Send only the digest. Hash the UTF-8 bytes of the cookie value after
`decodeURIComponent`, without trimming. Encode each byte as two letters
from `abcdefghijklmnop`, high nibble first, so `df_sha256` matches
`^[a-p]{64}$`. Ordinary hex can trigger numeric redaction. The worker
translates the letters to the lowercase hex used by the archive.
Treat the digest as a pseudonymous identifier. Reserve the exact event
name `datafast_alias` for this purpose. It stays in raw storage and total
ingest counts but is hidden from named event reports, property breakdowns,
filters, funnels, goal alerts, visitor timelines and raw event exports.

At staging, the worker reads this site's live browser aliases from
`events_raw` on both sides of midnight. Custom grants must allow the
ingest user SELECT on that table. For an anonymous visitor, the seed wins
if it has live events. Otherwise the earliest alias wins, breaking ties
by the lowest stored cookie hash. Without an alias the worker uses the seed.
The worker saves the seed and other matching browser IDs with the first
imported session. **Visitors** can then show one profile even if a random
cookie resets to the seed after publication. Pageview uniques still count
distinct browser IDs. A browser claimed by competing groups cannot link
them. Shared browsers can still mix journeys. Profiles with a DataFast
account retain their seed and identify hash. From 0.22 the worker also
records their browser links. Visitor reads check sign-ins across retained
history and live traffic since cutover, even outside the requested dates.
Different account hashes disable the link, including conflicts that appear
after publication. A browser link alone never assigns a new account.

The worker freezes the candidates beside the private ZIP for retries.
Finish staging older runs before upgrading. If interrupted across the
upgrade, start a new run from the retained archive. Published generations
do not gain missing links automatically.
**DataFast visitors joined** counts each anonymous DataFast visitor once
only when an alias changed the imported browser ID away from the seed.
An alias equal to the seed and an older cookie linked to a live seed
both contribute zero.
Monthly review counts still describe the source. Publication applies the
reviewed joins to unique counts, first visits and journeys. Later signals
do not change a published generation. To pick them up, retain the ZIP
securely and repeat steps 5–8 with the same file, site, timezone and
cutover. Review and publish the **new run**. This needs no additional
DataFast requests and keeps the previous mapping available for rollback.

##### Verify DataFast timelines

Run this against the **ready for review** run before publishing, then the
**published** run after cutover. Use a private copy of the exporter output
directory inside the worker, readable by its user. It contains sensitive
profiles and order references. Keep it off public volumes and remove the
copy after checking. Use the run ID from the staging command and the same
conversion names as the export (omit the flag for none).

```sh
docker exec "$WORKER" node apps/worker/dist/imports/verify-history.js \
  --site "$SITE" --run "$RUN" --profiles /tmp/private-export --conversions=signup,purchase
```

The checker only reads Postgres and ClickHouse, using the worker's
maintenance credentials with ClickHouse read-only mode. It reads
`history.json`, `discovery.json`, each `*.profile.json` and its normalized
`<digest>.json` sibling for acquisition. A missing profile fails the check.
The original directory checks the imported interval. To include live days,
make a **fresh** export into a new private directory with the same site,
timezone and start date, extending the exclusive end to the first day
after the last complete day to compare. For example, for July 1–7 of
overlapping tracking after the July 1 cutover, run locally

```sh
node scripts/datafast-history.ts example.org 2026-01-01 2026-07-08 \
  "$HOME/example-check" WEBSITE_ID --conversions=signup,purchase
```

Use this new directory for verification only. Keep the original ZIP and
cutover unchanged. Reusing a cache or rebuilding offline cannot refresh
profiles. Allow time for ingestion and payment attribution to finish.

The first lines show how many DataFast visitors matched, how many differed,
how many appeared only in OpenAnalytics and the number of differences by
reason. A visitor can have several reasons. JSON details follow for each
visitor, extra OpenAnalytics profiles and totals. Exit status 0 means every
DataFast visitor matched, 2 means at least one differed and 1 means the
command failed. People only OpenAnalytics saw, such as a browser that blocked
DataFast's script, are listed but do not change the exit status: a DataFast
visitor whose activity landed in such a browser fails on its own row.

The checker finds the seeded browser, the staged session owner, all live
browser aliases for the digest through the comparison interval and any
matching identify account. It compares their combined activity. Sign-ins
outside the comparison window can veto a browser link but never add activity
or establish an account for that window.
`splitVisitor` means those events still belong to separate OpenAnalytics
profiles, even if the totals match. A live alias alone cannot prove that
the published profile links them. `historyIdentity` means the first
imported session is missing or has a legacy ID. Shared accounts can have
several source rows against a combined profile. Review these individually.

`visitor` is a short, site-specific HMAC for cross-referencing the report.
It cannot be matched to a cookie or profile filename by prefix.
`owners` lists short hashes of the matching OpenAnalytics profiles.
When present, paste `visitorPrefix` (a short prefix of the browser HMAC)
into **Visitors → Visitor ID**. Select **All time** to find older activity.
Profiles cover up to 50 linked IDs and page through the timeline in blocks
of 1,000 entries. The verifier checks the whole exported interval.

- Sessions compare DataFast visit count with distinct profile session
  hints on pageviews. When the visit count is missing or activity is clipped,
  the checker estimates visits using the 30-minute gap and 24-hour cap.
  Only groups with a pageview count. The checker marks the estimate
  `inferred`. A visit across cutover may become two.
- `activityOrder` compares a digest of the ordered, normalized page paths,
  event types and goal names from the export cache with the stored trail.
  Same-millisecond events form an unordered group. Intermediate timestamp
  differences alone are ignored. Linked browser trails are merged by time.
- Only pageviews, custom goals and conversions count toward the trail.
  The checker excludes engagement, web vitals, identify calls,
  `datafast_alias` and every reserved `oa:` event, including outbound links,
  scroll milestones, checkout references and purchase linking signals.
  Identify calls still establish account links.
- First and last seen use that same activity plus matched Polar payments.
  Exact milliseconds can differ across trackers.
  First touch uses the first page's UTM source, otherwise referring host,
  shown as a short hash, `direct` or null. Goals include conversions.
- Payments compare unique Polar order references with paid charges on
  the profile, including current live attribution, imported credit and
  exact external account matches. Counts alone can hide different orders,
  so the checker flags reference differences too. It does not compare
  amounts, currencies or refunds.

#### Daily totals

Run the exporter on your own machine. It reads the [DataFast Analytics
API](https://datafa.st/docs/api/website/analytics) and writes a ZIP of eight
daily CSVs. You can stage the ZIP directly in the worker without object
storage. The dashboard continues to show its current data until you publish.

1. Create the destination site and set its reporting timezone to the DataFast
   website's timezone. Keep that timezone selected when comparing the two.
2. Pick the **first calendar day to keep from OpenAnalytics**. Start the live
   tracker by that midnight and leave DataFast running while you check the
   switch. If the tracker started partway through a day, you can give that
   whole day to DataFast if the review allows it. You cannot split one day.
3. Use Node 24, pnpm and the `zip` command. From the repository checkout run
   the following commands. This example includes January 1 through June 30.
   Replace the domain, dates, private output directory and website ID.

   ```sh
   pnpm install --frozen-lockfile
   pnpm --filter @openanalytics/contracts build
   datafast websites list
   node scripts/datafast-import.ts example.org 2026-01-01 2026-07-01 \
     "$HOME/datafast-example" WEBSITE_ID
   ```

   The exporter reads `DATAFAST_API_KEY` or the DataFast CLI login in
   `~/.config/datafast/config.json`. For an account token with `analytics:read`,
   pass the website's `_id` as the last argument. For a website key omit that
   argument and the website list command. Never pass a key on the command line.
   The exporter checks the domain against the authenticated site's metadata
   and excludes the cutover day. Only completed days are eligible.

   Allow at least eight GET requests per day plus metadata. The exporter
   paginates at up to 1,000 rows, backs off on HTTP 429 and retries server
   errors. If interrupted, repeat the command to reuse completed days.
   Use a fresh directory to refetch corrected data. Keep it outside your
   checkout and remove it after verification. The cache and ZIP contain
   analytics dimensions, including page paths and goal names.

4. Copy just the ZIP to the Coolify server. Use the path printed by the
   exporter and replace `USER@HOST` with your SSH destination.

   ```sh
   scp "$HOME/datafast-example/datafast-2026-01-01-2026-06-30.zip" USER@HOST:~/datafast.zip
   ssh USER@HOST
   ```

5. On the server, find this installation's **worker**. Check the container
   name and image if the host has multiple deployments. Use a version with
   the command installed and a single running worker. The prepare job reads
   a private snapshot in that container, so avoid redeploying until review.
   The worker already has the Postgres and ClickHouse credentials.

   ```sh
   docker ps --filter label=com.docker.compose.service=worker --format '{{.Names}}  {{.Image}}'
   WORKER='paste-worker-container-name'
   SITE='example-org'
   CLI=apps/worker/dist/imports/import-file.js
   docker exec "$WORKER" node "$CLI" --help
   ```

6. Replace `SITE` with the destination slug or site ID. Copy the ZIP and
   give the worker's `node` user access. Docker copies files as root and
   the exporter restricts file access to the owner.

   ```sh
   IMPORT_DIR=$(docker exec "$WORKER" mktemp -d /tmp/datafast.XXXXXXXX)
   docker cp "$HOME/datafast.zip" "$WORKER:$IMPORT_DIR/datafast.zip"
   docker exec -u root "$WORKER" chown node:node "$IMPORT_DIR/datafast.zip"
   docker exec "$WORKER" node "$CLI" --site "$SITE" --provider datafast \
     --file "$IMPORT_DIR/datafast.zip" --cutover 2026-07-01
   ```

   The command checks the ZIP's timezone against the site. For an older
   ZIP without a timezone, verify the DataFast website's timezone and add
   e.g. `--timezone Europe/Amsterdam`. The default compressed size limit is
   256 MiB. The cutover must follow the first staged day and be at most one
   day after the last. Where live events exist, it can be at most one day
   after the first event's UTC date. Check this near midnight in other zones.

7. **Review before publishing.** The command waits for `ready_for_review`,
   prints the run ID, staged dates and row counts by report, and stops.
   Monthly visitors and pageviews sum daily counts strictly before the
   cutover. Check these against the export. The run also appears under
   **Settings → Import & Export**, where you can discard it to start over.
   If disconnected, use the same run ID to resume review.

   ```sh
   RUN='paste-run-id'
   docker exec "$WORKER" node "$CLI" --site "$SITE" --review "$RUN"
   ```

   Publishing **replaces all previously imported history** on this site.
   Review warns if there is a previous import. Include the entire history
   you want to keep in one archive. Once satisfied, publish the reviewed run.

   ```sh
   docker exec "$WORKER" node "$CLI" --site "$SITE" --publish "$RUN"
   ```

8. Reload the dashboard and choose **All time**. Compare unfiltered daily
   points. Import-aware reports use imported days strictly before the cutover
   and live data from that midnight in the viewing timezone for daily totals
   or the original export timezone for visitor timelines. The live tracker
   can still show as waiting until it receives its first event. After checking,
   remove the temporary copies.

   ```sh
   docker exec "$WORKER" rm "$IMPORT_DIR/datafast.zip"
   docker exec "$WORKER" rmdir "$IMPORT_DIR"
   rm "$HOME/datafast.zip"
   ```

   To undo the latest publication, use rollback in Settings or run
   `docker exec "$WORKER" node "$CLI" --site "$SITE" --rollback "$RUN"`.
   This restores the preceding import or returns to live data alone if
   there was none. Only one previous generation is kept.

**Browser upload with object storage.** If you have [object storage](#object-storage)
and its upload CORS rule configured, you can skip the server commands. As a
site owner or admin, open **Settings → Import & Export → DataFast**, upload
the same ZIP, check the staged counts and publish with the same cutover. The
browser proposes the earlier of the first live event's UTC date and the day
after the last imported day. Check the **All time** dashboard as above.

| DataFast measurement                       | Result in OpenAnalytics                                                                                                                                                                                                                                                              |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Overview visitors and pageviews            | Daily totals and day/week charts. Multiple days sum daily unique counts, so returning visitors can count more than once. Blends and multi-day totals are estimates.                                                                                                                  |
| Pages, referrers, countries, devices       | Visitors by path, referring host, ISO country or device class. Query strings and fragments are removed. Known source labels map to representative hosts, and Direct/None maps to direct. DataFast supplies no views per row, so the Views column contributes zero for imported days. |
| Browsers and operating systems             | Staged separately. The joint device report only merges device class.                                                                                                                                                                                                                 |
| Goal visitors and completions              | Custom event visitors and occurrences by goal name. No properties or goal definitions.                                                                                                                                                                                               |
| Sessions, bounce rate and average duration | Staged as visits, rounded bounces and total seconds (assuming milliseconds from the API). Session reports and the bounce and duration tiles still read live tracking only.                                                                                                           |

Minute and hour charts, filtered reports, individual visits, funnels and
new/returning splits cannot be reconstructed from daily totals. DataFast
reports campaigns independently of referrers. Combining those lists would
count traffic twice, so the importer omits UTM, region and city detail.
It never requests visitor profiles or writes synthetic events.

For payments use [Polar](#revenue-from-polar) separately. DataFast's revenue
and payment aggregates would duplicate transactions and cannot link a payment
to a live visit. If you need older orders, set the worker's
`REVENUE_BACKFILL_DAYS` (default 90; `OA_REVENUE_BACKFILL_DAYS` on the
Coolify blueprint) before connecting Polar. The analytics
cutover does not restrict revenue sync.

---

## What stops working when something is missing

Nothing here refuses to boot. Every one of these degrades a surface and says so
in the log, which is the deliberate shape: a deployment must not fail over a
feature it has not enabled.

| Missing                                                                          | What breaks                                                                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Mail transport (stored settings, `RESEND_API_KEY` or SMTP) on the worker         | **Magic-link sign-in cannot complete**; invitations never arrive. Nothing is sent and the link is written nowhere. Sign in with the account the first-run screen made, then configure a relay in Account → Deployment.                                                                     |
| `AUTH_TRUSTED_ORIGINS` on the api                                                | **Every browser call from the dashboard is refused.** No `Access-Control-Allow-Origin` is emitted at all — fail-closed by design.                                                                                                                                                          |
| `APP_BASE_URL` on the api                                                        | Human-facing links (invitation acceptance, billing returns) point at pages the api does not serve.                                                                                                                                                                                         |
| `GOOGLE_*` / `GITHUB_*`                                                          | No Google/GitHub button. A provider appears only when both its id and secret are present.                                                                                                                                                                                                  |
| `GEOIP_DB_PATH`                                                                  | Every event carries null geo. No country, no city.                                                                                                                                                                                                                                         |
| `CLICKHOUSE_MAINTENANCE_*` on the worker                                         | **Site and account deletion queue and retry forever** instead of erasing anything. A wait, not a loss — but a silent one.                                                                                                                                                                  |
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET`                                    | Billing surfaces disable themselves. Normally what a self-hosted install wants.                                                                                                                                                                                                            |
| `OPENAI_API_KEY` **and** no stored provider                                      | The AI assistant answers `503 not configured` — _before_ any question is charged — and the dashboard draws its chat button disabled.                                                                                                                                                       |
| `OA_CREDENTIAL_KEYRING`                                                          | Revenue-connection routes that encrypt are not mounted (404); reading and disconnecting still work. Account → Deployment closes with `no_keyring`, because it would be storing secrets it cannot protect. The Meta Ads connect route is not mounted and the worker does not sync ad spend. |
| `CREDENTIAL_SOURCE_SECRET`                                                       | No credential events are journalled at all. Reads are untouched.                                                                                                                                                                                                                           |
| `OBJECT_STORAGE_*`                                                               | Browser uploads and exports are disabled. Server imports, review and rollback remain available.                                                                                                                                                                                            |
| `REALTIME_CACHE_REDIS_URL` on the gateway                                        | Replay defence becomes per-process — correct only with a single gateway instance. It warns.                                                                                                                                                                                                |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_NOTIFY_CHAT_ID`                                 | Notifications use the log transport.                                                                                                                                                                                                                                                       |
| `ALERTS_ENABLED=false`, or no `CLICKHOUSE_MAINTENANCE_*` on the worker           | No alerts at all, or only the revenue alerts (tracking, traffic, goals and summaries read ClickHouse). Telegram also needs a bot (stored in Account → Deployment, or `ALERTS_TELEGRAM_BOT_TOKEN`); webhooks and Telegram need `OA_CREDENTIAL_KEYRING`.                                     |
| `METRICS_REMOTE_WRITE_*`                                                         | No metrics pipeline; the structured-log metrics floor remains.                                                                                                                                                                                                                             |
| `GOOGLE_SEARCH_CONSOLE_CLIENT_ID` / `_SECRET` (api and worker)                   | Google Search Console is not offered: its routes answer 404, the dashboard draws nothing for it, and the worker does not sync. It also needs `OA_CREDENTIAL_KEYRING`.                                                                                                                      |
| `QUERY_SIGNING_PUBLIC_KEY` on the collector, `COLLECTOR_INTERNAL_URL` on the api | Visitor search by your own user id answers `503 identify_lookup_unavailable`. Search by visitor ID, the browse lists and profiles still work. The api never falls back to `COLLECTOR_BASE_URL`.                                                                                            |

---

## Backups

There is one backup this repository takes, and it is not a backup strategy:

```sh
cd infra/selfhost
./snapshot.sh create --label before-something-risky
./snapshot.sh list
```

`snapshot.sh` **stops the stack**, archives both data volumes and every secret
that makes them readable, and starts it again. Cold, because a ClickHouse data
directory copied while the server is running is not a backup of anything — the
server merges parts in the background even with no writes, so a live copy can
contain a part that was being replaced, and you find that out during a restore.
`./upgrade.sh` runs it, and `./rollback.sh` restores it; that is what it is for.

**It is downtime, and it is on the same disk.** So it is the right tool for "put
this back the way it was ten minutes ago" and the wrong one for "the host burned
down". For that, everything below still applies.

`apps/worker/src/backup-watch.ts` is a _watcher_, not a backup: given
object-storage credentials it publishes `clickhouse_backup_age_seconds` from the
newest object under `backups/daily/`, so an alert can fire on the **absence** of
a recent backup. It never writes one. A timer that quietly stopped produces no
error to alert on, which is why the signal is age rather than failure.

What needs backing up off this machine, in order of how much it hurts to lose:

1. **`infra/selfhost/env/*.env` and `docker-compose.override.yml`.** Not data,
   but without them the data below is unreadable. Store them somewhere that
   survives losing this host.
2. **Postgres** — every user, site, tracking key, share link and event
   definition. Small, and the thing that makes the ClickHouse data mean
   anything. `pg_dump` on a schedule is enough:
   ```sh
   docker compose exec -T postgres pg_dump -U openanalytics openanalytics | gzip > oa-pg-$(date +%F).sql.gz
   ```
   On [Neon](#using-neon) there is no local container to ask. Neon keeps the
   history and restores to a point in time, and `pg_dump "$DATABASE_URL"` from
   any machine gives you a copy that lives off Neon as well, provided that
   `pg_dump` is at least as new as the server (see
   [NEON.md](infra/selfhost/NEON.md#running-it)).
3. **ClickHouse** — the events. Large and append-mostly. ClickHouse's own
   `BACKUP DATABASE analytics TO S3(...)` writes straight from the server to a
   bucket; run it from a timer on the host and keep the object off this machine.
4. The Valkey queue volume, only if you cannot tolerate losing events that are
   in flight — usually seconds' worth.

Two things worth knowing before you rely on any of it:

- **A backup nobody has restored is a guess.** Restore into a scratch database
  on a schedule and compare row counts. The hosted deployment does this weekly,
  because both a rehearsal that fails every week and one that stopped running
  look identical from outside.
- **If you encrypt backups with a customer-supplied key, losing that key is
  worse than having no backups**, because it looks like being covered. Keep a
  copy somewhere that is not the machine it protects.

---

## Operating it

### Upgrades and going back

If you pinned `BOT_RULESET_VERSION`, remove the override or set it to `4`
before upgrading. Services check the version at startup. The default follows
the build. Ruleset v4 also rejects short or undefined user agents and
scripted HTTP clients embedded in browser strings. TikTok and Douyin in-app
browsers remain eligible.

```sh
git fetch --tags
git checkout v0.8.0            # the release you are moving to
cd infra/selfhost
./upgrade.sh                   # tells you what it costs, then does it
```

**On a box with less than 25 GB free, clear the previous release first.** The new
images are pulled before the old ones are released, so the upgrade briefly needs
room for two generations of about 13 GB each. Without it the pull fails part-way
through extracting a layer, with `no space left on device` naming a file inside
`node_modules` and nothing naming the disk:

```sh
docker image prune -a -f       # keeps whatever the running containers use
```

Run it from the **new** checkout: the script that performs an upgrade ships with
the version being upgraded to. It works out the target from the tag you are
standing on, takes a snapshot, points `.env` at the new images, pulls them and
brings everything up. On an architecture with no published images,
`./upgrade.sh --from-source` builds instead.

**0.7.0 → 0.8.0 asks nothing else of you either**, and it is short:

- **The hourly rollup tables are dropped.** ClickHouse migration 0029 removes
  the ten `*_1h` tables 0.7.0 stopped writing; nothing had read them since
  0.7.0 moved every chart to the fifteen-minute rollups. Site deletion stops
  naming them in the same release. The `*_1d` tables stay.
- **The history fill checks itself against your raw events.** In 0.7.0 it
  compared its sums with the frozen hourly tables, so an upgrade with the
  worker still running could log one `history fill backfill-15m failed` with
  `additive_mismatch` over history that was complete. It now compares with
  `events_raw`, which every rollup is built from, so that line no longer
  appears for that reason — when it does appear, the filled history really
  disagrees with the raw events, and the report above it says where.
- **Going back from 0.8.0 is a restore, not an image tag.** 0029 deletes the
  hourly tables, so the 0.7.0 images would find tables missing. Use
  `./rollback.sh` to the snapshot `./upgrade.sh` took, as below.

**Skipping 0.7.0 (0.6.0 → 0.8.0) is supported and asks nothing extra.** The
migrate container applies ClickHouse migrations 0025 through 0029 in one run
and fills the fifteen-minute rollups from your raw events afterwards, so
everything 0.7.0 describes below happens too — only the hourly tables are gone
by the time the fill runs. That is safe because the fill reads `events_raw`
and checks itself against `events_raw`; no step of it needs an hourly table.
Read the 0.7.0 notes below for what the fill costs on a large install.

**0.6.0 → 0.7.0 asks nothing else of you either, but it does more while it
runs**, so it is worth knowing what you are watching:

- **Every chart now reads fifteen-minute rollups instead of hourly ones.** That
  is what lets a site report on any IANA timezone, including +05:30 and +05:45,
  which 0.6.0 refused. ClickHouse migrations 0025–0028 add the new tables, stop
  the hourly ones from being written (they stay as frozen history, and a later
  release drops them) and add `backfill_ledger`.
- **The migrate container fills the new tables from your history, by itself.**
  After the migrations it runs three fills — the eight view-backed families,
  the session rollups and the revenue rollups (the worker then re-rolls revenue
  history a month per pass). Each fill writes only what is missing, a site's
  quarter hour that has events and no rollup row, so it is safe on any state
  and the next start writes nothing. It reads every raw event once, so on a
  large install the migrate step takes noticeably longer than usual, once. A
  fill that fails is logged as `oa-migrate: history fill … failed` and does
  **not** stop the stack: the next `docker compose up -d` retries it. Each
  fill that wrote something leaves a row you can read with
  `docker compose run --rm migrate node packages/clickhouse/dist/cli.js ledger`.
- **If the worker keeps running through the upgrade** — a platform redeploy, or
  `docker compose pull && docker compose up -d` without `./upgrade.sh` — one
  quarter hour can come out short: the one in which the new views were created
  counts only the events that arrived after that moment. `./upgrade.sh`
  stops everything first, so it does not have that. (0.7.0 could also log one
  false `additive_mismatch` here; 0.8.0 no longer does.)
- **ClickHouse gets new grants**, for the two rollups the worker writes itself.
  They are rendered when its container is created, and the new image tag is
  what recreates it, so `./upgrade.sh` and a platform redeploy deliver them
  without a step of yours. If you run your own ClickHouse image, see the
  recreate note below.
- **Every site now has a reporting timezone.** Postgres migration 0046 gives
  each site without one its owner's account timezone, or UTC, and makes the
  column required. The dashboard, widgets, the share page and the MCP server
  all read on it; a reader can switch their own view from the header.
- **Disk:** the fifteen-minute tables hold up to four rows for every hourly
  one. Measured on a real install they came to about a tenth of the size of
  the raw events.

Going back is `./rollback.sh` to the snapshot the upgrade took, as for any
release.

**There are no down migrations, and that is a decision rather than an omission.**
A reverse migration is code that runs once, in an emergency, having never been
run before — and the alternative is honest: an upgrade takes a backup first, and
going back is a restore.

```sh
./snapshot.sh list
./rollback.sh --to backups/20260812T140000Z-pre-v0.3.2
```

Three costs, and they belong here rather than in the rollback instructions,
because this is where you can still decide otherwise. `./upgrade.sh` prints them
and waits:

1. **Downtime**, for the length of the snapshot and the restart. Everything
   stops, the collector included, so events browsers try to send during the
   window are refused and lost — the tracker does not retry them. Pick a quiet
   hour.
2. **Going back loses data.** The restore replaces both stores wholesale, so
   every event, account and setting recorded after the snapshot goes with it.
   There is no partial or merged outcome. The cost of deciding to roll back
   therefore grows with every hour the new version runs, which is the argument
   for checking the dashboard right after an upgrade rather than the next
   morning.
3. **Disk.** A snapshot is a compressed copy of both stores and nothing deletes
   it for you. `./snapshot.sh list` shows what has accumulated;
   `--keep <n>` prunes.

Rolling back across versions means going back in the tree too — the compose file
and the migration set are part of the version:

```sh
git checkout v0.3.1
cd infra/selfhost && ./rollback.sh --to backups/20260812T140000Z-pre-v0.3.2
```

`rollback.sh` restores the configuration from the snapshot as well, moving the
current `env/*.env` aside first rather than deleting it, and takes its own
snapshot before it starts — so a rollback is itself reversible. `--keep-config`
and `--no-pre-backup` turn off each of those when you have a reason.

Two orderings the compose file already encodes, worth knowing if you deploy the
services by hand:

- **gateway before api.** The api sends a field on every gateway query that an
  older gateway rejects outright, so an api-first deploy breaks analytics reads
  for the length of the window; gateway-first has no window at all.
- **the worker with the migrations.** A site deletion is completed only by a
  worker that knows every table the migrated database holds, so between the
  migrations and the new worker starting no site deletion finishes. They are
  still accepted and worked, and the new worker redoes whatever an older one
  could not have done; do not leave an old worker running against a migrated
  database for longer than the upgrade takes.
- **ClickHouse needs a recreate, not a restart**, whenever its users or grants
  change. `docker compose restart` re-runs the entrypoint with the container's
  _original_ environment, so the new value silently never arrives:
  ```sh
  docker compose up -d --force-recreate clickhouse
  ```
  Every migration that adds a table the worker writes also needs a line in
  `infra/selfhost/clickhouse/oa-entrypoint.sh` and one of these recreates.
  Without it, inserts into the new table fail while ordinary traffic keeps
  flowing — the quiet half of the failure.
- **Schema migrations are fatal, history fills are not.** The `migrate`
  container stops the stack if a migration fails, because nothing may run
  against a schema it was not built for. The history fills that follow them
  only log a failure, because stopping the stack there would stop the
  collector too, and every event sent meanwhile would be lost for the sake of
  a report that the next start completes.

### The tracker

The tracker skips events and heartbeats when WebDriver, PhantomJS, Nightmare or Selenium browser markers are present.
The check stays in the browser. A WebDriver test can call the tracker API
and load configuration, but to verify a visit in the dashboard use a regular
browser. Linux, a search referrer and a visit without clicks are all allowed.

**Pageviews and visits.** Each document load counts once. In a single-page
app the tracker follows `pushState` and back/forward navigation (`popstate`).
Only pathname changes start pageviews. The tracker waits 100 ms after the
last change to capture the sanitized URL, and up to 500 ms from navigation
for the title. A `replaceState` redirect during that wait for the URL changes
the destination without starting another pageview. Later events and heartbeats
use the current URL. Query and fragment changes alone do not count. A checkout
ID on a same-path push can still trigger a purchase signal.
If the tracker misses a route change, call `oa.pageview()` after navigation.
A manual call on the same pathname does not record another pageview.

A visit requires at least one pageview, including in imported visitor
timelines. Engagement, sign-ins and server-only goals can still be recorded
and joined to a later view. On their own they add no visit, bounce or time to
the averages. Send a server `page_view` for an actual page request. Visitor
profiles count distinct session hints with a pageview in range and show
other activity separately. A truncated timeline can omit an earlier view.
The overview groups activity server-side and can combine several tab hints.

Realtime counts active visitors. A pageview opens presence. Other browser
events and heartbeats can extend it for five minutes at a time. After it
expires, another pageview is needed to appear online again.

**Path privacy.** Browser events, server events, crawler hits and DataFast
timelines replace email addresses, IP addresses and credential-like path
segments with `[redacted]`. A complete hexadecimal UUID in 8-4-4-4-12 form
is preserved. Ordinary slugs such as `/blog/2026-07-20-summer-update`
stay visible. Long token-like strings and UUIDs with extra text are
redacted. The collector applies the rule to both the stored page URL
and its path. The change affects newly ingested data and imports staged
after upgrade. Previously stored live URLs are unchanged.

New live events and DataFast imports treat these checkout, billing and
sign-in hosts like self-referrals. They contribute no referrer and a return
from one of them cannot revive a leftover `ref` tag or click ID. Explicit
UTM fields still apply.

- Polar uses `polar.sh`, `buy.polar.sh` and `sandbox.polar.sh`.
- Stripe uses `checkout.stripe.com`, `buy.stripe.com`, `billing.stripe.com`,
  `invoice.stripe.com` and `connect.stripe.com`.
- Google sign-in uses `accounts.google.com` and the corresponding country
  hosts, including `accounts.google.mk`, `accounts.google.co.uk` and
  `accounts.google.com.au`.

The list matches exact canonical hosts. Other hosts such as `google.com`,
`accounts.google.evil.com` and `github.com` remain eligible. Stored live events, sessions and rollups
keep their existing referrers. No rebuild is needed.

`oa.js` is built once per `up` by the `tracker-build` container into a volume
Caddy serves. It is cached for an hour and never versioned: a fixed filename
means a fix reaches every visitor within an hour without anyone editing a
snippet, and that hour is also the ceiling on how long a broken tracker survives
after you fix it. To publish a change immediately after an upgrade:

```sh
docker compose up -d --force-recreate tracker-build     # pulled images
docker compose up -d --build --force-recreate tracker-build   # built here
```

Both `oa.js` and `oa.js.gz` are written together — a stale `.gz` beside a fresh
`.js` is what almost everyone would be served.

#### Serving the tracker through a site's own domain

Content blockers stop analytics by the host a request goes to and by generic
patterns on hosts, paths and file names. Settings › Installation offers a site
two ways around both: a subdomain of its own domain, or a path on its own
origin.

**A custom subdomain** (`o.example.com`) is a DNS record pointing at the
collector, which serves that name as a second name of its own. Nothing runs on
the site and no key is involved: the collector reads nothing from its own
hostname, and the name joins the collector's existing route, so it gets a
certificate and the same client-identity hygiene as `OA_COLLECTOR_HOST`. On
this compose file, list the names in `OA_COLLECTOR_EXTRA_HOSTS` in
`infra/selfhost/.env` (space-separated) and run `docker compose up -d caddy`;
the Caddyfile puts them on the collector's own site block. The record must be
**DNS only** (Cloudflare's grey cloud): proxied, the collector would see the
CDN's addresses instead of the visitors' and could not answer the ACME
challenge. Coolify and Dokploy have their own steps in
[COOLIFY.md](infra/selfhost/COOLIFY.md) and
[DOKPLOY.md](infra/selfhost/DOKPLOY.md).

**A path on the site** serves the script and its requests from a path on its own origin
(`/_o/s.js`, `/_o/v1/events`, …) through a small proxy it runs. The
dashboard's docs page _Serve OpenAnalytics through your own domain_ and
Settings › Installation print that proxy for Next.js, a Cloudflare Worker,
nginx and Caddy. Nothing changes on your side of it — the proxy calls your
collector host like any browser — except one rule an operator should know:

**The forwarded address is believed only under a key of the same site.** The
proxy sends the visitor's address in `X-OA-Client-IP` and one of the site's
`server_ingest` keys in `X-OA-Proxy-Key` — minted from Settings › Installation
with the `ingest:proxy` grant, which vouches here and is refused on
`/v1/server/*`, so a key leaked from wherever the proxy runs cannot post
events. (An `ingest:write` key vouches too.) The proxy sends the key and the
address only with the event batch and the heartbeat, talks only to the
collector's https origin with its certificate verified, and never follows a
redirect. The collector uses the forwarded
address for geo, rate limits, the cookieless visitor hash, IP exclusions
and data-centre marking only when that key is live, unexpired and belongs to the site the
tracking key resolved to, and the address is one bare IP — no port, brackets
or zone id. It then uses the address in one canonical spelling (IPv4 for an
IPv4-mapped IPv6 address), so two hops that spell one visitor differently still
count one visitor. Otherwise it uses the connecting address as always — which,
for a proxy, is the proxy's, so a proxy without its key is held to one
visitor's rate limit rather than let through. The site-wide and daily ceilings apply either way. Neither header is
logged, and `client_identity_hygiene` needs no change: a client that sends
`X-OA-Client-IP` without the key is treated exactly as one that does not.

`collector_proxy_forwarded{site_id,endpoint,outcome}` counts proxied requests by
outcome: `trusted`, `rejected` (no key, a wrong or revoked one, or another
site's), `invalid_address`, and `unverifiable` (this collector has no database
to resolve keys against). A site whose rate is all `rejected` has a proxy
without its key.

A smoke test on every CI run (`node scripts/blocklist-check.mjs`) checks every
URL the tracker requests against EasyList, EasyPrivacy, uBlock Origin's
filters and privacy list, and AdGuard Tracking Protection, as a third party,
on a same-site subdomain, at a site's root and behind the proxy. A surviving
rule that names a path or file name of ours fails the build. It catches a name
of ours walking into a generic rule; it is not a guarantee that no blocker,
configured some other way, stops the tracker.

#### Visitor identity

New and upgraded sites use **Cookieless**. The collector derives a site-scoped
HMAC from the address, coarse browser class and UTC day, then discards the
address. The tracker still uses technical browser storage for the session
hint, retry queue, consent choice and config cache. `data-storage="none"`
keeps these in memory and disables persistent visitor identity entirely.

An owner or admin can select **Settings → General → Visitor identity →
First-party cookie**. This lets the same browser count once across days and
complete a visitor funnel across visits. A matched conversion can include the
original acquisition session within the existing 30-day attribution window.
Session inactivity rules, `identify()` and revenue settings are independent.

**Obtain consent first.** This is pseudonymous tracking. Explain the purpose,
duration, storage fallback and withdrawal process in your notice. Review local
rules, including [EU guidance on cookies and withdrawal](https://europa.eu/youreurope/business/growing/digitalising/online-privacy/index_en.htm).
If your policy requires consent before any device access or measurement, load
the tag only after consent. For cookieless measurement before the visitor
chooses, keep the standard tag and call the tracker from your consent manager
once it has loaded.

```js
function onVisitorConsentChange(granted) {
  oa.visitorConsent(granted === true)
}
```

Pass `true` only after explicit permission. Pass `false` on withdrawal to
delete the ID and resume daily identity. Have your consent manager apply the
choice on every page, tab and origin. When valid permission is already known, render
`data-visitor-consent="granted"` on the script for that visitor only. Avoid
caching a granted tag in shared HTML. The tracker waits up to 10 seconds for
site config before sending the landing view and first heartbeat. If config
fails or times out, the tracker sends the view cookieless. Hiding or leaving
the page during the wait sends it immediately by beacon, also cookieless.
When a late response confirms cookie mode, a browser that already has an ID
goes back to it for the rest of that page. A new visitor stays cookieless until
the next page load, so one visit is not split between two identities. Offline
retries stay cookieless.
A later grant never relabels prior events.
`oa.consent("granted")` alone does not grant visitor storage. A general denial
also revokes visitor storage.

If the site uses **First-party cookie**, say so on the tag too:

```html
<script
  async
  src="https://c.example.org/oa.js"
  data-key="oa_pk_example"
  data-collector="https://c.example.org"
  data-visitor-id="cookie"
></script>
```

The tracker then does not wait for site config to learn the mode. A visitor
with permission has their ID from the first event, even if the page is hidden
at once or config never loads. This is not permission: it changes nothing
until `data-visitor-consent="granted"` or `oa.visitorConsent(true)`. Strict
storage and honoured opt-out signals still block it. The site setting still
decides. On a cookieless site the collector ignores the ID, and the tracker
deletes the cookie when config arrives, on every page load. So remove the
attribute when you switch a site back to **Cookieless**.

By default the tracker honours Global Privacy Control (GPC) and Do Not Track
(DNT). The collector also returns cookieless config and drops requests with
`Sec-GPC: 1` by default. Setting `data-respect-gpc="false"` on the tag and
`INGEST_RESPECT_GPC=false` on the collector allows measurement of GPC visitors.
In cookie mode this also gives them the first-party cookie after visitor
storage consent. For DNT, `data-respect-dnt="false"` on the tag alone has the
same effect. Neither setting overrides strict storage or a consent denial.

The tracker generates 128 random bits using Web Crypto. It saves
`oa_v_<tracking key>` for 365 days with `Path=/`, `SameSite=Lax` and `Secure`
on HTTPS. The widest cookie domain the browser accepts shares the ID between
subdomains using that key. Only enable this where all those subdomains are
trusted. Their servers receive the cookie too, so exclude Cookie headers and
ingest bodies from proxy and application logs. If cookies fail, the tracker
uses the same key in origin-local `localStorage`, respecting the original
expiry. Clearing storage changes identity on the next load. Changing keys
or losing the identity secret starts a new identity. The collector stores only a
purpose-separated, site-scoped HMAC of the token.

The tracker keeps the first valid token it sees for the current page, even
if another script rewrites a cookie, cookie access changes or the order of
same-name cookies changes. The browser exposes neither their domain nor
their creation time to the reader. A reload reads storage again. Withdrawing
permission or receiving an explicit cookieless configuration clears the
cached choice and stored tokens. If neither store works at first, the page
continues cookieless.

The 365 days are a requested lifetime. [Safari’s tracking prevention](https://webkit.org/tracking-prevention/)
can delete script-written cookies and localStorage after seven days without
interaction with the site. This affects cookie mode in general, including
seeded cookies. A script-written DataFast cookie would face the same limit.
How DataFast sets its cookie is unverified.

Switching modes affects future requests after config caches refresh. The
collector ignores stale tokens in cookieless mode. A browser with permission
clears its stored token when it receives that mode. A device that never sees
the change can retain its old token until expiry. Existing events are never
rewritten. A switch or a mid-visit consent change can split one visit and
increase unique counts temporarily. Over longer ranges, repeat visits with
the same token usually reduce unique counts. Different browsers still count
separately, and people sharing one browser can count together.

### MCP

The api is an MCP server at `https://<OA_API_HOST>/mcp` (streamable HTTP,
POST only). A client signs in with OAuth: it finds the authorization server
from `/.well-known/oauth-protected-resource`, registers itself, and sends you
through a consent screen that lists the scopes it asked for. Private API keys
are not accepted there; they read `/v1/read` directly.

Every tool is a request against the api's own routes with your token, so
membership, roles, the site's status and the query budget apply exactly as
they do in the dashboard. The read tools:

| Tool                                                                                               | Scope            | Reads                                                                                                                         |
| -------------------------------------------------------------------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `list_sites`, `site_install`                                                                       | `site:read`      | Your sites; one site's snippet and tracking key                                                                               |
| `site_overview`, `site_timeseries`, `top_pages`, `top_sources`, `geography`, `devices`, `sessions` | `analytics:read` | The dashboard's aggregate reports                                                                                             |
| `custom_events`, `performance`                                                                     | `analytics:read` | Custom events with their labels; web vitals                                                                                   |
| `custom_event_properties`                                                                          | `analytics:read` | One custom event's top property values per key, plus an `other` row                                                           |
| `referrer_paths`                                                                                   | `analytics:read` | The pages on a referring site that sent visits, at most 92 days                                                               |
| `outbound_links`                                                                                   | `analytics:read` | Where visitors left by a link: destination hosts, or URLs under one                                                           |
| `new_vs_returning`                                                                                 | `analytics:read` | New, returning and unknown visitors of a range, at most 92 days                                                               |
| `ai_crawlers`, `ai_crawled_pages`, `ai_crawled_vs_referred`                                        | `analytics:read` | AI crawler hits by purpose and crawler, the pages they fetched, and crawled vs. sent visitors                                 |
| `funnel_results`                                                                                   | `analytics:read` | A stored funnel by id, or ad-hoc steps: counts and conversion per step                                                        |
| `recent_visitors`, `visitor`                                                                       | `analytics:read` | Visitors of the last 1–24 hours, and one visitor's profile up to the read range ceiling                                       |
| `visitor_search`                                                                                   | `analytics:read` | Find visitors by your own `identify()` user id or a visitor id, or browse recent, identified or paying ones                   |
| `list_funnels`, `list_event_definitions`, `list_widgets`, `share_settings`                         | `analytics:read` | A site's saved funnels, event definitions, widgets and share settings                                                         |
| `list_mentions`                                                                                    | `analytics:read` | Public X posts that mention a site, newest first                                                                              |
| `list_notes`                                                                                       | `analytics:read` | Notes the team pinned to moments on a site's chart, newest first                                                              |
| `revenue_summary`, `revenue_timeseries`                                                            | `revenue:read`   | Revenue totals and buckets. Owners only                                                                                       |
| `revenue_by_source`, `events_before_purchase`                                                      | `revenue:read`   | Revenue by source or entry page; events before buying. Owners only                                                            |
| `revenue_segments`                                                                                 | `revenue:read`   | Visitor segments (source × country × device) by value. Owners only                                                            |
| `lifetime_value`, `lifetime_value_by_acquisition`, `lifetime_value_cohorts`                        | `revenue:read`   | Customer lifetime value, by acquisition and by cohort. Owners only                                                            |
| `subscription_summary`, `subscription_timeseries`                                                  | `revenue:read`   | MRR, churn, trials and new vs renewal charges. Owners only                                                                    |
| `ads_campaigns`                                                                                    | `revenue:read`   | Meta ad spend, revenue and ROAS per campaign. Owners only                                                                     |
| `search_console`, `search_console_landing_pages`                                                   | `analytics:read` | Google Search Console queries, pages, countries, devices; landing pages beside visitors and revenue (revenue for owners only) |
| `alert_history`                                                                                    | `analytics:read` | Alerts the site sent and each channel's delivery status. Owners and admins; revenue alerts to owners only                     |
| `team_members`                                                                                     | `team:read`      | A site's members, with email addresses                                                                                        |

The write tools need the matching write scope (`sites:write`, `funnels:write`,
`events:write`, `widgets:write`, `share:write`, `notes:write`) and the role the
dashboard would need. None of them deletes collected data; `archive_funnel` hides a
funnel and can be undone. `delete_note` removes a chart note for good, so it is
marked destructive and an MCP client asks you before it runs. A note is text
your team wrote, not collected data. `create_note`, `update_note` and
`delete_note` need `notes:write`, so an application authorized before this
scope existed has to be authorized again to use them.

`custom_events`, `custom_event_properties`, `outbound_links`, `performance`,
`funnel_results`, `recent_visitors`, `visitor` and `visitor_search` read `/v1/read/analytics/*` routes that only a person's credential
reaches: an OAuth token or a dashboard session. A private API key gets `403`
there. The visitor reads show a visitor's revenue only to an owner whose
grant includes `revenue:read`, and never list individual payments.
`visitor_search` is the one read tool that sends a `POST`: a user id belongs in
a request body, never in a URL. None of the visitor tools reaches the in-app
assistant.

### X mentions

A site's owner or admin can turn on mention watching in the site's settings.
For each such site the worker searches X through an fxtwitter-compatible search
service and stores the public posts it finds, so the dashboard can list them.

What it sends, and where: the site's domain (its first domain, alphabetically)
and up to five extra search terms the owner typed, to `MENTIONS_X_API_URL`.
Nothing about the site's visitors is sent. Requests go out without credentials
and with a `User-Agent` naming OpenAnalytics. Watching is off for every site
until someone turns it on.

The worker also downloads the authors' profile pictures from `pbs.twimg.com`
(the small version, once a week at most per author, and from no other host),
stores them in Postgres, and the dashboard shows them from your own API, so
viewers never contact X. The metric `worker_mention_avatars{status}` counts
those downloads; a failed one is tried again on a later poll and never marks
the site's search as failed. The dashboard loads those pictures with the
browser's session cookie, which reaches the API when the dashboard and the API
are on the same site (for example `app.example.com` and `api.example.com`). If
they are on different sites, the pictures don't load and authors show as
initials instead.

| Variable                | Where       | Default                     | What it does                                                                                             |
| ----------------------- | ----------- | --------------------------- | -------------------------------------------------------------------------------------------------------- |
| `MENTIONS_X_API_URL`    | worker      | `https://api.fxtwitter.com` | The search service. Point it at your own fxtwitter to keep the searches off the public instance.         |
| `MENTIONS_ENABLED`      | worker, api | `true`                      | `false` stops the poller for every site, whatever the site settings say, and hides the Mentions screens. |
| `MENTIONS_POLL_MINUTES` | policy      | `60`                        | How often each site is searched, 15 to 1440 minutes.                                                     |

To turn it off for the whole install, set `MENTIONS_ENABLED=false` in both
`env/worker.env` and `env/api.env` and restart both. The worker stops polling;
the api reports the feature as unavailable, so the dashboard drops the
Mentions tab and settings panel, and turning watching on for a site is refused. Posts already found stay in the
dashboard until the site is deleted. The metric `worker_mentions_poll{status}`
tells you whether searches are working; a site's settings screen also shows
when its last search ran and why it failed.

### Meta Ads

A site's owner can connect one Meta ad account in Settings → Integrations →
Meta Ads. The worker then reads the account's daily spend per campaign every
six hours, and the overview shows an Ad campaigns card with spend, revenue and
return on ad spend (ROAS) per campaign. Only the owner sees the card and the
connection, the same as every revenue read.

What it sends, and where: the ad account id and the access token, to
`graph.facebook.com` (Graph API v27.0), with the token in an
`Authorization: Bearer` header. The worker sends them on every sync; the API
sends them once when the owner connects, to check the token can read the
account. Nothing about the site's visitors is sent. Allow outbound HTTPS to
`graph.facebook.com` from the worker and the API if your network restricts
egress.

The token is stored encrypted with `OA_CREDENTIAL_KEYRING`, the same way a
revenue provider key is, and is never shown again, logged or returned by the
API. Without a keyring the connect form answers that the deployment cannot
store a token, and the worker does not sync. Disconnecting deletes the token
and the spend that was read with it.

To make the token, in Meta's own screens:

1. In Meta for Developers, create an app of the Business type and add it to
   the business that owns the ad account.
2. In Meta Business Settings, add a System User and give it access to the ad
   account. Viewing performance is enough.
3. Generate a token for that System User with the app, with the `ads_read`
   permission and no expiry. Reading your own ad accounts needs no App Review.
   If your business requires expiring tokens, the token lasts 60 days and the
   card asks for a new one when Meta refuses it.

How revenue is matched to a campaign: by last-touch `utm_campaign`, compared
trimmed and case-insensitively with the campaign's name or its id. Tagging ad
links with `utm_campaign={{campaign.id}}` keeps the match when a campaign is
renamed. Spend is converted to the site's reporting currency at each day's ECB
rate; when a day has no rate, ROAS shows as a dash with the reason instead of
a guess.

Each sync reads the last three days, because Meta restates recent spend. The
first sync of a connection reads those three days first, then the 90 days
before them in 30-day chunks; each chunk is saved as it completes, so a first
sync cut short by a rate limit picks up where it stopped. Above 75% of any
Meta rate-limit budget (the `x-app-usage`, `x-business-use-case-usage` and
`x-ad-account-usage` headers) the worker stops calling Meta until the budget
recovers. When Meta refuses the token, syncing stops for that site until the
owner connects again. When the worker cannot decrypt a stored token (a key was
removed from `OA_CREDENTIAL_KEYRING`), the card says so and syncing goes on:
put the key back and restart the worker, which retries those sites on its
first tick, or have the owner reconnect. Spend read for a connection that was
disconnected or switched to another account while the sync ran is discarded.
The metric `worker_meta_ads_sync{status}` counts syncs by outcome (`ok`,
`paused`, `superseded`, `unauthorized`, `credential_undecryptable`,
`rate_limited`, `unavailable`, `invalid_response`, `error`) and
`worker_meta_ads_spend_rows` counts the campaign-days written.

The Ad campaigns card and `ads_campaigns` read revenue for the 499
`utm_campaign` values with the most last-touch revenue in the range; a campaign
whose value ranks below them shows no revenue.

### Revenue from Polar

Revenue, visitor payments, buyer counts, attribution and sale alerts require
a paid charge. Stripe reports `succeeded` and Polar reports `paid`. A pending
charge starts counting on settlement in its original occurrence bucket.
Partially and fully refunded charges keep their gross. Separate refunds
reduce net revenue in the period of the refund.

**Upgrade** runs the Postgres and ClickHouse migrations automatically. On its
first claim for each existing site, the upgraded worker schedules both
`revenue_15m` and `revenue_1d` for recomputation from current `revenue_events`
facts. The worker processes older buckets a month per pass and replays old
attribution in bounded batches. Historical reports may disagree while this
runs. No manual backfill or new configuration is required.

A site's owner can connect Polar in Settings → Integrations, the same way as
Stripe: an access token first, then (optional, recommended) a webhook. Besides
payments and refunds, the connection reads Polar's subscriptions, so the
Subscriptions card and the `subscription_summary` / `subscription_timeseries`
MCP tools show MRR, new, expansion, contraction and churned MRR, trials and
cancellations, and every payment is labelled new, renewal, plan change or
one-off. A renewal or a plan change is revenue but not a conversion: it does
not count as an order or a buyer in revenue by source, revenue segments,
funnel steps or events before purchase. Customer lifetime value reads a Polar
customer exactly as it reads a Stripe one: their orders, refunds and
subscriptions, joined by the same customer pseudonym.

**The token.** An Organization Access Token, created in the Polar
organization's settings, with exactly three scopes:

| Scope                | What it is read for                              |
| -------------------- | ------------------------------------------------ |
| `orders:read`        | Payments, and each order's billing reason        |
| `refunds:read`       | Refunds                                          |
| `subscriptions:read` | Subscriptions: MRR, trials, cancellations, churn |

A token without `subscriptions:read` still syncs payments and labels them, and
the worker logs `revenue_lifecycle_sync_failed` with `reason: unauthorized`
without marking the connection degraded. Subscriptions then arrive only by
webhook, and one that existed before the webhook was added is never listed.

**The webhook.** In Polar, add an endpoint at the address the Integrations
panel shows, with the **Raw** format and API version **`2026-10`**, and paste
its secret into the panel. Every API request the worker makes names
`2026-10` too (`polar-version`), because the payloads were read from that
version; Polar answers an unversioned request with its newest one.
Subscribe it to every event (anything not consumed is acknowledged and
ignored), or exactly to these:

`order.created`, `order.updated`, `order.paid`, `order.refunded`,
`refund.created`, `refund.updated`, `checkout.created`, `checkout.updated`,
`subscription.created`, `subscription.updated`, `subscription.active`,
`subscription.canceled`, `subscription.uncanceled`, `subscription.revoked`,
`subscription.past_due`, `subscription.paused`, `subscription.resumed`,
`subscription.cycled`, `subscription.migrated`.

Polar sends `subscription.updated` for every change to a subscription, so the
more specific subscription events add nothing beyond it. Without the webhook
the numbers are still complete, only slower: the scheduled sync lists new
orders, newly started subscriptions and newly canceled ones every few minutes.
What only the webhook sees promptly is a plan, seat or pause change on a
subscription older than the sync window
(`REVENUE_RECONCILE_WINDOW_HOURS`); the sync does not re-list those, so
without a webhook such a change is picked up only by a reconnect.

**Linking payments to visits.** Revenue totals need nothing more. A payment
counts toward a source, a campaign, a funnel or lifetime value by channel only
when it is linked to a visit, and for that the site turns **Attributed
revenue** on and uses one or both of these (they name the same visitor, so a
payment is never counted twice):

1. **The success page, no code.** Send the buyer back to a page that has the
   script, with Polar's checkout id in the address:
   `https://example.com/thanks?checkout_id={CHECKOUT_ID}` as the success URL
   of a checkout you create (`success_url`), or in a checkout link's settings
   in Polar. The `@polar-sh/nextjs` Checkout handler adds `checkout_id` by
   default. The script then sends one `oa:purchase` signal carrying that
   id, and the order Polar creates carries the same id. It is a linking
   signal, not a conversion you tracked: it is left out of the events list
   and of conversion counts, so a site that also sends its own purchase event
   sees each sale once. A site that redacts `checkout_id` (redacted query
   keys) sends none, `data-auto-purchase="false"` on the script tag turns it
   off, and `checkout_id` is removed from every page address and referrer
   the script records, whatever the setting.
2. **A checkout reference, for a buyer who never comes back.** In the browser,
   `window.oa.checkoutRef()` returns a reference (`oa_` and a random UUIDv7,
   one per page load, so two checkouts started from one page share it; it
   names the checkout, not the person, and it is not a one-time token) and
   records it
   against the visitor as an `oa:checkout` conversion. Put it in the
   checkout's metadata: `metadata: { oa_ref: ref }` on
   `POST https://api.polar.sh/v1/checkouts/`,
   `&metadata=${encodeURIComponent(JSON.stringify({ oa_ref: ref }))}` on the
   `@polar-sh/nextjs` Checkout route, or `?reference_id=${ref}` on a checkout
   link (the one key a link copies into the checkout's metadata). Polar copies
   checkout metadata onto the order and the subscription. The adapter reads
   back only a value of exactly that shape, so whatever else a site keeps
   under `reference_id` is left alone. The in-app Revenue docs page has the
   copy-paste versions.

**What is kept of a reference.** A Polar `reference_id` (or a customer's
`external_id`, or `oa_external_id`) that is not one of the script's own
references is treated as your id for a person. It links a payment only when
your site also called `oa.identify()` with the same string. It is stored as
received in one place, the payment record in Postgres, because the service
that receives it holds no secret to hash it with. The analytics store
(ClickHouse) holds only site-scoped hashes of it, and it is never logged or
returned. A payment recorded before this release keeps the raw value on its
ClickHouse row until the payment is next projected.

**The customer's email address** is not read from Polar unless the site turned
[customer emails](#customer-emails) on. With it on, the address on an order, a
subscription or a confirmed checkout is stored in Postgres beside the customer's
hash, and beside the `identify()` hash when the Polar customer carries your user
id as its `external_id`.

**Trials.** Polar writes a paid order of zero when a trial starts and bills
the first real payment as a cycle when it ends. The trial's order is listed
as a trial (not revenue, not a conversion) and the first paid cycle is the
new purchase. The visit that started the trial is the one the subscription's
payments are credited to.

A subscription's renewals and plan changes need nothing of their own: each
takes the attribution of the subscription's earliest linked payment with a
visit (failing that, its earliest linked payment) and says
`matched_via: subscription`. A renewal also carries the checkout that started
its subscription, which is what links the first payment after a trial. With
Attributed revenue off the script sends neither conversion, and the matcher
skips the site.

**What MRR means here.** Monthly-normalized list price: a yearly plan divided
by twelve, a weekly one multiplied by 52/12, rounded once per subscription.
Discounts are left out, as they are for Stripe: a launch code that takes 20 %
off the first payment does not lower MRR, and neither does a permanent
discount, which therefore reads higher than what is billed. Metered usage is
not in MRR. A paused subscription counts as active with zero MRR, so a pause
shows as contraction and a resume as expansion. For tax-inclusive prices
Polar's subscription amount includes the tax; the API has no net figure for a
subscription, so MRR does too. Payments are unaffected by all of this: they
are the order's own amount after discounts and before tax.

**An existing Polar connection after the upgrade** labels payments from its
next sync onwards. The orders it already holds are read again once, by the
upgraded worker, back to the oldest subscription order that could be affected
— within an hour of the worker starting, and only for a site that has such
orders. The worker records that on the connection when its own walk finishes,
so a worker from before the upgrade that happens to pick the job up does not
count and the walk is simply asked for again. To load every existing
subscription as well, disconnect Polar and
connect it again with a token that has the three scopes: a disconnect keeps
the revenue history, and the new connection runs the full backfill
(subscriptions since the account began, orders for the backfill window). The
new connection has a new webhook address, so point the Polar endpoint at it
and paste its secret again.

### Google Search Console

A site's owner can connect Google Search Console in Settings → Integrations →
Google Search Console. They sign in with Google, grant read-only access, and
pick the Search Console property that is the site. The worker then reads
Search Analytics into ClickHouse, sixteen months back first and then every
day, and the overview gets a Search Console card: top queries, top pages and
landing pages, with clicks, impressions, CTR and average position, the
comparison with the previous period when Compare is on, and, per landing page,
the site's own entry visitors and (for the owner) revenue. Every member sees
the card; connecting, the property and the revenue column are the owner's.
`/v1/read/search-console/report` and `/landing-pages` serve the same numbers
to a key or a token with `analytics:read`, and the `search_console` and
`search_console_landing_pages` MCP tools call them. The revenue column is
filled only for an owner, and through an application or a token only when its
authorization also carries `revenue:read`.

**The connection is one owner's Google account, not the site's.** The stored
grant can read every Search Console property that person's account can read,
so on a site with several owners only the owner who connected lists the
account's properties and picks or changes the property. Another owner sees the
status and can disconnect, or connect their own Google account, which replaces
the grant. When the owner who connected stops being an owner of the site
(removed, demoted, replaced by a successor, or their account is deleted) the
connection and its stored token are deleted in the same transaction, and
another owner connects again to resume. The token is deleted here, not revoked
at Google: the person can remove the app in their Google account if they want
the grant gone there too.

**It is off until you configure it.** Without both variables below, on the api
**and** the worker, and `OA_CREDENTIAL_KEYRING`, every Search Console route
answers 404, the dashboard draws nothing for it, the worker does not start the
sync, and nothing is sent to Google.

| Variable                              | Where                           |
| ------------------------------------- | ------------------------------- |
| `GOOGLE_SEARCH_CONSOLE_CLIENT_ID`     | `env/api.env`, `env/worker.env` |
| `GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET` | `env/api.env`, `env/worker.env` |

On Coolify and Dokploy set `OA_GOOGLE_SEARCH_CONSOLE_CLIENT_ID` and
`OA_GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET` in the environment instead; the
blueprint passes them to both services, and left empty they keep it off.

They are separate from `GOOGLE_CLIENT_ID`/`_SECRET` (sign-in with Google) on
purpose, so turning sign-in on does not open a data integration. One OAuth
client can serve both; paste it into both pairs and register both redirect
URIs.

#### Creating the Google OAuth client

In the [Google Cloud console](https://console.cloud.google.com/), in a project
you control:

1. **Enable the API.** APIs & Services → Library → "Google Search Console
   API" → Enable.
2. **Configure the consent screen** (Google Auth Platform → Branding and
   Audience). Pick the user type, which decides how long a connection lasts,
   below. Under Data Access add the scope
   `https://www.googleapis.com/auth/webmasters.readonly` ("View Search Console
   data for your verified sites"); nothing else is asked for.
3. **Create the client.** Clients → Create client → Web application. Add the
   authorized redirect URI, exactly, with your api's public origin
   (`AUTH_BASE_URL`):

   ```
   https://<OA_API_HOST>/v1/marketing/search-console/oauth/callback
   ```

   Google compares it character for character, scheme and trailing slash
   included. Copy the client id and secret into both env files and restart
   the api and the worker.

#### Why connections can die after seven days, and what to do about it

Google's rule, as its documentation states it: a project whose OAuth consent
screen has the **External** user type and the publishing status **Testing**
is issued refresh tokens that **expire seven days after consent**, for any
scope beyond name, email and profile
([OAuth 2.0, refresh token expiration](https://developers.google.com/identity/protocols/oauth2#expiration);
[Manage App Audience](https://support.google.com/cloud/answer/15549945)).
Testing also limits the app to the test users you list (at most 100). Left
like that, every owner's connection stops a week after they connect: the
worker marks it `needs_reconnect`, the overview card says syncing stopped, and
the settings panel names the seven-day Testing expiry as the likely cause and
offers Reconnect, which keeps the property and the history already read. That
is a workaround, not a fix. The fixes, one of:

- **Publish the app** (Audience → Publish app, status **In production**).
  Production refresh tokens do not expire on a timer. Google may ask for
  verification depending on the scopes: the Data Access page marks each scope
  sensitive or not, and an app that requests sensitive scopes without being
  verified shows the "unverified app" warning and is capped at 100 users over
  its lifetime. Check what the page says for `webmasters.readonly` in your
  project; for a self-hosted install whose only users are you and your team,
  the warning screen and the cap are usually acceptable, and the tokens no
  longer expire after seven days.
- **Internal user type**, if the project belongs to a Google Workspace or Cloud
  Identity organization and every owner who connects is in it. Publishing
  status does not apply to Internal apps, so there is no seven-day expiry and
  no verification.

A refresh token also stops working when the person revokes access in their
Google account, after six months unused, or when the same Google account has
granted more than 100 live tokens to the same client (the oldest is dropped).
All of them look the same from here (`invalid_grant`), and all of them end in
`needs_reconnect` and a Reconnect button.

#### What it sends, and how it syncs

What leaves the install: the client id and secret, the owner's refresh token
and the property name, to `oauth2.googleapis.com` (code exchange, token
refresh, revocation) and `www.googleapis.com` (the property list and Search
Analytics), from the api and the worker only. Nothing about the site's
visitors is sent. The refresh token is stored encrypted with
`OA_CREDENTIAL_KEYRING`, bound to the site, and never shown, logged or
returned; access tokens are never stored. Disconnecting deletes the token and
asks Google to revoke it. Allow outbound HTTPS to both hosts if your network
restricts egress.

Each sync refreshes an access token, finds the newest final day (Google's data
is two to three days behind, and its days are Pacific days), then reads every
dataset of each missing day: per-day totals, top queries, top pages, top
query-and-page pairs, countries and devices, one day per request, as Google
recommends. New days first, then history back sixteen months, fourteen days a
sync. A site still reading history is synced every ten minutes, one quota
chunk apart; after that every six hours. When Google answers that a quota is
exhausted, the whole loop waits fifteen minutes. Totals come from Google's
per-day totals, which include searches too rare to be listed; the query and
page rows are Google's top rows (at most 50,000 a day each), so they add up to
less than the totals, by design.

The rows live in ClickHouse (`search_console_rows`, migration 0032), keyed by
site, property and day, and are erased with the site. A disconnect or a
property change hides the old rows rather than deleting them; connecting the
same property again shows them again without reading Google twice. The metric
`worker_search_console_sync{status}` counts syncs by outcome (`ok`,
`backfilling`, `superseded`, `unauthorized`, `forbidden`, `scope_missing`,
`misconfigured`, `credential_undecryptable`, `rate_limited`, `unavailable`,
`invalid_response`, `store_failed`, `error`) and
`worker_search_console_rows{dataset}` counts the rows written.

**Deploy note.** The worker writes through `oa_ingest`, which needs `INSERT`
and `SELECT` on `analytics.search_console_rows`
(`infra/selfhost/clickhouse/oa-entrypoint.sh`). The grant is rendered when the
ClickHouse container starts, so it takes a container **recreate**
(`docker compose up -d --force-recreate --no-deps clickhouse`), not a restart.
Until then every sync logs `search_console_sync_store_failed` and counts
`store_failed`, and nothing is lost: the stored range does not move. Check
with `SHOW GRANTS FOR oa_ingest`.

### Alerts

Each site's owners and admins choose, under Settings → Alerts, which alerts
the site sends and where. Nothing is sent, and nothing is evaluated, for a site
with no channel. On by default; `ALERTS_ENABLED=false` on the worker (and the
api, which only reports it) turns every alert off.

| Alert                   | Default | What it says                                                                                                                                                                 |
| ----------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sales and subscriptions | on      | A new sale, a new subscription, a new trial, a cancellation (renewals and plan changes off by default): amount, plan, and the source when attribution knows it. Owners only. |
| Tracking stopped        | on      | No events for 6 hours (1–168) on a site that normally has some in that stretch of the week; a second message when events come back.                                          |
| Traffic spikes / drops  | on      | An hour's visitors against the median of the same local hour over the previous four weeks; sensitivity and a minimum volume; the top referrer of a spike.                    |
| Goals                   | off     | Custom events, conversions or `oa:` events you name — as they happen (batched each minute) or once a day's count reaches a number.                                           |
| Summaries               | weekly  | Monday 08:00 in the site's reporting timezone (daily optional): visitors and the change, top sources and pages, revenue, new and churned MRR.                                |

How it behaves:

- **One incident, one alert.** Every alert carries a key that names the
  incident (the charge, the hour of a spike, the start of a silence, the week
  of a summary), and the history refuses a second alert with the same key. A
  spike that lasts three hours is one alert; tracking that stays stopped is
  one alert, and its recovery another.
- **Nothing from before a rule was on.** A rule is _armed_ when it is switched
  on, and again when a site that had no enabled channel gets one; arming also
  clears what the rule remembered (an open incident, how far it had read).
  From then on it announces only what happened at or after the arming:
  - a charge, trial or cancellation that **occurred** after it (and within the
    last 48 hours), so a payment provider's backfill of a year of charges
    announces nothing, however late a charge is imported;
  - goal events received after it; a daily count starts at the later of local
    midnight and the arming;
  - a silence is timed from the later of the last event and the arming, so an
    outage already running when the rule is switched on is announced after the
    threshold has passed _under the rule_, not the minute it is switched on;
  - a summary whose send time had already passed is **not sent late**: switch
    the weekly summary on at 10:00 on a Monday (send time 08:00) and the first
    one arrives the next Monday; switch it on at 07:00 and it arrives at 08:00.
- **A sale waits up to three minutes for its source.** Attribution runs a
  little behind the payment; the alert goes the moment a source is known, and
  at three minutes without one. A subscription's first charge also waits (up
  to ten minutes) for the invoice that says whether it is new or a renewal.
- **Tracking stopped compares like with like.** What a silence "should" have
  held is read from the same weekday and hours of the previous four weeks —
  weeks that ended before the silence began. A site that is always quiet at
  night or over the weekend is not reported for being quiet then, and a long
  threshold (up to 168 hours) can fire, because the silent week is never its
  own baseline.
- **Traffic is judged per completed hour**, five minutes after it ends, against
  the same local hour of the four weeks before. On the two days a year the
  clock changes, the hour judged is the real last hour, and a week whose local
  hour was skipped is left out of the baseline.
- **Goal alerts tolerate late writes for thirty minutes.** Events are counted
  by when the collector received them, in windows that end two minutes behind
  the clock. An event that reaches ClickHouse after its window was counted (a
  queue backlog) is announced when it shows up, within thirty minutes; later
  than that it is in the dashboard and the daily count, not in an alert.
- **Per channel, at most 30 alerts an hour**; the rest are recorded as
  suppressed. The limit is reserved when a delivery is claimed, so several
  workers cannot overshoot it between them. Failed deliveries are retried 30 s,
  2 min, 10 min, 30 min and 2 h after the attempt that failed, then marked
  failed. A Telegram chat is sent at most one message a second (a group, one
  every three seconds: Telegram allows a bot twenty a minute there), and
  Telegram's own flood-control wait is applied to the whole chat.
- **History** (every alert and each channel's delivery status) is in Settings
  → Alerts for 90 days, and readable over MCP as `alert_history`. Email shows
  **queued** until the mail transport has actually sent it, and then how many
  of the people it was queued for it reached. On an install with no mail
  transport (no relay stored in Account → Deployment, no `RESEND_API_KEY` or
  `SMTP_HOST` on the worker) an alert email is never reported sent: it ends
  **failed** with `email_not_configured`, and the Email row under Settings →
  Alerts says email is not set up. Telegram and webhooks do not need mail.
  Alert email still in the outbox when `ALERTS_ENABLED=false` is set is not
  sent either; it ends **not sent** with `alerts_disabled`.
- **Revenue is owner-only.** Revenue alerts go to a Telegram chat or webhook
  only once an owner turns that channel's Revenue switch on, and by email only
  to owners. Admins see neither in the history, and an MCP client sees them
  only as an owner whose authorization includes `revenue:read`. **Where a
  revenue-enabled webhook sends is an owner's to change**: an admin cannot
  replace its URL or signing secret (they can pause, rename or remove it, and
  a webhook they add gets no revenue until an owner allows it).
- **No visitor data, ever**: counts, amounts, page paths, referrer hosts,
  product names and the site's name. Never a visitor id, customer id, email,
  IP or city.

What the evaluator reads: Postgres for revenue, and ClickHouse for the rest,
on the existing **`CLICKHOUSE_MAINTENANCE_*`** credential (it already holds
`SELECT ON analytics.*`; no new grant). Without that credential only the
revenue alerts run, and the worker logs `alerts_clickhouse_rules_not_started`.
Alerts link to the site's dashboard when the worker has **`APP_BASE_URL`**
(the same value as the api's).

**Running more than one worker** is safe. Each rule is claimed for a minute by
one worker at a time, and what an evaluation finds — the alerts and how far it
read — is committed in one transaction, for the claim that is still current,
so a crash or two workers overlapping cannot announce the same thing twice. A
delivery is claimed immediately before its own send and settled by the worker
that holds the claim. One worker at a time, by a lease in Postgres, polls
Telegram.

**How soon an alert goes out.** Rules are looked at once a minute. An alert
the worker records is sent at once. Anything it was not told about waits for
the delivery loop's next turn, which is 5 seconds while it is busy and up to
30 seconds once it has been idle: a **Send test** queued by the api, an alert
another worker recorded, a retry coming due. A delivery whose worker died
mid-send is picked up between one and two minutes later. Connecting a
Telegram chat starts within 15 seconds of the code being created, and a bot
token stored a moment ago is noticed within 30. A site with **no payment
provider** has its revenue rule ask once every five minutes whether it has one
now, so the first sale alert after connecting a provider can be that late;
nothing from in between is skipped. The idle worker asks Postgres far less
often for it: see the 0.12.0 changelog for the numbers.

What to watch (worker metrics): `worker_alert_evaluation_lag_seconds` — how
far behind the oldest due rule is; under two minutes on a healthy install —
and `worker_alert_delivery_oldest_pending_seconds`, which grows only when a
provider is down or the drain is not running. Beside them:
`worker_alert_rules_due`, `worker_alert_deliveries_pending`, `_retrying`,
`_sending`, `_queued`, and the counters `worker_alert_recorded`,
`worker_alert_delivery_attempts` (by `outcome`),
`worker_alert_delivery_claim_lost` and `worker_alert_evaluation_failed`. A log
line about a failed alert carries an error category and a code
(`error_category: database`, `error_code: 57014`), never the statement, an
address or an alert's contents.

#### Telegram

One bot serves the whole install; each site connects its own chats to it.

1. In Telegram, open **@BotFather**, send `/newbot`, choose a name and a
   username ending in `bot`. Copy the token it answers with.
2. Sign in as the operator (the account that claimed the install) and paste
   it under **Account → Deployment → Telegram alerts**. The api checks it with
   Telegram's `getMe` before storing it, encrypted with
   `OA_CREDENTIAL_KEYRING`; it is never shown again. Needs the keyring on the
   api and the worker, and `DEPLOYMENT_SETTINGS=enabled` (the default).

   **Or set `ALERTS_TELEGRAM_BOT_TOKEN`** on the api **and** the worker — for an
   install with `DEPLOYMENT_SETTINGS=disabled`, or one that keeps its secrets
   in the environment. It is checked with `getMe` before it is used. A token
   stored in Account → Deployment **wins** over it, and that screen says which
   of the two is in use. One case is deliberately not a fallback: if a token is
   stored and the install can no longer decrypt it (a keyring that lost its
   key), the environment's token is **not** used in its place — it is a
   different bot, and your chats were connected to the stored one. No Telegram
   alert is sent, the worker logs `alerts_telegram_bot_unavailable` with
   `reason: stored_unreadable`, and the fix is to store the token again or
   remove the stored one. `OA_CREDENTIAL_KEYRING` is needed either way: it is
   what encrypts each connected chat's id.

3. On a site, Settings → Alerts → Telegram → **Connect** gives two links:
   `https://t.me/<bot>?start=<code>` for a private chat and
   `?startgroup=<code>` to add the bot to a group. Pressing Start sends the bot
   `/start <code>`; the worker attaches that chat to the site and answers in
   it. A code works once and for 15 minutes; only its hash is stored. The chat
   id is stored encrypted and never returned by the API.

The worker reads the bot's messages with long polling (`getUpdates`), and
**only while a connect link is open** — an install that is not connecting a
chat holds no connection to Telegram. That is why no public webhook endpoint
is needed, and also why the bot **must not have a webhook set** or be polled
by another program: Telegram then answers `409` and the worker logs
`alert_telegram_poll_conflict`. With several workers, one of them polls (a
lease per bot in Postgres); a message is acknowledged to Telegram only after
it has been handled, so a worker that dies mid-connect loses nothing — the
next poll receives the same `/start` and completes it. The poll position is
kept per bot, so replacing the bot starts clean. A group that becomes a
supergroup is followed automatically. The worker needs outbound HTTPS to
`api.telegram.org`, and the api does when a token is saved or first read from
the environment.

#### Email

Email alerts go through the same transport as every other mail (the stored
relay in Account → Deployment, or `RESEND_API_KEY`, or `SMTP_*` on the worker,
with `EMAIL_FROM`). Each owner or admin opts in for themselves with **Email
me**, and receives alerts at their account address; nobody can opt anyone
else in. A member who leaves the site, or becomes a viewer, stops receiving —
**including mail already queued**: each message is authorized again, and its
address read, the moment before it is sent, so a relay that was down for an
hour does not deliver a revenue alert to somebody who stopped being an owner
in the meantime. The queue holds no address at all. Without a transport the
worker's log transport swallows them, as it does every other mail.

#### Webhooks

A webhook is an `https` URL and a signing secret the site chooses (the screen
generates one; it is never shown again). Each alert is a `POST` with a JSON
body:

```json
{
  "id": "6f1c…",
  "delivery_id": "0b7e…",
  "type": "traffic_spike",
  "occurred_at": "2026-12-16T12:00:04.000Z",
  "site": { "id": "3f2a…", "name": "Shop" },
  "title": "Traffic spike: 412 visitors in an hour",
  "text": "Shop · Traffic spike: 412 visitors in an hour\nUsually about 40 at this hour (+930%)\n…",
  "url": "https://app.example.com/dashboard/shop",
  "data": { "visitors": 412, "baseline": 40, "top_referrer": "news.ycombinator.com", "…": "…" }
}
```

and the headers `X-OpenAnalytics-Event` (the `type`), `X-OpenAnalytics-Delivery`
and `X-OpenAnalytics-Signature: t=<unix seconds>,v1=<hex>`, where `v1` is
HMAC-SHA256 over `"<t>.<raw body>"` with the secret.

`occurred_at` is when the thing happened, not when the alert was sent: a
payment's own time for a sale, a renewal or a new subscription, a trial's
start and a cancellation's time, which can be several minutes before the
alert while the worker waits for the payment's invoice and source.

**Deduplicate on the body's `delivery_id`, after verifying the signature.** A
delivery is retried when your endpoint was slow or answered 5xx, so the same
alert can arrive more than once; `delivery_id` is the same on every attempt
and, being in the body, is covered by the signature. The
`X-OpenAnalytics-Delivery` header carries the same value for convenience and
is **not** signed: a replayed request could change it, so do not key on it.
(`id` is the alert's, shared by every channel it went to.) To verify:

```js
import { createHmac, timingSafeEqual } from 'node:crypto'

function verify(rawBody, header, secret, toleranceSeconds = 300) {
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=')))
  const t = Number(parts.t)
  if (!Number.isFinite(t) || Math.abs(Date.now() / 1000 - t) > toleranceSeconds) return false
  const expected = createHmac('sha256', secret).update(`${parts.t}.${rawBody}`).digest('hex')
  const given = Buffer.from(parts.v1 ?? '', 'hex')
  return given.length === 32 && timingSafeEqual(given, Buffer.from(expected, 'hex'))
}
```

Any 2xx is success; 408, 429 and 5xx are retried; any other answer, and a
redirect (which is not followed), fails the delivery. A delivery has **ten
seconds end to end** — DNS, connect, request and your status line together —
so answer first and do the work afterwards. **The worker runs inside your
private network**, so a webhook's host must resolve only to ordinary public
addresses: loopback, private, link-local, CGNAT, multicast, the documentation
and benchmarking ranges and every other special-purpose block are refused
(IPv4-mapped and NAT64 addresses are judged by the IPv4 address inside them),
when the URL is saved and again before every send, and the connection is made
to the address that was checked. If your receivers live on your own LAN (n8n,
Home Assistant), set `ALERTS_WEBHOOK_ALLOW_PRIVATE_NETWORKS=true` on the api
and the worker; that also allows plain `http`.

Slack is not a channel yet; a Slack incoming webhook can sit behind a small
bridge that reposts the `text` field.

### Diagnosing bot filtering

Check `collector_bot_filtered` in collector logs or metrics for the affected
`site_id`. The `endpoint` label identifies `events` (one count per browser
batch), `heartbeat` (one per heartbeat) or `server_events` (one per filtered
event in the batch).

`rule_id` names the first matching rule, such as `headless-chrome` or
`googlebot`. In ruleset 4, `missing_user_agent` also covers short user agents
and the literal string `undefined`. Use `ruleset_version` to identify the
rules in the running build. Look up a `rule_id` in the
[bot rules](packages/domain/src/bot-ruleset.ts) first, then in the
[crawler directory](packages/domain/src/crawler-directory.ts), which names
crawlers such as `claude-user`. The existing
`signature` label stays redacted in logs. Neither the metric nor its log line
contains the visitor's user agent or IP address.

### Data-centre filtering

From 0.22, OpenAnalytics counts visits from hosting networks by default.
VPNs, corporate gateways and cloud desktops often use these networks.
The collector marks matching events with the list name in
`events_raw.datacenter_source`. No address or ASN is stored. Heartbeats
update live presence normally. Older and imported events have an empty mark.
Upgrading cannot recover signals dropped by earlier versions.

**Settings → General → Exclusions** shows the number of marked signals
since midnight UTC. Choose **Exclude data-centre traffic** or **Show only
data-centre traffic** to open a filtered overview. In any report that accepts
session filters, choose **Filter → Data-centre traffic** and select any
hosting network or an individual source. Remove the chip to restore all
visits. The filter travels with the report URL and covers up to 92 days.
This replaces the old site-wide ingest switch, whose saved value is ignored.
Unfiltered totals, live presence and public dashboards include these visits.

The filter selects whole sessions. For example, the following `filters`
value excludes visits with at least one marked event.

```json
[{ "dimension": "datacenter", "operator": "is_not", "values": ["marked"] }]
```

The collector uses the same visitor address as IP exclusions.
[Check the proxy headers](#putting-your-own-proxy-in-front) and the key on
any first-party proxy. A cloud proxy presenting its own address can mark
every visit. On `POST /v1/server/events` only the individual event's
forwarded `ip` is eligible. Hosting matches do not increment `bot`.
`POST /v1/server/crawler-hits` keeps its own verification path.

**Sources and attribution.** The worker downloads these public network
directories directly from their publishers under their respective terms.
OpenAnalytics distributes no copy of the feeds. No licence key, local GeoIP
installation or extra volume is needed.

- [Amazon Web Services](https://ip-ranges.amazonaws.com/ip-ranges.json)
  supplies EC2 ranges. CloudFront, CloudFront origin-facing and WorkSpaces
  gateway ranges take precedence as exceptions where service tags overlap.
- [Google Cloud](https://www.gstatic.com/ipranges/cloud.json) supplies
  regional customer ranges. Global ranges and Google's general network
  stay out of the filter.
- [Oracle Cloud](https://docs.oracle.com/en-us/iaas/tools/public_ip_ranges.json)
  supplies OCI-only ranges. OSN and Object Storage are excluded.
- [DigitalOcean](https://www.digitalocean.com/geo/google.csv),
  [Linode / Akamai Cloud](https://geoip.linode.com/) and
  [Vultr](https://geofeed.constant.com/?csv) publish geofeeds. The worker
  reads only the network column.
- [IP to ASN Lite by DB-IP](https://db-ip.com/db/download/ip-to-asn-lite)
  ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)) supplies the
  monthly address intervals. The worker streams the compressed CSV and
  converts only these hosting ASNs to exact prefixes: Hetzner (24940, 213230),
  OVH (16276), Scaleway (12876), Contabo (51167, 141995), Alibaba (45102),
  Tencent (132203), Leaseweb (60781, 16265), Hostinger (47583) and M247 (9009).
- [Apple](https://mask-api.icloud.com/egress-ip-ranges.csv) supplies iCloud
  Private Relay exits. They override hosting matches. The worker groups
  small exits into IPv4 /24 and IPv6 /40 exceptions to keep the list compact.

Any exemption overrides every hosting match. Mixed networks, CDNs and
corporate gateway providers are never included by ASN. A service such as
Cloudflare WARP can still go unmarked. Azure is omitted because its Service
Tags download URL changes weekly. Other hosting providers and residential
proxies can also go unmarked.

**Worker network access.** With any active site the worker
checks for due sources at startup and downloads each daily by anonymous
HTTPS GET. Allow outbound HTTPS to `ip-ranges.amazonaws.com`, `www.gstatic.com`,
`docs.oracle.com`, `geoip.linode.com`, `geofeed.constant.com`,
`www.digitalocean.com`, `mask-api.icloud.com` and `download.db-ip.com`.
No visitor or site information is sent. Set
`DATACENTER_RANGE_REFRESH_ENABLED=false` in `env/worker.env` or the platform
environment and restart all workers to stop downloads and marking. The
worker records the install setting in Postgres (`dc-disabled`). The dashboard
then reports that new marks are unavailable. Existing marks remain filterable.
AI crawler refresh and server-ingest keys remain independent.

Each source has its own download time in Postgres (`crawler_ip_ranges`,
keys prefixed with `dc-`). The worker writes AWS hosting and exemptions in
one transaction. A failed download keeps that source's previous copy.
Retries start after five minutes and double up to an hour. Successful
sources keep their daily schedule.

A hosting source expires seven days after its last successful download.
The collector continues using other fresh hosting sources. **If either
Apple or AWS exemptions are missing or seven days old, all visits go
unmarked.** Either list can overlap any hosting provider, so continuing could
mislabel real visitors. On traffic the collector checks timestamps every five
minutes, or every 30 seconds without a usable set, and reloads only changed
arrays. Expiry also applies during database outages. Past visits are never
rechecked.

`worker_datacenter_range_fetch{source,status}` reports each download.
`collector_datacenter_source_degraded{source}` counts refresh checks with
a missing, invalid or expired source. `collector_datacenter_disabled`
counts entry into the disabled state once per collector.
`collector_datacenter_marked{site_id,endpoint,source}` counts matched events
and heartbeats. Collector logs carry the same fields and a count. Overlaps
count once, using the first matching list in this order, `aws`, `gcp`,
`digitalocean`, `oracle`, `linode`, `vultr`, `dbip`. Exemptions win.
**Exclusions** shows the site's total since midnight UTC when Valkey is
available. This best-effort count can reset if Valkey loses data. One visitor
can generate many signals. The count includes retries and can include
signals that never reached storage. Use the report filter for visits.

`collector_datacenter_ranges_degraded{endpoint}` counts units
that skipped the check because fresh data was unavailable. Hosting matches use
a separate counter from bots.

### Server-side events and AI crawlers

Two authenticated routes on the **collector** take data from a site's own
backend instead of from a browser:

- `POST /v1/server/events` — page views and custom events, batched and
  idempotent.
- `POST /v1/server/crawler-hits` — the requests AI crawlers (GPTBot, ClaudeBot,
  ChatGPT-User, PerplexityBot, …) made to the site. Crawlers run no JavaScript,
  so the tracker never sees them; the site reports them from its middleware or
  its edge, and the overview's AI crawlers card shows them.

Both are documented for site owners in the dashboard's docs (Server-side
events, AI crawlers), and the drop-in senders are in
[`docs/crawlers/`](docs/crawlers/README.md). What an operator needs to know:

**The key.** Both routes take a `server_ingest` key (`oa_ik_…`) in
`Authorization: Bearer`. An owner mints one under Settings → API keys. It is a
third key type beside the tracking key and the read key: stored hashed, shown
once, accepted on these two routes and, in `X-OA-Proxy-Key`, as the proof a
first-party proxy sends (below) — nowhere else. Its grant is one of two:
`ingest:write`, the default, for these routes; or `ingest:proxy`, which only
vouches for a first-party proxy and is refused here with `403`
(`proxy_only_key`). The public tracking key is not accepted here, because these
routes let the caller forward a visitor's address and user agent.

**The forwarded address is never stored or logged.** On the events route it is
used in memory for the country, IP exclusions, data-centre marking and the anonymous
visitor hash, exactly as the visitor's own address is on the browser route. On
the crawler route it is compared with the vendor's published ranges and only
the verdict (`verified`, `unverified`, `unknown`) is kept. Neither route puts
it on the queue, in ClickHouse, in a metric label or in an error.

**Crawler verification.** User agents are easy to spoof. The AI crawlers
card, read API and MCP tools default to IP-verified requests, matching
DataFast’s verified-only view. Without a forwarded address, live requests
appear under **See all → Unknown**. This also covers missing or stale vendor
ranges. **Unverified** means the address failed a range check. Both remain
available via `verdicts=unknown`, `verdicts=unverified` or `verdicts=all`.
Pass `verdicts=verified,unknown` for the former default.

Googlebot and Bingbot count under Indexing. Reports correct older rollup
rows by stable crawler key without changing the stored purpose. Unlike
[DataFast’s directory](https://datafa.st/crawlers), OpenAnalytics also
counts Applebot under Indexing. [Apple](https://support.apple.com/en-us/119829)
uses it for search in Siri, Safari and Spotlight. Applebot-Extended controls
training use in robots.txt and makes no requests of its own.

**A forwarded cookie-mode token is the visitor.** On a site in cookie mode
(see Visitor identity above), a server event whose `visitor_id` is the
tracker's own token — the value of the `oa_v_<tracking key>` cookie, 32
lowercase hex characters, read by the site's backend from the request's
`Cookie` header — is stored under the same site-scoped HMAC as that browser's
tracker events, so it is the same visitor on any day and from any address. The
token is an HMAC input only: it is not queued, stored or logged. Any other
`visitor_id`, and any `visitor_id` on a cookieless site, keeps the cookieless
derivation. Keep the `Cookie` header and the forwarded body out of the
backend's own logs.

**Crawler hits are not visitors.** They are stored in `crawler_hits` and its
fifteen-minute rollup `crawler_hits_15m` (ClickHouse migration 0033), never in
`events_raw`, so no visitor, pageview, session or usage figure moves. Both
tables are deleted with the site.

**The worker fetches the vendors' published address ranges.** Once any site on
the install has a server ingest key, the worker makes one anonymous `GET` per
file per day to each vendor's own host and stores the result in Postgres
(`crawler_ip_ranges`). The request carries nothing about any site or visitor.
The hosts are `openai.com`, `claude.com`, `www.perplexity.ai`,
`developers.google.com`, `www.bing.com`, `search.developer.apple.com`,
`amzndevresources.com`, `mistral.ai`, `duckduckgo.com` and
`index.commoncrawl.org`; allow outbound HTTPS to them from the worker if your
network restricts egress. With no ingest key on the install it fetches
no AI crawler ranges. The first fetch starts within a minute of the install's first server
ingest key and reaches the collector within half a minute of finishing; a hit
received before then is recorded `unknown`, and stays so, because its address
was never kept to judge it again. A list that cannot be refreshed keeps serving for a week and then
stops being used, at which point that vendor's hits are recorded `unknown`
rather than `unverified`.

| Variable                        | Where  | Default | What it does                                                                                               |
| ------------------------------- | ------ | ------- | ---------------------------------------------------------------------------------------------------------- |
| `CRAWLER_RANGE_REFRESH_ENABLED` | worker | `true`  | `false` stops the daily fetch for every site. Crawler hits are still recorded, all with verdict `unknown`. |

The metric `worker_crawler_range_fetch{source,status}` says which file was
fetched and whether it parsed; `collector_crawler_hits_enqueued{crawler,verdict}`
counts what was accepted and `collector_crawler_hits_ignored{reason}` what was
not (an unknown user agent, or a path or address the site excludes).

**Limits.** 100 events or 500 hits per request, 256 KiB decoded. The site's
per-minute ceiling (`RATE_LIMIT_SITE_PER_MINUTE`) and daily safety ceiling
apply; the per-address and per-visitor ceilings do not, because one backend
speaks for every visitor.

**Upgrading into it.** ClickHouse migration 0033 creates the two tables, and
the worker needs `INSERT` and `SELECT` on `crawler_hits`. On the Docker
Compose profile that grant is rendered when the ClickHouse container starts,
so the container has to be **recreated**, not restarted
(`docker compose up -d --force-recreate clickhouse`), as for every migration
that adds a worker-written table. Until it is, a batch carrying crawler hits
fails its insert and is retried; visitor events are unaffected.

### New and returning visitors

The overview's New vs returning card, the `visitor_type` filter and the
`new-vs-returning` read all answer from one table, `visitor_first_seen`: for
each visitor the site can recognise, the sessions that carry them and when
each began. A visitor is new in a range when the earliest of those is inside
it and returning when one is before it. The type is the visitor's, decided
once over all of their sessions in the range, so a row of the card and the
list its click opens are the same visitors and sessions, whatever else is
filtered.

**Who is recognised.** A visitor with the first-party cookie (Settings →
General, per site) and an identified user, in either identity mode. A
cookieless visitor is a different id every UTC day by design, so nothing is
recorded for them and they are counted as Unknown, never as new. Recognition
starts when a stable identity is first seen: on the day a site turns the
cookie on, its existing audience is new once more.

**Upgrading into it.** ClickHouse migration 0035 creates the table and a
materialized view that keeps it from then on. It needs no new grant, so the
ClickHouse container does not have to be recreated for it. The view only sees
sessions written after it exists, so history is a separate fill:
`backfill-first-seen` reads the stored session facts and writes what the
table is missing. It needs both stores, because only Postgres knows whether a
site is being deleted: each site is filled under its finalizer lease, the one
a deletion takes before it purges, and a site that is being deleted is left
out, so nothing is ever written for a site on its way out.

The `migrate` container runs it with `--if-needed` after the migrations. The
first fill that completes is recorded in `backfill_ledger`, and every start
after that reads the one row and no session history. A failure, or a site
whose lease a finalizer run held at that moment, is logged (`history fill
backfill-first-seen failed or has a site left`) and the next start comes back
for it rather than stopping the stack. To run it by hand, or to see what it
would write:

```sh
docker compose run --rm migrate node apps/worker/dist/sessions/backfill-first-seen.js --dry-run
docker compose run --rm migrate node apps/worker/dist/sessions/backfill-first-seen.js
```

`--site <uuid>` limits it to one site. Exit code 2 means it finished and left
a site for later. Until it has run, a visitor the install already knew counts
as new on their next visit.

**What it costs.** The reads scan the range's session facts and the site's
first-seen rows, so they are capped at 92 days. On a site with 1.2M sessions
in 92 days the card took 0.7 s and about 410 MB of ClickHouse memory, and
0.1 s and 63 MB for a week. A filter set that does not name `visitor_type`
never opens the table. One that does is the heaviest read the dashboard makes,
and a filtered dashboard asks for a dozen at once, so the query gateway runs
only `QUERY_VISITOR_LOOKUP_MAX_CONCURRENCY` of them at a time (default `2`)
and queues the rest inside the request's own timeout. On a host where
ClickHouse has under 2 GB and a site has more than a million sessions a
quarter, set it to `1`. The table itself is a row per session of a
recognisable visitor, about 45 bytes each.

**Deleting and rebuilding.** `visitor_first_seen` is purged with the site. The
fill is a reconcile, so running it again repairs a site in place: it writes
what is missing and retracts what the session facts no longer vouch for. To
rebuild one site from nothing, delete its rows and refill:
`ALTER TABLE analytics.visitor_first_seen DELETE WHERE site_id = '<uuid>'`,
then `backfill-first-seen --site <uuid>`. The rebuilt table answers every read
as the live one did.

### Visitor search and profiles

The **Visitors** tab finds one person or lists who has been here, and opens a
profile: when they first and last came, from where (first referrer, tags, entry
page and channel), every session with its pages and events, the goals they
reached, and — for an owner — what they paid. The same reads are on `/v1/read`
(`POST /v1/read/analytics/visitors/search`, `GET /v1/read/analytics/visitor-profile`)
and as the MCP tools `visitor_search` and `visitor`.

Select an avatar on the **Live Globe** to open its visitor profile directly.
The profile link uses only the anonymous visitor ID from realtime presence.
Profile permissions apply when the profile opens.

**Who sees what.** Any member of a site can search and open profiles, as any
member can open a visitor on the realtime board. Lifetime value, payments,
subscriptions and the "With revenue" list are the **owner's** only; for anyone
else they are absent, and the server never reads them. On `/v1/read` the token
must also carry `revenue:read`, and payments and subscriptions are never served
there or over MCP — only the summed lifetime value. A site API key gets `403`
on every per-visitor read. The in-app assistant cannot reach any of them.

**Searching by your own user id.** Type the id your site passes to
`identify()`. It is never stored: the collector hashes it exactly the way it
hashed the identify event (`ANONYMOUS_IDENTITY_SECRET` lives on the collector
and the worker, never on the api), and only the hash is compared. The api asks
the collector over a signed request — the query-signing key, under its own
audience — so the collector needs the **public** query key
(`QUERY_SIGNING_PUBLIC_KEY`, which `generate-secrets.sh` and every blueprint now
give it) and the api needs to reach it (`COLLECTOR_INTERNAL_URL`). A user id
hashed under an identity key you have since rotated cannot be found.

**The lookup is never on the internet.** The collector serves it on a listener
of its own, `IDENTIFY_LOOKUP_PORT` (default `8086`), separate from the public
`PORT` that Caddy, Coolify and Dokploy route the collector's host to; no
blueprint publishes 8086, and the public port — and the bundled Caddyfile —
answer `404` for `/internal/*`. Every blueprint sets
`COLLECTOR_INTERNAL_URL: http://collector:8086` on the api, and the api never
falls back to the public `COLLECTOR_BASE_URL`: the request carries a raw user
id. A public endpoint is accepted only over `https:` and only with
`IDENTIFY_LOOKUP_ALLOW_PUBLIC_URL=true`, for an operator who deliberately fronts
the internal listener with TLS. The api refuses redirects from it and bounds
the whole exchange to 5 seconds and 1 KB of response; the collector checks the
signature headers before reading a body, stops reading at 2 KB, and serves a
few requests at a time. On a bare host with a public address, set
`IDENTIFY_LOOKUP_HOSTNAME` to the private interface the api reaches, and if
you put your own proxy in front of the collector, refuse `/internal/*` there as
`infra/selfhost/nginx.conf.example` does.

**What a profile can cover.** The dashboard defaults to **All time**,
starting at the first retained event across the linked IDs in live data or
a published timeline import. A visitor first seen after the import cutover
has a live-only timeline. The picker can narrow this to 7, 30 or 90 days.
For **All time** search on the dashboard, enter a user ID, visitor ID
prefix or email and clear session filters. This searches all retained
history. Browsing, filtered search and `/v1/read` searches remain bounded
to 92 days or the configured lower limit. A profile covers up to 50 IDs.
Choose **Load older activity** for the next 1,000 timeline entries.
API clients pass `next_timeline_cursor` back as `timeline_cursor` with the
same visitor, range and context until the response cursor is null. Merge
entries by session ID across pages. Activity totals cover the full range,
while goals and session groups on each response cover that page.
In a published DataFast timeline, linked cookies count as one browser for
profile lookup,
including when the selected dates fall after cutover. These links alone
never mark a visitor signed in. The profile follows the
visitor's ID **plus every other ID the same `identify()` user was seen under**
— with one exception that protects your users from each other: an ID that
signed in as **more than one** user (a shared device, or cookieless visitors
behind one network address) is not one person. Its profile is marked as
shared, is that ID alone, and carries only the money attributed to the ID
itself. A user ID or email search can narrow the links to one user, but the
browser still carries a shared-ID warning. A shared ID is never linked into
another profile.

**Visitors list.** Each unambiguous account appears once, under its most
recently active matching visitor ID. Its activity, first and last visit, device
details and owner-only lifetime value cover the same IDs as the profile (up to
50). Opening a row keeps the selected number of days. Anonymous and shared IDs
keep separate browser rows. Searching by ID or filtering by session selects
matching rows and determines their order. Account totals cover the whole date
range, while browser rows count only matching sessions. The search API and
`visitor_search` tool report `is_account` on each row.

**Account** means the profile follows one signed-in user and the requested
browser ID is unambiguous in the selected range. This applies to imported
timelines and live visits, whether opened from Visitors, Revenue or search.
Other profiles show **Cookie ID** (`v_…`, the same browser across days with
consent) or **Cookieless ID** (rotates at UTC midnight). The API reports
`identity.is_account` separately from the browser's `identity.id_kind`.

No profile
carries an IP address, a city or a user id (an email address only under
[customer emails](#customer-emails)), and no event in it carries an
order, checkout, payment or reference id: those properties are stored for
attribution and dropped from every read — profiles, custom-event samples and
property breakdowns alike. They cannot be selected on either: a filter's
`where` condition or a funnel step that compares against one is refused with a
`400` that names the property, on every read, so nobody who knows an order
number can find its visitor by filtering for it. A funnel saved before 0.12.0
with such a step answers the same `400` until the step is edited. An event
definition that declares its properties is an allowlist on all of them.

**Limits.** On `/v1/read` the visitor reads are held to `READ_MAX_RANGE_DAYS`
and a profile with no `days` uses that ceiling. On the dashboard, search is
throttled per person (30 a minute). Person-level responses are sent
`Cache-Control: private, no-store`.

**What they cost.** A visitor search, a profile and a funnel aggregate the raw
events of their whole range, and most are never cached. Two things keep one of
them from taking ClickHouse down on a small host:

- The query gateway runs only `QUERY_HEAVY_MAX_CONCURRENCY` of them at a time
  (default `2`; the visitor search, the profile reads, funnels, and lifetime
  value under a filter) and queues the rest inside the request's own timeout.
  It is a separate limit from `QUERY_VISITOR_LOOKUP_MAX_CONCURRENCY`.
- The ClickHouse image gives every dashboard read (the `oa_read` user) a
  ceiling: 2 threads, 600 MB of memory, and GROUP BY / ORDER BY state that
  moves to disk past 250 MB. A read that needs more fails alone, with a `503`
  on that card and `MEMORY_LIMIT_EXCEEDED` (code 241) in ClickHouse's log,
  instead of the kernel killing the server. On a larger host raise them in
  `env/clickhouse.env` (`OA_CLICKHOUSE_READ_MAX_THREADS`,
  `OA_CLICKHOUSE_READ_MAX_MEMORY_USAGE`, `OA_CLICKHOUSE_READ_SPILL_BYTES`, the
  last two in bytes) and recreate the container: a restart keeps the old ones.
  Measured on a visitor search over 200k events: 175 MB at 4 threads, 89 MB at
  2, the same latency.
  The read most likely to meet the ceiling is a visitor search under a page,
  hostname or event filter that matches nearly every event of a long range:
  measured on 2.36M events and 550,000 sessions over 90 days it needs about
  770 MB, where the same search under an ordinary page filter takes 207 MB.
  Narrow the range or raise the memory setting.

**Deletion.** Profiles are read from the same event and revenue facts as every
other report: deleting a site removes them with it, and a deleted site answers
`404`. There is no per-visitor erase.

### Customer emails

Out of the box the product stores no email address of anyone a site measures:
`oa.identify(id)` is kept as a site-scoped hash, and a payment under a hash of
the provider's customer id. **Show customer emails** (Settings › General, owner
or admin, off by default) changes that for one site, on purpose: it keeps the
address and shows it beside the person.

**Turning it on means storing personal data.** The site's privacy notice has to
say that its analytics keep users' and customers' email addresses, why, for how
long, and how to have them removed. Whether that needs consent or another legal
basis is the site's to decide, as with `identify()` itself.

**What is captured, only while the setting is on.**

- The address a site passes as `oa.identify(userId, { email })`. The one-argument
  call keeps working and stores nothing more than before. With the setting off
  the collector drops the address on arrival.
- The customer address Polar or Stripe sends with an order, a subscription, a
  checkout or a charge: from webhooks as they arrive, and from a backfill or the
  periodic sync for customers you already had. With the setting off none is kept.
- DataFast timelines can supply a profile address for a visitor with a user
  ID. The worker holds candidates in Postgres `history_emails` for review
  and rollback. Only publication files them under the user's identify hash.
  Both steps check the switch. A live identify or provider address takes
  precedence even if it is older. **Delete stored emails** clears staged
  and rollback copies too. Reimporting a timeline whose last activity was
  at or before deletion cannot restore that address.

An address is trimmed and lowercased; anything that is not one address of at
most 254 characters is ignored, and the event or payment it came with is not
affected.

**Where it lives.** In Postgres only: the table `identity_emails`, one row per
person per site, keyed by a hash ClickHouse already holds (the `identify()` hash,
or the payment customer's). ClickHouse, the event stream and its dead-letter
stream, the rollups, exports and the logs never contain an address. On its way
in, an `identify()` address waits for a few seconds in the queue Valkey, in a
per-site hash beside the event stream (`identity_email_inbox:{site}`), and a
provider's address waits in the Postgres table `revenue_customer_email_inbox`
under the provider's customer id, until the worker files it. The worker needs
`ANONYMOUS_IDENTITY_SECRET` and `EVENT_STREAM_REDIS_URL` for that, which every
blueprint already gives it.

**Which address wins.** `identify()`. When a provider's address and the one the
site passes for the same person differ, the `identify()` one is kept and shown;
a provider's address fills in a person nobody identified with one, and is never
written over an `identify()` address. A payment's buyer is named by the
`identify()` address when the payment's customer carries the site's own id for
them (Polar's customer `external_id`, Stripe Checkout's `client_reference_id`),
and otherwise by the provider's address for that customer. Free-form metadata
such as a Polar `reference_id` is never used to file an address.

Between two addresses a provider sent for one customer, the one from the newer
payment is kept, whichever arrived first. A backfill reads a customer's newest
Stripe charge first and older ones afterwards, and a webhook can be redelivered
days late; neither puts an older address back. Stripe's address is dated by the
charge or the Checkout Session it was typed for. Polar sends the customer's
current record with every order, so there the latest delivery is the latest
address.

**Who sees one.** An owner or an admin, signed in to the dashboard, on a site
with the setting on: on Visitors rows and the search by email, the profile
header, Revenue transactions and their journey (owners, as all of Revenue), and
the paying-visitors list. Nobody else, by any route: a viewer, a public share
page and its API, a site API key, an OAuth application, the MCP tools and the
in-app assistant are never sent an address, and for them the store is not even
read. The realtime board shows no addresses; it lists anonymous visitors only.

**Search by email** takes an address or any part of one (3 characters or more)
in the body of the same `POST` the user-id search uses, so an address is never
in a URL or an access log. It is matched in Postgres and only hashes go on to
the query gateway. It follows the 50 most recently seen people that match. It
does not exist on `/v1/read`. A DataFast identity can match even before
a live sign-in. Rows with multiple users omit the address and do not
match an email search. DataFast reports only one account per browser,
so earlier activity on a shared browser may belong to someone else.

**OpenAnalytics raw exports contain no addresses.** A raw export is the events, which carry the
`identify()` hash as before. Joining addresses into it would be a second copy
of the personal data outside the access rules above, so it is not offered.

**Turning it off, and deleting.**

- Turning the setting off stops display at once and storing at once: the
  write to Postgres checks the setting itself. It deletes nothing; turning it
  back on shows what was stored.
- The collector learns of a change, on or off, when its settings cache next
  refreshes (`INGEST_CONFIG_CACHE_TTL_SECONDS`, 30 by default). After turning
  it on, an `identify()` sent in that window is not captured, and the person's
  next one is. After turning it off, the collector keeps handing addresses to
  the queue Valkey for up to that long; the worker takes them on its next pass
  (every 5 seconds) and discards them, so none is stored.
- **Delete stored emails**, on the same panel, deletes every address of the
  site (`DELETE /v1/sites/{site_id}/customer-emails`), including the ones
  still on their way in: a provider's address waiting in
  `revenue_customer_email_inbox` is deleted with the rest, and an `identify()`
  address waiting in the queue Valkey, which the api does not connect to, is
  taken and discarded by the worker's next pass instead of filed. That last
  step needs the worker running; while it is stopped those addresses stay in
  the queue Valkey, unfiled, and are discarded when it starts. Visitors,
  history and payments stay, under generated names. While the setting stays
  on, a person's address is stored again the next time they sign in or pay
  after the delete; turn the setting off first to stop.
- What makes that hold is a timestamp the delete leaves on the site
  (`site_ingest_settings.customer_emails_cleared_at`, Postgres's clock):
  every write of an address refuses one received at or before it. An
  `identify()` address is dated by the collector's clock, so the two clocks
  have to agree. On one host they are the same clock. With Postgres on another
  machine, keep both on NTP: a collector running ahead by some seconds could
  let an address from those seconds before the delete be filed after it.
- Deleting a site deletes its addresses as two of the deletion's own targets,
  with the queue entries still waiting. An account that owns a site is not
  deleted until its sites are, so account deletion removes them by the same path.
- There is no per-person delete, as there is no per-visitor erase.
- Both the switch and the delete are written to the site's audit log with who
  did it and a count, never an address.
- A backup taken before a delete still holds the addresses until it expires.

### Health

Every service answers `GET /health` on its own port with a dependency list, and
`503` while a dependency is unavailable. Each image is stamped with the commit
it was built from, published in the same response — so you can ask a running
service which commit it is rather than assuming:

```sh
docker compose exec api node -e "fetch('http://127.0.0.1:8082/health').then(r=>r.json()).then(o=>console.log(o.commit, o.status))"
```

A pulled image already carries the commit its release was built from. When you
build here, set `OA_GIT_COMMIT=$(git rev-parse HEAD)` in `infra/selfhost/.env`
first, or every service answers `unknown` — `./upgrade.sh --from-source` does it
for you.

### Losing a secret

| Lost                        | Consequence                                                                                                                                                                                                                                                                         |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Store passwords             | Locked out of your own volumes. Recoverable only by resetting them inside the containers.                                                                                                                                                                                           |
| `OA_CREDENTIAL_KEYRING`     | **Every stored provider credential is unrecoverable.** Customers must reconnect.                                                                                                                                                                                                    |
| `ANONYMOUS_IDENTITY_SECRET` | Visitor identity re-baselines: returning visitors count as new from that day. Not data loss, but a visible discontinuity. Stored [customer emails](#customer-emails) are filed under hashes made with it, so they stop matching anyone; delete them and let them be captured again. |
| `AUTH_SECRET`               | Every session is invalidated. Everyone signs in again.                                                                                                                                                                                                                              |
| A signing private key       | Rotate the whole pair — see above. Nothing is lost.                                                                                                                                                                                                                                 |

---

## Running from source

For development, or to run the services under something other than Docker.
**Order matters, and one obvious order does not work**: the migration runners are
compiled output (`packages/*/dist/cli.js`), so they cannot run before the build.

```sh
git clone https://github.com/OpenLabs-so/openanalytics
cd openanalytics
pnpm install --frozen-lockfile

# 1. build FIRST — this is what produces the migration CLIs
pnpm run build

# 2. start the stores (or point the URLs at your own)
cd infra/selfhost && ./generate-secrets.sh --domain localhost --email you@example.com
docker compose up -d postgres clickhouse valkey-queue valkey-realtime
cd ../..

# 3. now the schemas
set -a; . ./infra/selfhost/env/migrate.env; set +a
pnpm run migrate:postgres
pnpm run migrate:clickhouse

# 4. the tracker bundle, budget enforced
pnpm run tracker:build     # -> apps/tracker/bundle/oa.js
```

Each service is then `node apps/<name>/dist/main.js` with **its own** environment
— see [Why there is no single `.env`](#why-there-is-no-single-env). The dashboard
is `pnpm --filter @openanalytics/web dev`.

The test suite, the way CI runs it:

```sh
pnpm run test       # unit + contract + tracker, no infrastructure needed
pnpm run verify     # everything CI checks, including boundaries and the size budget
```

---

## Troubleshooting

**A service exits immediately with a list of environment problems.** Read the
list: it reports every problem at once rather than one per restart. Two causes
cover almost all of it — a variable left blank instead of commented out, or a
secret in the wrong file (each service refuses secrets it must not hold, by
design). The message names the variable and which of the two it is.

**Everything is healthy but the dashboard shows nothing.** Check
`AUTH_TRUSTED_ORIGINS` in `env/api.env` — it must contain the dashboard's exact
origin. Unset or wrong, the api emits no CORS header and every browser call is
refused. The browser console will say so plainly.

**The dashboard talks to the wrong host.** The three `NEXT_PUBLIC_*` origins are
in `env/web.env`. They are compiled into the browser bundle, but the container
substitutes them into it at start, so fixing one is a recreate rather than a
rebuild: `docker compose up -d --force-recreate web`. The container logs the
three origins it started with on its first line — read that before assuming.

**The dashboard container will not start and says a variable is required.** That
is the same mechanism failing closed. All three origins must be set and each must
be a bare origin: scheme, host, optional port, no path and no trailing slash. A
dashboard that starts with the wrong origins looks like a working page and sends
every request somewhere else, which is why this exits instead.

**ClickHouse will not start after an edit.** A line beginning `oa-entrypoint:` is
the entrypoint refusing a value and naming it — fix and recreate. Otherwise the
server has rejected a `config.d` file it cannot parse; the classic cause is a
double hyphen inside an XML comment, which is not legal XML and which the server
refuses to merge rather than ignore.

**Events are accepted but never appear.** The collector answers `202` when the
event is durable in the _queue_; the worker moves it to ClickHouse. Check the
worker's log and the queue depth. If the queue is growing, the worker is not
draining — usually a ClickHouse credential or a missing grant on a new table.

**Site deletion never completes.** The worker needs
`CLICKHOUSE_MAINTENANCE_USER` and `CLICKHOUSE_MAINTENANCE_PASSWORD`, and the
`oa_maintenance` user must exist in ClickHouse — which needs a container
recreate, not a restart.

The other cause is a worker older than the database. From 0.12.0 the database
refuses to mark a site deleted for a worker that does not know every table a
deletion has to empty: the worker's log shows `OA003` and "cannot be completed
by this build". Nothing is lost and nothing is reported erased — upgrade the
worker and the deletion finishes on its own. A deletion left like that for
about an hour is given up on (`JOB_MAX_ATTEMPTS`); the site stays in
`deleting`, and deleting it again resumes the same deletion.

**An excluded IP address is still counted.** IP exclusions match the address
the collector reads from `X-Real-IP`, the same one geo uses. If every visitor
arrives as one proxy or bridge address (see the next entry), no visitor matches
an office range, and if your exclusion covers that address, every visitor
does. Fix the address first; the exclusion then works as entered. A change to
the lists reaches the collector within `INGEST_CONFIG_CACHE_TTL_SECONDS`
(30 seconds by default).

**Every country is Unknown, with a database loaded.** The collector logs
`geoip_loaded` or `geoip_not_configured` when it starts. If it loaded one and
still stores no country, look at the address it is handed: it looks up whatever
the proxy asserts in `X-Real-IP`, and a private address has no country. The
usual cause is IPv6. Docker forwards an IPv4 connection to a published port
with iptables, which keeps the visitor's address, but an IPv6 connection goes
through Docker's userland proxy and the container sees the bridge gateway
instead (`172.28.0.1` with this compose's default subnet, `172.18.0.1` on
Coolify). Every visitor on an IPv6 network then arrives as that one address.
Either drop the domain's `AAAA` records so everything arrives over IPv4, or
give the Docker network IPv6 as
[Docker's guide](https://docs.docker.com/engine/daemon/ipv6/) describes. A
visit from your own LAN or through a VPN is a private address too, and not a
bug. A proxy or CDN in front of Caddy hands over its own address instead; see
[Putting your own proxy in front](#putting-your-own-proxy-in-front).

---

## License

AGPL-3.0. If you run a modified OpenAnalytics as a network service, the license
requires you to offer your modified source to its users.

One exception: the browser tracker — everything under `apps/tracker/`, and the
`oa.js` it builds — is [MIT](apps/tracker/LICENSE). It is the file your visitors
download and the only part of the product that runs on your pages, so it carries
no copyleft. The bundle says so on its first line.

The "OpenAnalytics" name and the `getopen.so` domain identify the hosted service
run by its operators and are **not** part of the license grant. Self-hosted
instances run the software, not the brand.
