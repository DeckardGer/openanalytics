-- A worker must purge history_events and history_sessions before completing
-- a site deletion. Older workers retry until the matching build takes over.
CREATE OR REPLACE FUNCTION site_deletion_vocabulary() RETURNS integer
  LANGUAGE sql IMMUTABLE
  AS $$ SELECT 4 $$;
