-- The alerts revenue rule's invoice hint, by charge id (0061).
--
-- Every charge the rule reads is joined to its invoice, which says whether it
-- is a new subscription or a renewal (`listAlertCharges`). The join looks an
-- invoice up three ways: by its charge id, by its order (the PaymentIntent),
-- or by its own id. Only the last had an index, and a lookup that is an OR of
-- three uses an index for all of its arms or for none, so every charge on a
-- page scanned every invoice the site has: a page of 100 charges over 5,000
-- invoices read 9,812 buffers and discarded 499,900 rows (44.6 ms). With this
-- index and 0062's the same page reads 705 buffers in 0.9 ms.
--
-- Not partial on `charge_id <> ''`, though many invoices have none: the join
-- compares `charge_id` with a charge's id and says nothing about emptiness,
-- so the planner could not prove a partial index covers it and would not use
-- it.
--
-- Rollout note: one index, alone in its migration on purpose, like 0058. The
-- runner applies each migration in one transaction, so this build shares its
-- SHARE lock on `revenue_invoices` with nothing else: reads continue, writes
-- to `revenue_invoices` wait (webhook application and the subscription sync,
-- which retry). The table holds one row per invoice, so this is milliseconds
-- to seconds on any install. Safe ahead of the new worker: nothing older
-- reads the index.
--
-- Rollback (manual; there is no down runner):
--   DROP INDEX revenue_invoices_charge_idx;

CREATE INDEX revenue_invoices_charge_idx
  ON revenue_invoices (site_id, provider, charge_id);
