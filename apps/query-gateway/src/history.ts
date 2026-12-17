// Compile a second, static read plan for event imports. Only registry SQL is
// passed here. The signed request supplies bound values, never identifiers.
const boundary = "toDateTime64({history_cutover:String}, 3, 'UTC')"
const scope = 'site_id = {site_id:UUID}'
const generation = scope + ' AND import_run_id = {history_run:UUID}'
const events = 'history_events WHERE ' + generation + ' AND occurred_at < ' + boundary
const sessions = 'history_sessions WHERE ' + generation + ' AND session_start < ' + boundary

function partition(table: string, column: string, history: string) {
  return (
    '(SELECT * FROM ' +
    table +
    ' WHERE ' +
    scope +
    ' AND ' +
    column +
    ' >= ' +
    boundary +
    ' UNION ALL ' +
    history +
    ')'
  )
}

const raw = partition(
  'events_raw',
  'occurred_at',
  'SELECT * EXCEPT (import_run_id, region) FROM ' + events,
)
const facts = partition(
  'session_facts_versions',
  'session_start',
  'SELECT * EXCEPT (import_run_id, first_seen) FROM ' + sessions,
)
const firstSeen = partition(
  'visitor_first_seen',
  'session_start',
  `SELECT site_id,
 sipHash128(arrayJoin(if(user_id='', [anonymous_id], [anonymous_id,user_id]))) AS identity_hash,
 session_id, version, first_seen AS session_start, retracted FROM ${sessions}`,
)
const sessionBuckets = partition(
  'session_rollups_15m',
  'bucket_start',
  `SELECT site_id,
 toStartOfFifteenMinutes(toDateTime(session_start,'UTC')) AS bucket_start,
 toUInt64(1) AS generation, count() AS sessions, countIf(engaged=1) AS engaged_sessions,
 countIf(engaged=0) AS bounced_sessions, sum(pageviews) AS views,
 sum(session_duration_ms) AS total_session_duration_ms, sum(active_duration_ms) AS total_active_duration_ms,
 max(computed_at) AS computed FROM ${sessions} GROUP BY site_id,bucket_start`,
)

const dimensions: Record<string, string> = {
  pages: 'page_path',
  sources: 'referrer_domain,utm_source,utm_medium,utm_campaign',
  geography: 'country,city',
  devices: 'device_type,browser,os',
}
function rollup(family: string, grain: string) {
  // Even a UTC day can straddle the site's cutover. Keep quarter-hour
  // live states until the outer query merges them with the imported ones.
  const table = family + (grain === '1m' ? '_1m' : '_15m')
  const live = grain === '1d' ? '* REPLACE (toStartOfDay(bucket_start) AS bucket_start)' : '*'
  const bucket =
    grain === '1d' ? 'toStartOfDay' : grain === '1m' ? 'toStartOfMinute' : 'toStartOfFifteenMinutes'
  const base = `SELECT site_id,${bucket}(toDateTime(occurred_at,'UTC')) AS bucket_start,`
  const unique = 'uniqState(anonymous_id) AS visitors'
  let imported: string
  if (family === 'custom_event_samples') {
    imported = `${base} name AS event_name,type AS event_type,count() AS events,max(occurred_at) AS last_seen_at,
 argMaxState(page_path,occurred_at) AS sample_page_path,argMaxState(properties,occurred_at) AS sample_properties
 FROM ${events} AND name!='' GROUP BY site_id,bucket_start,event_name,event_type`
  } else if (family === 'metrics' || family === 'custom_events') {
    const custom = family === 'custom_events'
    imported = `${base} ${custom ? 'name AS event_name,' : ''}type AS event_type,count() AS events,
 toUInt64(0) AS billable_events,${unique} FROM ${events} ${custom ? "AND name!=''" : ''}
 GROUP BY site_id,bucket_start,${custom ? 'event_name,' : ''}event_type`
  } else {
    const dims = dimensions[family]!
    imported = `${base} ${dims},count() AS views,${unique} FROM ${events} AND type='page_view' GROUP BY site_id,bucket_start,${dims}`
  }
  return `(SELECT ${live} FROM (SELECT * FROM ${table} WHERE ${scope} AND bucket_start >= ${boundary}) UNION ALL ${imported})`
}

// Keep the grid batched even when several sites have different imports.
const cardIndex = 'indexOf({site_ids:Array(UUID)}, site_id)'
const cardCutover = `toDateTime(arrayElement({history_cutovers:Array(UInt32)}, ${cardIndex}), 'UTC')`
const cards = `(SELECT site_id,bucket_start,events,event_type,visitors
 FROM metrics_15m WHERE site_id IN {site_ids:Array(UUID)} AND bucket_start >= ${cardCutover}
 UNION ALL SELECT site_id,toStartOfFifteenMinutes(toDateTime(occurred_at,'UTC')) AS bucket_start,
 count() AS events,type AS event_type,uniqState(anonymous_id) AS visitors
 FROM history_events WHERE site_id IN {site_ids:Array(UUID)}
 AND import_run_id = arrayElement({history_runs:Array(UUID)}, ${cardIndex})
 AND occurred_at < ${cardCutover} AND type='page_view'
 GROUP BY site_id,bucket_start,event_type)`

export function historySql(sql: string): string {
  if (sql.includes('{site_ids:Array(UUID)}'))
    return sql.replaceAll('FROM metrics_1d', 'FROM ' + cards)
  if (sql.includes('FROM session_rollups_1d'))
    sql = sql.replace('cur.bucket_start AS bucket', 'toStartOfDay(cur.bucket_start) AS bucket')
  return sql.replace(/\bFROM (\w+)\b/g, (match: string, table: string) => {
    switch (table) {
      case 'events_raw':
        return 'FROM ' + raw
      case 'session_facts_versions':
        return 'FROM ' + facts
      case 'visitor_first_seen':
        return 'FROM ' + firstSeen
      case 'session_rollups_15m':
      case 'session_rollups_1d':
        return 'FROM ' + sessionBuckets
    }
    const parts =
      /^(metrics|pages|sources|geography|devices|custom_events|custom_event_samples|custom_event_properties)_(1m|15m|1d)$/.exec(
        table,
      )
    if (!parts) return match
    // Provider properties are only aggregates. Never claim a property
    // belonged to an individual or leak overlapping live properties.
    if (parts[1] === 'custom_event_properties')
      return (
        'FROM (SELECT * FROM custom_event_properties_15m WHERE ' +
        scope +
        ' AND bucket_start >= ' +
        boundary +
        ')'
      )
    return 'FROM ' + rollup(parts[1]!, parts[2]!)
  })
}
