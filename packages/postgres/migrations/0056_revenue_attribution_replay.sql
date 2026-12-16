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
-- Rollout note: two columns with defaults (no rewrite of a large table:
-- `revenue_attribution_state` holds one row per site) and, below, one backfill
-- job per affected Polar credential. Safe ahead of the new worker: an old
-- worker ignores the columns and the replay simply has not started, and a
-- re-list an old worker runs reads with the old adapter and changes nothing
-- (the new worker's reconcile sweep re-reads its trailing window anyway).
-- Nothing to do by hand.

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
--
-- So the orders are re-listed from Polar, through the backfill job that
-- already exists, for a credential whose site holds at least one order that
-- could be affected: a Polar subscription order with no checkout id, or one
-- of zero (a trial start is a paid order of zero). A site with only one-time
-- purchases is not touched. The job is told the oldest such order
-- (`renormalize_from`), so the walk reaches it even past the connect-time
-- window. An order the re-list reads back unchanged hashes the same and is
-- skipped without a write. One that changes gets a new head version, is
-- projected again, and reaches attribution through the replay above.
--
-- The generation bump and the job are what `requestRevenueBackfill` does.
-- A credential with a live backfill is left alone: that walk already reads
-- with the new adapter. A disabled credential has no key to list with.

WITH needy AS (
  SELECT o.site_id,
         min((o.normalized ->> 'occurred_at')::timestamptz) AS oldest
    FROM revenue_objects o
   WHERE o.provider = 'polar'
     AND o.object_kind = 'charge'
     AND o.normalized ->> 'subscription_id' <> ''
     AND (o.normalized ->> 'checkout_session_id' = ''
          OR o.normalized ->> 'gross_minor' = '0')
   GROUP BY o.site_id
), bumped AS (
  UPDATE revenue_credentials c
     SET backfill_generation = c.backfill_generation + 1
    FROM needy n
   WHERE c.site_id = n.site_id
     AND c.provider = 'polar'
     AND c.status <> 'disabled'
     AND NOT EXISTS (
           SELECT 1 FROM jobs j
            WHERE j.type = 'revenue_backfill'
              AND j.subject_id = c.id
              AND j.status IN ('queued', 'running', 'failed_retryable'))
  RETURNING c.id, c.site_id, c.backfill_generation, n.oldest
)
INSERT INTO jobs (id, type, subject_id, payload, idempotency_key)
SELECT gen_random_uuid(),
       'revenue_backfill',
       b.id,
       jsonb_build_object(
         'site_id', b.site_id,
         'provider', 'polar',
         'generation', b.backfill_generation,
         'renormalize_from', to_char(b.oldest AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')),
       'revenue_backfill:' || b.id || ':' || b.backfill_generation
  FROM bumped b
ON CONFLICT DO NOTHING;
