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
-- key never reaches this column. It names a checkout, not a person, and it is
-- random and single-use.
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
