-- Google Search Console: a per-site connection to one Google account and one
-- Search Console property, and the worker's sync state for it.
--
-- Rollout note: additive, forward-only -- one new table, and one row trigger
-- on `site_members` that does nothing until a connection exists; no change to
-- any existing column, constraint or index. CREATE TRIGGER takes a SHARE ROW
-- EXCLUSIVE lock on `site_members` for the length of this (millisecond)
-- transaction. It applies to a live database
-- with no backfill, and nothing behaves differently until the operator sets
-- GOOGLE_SEARCH_CONSOLE_CLIENT_ID and _SECRET and an owner connects. The rows
-- the worker reads from Google live in ClickHouse (migration 0032), keyed by
-- site and property. Migrations 0001-0052 are never edited (D-214).
--
-- Rollback (manual, only if the feature is abandoned -- there is no down
-- runner):
--   DROP TRIGGER site_members_search_console_authorizer ON site_members;
--   DROP FUNCTION search_console_drop_unowned_authorization();
--   DROP TABLE search_console_connections;
--
-- Why it exists: an owner who gets traffic from Google wants to see, beside
-- the site's own numbers, the queries and pages Search Console reports, and
-- which of those landing pages bring visitors and revenue. What leaves the
-- install is the OAuth client id and secret, the owner's refresh token and the
-- property name, sent by the API (the code exchange, the property list, a
-- revocation) and the worker (token refresh, Search Analytics) to
-- oauth2.googleapis.com and www.googleapis.com.

CREATE TABLE search_console_connections (
  site_id                 uuid PRIMARY KEY REFERENCES sites (id) ON DELETE CASCADE,
  -- The property the site reads, exactly as Google's sites.list names it:
  -- `sc-domain:example.com` or an http(s) URL prefix ending in `/`. NULL
  -- between the OAuth callback and the owner's pick (`needs_property`).
  property                text,
  -- `siteOwner`, `siteFullUser` or `siteRestrictedUser`, as sites.list said at
  -- the pick. Shown on the settings card; any of the three can read data.
  permission_level        text,
  -- The refresh token, encrypted with the credential keyring exactly as a
  -- revenue provider key is (`OA_CREDENTIAL_KEYRING`), and bound by its AAD to
  -- this site. Never stored or returned in the clear. Access tokens are never
  -- stored at all: each sync refreshes one and drops it.
  encrypted_refresh_token text NOT NULL,
  -- The key version that wrote the ciphertext, for the rotation sweep.
  key_version             text NOT NULL,
  -- The owner whose Google account this is: the person who went through
  -- Google's consent screen. The token reads every property that account can
  -- read, so being an owner of the site is not enough to look through it:
  -- only this user lists its properties or picks one, and the row is deleted
  -- in the transaction that ends their ownership of the site (the trigger
  -- below). No ON DELETE action: a `users` row is scrubbed, never deleted, and
  -- the membership delete that precedes the scrub is what removes this row.
  authorized_by_user_id   uuid NOT NULL REFERENCES users (id),
  -- `needs_property` waits for the owner's pick, `active` is synced on
  -- schedule, `needs_reconnect` means Google refused the token or the property
  -- and polling has stopped until the owner connects again.
  status                  text NOT NULL DEFAULT 'needs_property',
  connected_at            timestamptz NOT NULL DEFAULT now(),
  -- When the worker may sync this site next: soon while the sixteen-month
  -- history is still being read, six hours after that, later after a quota.
  next_sync_at            timestamptz NOT NULL DEFAULT now(),
  last_attempted_at       timestamptz,
  -- The last sync that finished without an error.
  last_synced_at          timestamptz,
  -- What is stored is one contiguous run of Pacific days, oldest
  -- `backfill_cursor` to newest `synced_through`, every dataset of every day
  -- in it read in full. Both NULL before the first day. A property change
  -- clears both, because the rows are keyed by property.
  synced_through          date,
  backfill_cursor         date,
  -- True once the backfill reached Google's sixteen-month floor.
  backfill_complete       boolean NOT NULL DEFAULT false,
  last_error              text,

  -- Named so the bootstrap test can assert them. The vocabularies mirror
  -- SEARCH_CONSOLE_STATUSES and SEARCH_CONSOLE_ERRORS in
  -- `packages/domain/src/search-console.ts`.
  CONSTRAINT search_console_connections_property_check
    CHECK (property IS NULL
      OR (char_length(property) <= 2048
        AND (property ~ '^sc-domain:[a-z0-9.-]+$' OR property ~ '^https?://[^?#]+/$'))),
  CONSTRAINT search_console_connections_permission_check
    CHECK (permission_level IS NULL
      OR permission_level IN ('siteOwner', 'siteFullUser', 'siteRestrictedUser')),
  CONSTRAINT search_console_connections_status_check
    CHECK (status IN ('needs_property', 'active', 'needs_reconnect')),
  -- An active connection always names its property.
  CONSTRAINT search_console_connections_active_property_check
    CHECK (status <> 'active' OR property IS NOT NULL),
  CONSTRAINT search_console_connections_range_check
    CHECK ((synced_through IS NULL) = (backfill_cursor IS NULL)
      AND (synced_through IS NULL OR backfill_cursor <= synced_through)),
  CONSTRAINT search_console_connections_last_error_check
    CHECK (last_error IS NULL
      OR last_error IN ('unauthorized', 'forbidden', 'scope_missing', 'misconfigured',
        'credential_undecryptable', 'rate_limited', 'unavailable', 'invalid_response'))
);

-- The worker's pick-up query: active connections that are due, soonest first,
-- in exactly its ORDER BY (`next_sync_at ASC, site_id ASC`).
CREATE INDEX search_console_connections_due_idx
  ON search_console_connections (next_sync_at, site_id)
  WHERE status = 'active';

-- The keyring rotation sweep's scan, as on `revenue_credentials`.
CREATE INDEX search_console_connections_key_version_idx
  ON search_console_connections (key_version);

-- The sweep for "which connections did this person authorize", and the
-- trigger's lookup below.
CREATE INDEX search_console_connections_authorizer_idx
  ON search_console_connections (authorized_by_user_id);

-- A connection does not outlive its authorizer's ownership of the site.
--
-- The stored token is one person's Google account. Once that person is no
-- longer an owner here -- removed, demoted, cut over by a successor, or gone
-- with their account -- the site must not keep a usable grant to it, and the
-- remaining owners must not be able to point it at another property. Every one
-- of those paths ends in a DELETE of, or an UPDATE of `role` on, a
-- `site_members` row, so the rule is enforced there rather than repeated in
-- each caller: a path added later cannot forget it, and the connection goes in
-- the same transaction as the ownership, with no window between the two.
--
-- The row is deleted, and the token's ciphertext with it; nothing here can
-- call Google, so the grant itself stays listed in the person's Google account
-- until they remove it there. This install can no longer use it.
--
-- The audit row names no user, no property and no token. `gen_random_uuid()`
-- rather than the application's UUIDv7: an audit id only has to be unique.
CREATE FUNCTION search_console_drop_unowned_authorization() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  DELETE FROM search_console_connections c
   WHERE c.site_id = OLD.site_id
     AND c.authorized_by_user_id = OLD.user_id
     AND NOT EXISTS (
       SELECT 1 FROM site_members m
        WHERE m.site_id = OLD.site_id
          AND m.user_id = OLD.user_id
          AND m.role = 'owner');
  IF FOUND THEN
    INSERT INTO audit_logs (id, actor_type, site_id, action, target_type, metadata)
    VALUES (gen_random_uuid(), 'system', OLD.site_id, 'site.search_console.disconnected',
            'search_console_connection', '{"reason": "authorizer_lost_ownership"}'::jsonb);
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER site_members_search_console_authorizer
  AFTER DELETE OR UPDATE ON site_members
  FOR EACH ROW
  WHEN (OLD.role = 'owner')
  EXECUTE FUNCTION search_console_drop_unowned_authorization();
