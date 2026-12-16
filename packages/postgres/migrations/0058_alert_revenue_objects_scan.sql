-- The alerts revenue rule's scan over charges (0058).
--
-- The rule reads a site's charges forward from a durable keyset cursor,
-- `(first_seen_at, provider, object_id)`. This is that scan: without it each
-- tick would sort every charge a site ever had.
--
-- Rollout note: one index, alone in its migration on purpose. The runner
-- applies each migration in one transaction, and a lock taken in it is held
-- to the commit -- so this build shares a transaction with nothing else. It
-- takes a SHARE lock on `revenue_objects` for the length of the build: reads
-- continue, and writes to `revenue_objects` wait (webhook application, the
-- reconcile sweep and backfills, which all retry). No other table is locked;
-- in particular not `sites` or `site_members`, which is why this is not part
-- of 0057, and not `revenue_subscriptions`, which is why 0059 is separate.
-- Seconds on most installs; on one with millions of stored charges, run the
-- upgrade in a quiet hour. Safe ahead of the new worker: nothing older reads
-- the index.
--
-- Rollback (manual; there is no down runner):
--   DROP INDEX revenue_objects_alert_scan_idx;

CREATE INDEX revenue_objects_alert_scan_idx
  ON revenue_objects (site_id, first_seen_at, provider, object_id)
  WHERE object_kind = 'charge';
