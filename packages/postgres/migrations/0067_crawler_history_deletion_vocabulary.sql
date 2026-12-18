-- Older workers cannot finish a site deletion without purging crawler history.
CREATE OR REPLACE FUNCTION site_deletion_vocabulary() RETURNS integer
  LANGUAGE sql IMMUTABLE AS $$ SELECT 6 $$;
