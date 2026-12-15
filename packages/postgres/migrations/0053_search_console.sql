-- Google Search Console: a per-site connection to one Google account and one
-- Search Console property, and the worker's sync state for it.
--
-- Rollout note: additive, forward-only -- one new table and no change to any
-- existing table, column, constraint or index. It applies to a live database
-- with no backfill, and nothing behaves differently until the operator sets
-- GOOGLE_SEARCH_CONSOLE_CLIENT_ID and _SECRET and an owner connects. The rows
-- the worker reads from Google live in ClickHouse (migration 0032), keyed by
-- site and property. Migrations 0001-0052 are never edited (D-214).
--
-- Rollback (manual, only if the feature is abandoned -- there is no down
-- runner):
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
