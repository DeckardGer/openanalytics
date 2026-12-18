-- Old workers leave this false. The first upgraded lease holder seeds the
-- existing rollup cursor once, in the same statement as taking its lease.
ALTER TABLE revenue_attribution_state
  ADD COLUMN paid_rollup_seeded boolean NOT NULL DEFAULT false;
