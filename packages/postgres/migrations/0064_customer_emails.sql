-- Customer emails: an opt-in store of identified people's email addresses.
--
-- Rollout note: additive, forward-only. One column with a default on an
-- existing optional settings row, two new tables, and a raised deletion
-- vocabulary; no existing table is rewritten and nothing is backfilled. It
-- applies to a live database ahead of the code that uses it, and nothing
-- behaves differently until a site owner turns `customer_emails` on: with it
-- off (the default, and what every existing site has) the collector drops an
-- email it is sent, the payment paths keep none, and no read returns one.
-- Migrations 0001-0063 are never edited (D-214).
--
-- Rollback (manual, only if the feature is abandoned; there is no down
-- runner). The deletion vocabulary is NOT lowered: a number a newer worker has
-- already declared stays valid.
--   DROP TABLE revenue_customer_email_inbox;
--   DROP TABLE identity_emails;
--   ALTER TABLE site_ingest_settings DROP COLUMN customer_emails;
--
-- Why it exists. Until now the product held no address of anybody a site
-- measures: `oa.identify(id)` is kept as a site-scoped hash, and a payment
-- customer as a hash of the provider's customer id. A site owner who wants to
-- see who an identified visitor or a paying customer is can now say so, per
-- site. That is a decision to store personal data, which is why it is a
-- switch, why the switch is off, and why the addresses live here and nowhere
-- else: ClickHouse, the event stream and every rollup keep hashes only, and
-- the api joins an address on at read time for an owner or an admin.

-- The switch. Beside `attributed_revenue` and for the same reason it is
-- there: the collector resolves this row on every batch, so the choice
-- reaches the ingest path through `sites.config_version` like every other
-- setting. Never projected into the tracker config; a browser has no use
-- for it.
ALTER TABLE site_ingest_settings
  ADD COLUMN customer_emails boolean NOT NULL DEFAULT false;

-- One address per person per site.
--
-- `identity_hash` is a hash the analytics store already holds, so a row adds
-- an address to a pseudonym and nothing else:
--   kind = 'user'      the identify() hash (`events_raw.user_id`,
--                      `revenue_events.external_user_hash`)
--   kind = 'customer'  the payment customer's hash
--                      (`revenue_events.customer_hash`)
-- The two are HMACs under different purpose tags and cannot collide, but the
-- kind is part of the key anyway so that a reader never has to rely on it.
--
-- `source` records who said so, because it decides who may overwrite it:
-- identify() wins over a payment provider (`identityEmailReplaces` in
-- `packages/domain/src/customer-email.ts`).
CREATE TABLE identity_emails (
  site_id        uuid NOT NULL REFERENCES sites (id) ON DELETE CASCADE,
  kind           text NOT NULL,
  identity_hash  text NOT NULL,
  -- Trimmed, lowercased and shape-checked by `normalizeCustomerEmail`; the
  -- CHECKs below are its floor.
  email          text NOT NULL,
  source         text NOT NULL,
  first_seen_at  timestamptz NOT NULL DEFAULT now(),
  last_seen_at   timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (site_id, kind, identity_hash),
  CONSTRAINT identity_emails_kind_check CHECK (kind IN ('user', 'customer')),
  CONSTRAINT identity_emails_identity_hash_check CHECK (identity_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT identity_emails_source_check CHECK (source IN ('identify', 'polar', 'stripe')),
  CONSTRAINT identity_emails_email_length_check CHECK (char_length(email) BETWEEN 3 AND 254),
  CONSTRAINT identity_emails_email_normalized_check
    CHECK (email = lower(btrim(email)) AND email !~ '\s' AND email LIKE '%_@_%')
);

-- Search by email: a site's addresses, matched on any part. `text_pattern_ops`
-- so a prefix match is an index range whatever the database's collation; a
-- match inside the address reads the site's entries of this index and no
-- other site's.
CREATE INDEX identity_emails_site_email_idx
  ON identity_emails (site_id, email text_pattern_ops);

-- Addresses a payment provider sent, waiting to be filed.
--
-- The api receives a provider's webhook and cannot derive either hash above:
-- the identity secret is the collector's and the worker's, never the api's.
-- So an address waits here under the provider's own customer id, which
-- `revenue_objects` already holds raw, until the worker hashes it into
-- `identity_emails` and deletes the row. A row lives for seconds. One row per
-- customer, so a provider that sends ten events about one customer queues one
-- address, the latest.
CREATE TABLE revenue_customer_email_inbox (
  site_id      uuid NOT NULL REFERENCES sites (id) ON DELETE CASCADE,
  provider     text NOT NULL,
  -- The provider's opaque customer id.
  customer_id  text NOT NULL,
  -- The site's own id for the customer (Polar's `external_id`, Stripe's
  -- `client_reference_id`), raw, or '' when the provider knows none. Hashed
  -- the way identify() hashes it, so the address joins the same person.
  external_id  text NOT NULL DEFAULT '',
  email        text NOT NULL,
  observed_at  timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (site_id, provider, customer_id),
  CONSTRAINT revenue_customer_email_inbox_provider_check CHECK (provider IN ('polar', 'stripe')),
  CONSTRAINT revenue_customer_email_inbox_customer_id_check
    CHECK (char_length(customer_id) BETWEEN 1 AND 255),
  CONSTRAINT revenue_customer_email_inbox_external_id_check
    CHECK (char_length(external_id) <= 255),
  CONSTRAINT revenue_customer_email_inbox_email_length_check
    CHECK (char_length(email) BETWEEN 3 AND 254)
);

-- The drain reads oldest first.
CREATE INDEX revenue_customer_email_inbox_observed_idx
  ON revenue_customer_email_inbox (observed_at);

-- Three new site deletion targets: the two tables above, and the collector's
-- per-site list of identify() addresses waiting in the queue store
-- (`identity_email_inbox`). Raised with the constant, as 0060 requires: a
-- worker from before this release must not complete a deletion whose
-- snapshot names stores it has never heard of.
CREATE OR REPLACE FUNCTION site_deletion_vocabulary() RETURNS integer
  LANGUAGE sql IMMUTABLE
  AS $$ SELECT 3 $$;
