-- A range match is evidence for a report filter, never a reason to discard
-- a visit. Older parts and imported history have no network evidence.
ALTER TABLE events_raw ADD COLUMN IF NOT EXISTS datacenter_source LowCardinality(String) DEFAULT '';
ALTER TABLE history_events ADD COLUMN IF NOT EXISTS datacenter_source LowCardinality(String) DEFAULT '';
