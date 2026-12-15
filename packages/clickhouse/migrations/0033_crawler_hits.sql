-- AI crawler hits: the raw fact and its fifteen-minute rollup.
--
-- Rollout note: additive. One new table, one new AggregatingMergeTree target
-- and one new materialized view. Nothing existing is altered, and nothing here
-- reads or writes events_raw -- a crawler hit is never a row there, which is
-- the whole reason crawler traffic cannot inflate visitor analytics.
--
-- The worker needs INSERT and SELECT on crawler_hits
-- (infra/selfhost/clickhouse/oa-entrypoint.sh). INSERT because it writes the
-- table, SELECT because ClickHouse checks the inserting user's SELECT on a
-- materialized view's source while pushing. On the self-hosted profile a new
-- grant takes effect on a container RECREATE, never a restart. Until then the
-- ingest batch that carries hits fails its crawler insert and is retried, and
-- visitor events in the same batch are not lost (the insert is idempotent by
-- token per destination table).
--
-- Rollback (manual, only if the feature is abandoned):
--   DROP VIEW IF EXISTS crawler_hits_15m_mv
--   DROP TABLE IF EXISTS crawler_hits_15m
--   DROP TABLE IF EXISTS crawler_hits
--
-- Both tables are site deletion targets (packages/domain/src/deletion.ts),
-- deleted by the same delete-by-site statement as every other table.
--
-- Note on style: no comment in a migration file may contain a semicolon. The
-- runner splits statements on the semicolon before it strips comments.

-- ----------------------------------------------------------------------------
-- crawler_hits
-- ----------------------------------------------------------------------------
--
-- One row per request a documented crawler made to the site, as the site's own
-- server or edge reported it (POST /v1/server/crawler-hits). Crawlers run no
-- JavaScript, so nothing else in the product ever sees them.
--
-- WHAT IS NOT HERE, ON PURPOSE
--
-- No address, no user-agent string, no visitor or session id, no country. The
-- collector reads the forwarded address once, compares it with the vendor's
-- published ranges, and keeps only the verdict. The user agent is reduced to
-- a directory key (packages/domain/src/crawler-directory.ts) before the hit
-- is queued, so an unverified hit -- which may well be a person's script
-- wearing a crawler's name -- leaves no string that could identify them.
--
-- `purpose` and `company` are stamped at ingest from the directory rather
-- than joined at read time, because the rollup below groups by purpose and a
-- rollup has already grouped before any reader exists. `directory_version`
-- says which reading a row was given.

CREATE TABLE IF NOT EXISTS crawler_hits
(
  site_id            UUID,
  -- Derived per site from the sender's hit_id, or minted when it sent none.
  event_id           UUID,
  -- The manifest token that wrote this row, as on events_raw.
  batch_id           String,

  occurred_at        DateTime64(3, 'UTC'),
  accepted_at        DateTime64(3, 'UTC'),

  -- The deletion fence the row was written under (D-210).
  ingest_generation  UInt32,

  -- The path only. The query string is dropped at the collector.
  path               String,

  -- Directory key, e.g. gptbot, claude-user. Permanent per crawler.
  crawler            LowCardinality(String),
  company            LowCardinality(String),
  -- answer | index | train | other
  purpose            LowCardinality(String),
  -- verified | unverified | unknown
  verdict            LowCardinality(String),
  -- The HTTP status the site answered with, 0 when the sender did not say.
  status             UInt16,
  directory_version  UInt16
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(occurred_at)
ORDER BY (site_id, occurred_at, event_id)
SETTINGS non_replicated_deduplication_window = 1000;

-- ----------------------------------------------------------------------------
-- crawler_hits_15m
-- ----------------------------------------------------------------------------
--
-- The fifteen-minute atom the rest of the product reads (ADR-0079), keyed by
-- everything the Crawlers report cuts by: crawler, purpose, verdict, status
-- class and path. One measure, a plain sum -- there are no visitors to count
-- uniquely, so there is no uniq state and the rollup is exactly additive.
--
-- status_class is intDiv(status, 100): 2, 3, 4, 5, or 0 for "not reported".
-- Keeping the class rather than the code bounds the key to five values while
-- still answering the question an owner asks of it: is the crawler being
-- served, redirected, refused or erroring.
--
-- The view reads straight from crawler_hits, the single-level dependent-view
-- shape ADR-0005 measured the dedup behaviour of.

CREATE TABLE IF NOT EXISTS crawler_hits_15m
(
  site_id       UUID,
  bucket_start  DateTime('UTC'),
  crawler       LowCardinality(String),
  company       LowCardinality(String),
  purpose       LowCardinality(String),
  verdict       LowCardinality(String),
  status_class  UInt8,
  path          String,
  hits          SimpleAggregateFunction(sum, UInt64)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(bucket_start)
ORDER BY (site_id, bucket_start, crawler, company, purpose, verdict, status_class, path)
SETTINGS non_replicated_deduplication_window = 1000;

CREATE MATERIALIZED VIEW IF NOT EXISTS crawler_hits_15m_mv TO crawler_hits_15m AS
SELECT
  site_id,
  toStartOfFifteenMinutes(toDateTime(occurred_at, 'UTC')) AS bucket_start,
  crawler,
  company,
  purpose,
  verdict,
  toUInt8(intDiv(status, 100))                            AS status_class,
  path,
  count()                                                 AS hits
FROM crawler_hits
GROUP BY site_id, bucket_start, crawler, company, purpose, verdict, status_class, path;
