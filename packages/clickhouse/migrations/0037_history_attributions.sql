-- Separate generations keep the live worker's replacing key and watermark
-- untouched. A rollback switches both visits and credit in one pointer swap.
CREATE TABLE IF NOT EXISTS history_attributions AS revenue_attributions
ENGINE = MergeTree
PARTITION BY toYYYYMM(occurred_at)
ORDER BY (site_id, provider, object_id)
SETTINGS non_replicated_deduplication_window = 1000;

ALTER TABLE history_attributions ADD COLUMN IF NOT EXISTS import_run_id UUID;

-- The credit view finds a subscription's other charges by subscription_id,
-- which is not in revenue_events' sorting key. Same index as 0034 gives
-- revenue_attributions.
ALTER TABLE revenue_events
  ADD INDEX IF NOT EXISTS revenue_events_subscription_idx subscription_id
  TYPE bloom_filter(0.01) GRANULARITY 4;

-- Recheck the latest live decision on every read, including for anchors.
-- The first direct match in (time,id) order owns subsequent unmatched
-- payments. A later live match, a failed charge or a different generation
-- can never leave an inherited credit behind. Empty subscriptions stand alone.
CREATE VIEW IF NOT EXISTS history_payment_credits SQL SECURITY INVOKER AS
WITH candidates AS (
  SELECT site_id, provider, object_id, model_version, window_days, confidence,
    identity_scope, visitor_id, user_id,
    ft_session_id, ft_session_start, ft_referrer_domain, ft_utm_source, ft_utm_medium,
    ft_utm_campaign, ft_utm_content, ft_utm_term, ft_entry_page,
    lt_session_id, lt_session_start, lt_referrer_domain, lt_utm_source, lt_utm_medium,
    lt_utm_campaign, lt_utm_content, lt_utm_term, lt_entry_page,
    touchpoint_count, journey_truncated, journey, computed_at
  FROM history_attributions
  WHERE site_id={site:UUID} AND import_run_id={run:UUID}
    AND provider='polar' AND occurred_at < {boundary:DateTime64(3,'UTC')}
  ORDER BY object_id, visitor_id, ft_session_id LIMIT 1 BY object_id
), subscriptions AS (
  SELECT subscription_id FROM revenue_events FINAL
  WHERE site_id={site:UUID} AND provider='polar' AND subscription_id!=''
    AND object_id IN (SELECT object_id FROM candidates)
), charges AS (
  -- Two reads, not one OR: each half can then use its own index (the
  -- sorting key for object_id, the skip index for subscription_id).
  SELECT object_id, occurred_at, subscription_id FROM revenue_events FINAL
  WHERE site_id={site:UUID} AND provider='polar'
    AND object_id IN (SELECT object_id FROM candidates)
    AND object_kind='charge' AND status NOT IN ('failed','canceled','cancelled')
  UNION DISTINCT
  SELECT object_id, occurred_at, subscription_id FROM revenue_events FINAL
  WHERE site_id={site:UUID} AND provider='polar'
    AND subscription_id IN (SELECT subscription_id FROM subscriptions)
    AND object_kind='charge' AND status NOT IN ('failed','canceled','cancelled')
), eligible AS (
  SELECT f.object_id AS id, f.occurred_at AS paid, f.subscription_id AS sub,
         a.version AS live_version, a.matched_via AS via
  FROM charges AS f
  INNER JOIN (
    SELECT object_id, version, matched_via FROM revenue_attributions FINAL
    WHERE site_id={site:UUID} AND provider='polar'
      AND object_id IN (SELECT object_id FROM charges)
  ) AS a ON a.object_id=f.object_id
), resolved AS (
  -- Keep live matches in the ordering. An earlier live anchor prevents
  -- inheritance from a later import, without hiding a direct order link.
  SELECT id, paid, sub, live_version, via,
    argMinIf(if(via='none',id,''),(paid,id),
      via NOT IN ('none','subscription') OR id IN (SELECT object_id FROM candidates)) OVER
      (PARTITION BY sub, if(sub='',id,'') ORDER BY paid,id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS anchor
  FROM eligible
)
SELECT h.site_id AS site_id, h.provider AS provider, r.id AS object_id,
  r.live_version+1 AS version, r.paid AS occurred_at, h.model_version, h.window_days,
  if(r.id=h.object_id,'import','subscription') AS matched_via,
  h.confidence, h.identity_scope, h.visitor_id, h.user_id, r.sub AS subscription_id,
  h.ft_session_id, h.ft_session_start, h.ft_referrer_domain, h.ft_utm_source, h.ft_utm_medium,
  h.ft_utm_campaign, h.ft_utm_content, h.ft_utm_term, h.ft_entry_page,
  h.lt_session_id, h.lt_session_start, h.lt_referrer_domain, h.lt_utm_source, h.lt_utm_medium,
  h.lt_utm_campaign, h.lt_utm_content, h.lt_utm_term, h.lt_entry_page,
  h.touchpoint_count, h.journey_truncated, h.journey, h.computed_at
FROM resolved AS r INNER JOIN candidates AS h ON h.object_id=if(r.anchor='',r.id,r.anchor)
WHERE r.via='none';
