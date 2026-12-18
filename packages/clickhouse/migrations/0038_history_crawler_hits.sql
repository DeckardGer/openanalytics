-- Daily counts only. No raw requests, IP addresses or live materialized views.
-- bucket_start represents the midpoint of the local day in the export zone.
CREATE TABLE IF NOT EXISTS history_crawler_hits
(
  site_id       UUID,
  import_run_id UUID,
  bucket_start  DateTime('UTC'),
  crawler       LowCardinality(String),
  crawler_name  LowCardinality(String),
  company       LowCardinality(String),
  purpose       LowCardinality(String),
  verdict       LowCardinality(String),
  status_class  UInt8,
  path          String,
  hits          UInt64
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(bucket_start)
ORDER BY (site_id, import_run_id, bucket_start, crawler, path)
SETTINGS non_replicated_deduplication_window = 1000;
