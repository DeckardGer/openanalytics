-- Google Search Console rows (Postgres migration 0053 holds the connection).
--
-- One worker-written table, the rows the worker reads from the Search
-- Analytics API, one dataset per read shape: per-day totals, top queries, top
-- pages, top query-and-page pairs, countries and devices. The query gateway
-- reads it under its read-only credential.
--
-- Rollout note: additive. One new table, nothing existing altered. The worker
-- needs INSERT on it (infra/selfhost/clickhouse/oa-entrypoint.sh), which on the
-- self-hosted profile takes effect on a container RECREATE. Until then a sync
-- logs and retries, and the connection's stored range does not move.
--
-- Rollback (manual, only if the feature is abandoned):
--   DROP TABLE IF EXISTS search_console_rows
-- and take `search_console_rows` out of DELETION_CLICKHOUSE_TARGETS in the
-- same release.
--
-- A site deletion target (`packages/domain/src/deletion.ts`), deleted by the
-- same delete-by-site statement as every other table.
--
-- Note on style: no comment in a migration file may contain a semicolon. The
-- runner splits statements on the semicolon before it strips comments.
--
-- WHY A GENERATION
--
-- The worker reads one dataset for one day in full and writes it in ONE
-- insert, every row carrying the same `generation` (the sync's start, epoch
-- milliseconds). A day read again (a reconnect to the same property, a retry)
-- is written at a higher generation, and every read takes, per (dataset,
-- day), ONLY the rows of its highest generation. So a re-read that returns
-- fewer rows than the last one never leaves a stale row counted, whether or
-- not the parts have merged, and a re-read of identical rows is replaced by
-- the engine at merge. The insert token is derived from the rows, so a retry
-- of the same insert deduplicates.
--
-- WHY `property` IS IN THE KEY
--
-- An owner may point a site at another property. Every read names the
-- connection's current property, so rows of the old one are never shown, and
-- a switch back finds them still there. Disconnecting hides the rows the same
-- way: nothing reads a property no connection names. They are erased with the
-- site.
--
-- Values: `clicks` and `impressions` are whole counts (Google sends them as
-- doubles). `position` is Google's average position for the row, and every
-- read that sums rows weights it by impressions. Keys a dataset does not have
-- are ''. `date` is a Pacific day, as Search Console counts days.
--
-- Partitioned by month of `date`: a key's date never moves, so replacement
-- within a partition is all the engine needs, and sixteen months of history
-- is sixteen partitions shared by every site.

CREATE TABLE IF NOT EXISTS search_console_rows
(
  site_id      UUID,
  property     String,
  -- totals | query | page | query_page | country | device
  dataset      LowCardinality(String),
  date         Date,
  query        String,
  page         String,
  -- ISO 3166-1 alpha-3, upper case.
  country      LowCardinality(String),
  -- desktop | mobile | tablet
  device       LowCardinality(String),
  generation   UInt64,
  clicks       UInt64,
  impressions  UInt64,
  position     Float64,
  written_at   DateTime64(3, 'UTC')
)
ENGINE = ReplacingMergeTree(generation)
PARTITION BY toYYYYMM(date)
ORDER BY (site_id, property, dataset, date, query, page, country, device)
SETTINGS non_replicated_deduplication_window = 1000;
