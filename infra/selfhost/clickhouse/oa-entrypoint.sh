#!/bin/bash
# Renders the least-privilege ClickHouse user set at container start.
#
# WITHOUT THIS FILE A SELF-HOSTED DEPLOYMENT HAS NO CLICKHOUSE USERS AT ALL.
# `.env.example` used to claim the migration runner creates them on first run;
# it does not, and nothing else did either. This is the real path: four users
# and their grants, declared as a `users.d` drop-in that is re-applied on every
# start and never depends on first-boot init.
#
# Generalised from the hosted service's own entrypoint. Two differences, both
# deliberate:
#
#   * the off-host backup wiring is gone. That file hard-requires eight
#     object-storage variables and REFUSES TO START without them, which is
#     right for the hosted service and wrong for a first `docker compose up`.
#     Backups for a self-hosted install are covered in SELF-HOSTING.md.
#   * the network allow-lists are `0.0.0.0/0` rather than one private /24.
#     A compose network assigns addresses the operator did not choose, so an
#     allow-list here would be a guess. The boundary that actually holds is
#     that the ClickHouse container publishes no ports: it is reachable from
#     the compose network and from nowhere else. See SELF-HOSTING.md if you
#     move ClickHouse onto a host others can route to.
#
# A user declared in XML cannot be extended with a SQL GRANT afterwards
# (measured on 26.3.17.56 — the grant is accepted and then simply is not
# there), so every privilege a user needs has to be written IN this file.
set -euo pipefail

: "${CLICKHOUSE_INGEST_PASSWORD:?required}"
: "${CLICKHOUSE_READ_PASSWORD:?required}"
: "${CLICKHOUSE_MIGRATION_PASSWORD:?required}"
: "${CLICKHOUSE_MAINTENANCE_PASSWORD:?required}"

# Which addresses each non-default user may connect from. Override only if you
# have moved ClickHouse somewhere the compose network does not reach.
OA_CLICKHOUSE_ALLOWED_NETWORK="${OA_CLICKHOUSE_ALLOWED_NETWORK:-0.0.0.0/0}"

case "$OA_CLICKHOUSE_ALLOWED_NETWORK" in
  *'&'* | *'<'* | *'>'* | *'"'* | *"'"*)
    echo "oa-entrypoint: OA_CLICKHOUSE_ALLOWED_NETWORK contains a character that cannot be written into XML (one of & < > \" '); refusing to render a config.d file the server would fail to parse" >&2
    exit 1
    ;;
esac

# What one dashboard read may take from the server. Without these the oa_read
# profile inherits ClickHouse's defaults: no per-query memory ceiling at all
# and one thread per core, so a single person-level read (a visitor search, a
# profile, a funnel) is bounded only by the container's memory, and the thing
# that ends it is the kernel killing the server, ingest included.
#
#   OA_CLICKHOUSE_READ_MAX_THREADS        threads per read. Measured on the
#       visitor search over 200k events: 175 MB at 4 threads, 89 MB at 2, the
#       same latency.
#   OA_CLICKHOUSE_READ_MAX_MEMORY_USAGE   bytes per read. A read that needs
#       more fails by itself with MEMORY_LIMIT_EXCEEDED (code 241) instead of
#       taking the server with it.
#   OA_CLICKHOUSE_READ_SPILL_BYTES        bytes of GROUP BY or ORDER BY state
#       after which the read continues on disk instead of in memory.
#
# The defaults fit the 2 GB container the Coolify and Dokploy blueprints give
# ClickHouse, with the gateway's own admission (two heavy reads at a time).
# Raise them on a larger host; they are ceilings of the profile, and the
# gateway never sends anything that would lift them.
OA_CLICKHOUSE_READ_MAX_THREADS="${OA_CLICKHOUSE_READ_MAX_THREADS:-2}"
OA_CLICKHOUSE_READ_MAX_MEMORY_USAGE="${OA_CLICKHOUSE_READ_MAX_MEMORY_USAGE:-600000000}"
OA_CLICKHOUSE_READ_SPILL_BYTES="${OA_CLICKHOUSE_READ_SPILL_BYTES:-250000000}"

for name in OA_CLICKHOUSE_READ_MAX_THREADS OA_CLICKHOUSE_READ_MAX_MEMORY_USAGE OA_CLICKHOUSE_READ_SPILL_BYTES; do
  case "${!name}" in
    '' | *[!0-9]*)
      echo "oa-entrypoint: ${name} must be a whole number (bytes, or a thread count); refusing to render a profile the server would fail to parse" >&2
      exit 1
      ;;
  esac
done
if [ "$OA_CLICKHOUSE_READ_MAX_THREADS" -lt 1 ]; then
  echo "oa-entrypoint: OA_CLICKHOUSE_READ_MAX_THREADS must be at least 1" >&2
  exit 1
fi

sha() { printf '%s' "$1" | sha256sum | cut -d' ' -f1; }

TARGET=/etc/clickhouse-server/users.d/openanalytics-roles.xml
umask 077

cat >"$TARGET" <<XML
<clickhouse>
  <users>
    <!-- The stock \`default\` user has no password and full access. Confining
         it to loopback keeps the least-privilege split below from being
         decorative, and leaves the container's own health check working. -->
    <default>
      <networks><ip>127.0.0.1</ip><ip>::1</ip></networks>
    </default>

    <!-- Worker only (ingest pipeline, session finalizer, import staging,
         revenue projection).
         INSERT: the exact tables the worker writes directly.
         SELECT: required on events_raw because ClickHouse checks the
         inserting user's SELECT on a materialized view's SOURCE while pushing
         (measured on 26.3.17.56); required on the session tables because the
         finalizer reads stored facts and rollups back; required on
         revenue_events and revenue_attributions because the attribution job
         compares its stored answers before writing.
         The list is enumerated rather than analytics.* so a leaked ingest
         credential cannot read tables it does not write. EVERY MIGRATION THAT
         ADDS A WORKER-WRITTEN TABLE HAS TO ADD A LINE HERE AND RECREATE THE
         CONTAINER: users.d is rendered at start, and \`docker compose restart\`
         re-runs this script with the container's ORIGINAL environment, so a
         new grant never appears. Recreate the container instead of restarting
         it. (No double hyphen may appear inside an XML comment, which is why
         the compose flag is described rather than quoted here: one of those
         took the hosted ClickHouse down for two minutes, because the server
         refuses to merge a users.d file it cannot parse.) -->
    <oa_ingest>
      <password_sha256_hex>$(sha "$CLICKHOUSE_INGEST_PASSWORD")</password_sha256_hex>
      <networks><ip>${OA_CLICKHOUSE_ALLOWED_NETWORK}</ip><ip>127.0.0.1</ip></networks>
      <profile>oa_ingest</profile>
      <quota>default</quota>
      <grants>
        <query>GRANT INSERT ON analytics.events_raw</query>
        <query>GRANT INSERT ON analytics.session_facts_versions</query>
        <query>GRANT INSERT ON analytics.session_rollups_1d</query>
        <query>GRANT SELECT ON analytics.events_raw</query>
        <query>GRANT SELECT ON analytics.session_facts_versions</query>
        <query>GRANT SELECT ON analytics.session_rollups_1d</query>

        <!-- Import staging targets the prepare job writes. -->
        <query>GRANT INSERT ON analytics.imported_metrics_1d</query>
        <query>GRANT INSERT ON analytics.imported_pages_1d</query>
        <query>GRANT INSERT ON analytics.imported_sources_1d</query>
        <query>GRANT INSERT ON analytics.imported_geography_1d</query>
        <query>GRANT INSERT ON analytics.imported_devices_1d</query>
        <query>GRANT INSERT ON analytics.imported_browsers_1d</query>
        <query>GRANT INSERT ON analytics.imported_os_1d</query>
        <query>GRANT INSERT ON analytics.imported_custom_events_1d</query>
        <query>GRANT INSERT ON analytics.history_events</query>
        <query>GRANT INSERT ON analytics.history_sessions</query>
        <query>GRANT INSERT ON analytics.history_crawler_hits</query>
        <query>GRANT INSERT, SELECT ON analytics.history_attributions</query>
        <query>GRANT SELECT ON analytics.history_payment_credits</query>

        <!-- Revenue facts, attributions and their two rollups. The rollups
             need SELECT as well as INSERT: the rollup step reads the current
             generation of every affected bucket first and writes only what
             actually moved. Without the SELECT that comparison is impossible
             and every pass would rewrite a rolling month of identical rows,
             four times an hour, forever. -->
        <query>GRANT INSERT ON analytics.revenue_events</query>
        <query>GRANT SELECT ON analytics.revenue_events</query>
        <query>GRANT INSERT ON analytics.revenue_attributions</query>
        <query>GRANT SELECT ON analytics.revenue_attributions</query>
        <query>GRANT INSERT ON analytics.revenue_1d</query>
        <query>GRANT SELECT ON analytics.revenue_1d</query>

        <!-- The fifteen-minute grain of the two swap rollups (migration 0026).
             The eight 15m materialized-view families of 0025 need no grant at
             all, because ClickHouse pushes into a view's target under its own
             authority. These two the worker writes, so they need INSERT and,
             for the same compare-before-write reason as the hour twins,
             SELECT. Adding a line here takes effect on a container RECREATE,
             never a restart. -->
        <query>GRANT INSERT ON analytics.session_rollups_15m</query>
        <query>GRANT SELECT ON analytics.session_rollups_15m</query>
        <query>GRANT INSERT ON analytics.revenue_15m</query>
        <query>GRANT SELECT ON analytics.revenue_15m</query>

        <!-- Subscription lifecycle (Perier gap 7, migration 0031). The worker
             projects both from Postgres, so it needs INSERT. SELECT because
             the projection's tests and an operator's spot check read the
             current generation back through the same credential. A recreate,
             not a restart, picks these up. -->
        <query>GRANT INSERT ON analytics.subscription_lifecycle</query>
        <query>GRANT SELECT ON analytics.subscription_lifecycle</query>
        <query>GRANT INSERT ON analytics.subscription_invoices</query>
        <query>GRANT SELECT ON analytics.subscription_invoices</query>

        <!-- Google Search Console rows (migration 0032). The worker writes
             what it reads from Search Analytics, so it needs INSERT. SELECT
             because its tests and an operator's spot check read a day back
             through the same credential. A recreate, not a restart, picks
             these up. -->
        <query>GRANT INSERT ON analytics.search_console_rows</query>
        <query>GRANT SELECT ON analytics.search_console_rows</query>

        <!-- AI crawler hits (migration 0033). The worker inserts them from the
             same ingest batch as visitor events. SELECT because the table is
             the source of the crawler_hits_15m materialized view, and
             ClickHouse checks the inserting user's SELECT on a view's source
             while pushing. The view's target needs no grant. A recreate, not
             a restart, picks these up. -->
        <query>GRANT INSERT ON analytics.crawler_hits</query>
        <query>GRANT SELECT ON analytics.crawler_hits</query>

      </grants>
    </oa_ingest>

    <!-- Query gateway only. Read-only over everything analytics: the gateway
         is the sole identity that ever serves a dashboard read. -->
    <oa_read>
      <password_sha256_hex>$(sha "$CLICKHOUSE_READ_PASSWORD")</password_sha256_hex>
      <networks><ip>${OA_CLICKHOUSE_ALLOWED_NETWORK}</ip><ip>127.0.0.1</ip></networks>
      <profile>oa_read</profile>
      <quota>default</quota>
      <grants>
        <query>GRANT SELECT ON analytics.*</query>
      </grants>
    </oa_read>

    <!-- Worker only, and only for site and account deletion.
         ALTER DELETE: the per-site purge is \`ALTER TABLE ... DELETE WHERE
         site_id = ...\`, which is a mutation and therefore an ALTER privilege
         rather than a DELETE one.
         SELECT on analytics.*: the purge is not complete until a
         \`SELECT count()\` returns zero for the site; verification is the only
         statement that observes the end state.
         SELECT on system.mutations: a mutation is asynchronous, so its id is
         recorded and polled to completion.
         Deliberately NOT oa_ingest (which must stay insert-only) and NOT
         oa_migration (which can also DROP tables, a privilege no long-running
         service should hold). Without this user, deletion requests queue and
         retry forever instead of erasing anything. An XML comment must not
         contain two consecutive hyphens, which is why these read as prose. -->
    <oa_maintenance>
      <password_sha256_hex>$(sha "$CLICKHOUSE_MAINTENANCE_PASSWORD")</password_sha256_hex>
      <networks><ip>${OA_CLICKHOUSE_ALLOWED_NETWORK}</ip><ip>127.0.0.1</ip></networks>
      <profile>default</profile>
      <quota>default</quota>
      <grants>
        <query>GRANT ALTER DELETE ON analytics.*</query>
        <query>GRANT SELECT ON analytics.*</query>
        <query>GRANT SELECT ON system.mutations</query>
      </grants>
    </oa_maintenance>

    <!-- Migration runner only. DDL lives here and nowhere else. CREATE covers
         CREATE DATABASE, which the runner issues before anything else: the
         analytics database does not exist on a fresh volume. -->
    <oa_migration>
      <password_sha256_hex>$(sha "$CLICKHOUSE_MIGRATION_PASSWORD")</password_sha256_hex>
      <networks><ip>${OA_CLICKHOUSE_ALLOWED_NETWORK}</ip><ip>127.0.0.1</ip></networks>
      <profile>default</profile>
      <quota>default</quota>
      <grants>
        <query>GRANT CREATE, DROP, ALTER, SELECT, INSERT ON analytics.*</query>
        <query>GRANT SELECT ON system.*</query>
      </grants>
    </oa_migration>
  </users>

  <profiles>
    <!-- Synchronous insert with the stable batch token is the correctness
         mechanism for at-least-once delivery. Turning async_insert on here
         would make the worker's acknowledgement a lie. -->
    <oa_ingest>
      <async_insert>0</async_insert>
      <wait_for_async_insert>1</wait_for_async_insert>
      <insert_deduplicate>1</insert_deduplicate>
      <max_execution_time>60</max_execution_time>
    </oa_ingest>

    <!-- readonly=2: the grant list forbids writes; level 1 would also reject
         the per-query settings the gateway sends. -->
    <oa_read>
      <readonly>2</readonly>
      <max_execution_time>30</max_execution_time>
      <max_result_rows>1000000</max_result_rows>
      <!-- The per-read ceilings described at the top of this script. Zero for
           either byte value means "no limit", which is the stock behaviour
           these exist to replace. -->
      <max_threads>${OA_CLICKHOUSE_READ_MAX_THREADS}</max_threads>
      <max_memory_usage>${OA_CLICKHOUSE_READ_MAX_MEMORY_USAGE}</max_memory_usage>
      <max_bytes_before_external_group_by>${OA_CLICKHOUSE_READ_SPILL_BYTES}</max_bytes_before_external_group_by>
      <max_bytes_before_external_sort>${OA_CLICKHOUSE_READ_SPILL_BYTES}</max_bytes_before_external_sort>
    </oa_read>
  </profiles>
</clickhouse>
XML

chown root:clickhouse "$TARGET"
chmod 0640 "$TARGET"

exec /entrypoint.sh "$@"
