-- The alerts revenue rule's product name for a subscription (0063).
--
-- A subscription head carries product ids only, so the rule borrows the
-- product name of the subscription's newest charge (`listAlertSubscriptions`).
-- Without an index on a charge's subscription that lookup walked the site's
-- charges newest first until it met one of the subscription's, and all of
-- them when it had none: a page of 100 subscriptions over 5,000 charges read
-- 13,698 buffers (18.3 ms). With this index it reads 306, in 0.3 ms.
--
-- The newest charge first, so the lookup is the first entry it lands on.
-- Partial on charges only, which the statement names; refunds and disputes
-- carry no subscription.
--
-- Rollout note: one index, alone in its migration on purpose, like 0058, and
-- on the same table: a SHARE lock on `revenue_objects` for the length of the
-- build. Reads continue; writes to `revenue_objects` wait (webhook
-- application, the reconcile sweep and backfills, which all retry). No other
-- table is locked. Seconds on most installs; on one with millions of stored
-- charges, run the upgrade in a quiet hour, as for 0058. Safe ahead of the new
-- worker: nothing older reads the index.
--
-- Rollback (manual; there is no down runner):
--   DROP INDEX revenue_objects_subscription_charge_idx;

CREATE INDEX revenue_objects_subscription_charge_idx
  ON revenue_objects (site_id, provider, (normalized->>'subscription_id'), first_seen_at DESC)
  WHERE object_kind = 'charge';
