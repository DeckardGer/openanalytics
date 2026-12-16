-- The site's checkout reference on the revenue fact (Polar linking).
--
-- `oa.checkoutRef()` gives the site an `oa_`-prefixed UUID and records it
-- against the visitor in an `oa:checkout` conversion event. The site passes it
-- into the provider's checkout metadata, the adapter reads it back off the
-- order, and the attribution job joins the two exactly as it joins a
-- conversion's `order_id` to a checkout id. So a payment links to its visitor
-- even when the buyer never comes back to the success page.
--
-- What is stored: only a value of that exact shape. The adapter refuses any
-- other metadata value, so a site's own user id or order number under the same
-- key never reaches this column. It names a checkout, not a person. It is
-- random, and it lives as long as the page that asked for it: one reference per
-- page load, so two checkouts started from one page share it. It is not
-- single-use and nothing may rely on it being.
--
-- Why a plain ADD COLUMN is safe: `revenue_events` is a ReplacingMergeTree
-- over `version`, the default applies to every existing row (none had a
-- reference), and no materialized view reads this table. Rows gain the value
-- as heads are next projected.
--
-- Rollback (manual, only if the feature is abandoned):
--   ALTER TABLE revenue_events DROP COLUMN IF EXISTS checkout_reference

ALTER TABLE revenue_events
  ADD COLUMN IF NOT EXISTS checkout_reference String DEFAULT ''
  AFTER client_reference_id;

-- The subscription a charge paid, on its attribution row.
--
-- A subscription's later payments inherit the attribution of the payment that
-- anchors it, so every pass asks "which stored attributions belong to these
-- subscriptions". Answered from `revenue_events` that was an aggregation of
-- every charge the site ever had, joined to an aggregation of every
-- attribution it ever had, on each pass. With the id on the attribution row
-- the question is a filter on one column, and the skip index lets a part that
-- holds none of the wanted subscriptions go unread.
--
-- A related contract, stated here because 0016's comment is now out of date:
-- `revenue_events.client_reference_id` no longer holds the site's reference
-- as it was sent. From this release the projection writes a site-scoped hash
-- of it (`revenueReferenceHash`), which is all the fact needs (equality). A
-- row projected before keeps what it had until its head is next projected.
-- The raw reference stays in the Postgres head only.
--
-- '' on every row written before this: those rows are rewritten (with the id)
-- by the history replay Postgres 0056 starts, oldest first, so an anchor is
-- always findable by the time the payments that inherit from it are replayed.
--
-- Rollback (manual, only if the feature is abandoned):
--   ALTER TABLE revenue_attributions DROP INDEX IF EXISTS revenue_attributions_subscription_idx
--   ALTER TABLE revenue_attributions DROP COLUMN IF EXISTS subscription_id

ALTER TABLE revenue_attributions
  ADD COLUMN IF NOT EXISTS subscription_id String DEFAULT ''
  AFTER user_id;

ALTER TABLE revenue_attributions
  ADD INDEX IF NOT EXISTS revenue_attributions_subscription_idx subscription_id
  TYPE bloom_filter(0.01) GRANULARITY 4;
