-- The alerts revenue rule's scan over subscription heads (0059).
--
-- The rule reads a site's subscriptions forward from a durable keyset cursor,
-- `(updated_at, provider, subscription_id)`. This is that scan.
--
-- Rollout note: one index, alone in its migration for the reason 0058 gives.
-- It takes a SHARE lock on `revenue_subscriptions` for the length of the
-- build: reads continue, and writes to `revenue_subscriptions` wait (the
-- subscription projection, which retries). No other table is locked. The
-- table holds one row per subscription, so this is the shorter of the two
-- builds. Safe ahead of the new worker: nothing older reads the index.
--
-- Rollback (manual; there is no down runner):
--   DROP INDEX revenue_subscriptions_alert_scan_idx;

CREATE INDEX revenue_subscriptions_alert_scan_idx
  ON revenue_subscriptions (site_id, updated_at, provider, subscription_id);
