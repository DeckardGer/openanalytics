-- Existing installs and sites without a settings row stay cookieless.
-- This affects only future ingest. Historical identities are never rewritten.
ALTER TABLE site_ingest_settings
  ADD COLUMN visitor_identity text NOT NULL DEFAULT 'cookieless',
  ADD CONSTRAINT site_ingest_settings_visitor_identity_check
    CHECK (visitor_identity IN ('cookieless', 'cookie'));
