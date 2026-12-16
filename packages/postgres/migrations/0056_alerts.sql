-- Alerts: per-site rules the worker evaluates on a schedule, the channels they
-- are delivered to (Telegram, email, a signed webhook), and the history of
-- what was sent.
--
-- Rollout note: additive, forward-only -- six new tables, and one widened CHECK
-- on `deployment_settings` so the operator can store a Telegram bot token
-- there. It applies to a live database with no backfill. Nothing is sent until
-- somebody adds a channel to a site: the worker evaluates only sites with at
-- least one enabled channel, and a rule row is written the first time it does.
-- Migrations 0001-0055 are never edited (D-214).
--
-- Rollback (manual, only if the feature is abandoned -- there is no down
-- runner):
--   DROP TABLE alert_deliveries, alert_events, alert_telegram_links,
--     alert_email_recipients, alert_channels, alert_rules;
--   ALTER TABLE deployment_settings DROP CONSTRAINT deployment_settings_scope_check;
--   ALTER TABLE deployment_settings ADD CONSTRAINT deployment_settings_scope_check
--     CHECK (scope IN ('email', 'assistant'));
--   (after deleting any `telegram` row)
--
-- What leaves the install: alert text (counts, amounts, page paths, referrer
-- hosts, product names, the site's name) to api.telegram.org, to the mail
-- relay, and to the webhook URLs a site configured. Never anything about a
-- visitor -- no visitor id, customer id, email, IP or city.

-- One row per (site, kind), written by the worker with the kind's defaults the
-- first time it evaluates a site that has a channel, or by the API when an
-- owner or admin changes it.
CREATE TABLE alert_rules (
  site_id      uuid NOT NULL REFERENCES sites (id) ON DELETE CASCADE,
  kind         text NOT NULL,
  enabled      boolean NOT NULL,
  -- The kind's settings, validated by `validateAlertRuleSettings` on write and
  -- read leniently (`parseAlertRuleSettings`), so a row an older build wrote
  -- keeps working.
  settings     jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- The channels this rule goes to. NULL means every enabled channel of the
  -- site, which is what a new channel inherits; an empty array means none.
  channel_ids  uuid[],
  -- The evaluator's own memory: open incidents, the goal cursor, the last
  -- anomaly hour. Never written by the API.
  state        jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Facts older than this are never announced, so turning a rule on (or
  -- connecting a payment provider whose backfill imports a year of charges)
  -- does not replay history into a chat. Reset when the rule is switched on.
  armed_at     timestamptz NOT NULL DEFAULT now(),
  evaluated_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (site_id, kind),
  CONSTRAINT alert_rules_kind_check
    CHECK (kind IN ('revenue', 'tracking_stopped', 'traffic_anomaly', 'goal', 'summary')),
  CONSTRAINT alert_rules_settings_object_check CHECK (jsonb_typeof(settings) = 'object'),
  CONSTRAINT alert_rules_state_object_check CHECK (jsonb_typeof(state) = 'object')
);

CREATE TABLE alert_channels (
  id               uuid PRIMARY KEY,
  site_id          uuid NOT NULL REFERENCES sites (id) ON DELETE CASCADE,
  kind             text NOT NULL,
  -- What the settings screen names the channel by: a Telegram chat's title (or
  -- a private chat's first name), a webhook's host, "Email". Never a secret.
  label            text NOT NULL,
  enabled          boolean NOT NULL DEFAULT true,
  -- Revenue is owner-only (`revenue:read`). A channel an admin added gets no
  -- revenue alert and no revenue line in a summary until an owner allows it.
  include_revenue  boolean NOT NULL DEFAULT false,
  -- Telegram: `{"chat_id": "..."}`. Webhook: `{"url": "...", "secret": "..."}`.
  -- Encrypted with OA_CREDENTIAL_KEYRING, AAD-bound to the site and the channel
  -- (`alert_channel:{site_id}:{id}`). The URL is in here too, because webhook
  -- URLs routinely carry a token in their path. Email has no secret.
  encrypted_secret text,
  key_version      text,
  -- Non-secret display detail: a Telegram chat type, a webhook's host.
  detail           jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_delivered_at timestamptz,
  -- The category of the most recent failed delivery, cleared by a success.
  last_error       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT alert_channels_kind_check CHECK (kind IN ('telegram', 'email', 'webhook')),
  CONSTRAINT alert_channels_label_check CHECK (char_length(label) BETWEEN 1 AND 128),
  CONSTRAINT alert_channels_key_version_check
    CHECK ((encrypted_secret IS NULL) = (key_version IS NULL)),
  CONSTRAINT alert_channels_secret_check
    CHECK (kind = 'email' OR encrypted_secret IS NOT NULL),
  CONSTRAINT alert_channels_detail_object_check CHECK (jsonb_typeof(detail) = 'object')
);

CREATE INDEX alert_channels_site_idx ON alert_channels (site_id);
-- One email channel per site: its recipients are the members who opted in.
CREATE UNIQUE INDEX alert_channels_site_email_key ON alert_channels (site_id) WHERE kind = 'email';
-- The keyring rotation sweep's scan, as on `revenue_credentials`.
CREATE INDEX alert_channels_key_version_idx ON alert_channels (key_version)
  WHERE key_version IS NOT NULL;

-- Per-member email opt-in. Keyed by the membership rather than the user, so
-- leaving the site (or an account deletion, which deletes memberships) removes
-- the opt-in with the membership it belonged to. Whether the member may still
-- receive (owner or admin) is checked again at every send.
CREATE TABLE alert_email_recipients (
  member_id  uuid PRIMARY KEY REFERENCES site_members (id) ON DELETE CASCADE,
  site_id    uuid NOT NULL REFERENCES sites (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX alert_email_recipients_site_idx ON alert_email_recipients (site_id);

-- A pending "Connect Telegram": the hash of the one-time code in the deep link,
-- until the worker sees `/start <code>` or the code expires. Only the hash is
-- stored, as with an invitation token.
CREATE TABLE alert_telegram_links (
  id              uuid PRIMARY KEY,
  site_id         uuid NOT NULL REFERENCES sites (id) ON DELETE CASCADE,
  code_hash       text NOT NULL,
  include_revenue boolean NOT NULL DEFAULT false,
  status          text NOT NULL DEFAULT 'pending',
  expires_at      timestamptz NOT NULL,
  channel_id      uuid REFERENCES alert_channels (id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz,
  CONSTRAINT alert_telegram_links_code_hash_key UNIQUE (code_hash),
  CONSTRAINT alert_telegram_links_status_check CHECK (status IN ('pending', 'connected'))
);

CREATE INDEX alert_telegram_links_pending_idx ON alert_telegram_links (expires_at)
  WHERE status = 'pending';

-- The history: one row per alert, deduplicated per site by `dedupe_key`, which
-- is how one incident sends one alert however many evaluations see it.
CREATE TABLE alert_events (
  id          uuid PRIMARY KEY,
  site_id     uuid NOT NULL REFERENCES sites (id) ON DELETE CASCADE,
  event       text NOT NULL,
  dedupe_key  text NOT NULL,
  -- Short, rendered at insert for the history list. No visitor data.
  title       text NOT NULL,
  -- The structured facts each channel renders from (`composeAlertMessage`).
  payload     jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Revenue events are listed to owners only.
  is_revenue  boolean NOT NULL DEFAULT false,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT alert_events_dedupe_key UNIQUE (site_id, dedupe_key),
  CONSTRAINT alert_events_event_check CHECK (event IN (
    'sale', 'subscription_new', 'trial_started', 'renewal', 'plan_change',
    'subscription_canceled', 'tracking_stopped', 'tracking_resumed',
    'traffic_spike', 'traffic_drop', 'goal_hit', 'summary_daily',
    'summary_weekly', 'test')),
  CONSTRAINT alert_events_title_check CHECK (char_length(title) BETWEEN 1 AND 300),
  CONSTRAINT alert_events_payload_object_check CHECK (jsonb_typeof(payload) = 'object')
);

CREATE INDEX alert_events_site_occurred_idx ON alert_events (site_id, occurred_at DESC, id DESC);
CREATE INDEX alert_events_occurred_idx ON alert_events (occurred_at);

-- One row per (alert, channel). The channel is snapshotted by kind and label,
-- so the history still reads after the channel is removed.
CREATE TABLE alert_deliveries (
  id              uuid PRIMARY KEY,
  alert_id        uuid NOT NULL REFERENCES alert_events (id) ON DELETE CASCADE,
  site_id         uuid NOT NULL REFERENCES sites (id) ON DELETE CASCADE,
  channel_id      uuid REFERENCES alert_channels (id) ON DELETE SET NULL,
  channel_kind    text NOT NULL,
  channel_label   text NOT NULL,
  -- pending -> sending -> delivered | failed | suppressed. `sending` holds a
  -- lease (`lease_expires_at`) so a worker that died mid-send is retried.
  status          text NOT NULL DEFAULT 'pending',
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_expires_at timestamptz,
  -- A category (`rate_limited`, `chat_unavailable`, `blocked_address`, ...),
  -- never a provider's message.
  last_error      text,
  -- Email only: the opted-in recipients it was queued for.
  recipients      integer,
  delivered_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT alert_deliveries_alert_channel_key UNIQUE (alert_id, channel_id),
  CONSTRAINT alert_deliveries_kind_check CHECK (channel_kind IN ('telegram', 'email', 'webhook')),
  CONSTRAINT alert_deliveries_status_check
    CHECK (status IN ('pending', 'sending', 'delivered', 'failed', 'suppressed')),
  CONSTRAINT alert_deliveries_lease_check
    CHECK ((status = 'sending') = (lease_expires_at IS NOT NULL)),
  CONSTRAINT alert_deliveries_attempts_check CHECK (attempts >= 0)
);

CREATE INDEX alert_deliveries_due_idx ON alert_deliveries (next_attempt_at)
  WHERE status = 'pending';
CREATE INDEX alert_deliveries_lease_idx ON alert_deliveries (lease_expires_at)
  WHERE status = 'sending';
CREATE INDEX alert_deliveries_alert_idx ON alert_deliveries (alert_id);
-- The per-channel hourly rate limit counts recent deliveries of one channel.
CREATE INDEX alert_deliveries_channel_recent_idx ON alert_deliveries (channel_id, delivered_at)
  WHERE status = 'delivered';
CREATE INDEX alert_deliveries_site_idx ON alert_deliveries (site_id);

-- The Telegram bot is the deployment's, configured by the operator from
-- Account -> Deployment like the mail relay: the token through the vault, the
-- bot's username in `settings`.
ALTER TABLE deployment_settings DROP CONSTRAINT deployment_settings_scope_check;
ALTER TABLE deployment_settings ADD CONSTRAINT deployment_settings_scope_check
  CHECK (scope IN ('email', 'assistant', 'telegram'));
