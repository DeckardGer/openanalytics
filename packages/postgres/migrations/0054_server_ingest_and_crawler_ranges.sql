-- Server-side ingest keys, and the published crawler address ranges.
--
-- Rollout note: additive, forward-only. One CHECK is replaced by a wider one
-- and one table is created; no existing row, column or index changes. It
-- applies to a live database with no backfill. An api build that predates this
-- migration never inserts the new key type, so it is safe to run ahead of the
-- code (expand-first). Migrations 0001-0052 are never edited (D-214).
--
-- Rollback (manual, only if the feature is abandoned -- there is no down
-- runner): revoke and delete every `server_ingest` key, restore the two-value
-- CHECK, and DROP TABLE crawler_ip_ranges.
--
-- 1. A THIRD KEY TYPE: `server_ingest`
--
-- A site's backend, edge worker or middleware sends events and crawler hits
-- to the collector's `/v1/server/*` routes. Those routes accept a FORWARDED
-- visitor address and user agent -- the caller says who the visitor was --
-- so the caller has to hold a secret, which the public `tracking_write` key
-- (it ships in every page's HTML) is not.
--
-- It is a type and not a scope on `private_read` because every resolver
-- checks the type first: with its own type an ingest key resolves on no read
-- endpoint and a read key on no ingest endpoint, each by the check that
-- already exists. The row still states its grant, `{ingest:write}`, for the
-- reason migration 0034 backfilled `{site:read}`: a credential should say
-- what it may do to whoever reads the table.
--
-- Like `private_read` it is secret: only the hash is stored, and
-- `api_keys_private_no_raw_check` (0003) already forbids a raw token on any
-- type but `tracking_write`, so that half needs no change.

ALTER TABLE api_keys DROP CONSTRAINT api_keys_type_check;

ALTER TABLE api_keys
  ADD CONSTRAINT api_keys_type_check
  CHECK (type IN ('tracking_write', 'private_read', 'server_ingest'));

-- The collector resolves an ingest key on every server request, by hash, and
-- `api_keys_key_hash_key` (0003) already serves that lookup. No new index.

-- 2. `crawler_ip_ranges`
--
-- OpenAI, Anthropic, Perplexity, Google and others publish the address ranges
-- their crawlers fetch from. The worker refreshes each file daily and stores
-- it here; the collector loads the lists and stamps every crawler hit
-- verified, unverified or unknown. Only that verdict is ever stored against a
-- hit -- the address it was computed from is not written anywhere.
--
-- GLOBAL REFERENCE DATA, like `currency_rates`: one row per published file,
-- no `site_id`, and therefore not a site or account deletion target. These
-- are the vendors' published ranges, not a customer's bytes.
--
-- `source` is a key of `CRAWLER_RANGE_SOURCES` (packages/domain). It is not
-- CHECKed against that list: the list grows with the directory, and a CHECK
-- would turn "a newer worker knows one more vendor" into a failed insert.

CREATE TABLE crawler_ip_ranges (
  source            text PRIMARY KEY,
  -- Normalised CIDR ranges. Replaced whole on every successful fetch.
  prefixes          text[] NOT NULL DEFAULT '{}',
  -- The file's own `creationTime`, verbatim, when it states one. Diagnostic.
  creation_time     text,
  -- The last fetch that parsed. NULL until the first one. The collector
  -- stops trusting a list older than a week (CRAWLER_RANGE_MAX_AGE_MS), so a
  -- vendor file that has been unreachable that long yields `unknown`, never a
  -- false `unverified`.
  fetched_at        timestamptz,
  last_attempted_at timestamptz,
  -- A short machine code for the last failure, NULL after a success.
  last_error        text,
  CONSTRAINT crawler_ip_ranges_source_check CHECK (source ~ '^[a-z0-9-]{1,64}$'),
  CONSTRAINT crawler_ip_ranges_last_error_check CHECK (
    last_error IS NULL OR char_length(last_error) <= 64
  )
);
