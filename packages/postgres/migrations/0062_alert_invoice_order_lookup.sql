-- The alerts revenue rule's invoice hint, by order (0062).
--
-- The second arm of the lookup 0061 describes: an invoice found by its order
-- id, which is a Stripe PaymentIntent or a Polar order. Partial, because the
-- statement itself says `order_id <> ''` and an invoice with no order can
-- never be found this way.
--
-- Rollout note: one index, alone in its migration, for the reason 0061 gives.
-- A SHARE lock on `revenue_invoices` for the length of the build: reads
-- continue, writes to that one table wait and retry. Milliseconds to seconds.
-- Safe ahead of the new worker: nothing older reads the index.
--
-- Rollback (manual; there is no down runner):
--   DROP INDEX revenue_invoices_order_idx;

CREATE INDEX revenue_invoices_order_idx
  ON revenue_invoices (site_id, provider, order_id)
  WHERE order_id <> '';
