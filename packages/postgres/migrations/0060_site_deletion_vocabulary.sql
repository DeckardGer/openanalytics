-- Only a worker that knows the deletion vocabulary may complete a site
-- deletion (0060).
--
-- A site deletion works a snapshot of targets and ends by writing a tombstone:
-- the statement, to the customer, that their data is gone. Which targets exist
-- is decided by the build, and during a rolling upgrade the worker holding the
-- job can be older than the vocabulary. v0.12.0 added twelve targets (the
-- Search Console and AI crawler tables, `visitor_first_seen`, the alert tables
-- and the alert emails in the outbox). A worker from before it, handed a
-- snapshot that names them, settles the ClickHouse ones as "retired", marks
-- the Postgres ones completed after a purge that never touched them, and
-- writes the tombstone over rows that are still there. Handed a snapshot an
-- equally old API wrote, it finishes without the new targets ever being named.
-- `visitor_first_seen` is filled by a materialized view from the moment
-- ClickHouse 0035 is applied, so this does not need any new feature to be in
-- use.
--
-- Old code cannot be changed, so the fence has to be something it already
-- obeys: the database. Completing a site's deletion request is refused unless
-- the transaction has declared, with
--   set_config('openanalytics.site_deletion_vocabulary', '<n>', true)
-- a vocabulary at least `site_deletion_vocabulary()`. The worker of this
-- release declares it in `finalizeSiteDeletion`; an older worker declares
-- nothing, so its final transaction raises OA003 and rolls back whole -- the
-- site stays `deleting`, the request stays open, and the job goes back to the
-- queue as a failed attempt. The first worker of this release to claim it
-- completes the snapshot, redoes what the older one settled without doing
-- (`reconcileSiteDeletionTargets`) and writes the tombstone.
--
-- A release that adds a deletion target raises the number here, with
-- CREATE OR REPLACE, in the commit that bumps `SITE_DELETION_VOCABULARY`.
--
-- Rollout note: two functions and two row triggers on `deletion_requests`; no
-- table is rewritten and no row is read. CREATE TRIGGER takes a SHARE ROW
-- EXCLUSIVE lock on `deletion_requests` for the length of this (millisecond)
-- transaction. Deliberately NOT safe to run ahead of the new worker in one
-- respect, and that is the point: from this migration until a v0.12.0 worker
-- is running, no site deletion can complete. Deletions keep being accepted
-- and worked; only the last step waits. A job that fails it more than
-- `JOB_MAX_ATTEMPTS` times (100, about fifty minutes at the 30-second retry
-- ceiling) is given up on and its request marked failed, with the site left
-- `deleting`; deleting the site again revives the same request. Nothing is
-- reported erased that was not. Account deletions are not fenced.
--
-- Rollback (manual; there is no down runner):
--   DROP TRIGGER deletion_requests_site_vocabulary_update ON deletion_requests;
--   DROP TRIGGER deletion_requests_site_vocabulary_insert ON deletion_requests;
--   DROP FUNCTION assert_site_deletion_vocabulary();
--   DROP FUNCTION site_deletion_vocabulary();

CREATE FUNCTION site_deletion_vocabulary() RETURNS integer
  LANGUAGE sql IMMUTABLE
  AS $$ SELECT 2 $$;

CREATE FUNCTION assert_site_deletion_vocabulary() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  declared text := current_setting('openanalytics.site_deletion_vocabulary', true);
  required integer := site_deletion_vocabulary();
BEGIN
  IF declared IS NULL OR declared !~ '^[0-9]{1,9}$' OR declared::integer < required THEN
    RAISE EXCEPTION
      'site deletion request % cannot be completed by this build: it knows deletion vocabulary %, and the database requires %',
      NEW.id, COALESCE(NULLIF(declared, ''), '1'), required
      USING ERRCODE = 'OA003',
            HINT = 'A worker older than the database schema is running. Upgrade the worker; the deletion resumes on its own.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER deletion_requests_site_vocabulary_update
  BEFORE UPDATE OF status ON deletion_requests
  FOR EACH ROW
  WHEN (NEW.subject_type = 'site'
        AND NEW.status = 'completed'
        AND OLD.status IS DISTINCT FROM 'completed')
  EXECUTE FUNCTION assert_site_deletion_vocabulary();

CREATE TRIGGER deletion_requests_site_vocabulary_insert
  BEFORE INSERT ON deletion_requests
  FOR EACH ROW
  WHEN (NEW.subject_type = 'site' AND NEW.status = 'completed')
  EXECUTE FUNCTION assert_site_deletion_vocabulary();
