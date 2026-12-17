-- Separate generations keep the live worker's replacing key and watermark
-- untouched. A rollback switches both visits and credit in one pointer swap.
CREATE TABLE IF NOT EXISTS history_attributions AS revenue_attributions
ENGINE = MergeTree
PARTITION BY toYYYYMM(occurred_at)
ORDER BY (site_id, provider, object_id)
SETTINGS non_replicated_deduplication_window = 1000;

ALTER TABLE history_attributions ADD COLUMN IF NOT EXISTS import_run_id UUID;

-- Recheck the latest live decision on every read, including for anchors.
-- The first direct match in (time,id) order owns subsequent unmatched
-- payments. A later live match, a failed charge or a different generation
-- can never leave an inherited credit behind. Empty subscriptions stand alone.
CREATE VIEW IF NOT EXISTS history_payment_credits SQL SECURITY INVOKER AS
WITH candidates AS (
  SELECT * FROM history_attributions
  WHERE site_id={site:UUID} AND import_run_id={run:UUID}
    AND provider='polar' AND occurred_at < {boundary:DateTime64(3,'UTC')}
  ORDER BY object_id, visitor_id, ft_session_id LIMIT 1 BY object_id
), eligible AS (
  SELECT f.object_id AS id, f.occurred_at AS paid, f.subscription_id AS sub,
         a.version AS live_version
  FROM (SELECT * FROM revenue_events FINAL WHERE site_id={site:UUID} AND provider='polar') AS f
  INNER JOIN (SELECT * FROM revenue_attributions FINAL WHERE site_id={site:UUID} AND provider='polar') AS a
    ON a.object_id=f.object_id
  WHERE f.object_kind='charge' AND f.status NOT IN ('failed','canceled','cancelled')
    AND a.matched_via='none'
), resolved AS (
  SELECT id, paid, sub, live_version,
    argMinIf(id,(paid,id),id IN (SELECT object_id FROM candidates)) OVER
      (PARTITION BY sub, if(sub='',id,'') ORDER BY paid,id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS anchor
  FROM eligible
)
SELECT h.* EXCEPT(import_run_id) REPLACE (
  r.id AS object_id, r.live_version+1 AS version, r.paid AS occurred_at,
  r.sub AS subscription_id, if(r.id=r.anchor,'import','subscription') AS matched_via)
FROM resolved AS r INNER JOIN candidates AS h ON h.object_id=r.anchor;
