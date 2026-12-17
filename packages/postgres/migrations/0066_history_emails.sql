-- Import candidates are private to a run. Only the pointer swap files them.
ALTER TABLE identity_emails DROP CONSTRAINT identity_emails_source_check,
  ADD CONSTRAINT identity_emails_source_check CHECK (source IN ('identify','polar','stripe','datafast'));

CREATE TABLE history_emails (
  site_id uuid NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  import_run_id uuid NOT NULL REFERENCES import_runs(id) ON DELETE CASCADE,
  identity_hash text NOT NULL CHECK (identity_hash ~ '^[0-9a-f]{64}$'),
  email text NOT NULL CHECK (char_length(email) BETWEEN 3 AND 254),
  observed_at timestamptz NOT NULL,
  PRIMARY KEY (site_id, import_run_id, identity_hash)
);

-- Also applies to transitions made by an older API during a rolling upgrade.
CREATE FUNCTION remove_history_emails() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM history_emails WHERE site_id = NEW.site_id AND import_run_id = NEW.id;
  RETURN NEW;
END
$$;
CREATE TRIGGER remove_history_emails AFTER UPDATE OF state, swept_at ON import_runs
  FOR EACH ROW WHEN (NEW.swept_at IS NOT NULL OR NEW.state IN ('failed','discarded','rolled_back'))
  EXECUTE FUNCTION remove_history_emails();

CREATE OR REPLACE FUNCTION site_deletion_vocabulary() RETURNS integer
  LANGUAGE sql IMMUTABLE AS $$ SELECT 5 $$;
