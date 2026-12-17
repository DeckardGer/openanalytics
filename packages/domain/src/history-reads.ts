// The API decides whether to sign a generation and the gateway compiles
// the corresponding static SQL. A new operation must opt into one policy.
const grains = (families: string[], suffixes = ['hour', 'day']) =>
  families.flatMap((f) => suffixes.map((s) => f + '_' + s))
const twins = (ids: string[]) => ids.flatMap((id) => [id, 'filtered_' + id])
const attribution = ['referrer_domain', 'utm_source', 'utm_medium', 'utm_campaign', 'entry_page']
const sessionGrains = ['hour', 'day', 'day_local']
const range = new Set([
  ...twins([
    ...grains([
      'overview',
      'pages',
      'sources',
      'geography',
      'devices',
      'custom_events',
      'custom_event_properties',
      'page_sessions',
    ]),
    ...grains(['timeseries'], ['minute', 'hour', 'day', 'day_utc', 'week', 'week_utc']),
    'referrer_paths',
    'revenue_purchase_population',
    ...grains(['revenue_attribution_visitors'], attribution),
  ]),
  ...grains(['sessions_provisional', 'sessions_finalized', 'filtered_sessions'], sessionGrains),
  ...grains(['custom_event_samples', 'outbound_links']),
  'filtered_outbound_links',
  'session_source_tuples',
  'recent_visitors',
  'visitor_trail',
  'visitor_revenue_entries',
  'visitor_search',
  'visitor_search_filtered',
  'visitor_profile',
  'visitor_timeline',
  'sites_all_time',
  'ai_referral_landings',
])
const lookback = new Set([
  ...twins(['visitor_types', 'funnel_session', 'funnel_visitor', 'revenue_events_before_purchase']),
  'visitor_identity',
])
// Attribution names live first/last-touch sessions, including ones that
// predate publication. Keep the whole segment population on that same basis.
const live = new Set([
  ...twins([
    'revenue_transactions',
    'revenue_segments',
    'revenue_segment_totals',
    'revenue_unconverted',
    ...grains(['revenue_timeseries'], sessionGrains),
    ...grains(['revenue_summary']),
    ...grains(['revenue_attribution_first', 'revenue_attribution_last'], attribution),
    ...grains(
      ['lifetime_value_acquisition'],
      [...attribution, 'country', 'device', 'touch_tuples'],
    ),
    'lifetime_value_summary',
    'lifetime_value_cohorts',
  ]),
  ...grains(['revenue_recurring'], sessionGrains),
  'revenue_filter_left_out',
  'revenue_transaction_journey',
  'revenue_transaction_identities',
  'revenue_order_objects',
  'revenue_purchase_kinds',
  'visitor_revenue',
  'visitor_lifetime_revenue',
  'visitor_payments',
  'visitor_subscriptions',
  'subscription_lifecycle_totals',
  'subscription_timeseries_day',
  'sites_all_time_revenue',
  ...grains(['performance']),
  ...grains(
    ['imported'],
    ['pages', 'sources', 'geography', 'devices', 'browsers', 'os', 'custom_events'],
  ),
  ...grains(['search_console'], ['totals', 'query', 'page', 'country', 'device', 'page_queries']),
  ...grains(
    ['crawler'],
    ['summary', 'timeseries_hour', 'timeseries_day', 'pages', 'page_companies'],
  ),
  'freshness',
])
export function historyReadPolicy(operation: string) {
  if (operation === 'health.clickhouse_roundtrip') return 'live'
  if (!operation.startsWith('analytics.')) return undefined
  const name = operation.slice('analytics.'.length)
  if (range.has(name)) return 'range'
  if (lookback.has(name)) return 'lookback'
  if (live.has(name)) return 'live'
  return undefined
}
