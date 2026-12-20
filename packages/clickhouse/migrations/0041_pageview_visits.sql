-- Repair only stored buckets containing live event-only sessions. Keep
-- every fact for event ownership and attribution. Write a higher generation
-- even when no visits remain, so old readers also see the corrected totals.
-- Compare against the latest generation for safe retries after a partial run.
-- Run with the finalizer stopped. In-order aggregation streams the version
-- selection on the fact table's sorting key. Allow large aggregations to
-- spill at the self-host read profile's default threshold.

INSERT INTO session_rollups_15m
    (site_id, bucket_start, generation, sessions, engaged_sessions, bounced_sessions,
     pageviews, total_session_duration_ms, total_active_duration_ms, computed_at)
SELECT old.site_id, old.bucket_start, old.gen + 1, v.visits, v.engaged, v.visits - v.engaged,
       v.views, v.duration, v.active, now64(3)
FROM (
    SELECT site_id, bucket_start, max(generation) AS gen,
           argMax((sessions, engaged_sessions, bounced_sessions, pageviews,
                   total_session_duration_ms, total_active_duration_ms), generation) AS measures
    FROM session_rollups_15m
    GROUP BY site_id, bucket_start
) AS old
INNER JOIN (
    SELECT site_id, toStartOfFifteenMinutes(started) AS bucket,
           countIf(cur.views > 0) AS visits, countIf(cur.views > 0 AND cur.engaged = 1) AS engaged,
           sum(cur.views) AS views, sumIf(cur.duration, cur.views > 0) AS duration,
           sumIf(cur.active, cur.views > 0) AS active
    FROM (
        SELECT site_id, session_id, argMax(session_start, version) AS started,
               argMax(pageviews, version) AS views, argMax(engaged, version) AS engaged,
               argMax(session_duration_ms, version) AS duration,
               argMax(active_duration_ms, version) AS active, argMax(retracted, version) AS gone
        FROM session_facts_versions
        GROUP BY site_id, session_id
    ) AS cur
    WHERE gone = 0
    GROUP BY site_id, bucket
    HAVING countIf(cur.views = 0) > 0
) AS v ON old.site_id = v.site_id AND old.bucket_start = v.bucket
WHERE old.measures != (v.visits, v.engaged, v.visits - v.engaged, v.views, v.duration, v.active)
SETTINGS optimize_aggregation_in_order = 1, max_partitions_per_insert_block = 0,
         max_bytes_before_external_group_by = 250000000;

INSERT INTO session_rollups_1d
    (site_id, bucket_start, generation, sessions, engaged_sessions, bounced_sessions,
     pageviews, total_session_duration_ms, total_active_duration_ms, computed_at)
SELECT old.site_id, old.bucket_start, old.gen + 1, v.visits, v.engaged, v.visits - v.engaged,
       v.views, v.duration, v.active, now64(3)
FROM (
    SELECT site_id, bucket_start, max(generation) AS gen,
           argMax((sessions, engaged_sessions, bounced_sessions, pageviews,
                   total_session_duration_ms, total_active_duration_ms), generation) AS measures
    FROM session_rollups_1d
    GROUP BY site_id, bucket_start
) AS old
INNER JOIN (
    SELECT site_id, toStartOfDay(started) AS bucket,
           countIf(cur.views > 0) AS visits, countIf(cur.views > 0 AND cur.engaged = 1) AS engaged,
           sum(cur.views) AS views, sumIf(cur.duration, cur.views > 0) AS duration,
           sumIf(cur.active, cur.views > 0) AS active
    FROM (
        SELECT site_id, session_id, argMax(session_start, version) AS started,
               argMax(pageviews, version) AS views, argMax(engaged, version) AS engaged,
               argMax(session_duration_ms, version) AS duration,
               argMax(active_duration_ms, version) AS active, argMax(retracted, version) AS gone
        FROM session_facts_versions
        GROUP BY site_id, session_id
    ) AS cur
    WHERE gone = 0
    GROUP BY site_id, bucket
    HAVING countIf(cur.views = 0) > 0
) AS v ON old.site_id = v.site_id AND old.bucket_start = v.bucket
WHERE old.measures != (v.visits, v.engaged, v.visits - v.engaged, v.views, v.duration, v.active)
SETTINGS optimize_aggregation_in_order = 1, max_partitions_per_insert_block = 0,
         max_bytes_before_external_group_by = 250000000;
