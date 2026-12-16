-- Re-read every site's revenue history once, under the new linking rules.
--
-- Three attribution changes ship with this migration, and each one only
-- reaches the payments the job reads again:
--
--   * a subscription's later payments (renewals, plan changes) take the
--     attribution of its earliest linked payment
--   * a payment links through the checkout reference `oa.checkoutRef()` put in
--     the checkout's metadata, and a Polar renewal through its subscription's
--     checkout
--   * the watermark no longer passes a charge head the projection has not
--     reached. Before, a fresh connect whose first attribution pass ran ahead
--     of the projection left every backfilled charge older than the 31-day
--     rolling window unattributed for good, and nothing would ever read it
--     again
--
-- The job re-reads only a rolling month plus what changed, so without this
-- the older history would keep its old answers. Moving the watermark back to
-- the epoch makes the next pass of each site read from the start, which is
-- exactly the pass a newly connected site gets. It writes a new version only
-- where an answer changed, and the money is untouched: totals come from
-- `revenue_events`, not from the attributions, and the revenue buckets the
-- same pass rebuilds from those facts come out the same.
--
-- Rollout note: data only, nothing structural. Safe to run ahead of the new
-- worker: an old worker that gets there first re-reads under the old rules
-- and the site keeps them for its older payments, which is today's state.

UPDATE revenue_attribution_state
   SET computed_through = to_timestamp(0)
 WHERE computed_through > to_timestamp(0);
