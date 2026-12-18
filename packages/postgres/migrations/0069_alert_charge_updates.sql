-- Run alone so the index build holds no locks on other tables.
-- A pending charge can settle after its first_seen_at cursor has passed.
CREATE INDEX revenue_objects_alert_updated_idx
  ON revenue_objects (site_id, updated_at, provider, object_id)
  WHERE object_kind = 'charge';
