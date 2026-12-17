-- Customer emails: an opt-in store of identified people's email addresses.
--
-- Rollout note: additive, forward-only. Two columns on an existing optional
-- settings row (one with a default, one nullable), two new tables, and a
-- raised deletion vocabulary; no existing table is rewritten and nothing is backfilled. It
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
--   ALTER TABLE site_ingest_settings DROP COLUMN customer_emails_cleared_at;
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

-- The fence the owner's "delete stored emails" leaves behind: the database's
-- own clock at the moment of the delete, NULL for a site that never deleted.
--
-- A delete has to mean the addresses are gone, and when it runs some are not
-- in a table yet: an identify() address waits in the queue store, which the
-- api cannot reach, and a batch the worker already took is about to be
-- written. So the delete stamps this in the transaction that removes the
-- rows, and every statement that writes an address locks this row FOR SHARE
-- and refuses one that was received at or before the stamp. A write is then
-- either committed before the delete (and deleted by it) or sees the stamp.
-- Never read by the collector and never projected into the tracker config.
ALTER TABLE site_ingest_settings
  ADD COLUMN customer_emails_cleared_at timestamptz;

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
  -- When `source` says this was the person's address: the moment the
  -- collector accepted the identify(), or the charge's or checkout's own
  -- time at the provider. It orders two sightings from the same kind of
  -- source, so that a backfill reading an old charge after a new one does
  -- not put the old address back. The two columns below are when this
  -- database received a sighting, which is a different question.
  observed_at    timestamptz NOT NULL DEFAULT now(),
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

-- Search by email (`searchIdentityEmails`) matches any part of an address:
-- `LIKE '%term%'`. No b-tree can seek to a match that starts anywhere in the
-- string, whatever its operator class, so there is deliberately no index on
-- `email`: the search reads one site's rows through the primary key's
-- `site_id` prefix and filters them, which is a scan of that site's customer
-- list per search and nothing wider. An index here would be a second copy of
-- every address and a write on every upsert, serving no query. If a site ever
-- outgrows the scan, the index that helps is a trigram one (`pg_trgm`), which
-- is an extension to decide on then, not a default to carry now.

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
  -- The provider's own time for the charge, order or checkout the address
  -- came with (`identity_emails.observed_at`): the newer observation keeps
  -- the row, whichever arrived first.
  observed_at  timestamptz NOT NULL DEFAULT now(),
  -- When this database first received an address for the customer, by its
  -- own clock. It is what the drain orders by and what the delete's fence
  -- (`site_ingest_settings.customer_emails_cleared_at`) is compared with.
  received_at  timestamptz NOT NULL DEFAULT now(),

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
CREATE INDEX revenue_customer_email_inbox_received_idx
  ON revenue_customer_email_inbox (received_at);

-- Three new site deletion targets: the two tables above, and the collector's
-- per-site list of identify() addresses waiting in the queue store
-- (`identity_email_inbox`). Raised with the constant, as 0060 requires: a
-- worker from before this release must not complete a deletion whose
-- snapshot names stores it has never heard of.
CREATE OR REPLACE FUNCTION site_deletion_vocabulary() RETURNS integer
  LANGUAGE sql IMMUTABLE
  AS $$ SELECT 3 $$;
