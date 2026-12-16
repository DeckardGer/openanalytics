-- Per-visitor first seen: what "new" and "returning" are read from.
--
-- One row per (site, stable identity), holding the earliest session start any
-- session carrying that identity ever had. A stable identity is one that does
-- not rotate:
--
--   * a cookie-mode visitor id, which is an anonymous id with the `v_` prefix
--     (packages/domain/src/anonymous-identity.ts, STABLE_VISITOR_PREFIX)
--   * an identify() user hash, in either identity mode
--
-- A cookieless anonymous id is a daily-rotating hash, so it is never written
-- here: the same person on two UTC days is two ids, and "first seen" of an id
-- that lives one day would say every visitor is new every day. Those visitors
-- are reported as unknown by every read, never guessed.
--
-- A session that carries both (a cookie visitor who is signed in) writes two
-- rows, one per identity, with the same start. That is the identity map: the
-- reader takes a session's visitor as returning when EITHER of its identities
-- was seen before the range, so a cookie visitor who identifies later is not a
-- new visitor on the day they sign in, and a known user on a new browser is
-- not a new visitor either.
--
-- ## Why this one may be a materialized view over the session facts
--
-- 0013 forbids deriving session and bounce numbers from an incremental view,
-- because a late event must be able to UNDO what an earlier version said. The
-- minimum of a start time has no such problem, for a reason worth spelling out
-- since it is the whole correctness argument:
--
--   * events are append-only, so a recompute only ever adds events to a
--     session. A late earlier event, a midnight bridge, an identity stitch and
--     a moved 24-hour cap all move a session's start EARLIER or leave it
--     alone, and the minimum follows
--   * an identity a version carried was carried by a real event of that
--     session, and no later version takes the event away
--   * the view reads `retracted = 0` only, so a tombstone writes nothing. The
--     versions a tombstone supersedes were written already and stay counted,
--     which is correct: a retracted session id is a session that was merged or
--     re-keyed, and its events (and so its visitor, at that time or earlier)
--     are in the session that replaced it
--   * `min` is idempotent, so a retried insert, a replayed batch and a second
--     backfill all leave the same value. There is no seam between the view and
--     the backfill, and the backfill may run beside a live worker
--
-- What a view cannot do is forget: a site deletion purges this table by site
-- like every other target (packages/domain/src/deletion.ts), and a rebuild is
-- a delete of the site's rows followed by the backfill.
--
-- ## Engine and key
--
-- AggregatingMergeTree with SimpleAggregateFunction(min): the stored value is a
-- plain DateTime64, so a reader can filter `first_seen < range start` on the
-- column before any merge has run -- any part holding an earlier value proves
-- the minimum is earlier. That is read-before-merge correct by construction
-- (ADR-0005) and needs neither FINAL nor a -Merge combinator.
--
-- Not partitioned: the key has no time in it, and a partition by first seen
-- would stop two parts of one visitor from ever merging once a late session
-- moved the value across a month boundary.
--
-- History is a separate, explicit step, as this directory's rules require:
-- `node packages/clickhouse/dist/cli.js backfill-first-seen` fills it from the
-- stored session facts. The self-hosted migrate container runs it with
-- `--if-needed` on every start.
--
-- Note on style: no comment in a migration file may contain a semicolon.

CREATE TABLE IF NOT EXISTS visitor_first_seen
(
  site_id     UUID,
  -- A cookie visitor id (`v_` + hex) or an identify() user hash. Never a
  -- cookieless daily id.
  identity    String,
  -- Earliest `session_start` of any session version that carried `identity`.
  first_seen  SimpleAggregateFunction(min, DateTime64(3, 'UTC'))
)
ENGINE = AggregatingMergeTree
ORDER BY (site_id, identity)
SETTINGS non_replicated_deduplication_window = 1000;

CREATE MATERIALIZED VIEW IF NOT EXISTS visitor_first_seen_mv TO visitor_first_seen AS
SELECT
  site_id,
  arrayJoin(arrayConcat(
    if(startsWith(anonymous_id, 'v_'), [anonymous_id], emptyArrayString()),
    if(user_id != '', [user_id], emptyArrayString())
  ))                      AS identity,
  min(session_start)      AS first_seen
FROM session_facts_versions
WHERE retracted = 0
  AND (startsWith(anonymous_id, 'v_') OR user_id != '')
GROUP BY site_id, identity;
