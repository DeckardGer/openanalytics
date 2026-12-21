// Compile a second, static read plan for event imports. Only registry SQL is
// passed here. The signed request supplies bound values, never identifiers.
const boundary = "toDateTime64({history_cutover:String}, 3, 'UTC')"
const scope = 'site_id = {site_id:UUID}'
const generation = scope + ' AND import_run_id = {history_run:UUID}'
const events = 'history_events WHERE ' + generation + ' AND occurred_at < ' + boundary
const sessions = 'history_sessions WHERE ' + generation + ' AND session_start < ' + boundary

function partition(table: string, column: string, columns: string, history: string) {
  const live = `SELECT ${columns} FROM ${table} WHERE ${scope}`
  return {
    traffic: `(${live} AND ${column} >= ${boundary} UNION ALL ${history})`,
    payments: `(${live} UNION ALL ${history})`,
  }
}

// A later expand-first migration can add columns to either side independently.
const eventColumns = `schema_version,site_id,event_id,batch_id,type,name,origin,occurred_at,received_at,accepted_at,
 clock_skewed,ingest_generation,billing_user_id,billing_assignment_version,usage_window_start,billing_grace,
 billable,anonymous_id,session_id,user_id,page_url,page_path,page_title,referrer_domain,referrer_path,
 utm_source,utm_medium,utm_campaign,utm_content,utm_term,properties,sdk,sdk_version,device_type,browser,os,
 country,city,rule_id,click_id_source,ref_source,datacenter_source`
const sessionColumns = `site_id,session_id,version,visitor_id,user_id,anonymous_id,session_hint,midnight_bridged,
 session_start,session_end,pageviews,engaged,active_duration_ms,session_duration_ms,entry_page_path,exit_page_path,
 referrer_domain,utm_source,utm_medium,utm_campaign,device_type,browser,os,country,finalized,retracted,computed_at,
 utm_content,utm_term,city,session_hints`
const raw = partition(
  'events_raw',
  'occurred_at',
  eventColumns,
  `SELECT ${eventColumns} FROM ${events}`,
)
const facts = partition(
  'session_facts_versions',
  'session_start',
  sessionColumns,
  `SELECT ${sessionColumns} FROM ${sessions}`,
)
const crawlerColumns = 'site_id,bucket_start,crawler,company,purpose,verdict,status_class,path,hits'
const crawlerHits = partition(
  'crawler_hits_15m',
  'bucket_start',
  crawlerColumns + ", '' AS crawler_name",
  `SELECT ${crawlerColumns},crawler_name FROM history_crawler_hits WHERE ${generation} AND bucket_start < ${boundary}`,
)
const firstSeen = partition(
  'visitor_first_seen',
  'session_start',
  'site_id,identity_hash,session_id,version,session_start,retracted',
  `SELECT site_id,
 sipHash128(arrayJoin(if(user_id='', [anonymous_id], [anonymous_id,user_id]))) AS identity_hash,
 session_id, version, first_seen AS session_start, retracted FROM ${sessions}`,
)
const sessionBuckets = partition(
  'session_rollups_15m',
  'bucket_start',
  'site_id,bucket_start,generation,sessions,engaged_sessions,bounced_sessions,pageviews,total_session_duration_ms,total_active_duration_ms,computed_at',
  `SELECT site_id,
 toStartOfFifteenMinutes(toDateTime(session_start,'UTC')) AS bucket_start,
 toUInt64(1) AS generation, count() AS sessions, countIf(engaged=1) AS engaged_sessions,
 countIf(engaged=0) AS bounced_sessions, sum(pageviews) AS views,
 sum(session_duration_ms) AS total_session_duration_ms, sum(active_duration_ms) AS total_active_duration_ms,
 max(computed_at) AS computed FROM ${sessions} AND pageviews > 0 AND retracted = 0 GROUP BY site_id,bucket_start`,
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
  const liveBucket = grain === '1d' ? 'toStartOfDay(bucket_start) AS bucket_start' : 'bucket_start'
  let columns: string
  const bucket =
    grain === '1d' ? 'toStartOfDay' : grain === '1m' ? 'toStartOfMinute' : 'toStartOfFifteenMinutes'
  const base = `SELECT site_id,${bucket}(toDateTime(occurred_at,'UTC')) AS bucket_start,`
  const unique = 'uniqState(anonymous_id) AS visitors'
  let imported: string
  if (family === 'custom_event_samples') {
    columns = 'event_name,event_type,events,last_seen_at,sample_page_path,sample_properties'
    imported = `${base} name AS event_name,type AS event_type,count() AS events,max(occurred_at) AS last_seen_at,
 argMaxState(page_path,occurred_at) AS sample_page_path,argMaxState(properties,occurred_at) AS sample_properties
 FROM ${events} AND name!='' GROUP BY site_id,bucket_start,event_name,event_type`
  } else if (family === 'metrics' || family === 'custom_events') {
    const custom = family === 'custom_events'
    columns = (custom ? 'event_name,' : '') + 'event_type,events,billable_events,visitors'
    imported = `${base} ${custom ? 'name AS event_name,' : ''}type AS event_type,count() AS events,
 toUInt64(0) AS billable_events,${unique} FROM ${events} ${custom ? "AND name!=''" : ''}
 GROUP BY site_id,bucket_start,${custom ? 'event_name,' : ''}event_type`
  } else {
    const dims = dimensions[family]!
    columns = dims + ',views,visitors'
    imported = `${base} ${dims},count() AS views,${unique} FROM ${events} AND type='page_view' GROUP BY site_id,bucket_start,${dims}`
  }
  return `(SELECT site_id,${liveBucket},${columns} FROM (SELECT site_id,bucket_start,${columns} FROM ${table} WHERE ${scope} AND bucket_start >= ${boundary}) UNION ALL ${imported})`
}

// Keep the grid batched even when several sites have different imports.
const cardIndex = 'indexOf({site_ids:Array(UUID)}, site_id)'
const cardCutover = `fromUnixTimestamp64Milli(arrayElement({history_cutovers:Array(Int64)}, ${cardIndex}), 'UTC')`
const cards = `(SELECT site_id,bucket_start,events,event_type,visitors
 FROM metrics_1d WHERE site_id IN {site_ids:Array(UUID)} AND bucket_start >= ${cardCutover}
 UNION ALL SELECT site_id,bucket_start,events,event_type,visitors
 FROM metrics_15m WHERE site_id IN {history_split_sites:Array(UUID)}
 AND toDate(bucket_start) IN {history_split_days:Array(Date)}
 AND bucket_start >= ${cardCutover} AND bucket_start < addDays(toStartOfDay(${cardCutover}),1)
 UNION ALL SELECT site_id,toStartOfFifteenMinutes(toDateTime(occurred_at,'UTC')) AS bucket_start,
 count() AS events,type AS event_type,uniqState(anonymous_id) AS visitors
 FROM history_events WHERE site_id IN {site_ids:Array(UUID)}
 AND import_run_id = arrayElement({history_runs:Array(UUID)}, ${cardIndex})
 AND occurred_at < ${cardCutover} AND type='page_view'
 GROUP BY site_id,bucket_start,event_type)`

// Expand only the links frozen in the selected generation. A browser
// claimed by two different owners cannot be used to bridge them.
// Check all retained sign-ins, even outside the requested range. A later
// conflict must split a candidate group without rewriting imported events.
const browserLinks = `SELECT member, canonical,
    groupArray(member) OVER (PARTITION BY canonical) AS browser_ids
  FROM (
    SELECT member, canonical, minIf(user_id,user_id!='') AS lo, max(user_id) AS hi
    FROM (
      SELECT member, any(owner) AS canonical FROM (
        SELECT anonymous_id AS owner, arrayJoin(arrayPushFront(linked_browsers, anonymous_id)) AS member
        FROM ${sessions} AND notEmpty(linked_browsers)
      ) GROUP BY member HAVING uniqExact(owner) = 1
    ) AS candidates
    LEFT JOIN (
      SELECT DISTINCT anonymous_id,user_id FROM ${raw.traffic}
      WHERE type='identify' AND user_id!=''
    ) AS accounts ON candidates.member=accounts.anonymous_id
    GROUP BY member, canonical
  )
  QUALIFY has(browser_ids,canonical) AND
    minIf(lo,lo!='') OVER (PARTITION BY canonical) = max(hi) OVER (PARTITION BY canonical)`

// Fold cookie resets before counting distinct sign-ins. The API still gets
// the individual browser ids for timeline reads and payment ownership.
const mappedEvents = `(SELECT e.* REPLACE (if(l.canonical='',e.anonymous_id,l.canonical) AS anonymous_id),
    if(empty(l.browser_ids),[e.anonymous_id],l.browser_ids) AS browser_ids
  FROM ${raw.traffic} AS e LEFT JOIN browser_links AS l ON e.anonymous_id=l.member)`

function visitorSql(sql: string, operation: string) {
  const links = `WITH browser_links AS (${browserLinks})`
  if (operation === 'analytics.visitor_identity') {
    const identity = sql.replaceAll('{visitor:String}', 'requested')
    // An anonymous group has no identify rows. Supply its membership
    // separately, with no account hash or invented sign-in.
    return `${links},
      (SELECT if(count()=0,{visitor:String},any(canonical)) FROM browser_links WHERE member={visitor:String}) AS requested
      SELECT i.*, l.browser_ids AS browser_ids FROM (${identity}) AS i
      LEFT JOIN browser_links AS l ON i.visitor=l.member
      UNION ALL
      SELECT canonical AS visitor, '' AS user_id, toDateTime64(0,3,'UTC') AS last_identified,
        1 AS imported, 0 AS user_hashes, browser_ids FROM browser_links WHERE member={visitor:String}`
  }
  if (operation === 'analytics.visitor_accounts') return `${links} SELECT * FROM (${sql})`
  return `${links} ${sql}`
}

export function historySql(sql: string, operation = ''): string {
  const mapBrowsers = [
    'analytics.visitor_identity',
    'analytics.visitor_search',
    'analytics.visitor_search_filtered',
    'analytics.visitor_accounts',
  ].includes(operation)
  if (sql.includes('{site_ids:Array(UUID)}'))
    return sql.replaceAll('FROM metrics_1d', 'FROM ' + cards)
  if (sql.includes('FROM crawler_hits_15m'))
    sql = sql.replace("'' AS crawler_name", 'max(t.crawler_name) AS crawler_name')
  if (sql.includes('FROM session_rollups_1d'))
    sql = sql.replace('cur.bucket_start AS bucket', 'toStartOfDay(cur.bucket_start) AS bucket')
  const compiled = sql.replace(/\bFROM\s+(\w+)\b/g, (match: string, table: string) => {
    switch (table) {
      case 'crawler_hits_15m':
        return 'FROM ' + crawlerHits.traffic
      case 'events_raw':
        return 'FROM ' + (mapBrowsers ? mappedEvents : raw.traffic)
      case 'session_facts_versions':
        return 'FROM ' + facts.traffic
      case 'visitor_first_seen':
        return 'FROM ' + firstSeen.traffic
      case 'session_rollups_15m':
      case 'session_rollups_1d':
        return 'FROM ' + sessionBuckets.traffic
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
  return mapBrowsers ? visitorSql(compiled, operation) : compiled
}

const credits = `history_payment_credits(site={site_id:UUID},run={history_run:UUID},boundary=${boundary})`
// Only payment selection sees this projection. One DataFast acquisition per
// payer means every credit sharing this last visit has the same source. DISTINCT
// keeps renewals from multiplying sessions. Missing credit leaves the visit
// alone, while an explicit Direct replaces all six fields with empty strings.
const paymentVisits = partition(
  'session_facts_versions',
  'session_start',
  sessionColumns,
  `SELECT s.* REPLACE (
     if(c.lt_session_id != '', c.lt_referrer_domain, s.referrer_domain) AS referrer_domain,
     if(c.lt_session_id != '', c.lt_utm_source, s.utm_source) AS utm_source,
     if(c.lt_session_id != '', c.lt_utm_medium, s.utm_medium) AS utm_medium,
     if(c.lt_session_id != '', c.lt_utm_campaign, s.utm_campaign) AS utm_campaign,
     if(c.lt_session_id != '', c.lt_utm_content, s.utm_content) AS utm_content,
     if(c.lt_session_id != '', c.lt_utm_term, s.utm_term) AS utm_term)
   FROM (SELECT ${sessionColumns} FROM ${sessions}) AS s
   LEFT JOIN (SELECT DISTINCT lt_session_id,lt_referrer_domain,lt_utm_source,lt_utm_medium,
     lt_utm_campaign,lt_utm_content,lt_utm_term FROM ${credits}) AS c
   ON s.session_id = c.lt_session_id`,
)

// Payment filters must still find a live touch that predates cutover. Unlike
// the traffic denominator, look up session ids on both sides of the boundary.
export function paymentSessionsSql(sql: string) {
  return sql.replace(
    /\bFROM\s+(events_raw|session_facts_versions|visitor_first_seen|__PAYMENT_VISITS__)\b/g,
    (_, name: string) => {
      if (name === '__PAYMENT_VISITS__') return 'FROM ' + paymentVisits.payments
      const plan =
        name === 'events_raw' ? raw : name === 'session_facts_versions' ? facts : firstSeen
      return 'FROM ' + plan.payments
    },
  )
}

const attributionColumns = `site_id,provider,object_id,version,occurred_at,model_version,window_days,
 matched_via,confidence,identity_scope,visitor_id,user_id,subscription_id,
 ft_session_id,ft_session_start,ft_referrer_domain,ft_utm_source,ft_utm_medium,ft_utm_campaign,
 ft_utm_content,ft_utm_term,ft_entry_page,lt_session_id,lt_session_start,lt_referrer_domain,
 lt_utm_source,lt_utm_medium,lt_utm_campaign,lt_utm_content,lt_utm_term,lt_entry_page,
 touchpoint_count,journey_truncated,journey,computed_at`

// The view returns a higher version only for a currently unmatched charge.
// Every money read collapses versions before counting or filtering a match.
export function paymentCreditsSql(sql: string) {
  return sql.replaceAll(
    'FROM revenue_attributions',
    `FROM (SELECT ${attributionColumns} FROM revenue_attributions WHERE ${scope}
    UNION ALL SELECT ${attributionColumns} FROM ${credits})`,
  )
}
