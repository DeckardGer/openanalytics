-- The same credits as 0039, read in fewer passes.
--
-- ClickHouse expands a WITH query again at every mention, so 0039 read
-- history_attributions six times and revenue_events six times for one result,
-- and a filtered revenue statement names this view several times over. Here
-- revenue_events is read once, and window functions answer what the repeated
-- subqueries asked: whether an order was imported, and whether any order of its
-- subscription was.
--
-- The rules are 0039's, unchanged. The latest live decision is rechecked on every
-- read. The first direct match in (time,id) order owns subsequent unmatched
-- payments of its subscription, and empty subscriptions stand alone.
CREATE OR REPLACE VIEW history_payment_credits SQL SECURITY INVOKER AS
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
), marked AS (
  SELECT object_id, occurred_at, subscription_id, object_kind, status, imported,
    max(imported) OVER (PARTITION BY subscription_id) AS subscription_imported
  FROM (
    SELECT object_id, occurred_at, subscription_id, object_kind, status,
      object_id IN (
        SELECT object_id FROM history_attributions
        WHERE site_id={site:UUID} AND import_run_id={run:UUID}
          AND provider='polar' AND occurred_at < {boundary:DateTime64(3,'UTC')}
      ) AS imported
    FROM revenue_events FINAL
    WHERE site_id={site:UUID} AND provider='polar'
  )
), eligible AS (
  SELECT f.object_id AS id, f.occurred_at AS paid, f.subscription_id AS sub,
         f.imported AS imported, a.version AS live_version, a.matched_via AS via
  FROM (
    SELECT object_id, occurred_at, subscription_id, imported FROM marked
    WHERE (imported OR (subscription_id!='' AND subscription_imported))
      AND object_kind='charge'
      AND status IN ('paid','succeeded','partially_refunded','refunded')
  ) AS f
  INNER JOIN (
    SELECT object_id, version, matched_via FROM revenue_attributions FINAL
    WHERE site_id={site:UUID} AND provider='polar'
  ) AS a ON a.object_id=f.object_id
), resolved AS (
  SELECT id, paid, sub, live_version, via,
    argMinIf(if(via='none',id,''),(paid,id),
      via NOT IN ('none','subscription') OR imported) OVER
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
