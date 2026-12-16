-- Per-visitor first seen: what "new" and "returning" are read from.
--
-- One row per (site, stable identity, session): a statement that this version
-- of this session was carried by this identity and began at this instant. A
-- visitor's first seen is the earliest start among the sessions that carry
-- their identity NOW, which is the minimum over the latest row of each
-- (identity, session) pair, tombstones dropped.
--
-- A stable identity is one that does not rotate:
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
-- rows, one per identity. That is the identity map: the reader takes a
-- session's visitor as returning when EITHER of its identities has a session
-- before the range, so a cookie visitor who identifies later is not a new
-- visitor on the day they sign in, and a known user on a new browser is not a
-- new visitor either.
--
-- ## Why not one row per identity holding a minimum
--
-- The first version of this table was that: an AggregatingMergeTree keyed
-- (site, identity) with min(session_start). Its argument was that a session's
-- start only ever moves earlier, so a minimum can never be wrong. The argument
-- is false, and the sessionizer says so itself: the identity stitch gives an
-- anonymous prefix to the EARLIEST identified session that continues it
-- (packages/domain/src/session.ts), so a sign-in that arrives late but
-- happened sooner takes the prefix from the account that held it. That
-- account's session now starts at its own sign-in, LATER than the record said,
-- and a minimum cannot go back up. The live table then disagreed with a
-- rebuild from the facts, for ever.
--
-- So what an identity is owed is retractable, per session:
--
--   * a live fact version writes `retracted = 0` for each stable identity it
--     carries, at the session's version
--   * a tombstone writes `retracted = 1` for each stable identity it carries,
--     and a tombstone carries what the version it replaced carried
--   * the engine keeps the highest version per (site, identity, session), and
--     a reader takes the highest version first and drops `retracted = 1`
--     afterwards -- the read contract of 0013, on a smaller key
--
-- ## The write contract this adds to session_facts_versions
--
-- A view sees the row being inserted and nothing else, so it cannot know which
-- identity the PREVIOUS version of a session carried. One case needs that: a
-- session keeping its id while its user changes, which is exactly the stitch
-- above (the id hashes the earliest event, and the prefix's earliest event did
-- not move). So the writer is asked for one thing, and the finalizer does it
-- (apps/worker/src/sessions/plan.ts): a version that drops a stable identity
-- its predecessor carried is preceded by a tombstone of the predecessor, one
-- version below it, in the same insert. The tombstone retracts every identity
-- the session had, and the new version restores the ones it kept.
--
-- A writer that forgets leaves a stale row, which a read would count. The
-- history fill below is a reconcile and repairs it, and
-- tests/migration/session-finalizer.test.ts holds the finalizer to it by
-- comparing the live answer with a rebuild.
--
-- ## Why the rows agree with a rebuild
--
-- Every row is stamped with the version of the fact it was derived from, so
-- the table is last-writer-wins on the fact version and the order rows arrive
-- in does not matter: the view, a retried insert, a replayed batch and the
-- history fill all write the same row for the same fact version, and a lower
-- version arriving late changes nothing. A rebuild writes the current
-- version's rows and no others, and the live table's highest rows are those.
--
-- `session_start` is repeated on every row. It is a function of the session
-- id -- both come from the session's earliest event -- so every version of a
-- pair holds the same value. Readers still take it from the latest version.
--
-- ## Engine and key
--
-- ReplacingMergeTree(version), keyed (site, identity, session). Merges only
-- reclaim superseded versions and are never the correctness mechanism: a
-- reader selects the latest version itself, in key order, so it is right
-- before any merge has run (ADR-0005) and needs no FINAL.
--
-- The identity is stored as its 128-bit sipHash, not as the string. A reader
-- only ever asks whether an identity is in a set, a 64-character hash is four
-- times the bytes of a sixteen-byte one in the key and in every set built from
-- it, and nothing ever needs to get from this table back to a visitor.
--
-- Not partitioned: the key has no time in it, and every read is by identity.
--
-- History is a separate, explicit step, as this directory's rules require:
-- `node apps/worker/dist/sessions/backfill-first-seen.js` fills it from the
-- stored session facts, one site at a time under that site's finalizer lease.
-- The self-hosted migrate container runs it with `--if-needed`, which reads
-- the backfill ledger and does nothing once a fill of this model completed.
--
-- Note on style: no comment in a migration file may contain a semicolon.

CREATE TABLE IF NOT EXISTS visitor_first_seen
(
  site_id        UUID,
  -- sipHash128 of a cookie visitor id (`v_` + hex) or of an identify() user
  -- hash. Never of a cookieless daily id.
  identity_hash  FixedString(16),
  -- The session that carried the identity (session_facts_versions.session_id).
  session_id     String,
  -- The version of the session fact this row was derived from.
  version        UInt64,
  -- That session's start. The same on every version of a pair.
  session_start  DateTime64(3, 'UTC'),
  -- 1 when the fact version was a tombstone: the session no longer vouches
  -- for the identity. Filtered AFTER the latest-version selection, never before.
  retracted      UInt8
)
ENGINE = ReplacingMergeTree(version)
ORDER BY (site_id, identity_hash, session_id)
SETTINGS non_replicated_deduplication_window = 1000;

CREATE MATERIALIZED VIEW IF NOT EXISTS visitor_first_seen_mv TO visitor_first_seen AS
SELECT
  site_id,
  sipHash128(arrayJoin(arrayConcat(
    if(startsWith(anonymous_id, 'v_'), [anonymous_id], emptyArrayString()),
    if(user_id != '', [user_id], emptyArrayString())
  )))                     AS identity_hash,
  session_id,
  version,
  session_start,
  retracted
FROM session_facts_versions
WHERE startsWith(anonymous_id, 'v_') OR user_id != '';
