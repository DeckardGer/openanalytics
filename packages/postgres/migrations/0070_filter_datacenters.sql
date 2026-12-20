-- Expand first. Existing rows and sites with no settings row get the same
-- default. Older collectors continue to ignore this column during rollout.
ALTER TABLE site_ingest_settings
  ADD COLUMN filter_datacenters boolean NOT NULL DEFAULT true;
