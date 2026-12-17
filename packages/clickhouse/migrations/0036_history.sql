-- Separate immutable generations. No live materialized view, finalizer,
-- usage or revenue worker reads these tables. The gateway combines only the
-- generation named in the signed request with the live half of the range.
CREATE TABLE IF NOT EXISTS history_events AS events_raw
ENGINE = MergeTree
PARTITION BY toYYYYMM(occurred_at)
ORDER BY (site_id, occurred_at, event_id)
SETTINGS non_replicated_deduplication_window = 1000;

ALTER TABLE history_events ADD COLUMN IF NOT EXISTS import_run_id UUID;
ALTER TABLE history_events ADD COLUMN IF NOT EXISTS region String;

CREATE TABLE IF NOT EXISTS history_sessions AS session_facts_versions
ENGINE = MergeTree
PARTITION BY toYYYYMM(session_start)
ORDER BY (site_id, session_id)
SETTINGS non_replicated_deduplication_window = 1000;

ALTER TABLE history_sessions ADD COLUMN IF NOT EXISTS import_run_id UUID;
ALTER TABLE history_sessions ADD COLUMN IF NOT EXISTS first_seen DateTime64(3, 'UTC');
