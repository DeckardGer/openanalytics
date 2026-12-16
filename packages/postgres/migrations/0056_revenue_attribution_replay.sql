-- A bounded, fenced replay of every site's attribution history (0056).
--
-- The linking rules changed (attribution model 2): a subscription's later
-- payments take the attribution of the payment that anchors it, a payment
-- links through the checkout reference, the signals are tried in a new order,
-- and a Polar trial's first paid cycle is the conversion. The attribution job
-- re-reads only a rolling month plus what changed, so older payments keep
-- their old answers until something reads them again.
--
-- The first draft of this migration moved `computed_through` back to the
-- epoch. That sent a site's whole history through ONE pass (tens of thousands
-- of ids in one lookup, which Postgres and ClickHouse both refuse, and a pass
-- that fails holds the rollup back with it), and the reset could be consumed
-- by a worker that does not know the new rules: its claim completes, the
-- `GREATEST` in the advance moves the watermark forward again, and the history
-- has been "re-read" under the old model.
--
-- So the replay is its own state, and the watermark is not touched:
--
--   * `replay_generation` is the attribution model generation this site's
--     history has been replayed under. 0 on every existing row, so every site
--     is due. Only a worker that knows a generation writes it, and it writes
--     it in a statement fenced on the claim it holds (`claimed_by` and the
--     claim's `rollup_generation_seq`), so a run whose lease was taken cannot
--     complete a replay it did not finish. A worker from before this
--     migration never reads or writes either column.
--   * `replay_cursor` is where the walk has reached: charges that occurred
--     before it have been replayed. NULL before the first chunk and after the
--     last. The walk goes oldest first, one bounded chunk per pass, so a
--     renewal is always replayed after the payment it inherits from, and a
--     failed chunk is retried from the same cursor without holding back the
--     ordinary pass or the rollup.
--
-- Rollout note: two columns with defaults on `revenue_attribution_state` (no
-- rewrite of a large table: it holds one row per site) and, below, one on
-- `revenue_credentials`. No job is enqueued and no row is rewritten. Safe
-- ahead of the new worker: an old worker ignores all three columns, so the
-- replay and the re-list simply have not started. Nothing to do by hand.

ALTER TABLE revenue_attribution_state
  ADD COLUMN replay_generation integer NOT NULL DEFAULT 0,
  ADD COLUMN replay_cursor timestamptz,
  ADD CONSTRAINT revenue_attribution_state_replay_generation_check
    CHECK (replay_generation >= 0);

-- Re-read the Polar orders that lack what the adapter now reads, and only
-- those.
--
-- A stored head keeps the snapshot the adapter made when it was last
-- observed. Two things the Polar adapter reads now are missing from snapshots
-- made before: a subscription order with no checkout of its own takes its
-- subscription's (so a renewal can link through the success page), and a
-- trial's two orders are told apart from an ordinary first payment and an
-- ordinary renewal (the label rides on the order's invoice hint). Neither can
-- be derived from what is stored, because the provider's payload is not kept.
-- So the orders have to be listed from Polar again, by the new adapter.
--
-- The first draft of this migration enqueued that re-list itself, as an
-- ordinary `revenue_backfill` job. The same mistake as the watermark above: a
-- worker from before the release can claim the job, walk its own ninety days
-- with the adapter it has, and complete it. The job is then spent, the
-- history was "re-read" by code that reads nothing new, and the reconcile
-- sweep's 48 hours cannot reach a trial that started months ago.
--
-- So the re-list is its own durable state too, and the migration only adds
-- it:
--
--   * `renormalized_generation` is the adapter generation this credential's
--     stored objects have been re-read under
--     (`REVENUE_RENORMALIZE_GENERATIONS`). 0 on every existing row. Only a
--     worker that knows a generation writes it, and only when a walk IT
--     finished started at or before the oldest order that could be affected.
--     A worker from before this migration never reads or writes it, so a job
--     it completes leaves the credential due.
--   * The worker's renormalize sweep (`renormalizeRevenueOnce`) finds what is
--     due -- an active credential below its provider's generation with no
--     live backfill -- and either marks it done at once (no stored order
--     could be affected: a site with only one-time purchases is not
--     re-listed) or requests a backfill told the oldest such order
--     (`renormalize_from`), so the walk reaches it even past the connect-time
--     window. If an old worker takes that job, the next sweep asks again.
--
-- An order the re-list reads back unchanged hashes the same and is skipped
-- without a write. One that changes gets a new head version, is projected
-- again, and reaches attribution through the replay above.

ALTER TABLE revenue_credentials
  ADD COLUMN renormalized_generation integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT revenue_credentials_renormalized_generation_check
    CHECK (renormalized_generation >= 0);
