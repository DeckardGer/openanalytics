import { ClickHouseLogLevel, createClient } from '@clickhouse/client'
import { DATAFAST_ALIAS_EVENT, LINKING_EVENT_NAMES } from '@openanalytics/contracts'
import { PAID_CHARGE_STATUSES } from '@openanalytics/domain'
import type { ImportedAggregatesWriterOptions } from './imported-aggregates.ts'

export interface HistoryWindow {
  siteId: string
  runId: string
  start: number
  cutover: number
  end: number
}

export interface BrowserActivity {
  browser: string
  trail: string
  accounts: string[]
  sessions: number
  pageviews: number
  goals: number
  conversions: number
  first: number
  last: number
  firstPage: number
  source: string
}

// One site scan per report, independent of the number of profile files. Match
// visitor_profile's distinct session hints and visitor_payments' current buyer.
export async function readHistoryParity(
  options: ImportedAggregatesWriterOptions,
  { siteId, runId, start, cutover, end }: HistoryWindow,
) {
  const client = createClient({
    ...options,
    log: { level: ClickHouseLogLevel.OFF },
    request_timeout: options.requestTimeoutMs ?? 120000,
    clickhouse_settings: { readonly: '1', output_format_json_quote_64bit_integers: 0 },
  })
  async function read<T>(query: string) {
    const result = await client.query({
      query,
      format: 'JSONEachRow',
      query_params: {
        site: siteId,
        run: runId,
        start,
        cutover,
        end,
        alias: DATAFAST_ALIAS_EVENT,
        linking: [...LINKING_EVENT_NAMES],
        paid: [...PAID_CHARGE_STATUSES],
      },
    })
    return result.json<T>()
  }
  const boundary = "fromUnixTimestamp64Milli({cutover:Int64},'UTC')"
  const from = "fromUnixTimestamp64Milli({start:Int64},'UTC')"
  const to = "fromUnixTimestamp64Milli({end:Int64},'UTC')"
  const events =
    'anonymous_id,user_id,session_id,type,name,page_path,occurred_at,utm_source,referrer_domain'
  try {
    // Read the staged decision, never today's alias signals. The archive's
    // session id is independent of the browser id, even for shared browsers.
    const owners = await read<{ session: string; browser: string }>(`
      SELECT session_id AS session,anonymous_id AS browser FROM history_sessions
      WHERE site_id={site:UUID} AND import_run_id={run:UUID}
        AND session_start >= ${from} AND session_start < ${boundary}`)
    const browsers = await read<BrowserActivity>(`
      SELECT anonymous_id AS browser,
        lower(hex(SHA256(arrayStringConcat(arrayMap(x -> x.2, arraySort(groupArrayIf(
          (occurred_at,lower(hex(SHA256(concat(type,':',if(type='page_view',page_path,name)))))),
          type IN ('page_view','custom_event','conversion')
        ))))))) AS trail,
        groupUniqArrayIf(user_id,type='identify' AND user_id!='') AS accounts,
        uniqExactIf(session_id,session_id!='') AS sessions,
        countIf(type='page_view') AS pageviews,
        countIf(type IN ('custom_event','conversion')) AS goals,
        countIf(type='conversion' AND name NOT IN {linking:Array(String)}) AS conversions,
        toUnixTimestamp64Milli(min(occurred_at)) AS first,
        toUnixTimestamp64Milli(max(occurred_at)) AS last,
        toUnixTimestamp64Milli(minIf(occurred_at,type='page_view')) AS firstPage,
        argMinIf(if(utm_source='',referrer_domain,utm_source),occurred_at,type='page_view') AS source
      FROM (
        SELECT ${events} FROM history_events
        WHERE site_id={site:UUID} AND import_run_id={run:UUID}
          AND occurred_at >= ${from} AND occurred_at < ${boundary}
        UNION ALL SELECT ${events} FROM events_raw WHERE site_id={site:UUID}
          AND occurred_at >= ${boundary} AND occurred_at < ${to}
      ) WHERE name!={alias:String} GROUP BY anonymous_id`)
    const payments = await read<{ buyer: string; order: string }>(`
      SELECT if(a.owner='',f.external_user_hash,a.owner) AS buyer,
        lower(hex(SHA256(f.order_id))) AS "order"
      FROM (SELECT object_id,external_user_hash,order_id FROM revenue_events FINAL
        WHERE site_id={site:UUID} AND provider='polar' AND object_kind='charge'
          AND status IN {paid:Array(String)} AND occurred_at >= ${from} AND occurred_at < ${to}) AS f
      LEFT JOIN (
        SELECT object_id,argMax(visitor_id,version) AS owner FROM (
          SELECT object_id,visitor_id,version FROM revenue_attributions
          WHERE site_id={site:UUID} AND provider='polar'
          UNION ALL SELECT object_id,visitor_id,version FROM history_payment_credits(
            site={site:UUID},run={run:UUID},boundary=${boundary})
        ) GROUP BY object_id
      ) AS a ON a.object_id=f.object_id
      WHERE buyer!=''`)
    return { owners, browsers, payments }
  } finally {
    await client.close()
  }
}
