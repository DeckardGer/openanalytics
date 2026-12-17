import { DATAFAST_ALIAS_EVENT } from '@openanalytics/contracts'
import { createClient, type ClickHouseClient } from '@clickhouse/client'

/**
 * What the alerts evaluator reads from ClickHouse (Postgres migration 0057).
 *
 * It runs in the **worker**, on the maintenance credential, exactly as the
 * export reader does and for the reason that file gives: that user already
 * holds `SELECT ON analytics.*`, so this adds no environment variable and no
 * grant. The dashboard's reads stay behind the query gateway; these are a
 * handful of fixed, site-bound aggregates over the rollups the gateway reads
 * too, never a caller-shaped query.
 *
 * Every statement binds its site and its instants as parameters, and every
 * window is read from the fifteen-minute rollups, whose buckets every local
 * hour of every zone in use lands on (offsets are whole quarter hours).
 */

export interface AlertsReaderOptions {
  readonly url: string
  readonly username: string
  readonly password: string
  readonly database: string
  readonly requestTimeoutMs?: number
}

export interface SiteActivity {
  readonly siteId: string
  /** The newest minute bucket holding any event, or null in the last 30 days. */
  readonly lastEventAt: Date | null
}

/** A half-open window `[from, to)`. */
export interface EventWindow {
  readonly from: Date
  readonly to: Date
}

/** Goal events by name: the ones received in the window just closed, and the
 * ones received in the windows before it (whatever arrived there late). */
export interface ReceivedEventCounts {
  readonly fresh: Map<string, number>
  readonly earlier: Map<string, number>
}

export interface RankedRow {
  readonly name: string
  readonly visitors: number
}

export interface SummaryFigures {
  readonly visitors: number
  readonly previousVisitors: number
  readonly topSources: readonly RankedRow[]
  readonly topPages: readonly RankedRow[]
  /** Net revenue, reporting currency minor units; null when the site has no rollup rows. */
  readonly netRevenueMinor: number | null
  readonly previousNetRevenueMinor: number | null
}

export interface AlertsReader {
  siteActivity(siteIds: readonly string[], now: Date): Promise<SiteActivity[]>
  /**
   * Events of every type in each window, in order, from the one-minute
   * rollup: what a stretch of a site's past held, for judging whether a
   * silence of the same shape is unusual.
   */
  eventsInWindows(siteId: string, windows: readonly EventWindow[]): Promise<number[]>
  /** Visitors in each one-hour window starting at `starts[i]`, in order. */
  hourlyVisitors(siteId: string, starts: readonly Date[]): Promise<number[]>
  topReferrer(siteId: string, from: Date, to: Date): Promise<string | null>
  summary(
    siteId: string,
    input: { from: Date; to: Date; previousFrom: Date },
  ): Promise<SummaryFigures>
  /** Event counts by name in `[from, to)`, by occurrence time. */
  eventCounts(
    siteId: string,
    names: readonly string[],
    from: Date,
    to: Date,
  ): Promise<Map<string, number>>
  /**
   * Event counts by name among events *received* in `[from, upTo)` (`fresh`)
   * and in `[earlierFrom, from)` (`earlier`), in one statement. The second is
   * how the goal rule notices events that reached ClickHouse after their
   * window had already been counted.
   */
  eventsReceived(
    siteId: string,
    names: readonly string[],
    input: { readonly earlierFrom: Date; readonly from: Date; readonly upTo: Date },
  ): Promise<ReceivedEventCounts>
  /**
   * The last-touch source of each charge the attribution job has already
   * explained, by object id. A charge it has not reached yet is absent: the
   * job runs behind ingest by design, so a sale alert names its source only
   * when one is known.
   */
  chargeSources(
    siteId: string,
    provider: string,
    objectIds: readonly string[],
  ): Promise<Map<string, ChargeSource>>
  close(): Promise<void>
}

export interface ChargeSource {
  readonly referrerDomain: string
  readonly utmSource: string
  readonly utmMedium: string
}

/** `YYYY-MM-DD hh:mm:ss.sss`, the text form a `DateTime64(3)` parameter takes. */
function instant(value: Date): string {
  return value.toISOString().replace('T', ' ').replace('Z', '')
}

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

export function createAlertsReader(options: AlertsReaderOptions): AlertsReader {
  const client: ClickHouseClient = createClient({
    url: options.url,
    username: options.username,
    password: options.password,
    database: options.database,
    request_timeout: options.requestTimeoutMs ?? 30_000,
    clickhouse_settings: { output_format_json_quote_64bit_integers: 0 },
  })

  const rows = async <T>(query: string, params: Record<string, unknown>): Promise<T[]> => {
    const result = await client.query({ query, query_params: params, format: 'JSONEachRow' })
    return await result.json<T>()
  }

  return {
    async siteActivity(siteIds, now) {
      if (siteIds.length === 0) return []
      const found = await rows<{ site_id: string; last_bucket: string }>(
        [
          'SELECT site_id, max(bucket_start) AS last_bucket',
          'FROM metrics_1m',
          'WHERE site_id IN {site_ids:Array(UUID)}',
          "  AND bucket_start >= toDateTime64({month_ago:String}, 3, 'UTC')",
          "  AND bucket_start <= toDateTime64({now:String}, 3, 'UTC')",
          'GROUP BY site_id',
        ].join('\n'),
        {
          site_ids: siteIds,
          month_ago: instant(new Date(now.getTime() - 30 * DAY_MS)),
          now: instant(now),
        },
      )
      const bySite = new Map(found.map((row) => [row.site_id, row]))
      return siteIds.map((siteId) => {
        const row = bySite.get(siteId)
        return {
          siteId,
          // The bucket is the minute the event fell in; its end is the honest
          // "last seen" bound.
          lastEventAt: row
            ? new Date(Date.parse(`${row.last_bucket.replace(' ', 'T')}Z`) + 60_000)
            : null,
        }
      })
    },

    async eventsInWindows(siteId, windows) {
      if (windows.length === 0) return []
      const params: Record<string, unknown> = { site_id: siteId }
      const slots: string[] = []
      const ranges: string[] = []
      windows.forEach((window, index) => {
        params[`f${String(index)}`] = instant(window.from)
        params[`t${String(index)}`] = instant(window.to)
        const cond = `(bucket_start >= toDateTime64({f${String(index)}:String}, 3, 'UTC') AND bucket_start < toDateTime64({t${String(index)}:String}, 3, 'UTC'))`
        slots.push(`${cond}, ${String(index)}`)
        ranges.push(cond)
      })
      // Windows of one site's history never overlap (they are a week apart),
      // so a bucket belongs to at most one slot.
      const found = await rows<{ slot: number; events: number }>(
        [
          `SELECT multiIf(${slots.join(', ')}, -1) AS slot, sum(events) AS events`,
          'FROM metrics_1m',
          'WHERE site_id = {site_id:UUID}',
          `  AND (${ranges.join(' OR ')})`,
          'GROUP BY slot',
        ].join('\n'),
        params,
      )
      const counts = windows.map(() => 0)
      for (const row of found) {
        const slot = Number(row.slot)
        if (slot >= 0 && slot < counts.length) counts[slot] = Number(row.events)
      }
      return counts
    },

    async hourlyVisitors(siteId, starts) {
      if (starts.length === 0) return []
      const params: Record<string, unknown> = { site_id: siteId }
      const slots: string[] = []
      const ranges: string[] = []
      starts.forEach((start, index) => {
        params[`s${String(index)}`] = instant(start)
        params[`e${String(index)}`] = instant(new Date(start.getTime() + HOUR_MS))
        const cond = `(bucket_start >= toDateTime64({s${String(index)}:String}, 3, 'UTC') AND bucket_start < toDateTime64({e${String(index)}:String}, 3, 'UTC'))`
        slots.push(`${cond}, ${String(index)}`)
        ranges.push(cond)
      })
      const found = await rows<{ slot: number; visitors: number }>(
        [
          `SELECT multiIf(${slots.join(', ')}, -1) AS slot,`,
          '  uniqMerge(visitors) AS visitors',
          'FROM metrics_15m',
          'WHERE site_id = {site_id:UUID}',
          "  AND event_type = 'page_view'",
          `  AND (${ranges.join(' OR ')})`,
          'GROUP BY slot',
        ].join('\n'),
        params,
      )
      const counts = starts.map(() => 0)
      for (const row of found) {
        const slot = Number(row.slot)
        if (slot >= 0 && slot < counts.length) counts[slot] = Number(row.visitors)
      }
      return counts
    },

    async topReferrer(siteId, from, to) {
      const found = await rows<{ source: string }>(
        [
          "SELECT if(referrer_domain != '', referrer_domain, utm_source) AS source,",
          '  uniqMerge(visitors) AS v',
          'FROM sources_15m',
          'WHERE site_id = {site_id:UUID}',
          "  AND bucket_start >= toDateTime64({from:String}, 3, 'UTC')",
          "  AND bucket_start < toDateTime64({to:String}, 3, 'UTC')",
          'GROUP BY source',
          "HAVING source != ''",
          'ORDER BY v DESC, source',
          'LIMIT 1',
        ].join('\n'),
        { site_id: siteId, from: instant(from), to: instant(to) },
      )
      return found[0]?.source ?? null
    },

    async summary(siteId, input) {
      const window = { site_id: siteId, from: instant(input.from), to: instant(input.to) }
      const [visitors, sources, pages, revenue] = await Promise.all([
        rows<{ current: number; previous: number }>(
          [
            'SELECT',
            "  uniqMergeIf(visitors, event_type = 'page_view' AND bucket_start >= toDateTime64({from:String}, 3, 'UTC')) AS current,",
            "  uniqMergeIf(visitors, event_type = 'page_view' AND bucket_start < toDateTime64({from:String}, 3, 'UTC')) AS previous",
            'FROM metrics_15m',
            'WHERE site_id = {site_id:UUID}',
            "  AND bucket_start >= toDateTime64({previous_from:String}, 3, 'UTC')",
            "  AND bucket_start < toDateTime64({to:String}, 3, 'UTC')",
          ].join('\n'),
          { ...window, previous_from: instant(input.previousFrom) },
        ),
        rows<{ name: string; visitors: number }>(
          [
            "SELECT if(referrer_domain != '', referrer_domain, if(utm_source != '', utm_source, '(direct)')) AS name,",
            '  uniqMerge(visitors) AS visitors',
            'FROM sources_15m',
            'WHERE site_id = {site_id:UUID}',
            "  AND bucket_start >= toDateTime64({from:String}, 3, 'UTC')",
            "  AND bucket_start < toDateTime64({to:String}, 3, 'UTC')",
            'GROUP BY name',
            'ORDER BY visitors DESC, name',
            'LIMIT 3',
          ].join('\n'),
          window,
        ),
        rows<{ name: string; visitors: number }>(
          [
            'SELECT page_path AS name, uniqMerge(visitors) AS visitors',
            'FROM pages_15m',
            'WHERE site_id = {site_id:UUID}',
            "  AND bucket_start >= toDateTime64({from:String}, 3, 'UTC')",
            "  AND bucket_start < toDateTime64({to:String}, 3, 'UTC')",
            'GROUP BY name',
            'ORDER BY visitors DESC, name',
            'LIMIT 3',
          ].join('\n'),
          window,
        ),
        // `revenue_15m` is a ReplacingMergeTree(generation): the current
        // generation of each bucket first, then the sum (the D-212 read rule).
        rows<{ current: number; previous: number; buckets: number }>(
          [
            'SELECT',
            "  sumIf(cur.net_minor, cur.bucket_start >= toDateTime64({from:String}, 3, 'UTC')) AS current,",
            "  sumIf(cur.net_minor, cur.bucket_start < toDateTime64({from:String}, 3, 'UTC')) AS previous,",
            '  count() AS buckets',
            'FROM (',
            '  SELECT rr.bucket_start AS bucket_start, argMax(rr.net_minor, rr.generation) AS net_minor',
            '  FROM revenue_15m AS rr',
            '  WHERE rr.site_id = {site_id:UUID}',
            "    AND rr.bucket_start >= toDateTime64({previous_from:String}, 3, 'UTC')",
            "    AND rr.bucket_start < toDateTime64({to:String}, 3, 'UTC')",
            '  GROUP BY rr.bucket_start',
            ') AS cur',
          ].join('\n'),
          { ...window, previous_from: instant(input.previousFrom) },
        ),
      ])
      const v = visitors[0]
      const r = revenue[0]
      const hasRevenue = r !== undefined && Number(r.buckets) > 0
      return {
        visitors: Number(v?.current ?? 0),
        previousVisitors: Number(v?.previous ?? 0),
        topSources: sources.map((row) => ({ name: row.name, visitors: Number(row.visitors) })),
        topPages: pages.map((row) => ({ name: row.name, visitors: Number(row.visitors) })),
        netRevenueMinor: hasRevenue ? Number(r.current) : null,
        previousNetRevenueMinor: hasRevenue ? Number(r.previous) : null,
      }
    },

    async eventCounts(siteId, names, from, to) {
      const counts = new Map<string, number>()
      if (names.length === 0) return counts
      const found = await rows<{ name: string; events: number }>(
        [
          'SELECT event_name AS name, sum(events) AS events',
          'FROM custom_events_15m',
          'WHERE site_id = {site_id:UUID}',
          '  AND event_name IN {names:Array(String)}',
          `  AND event_name != '${DATAFAST_ALIAS_EVENT}'`,
          "  AND bucket_start >= toDateTime64({from:String}, 3, 'UTC')",
          "  AND bucket_start < toDateTime64({to:String}, 3, 'UTC')",
          'GROUP BY name',
        ].join('\n'),
        { site_id: siteId, names, from: instant(from), to: instant(to) },
      )
      for (const row of found) counts.set(row.name, Number(row.events))
      return counts
    },

    async eventsReceived(siteId, names, input) {
      const fresh = new Map<string, number>()
      const earlier = new Map<string, number>()
      if (names.length === 0) return { fresh, earlier }
      const found = await rows<{ name: string; fresh: number; earlier: number }>(
        [
          'SELECT name,',
          "  countIf(received_at >= toDateTime64({from:String}, 3, 'UTC')) AS fresh,",
          "  countIf(received_at < toDateTime64({from:String}, 3, 'UTC')) AS earlier",
          'FROM events_raw',
          'WHERE site_id = {site_id:UUID}',
          '  AND name IN {names:Array(String)}',
          `  AND name != '${DATAFAST_ALIAS_EVENT}'`,
          "  AND received_at >= toDateTime64({earlier_from:String}, 3, 'UTC')",
          "  AND received_at < toDateTime64({up_to:String}, 3, 'UTC')",
          // The sort key is (site_id, occurred_at): bounding occurrence too
          // keeps the scan to the recent parts. A day of client clock skew is
          // more than the collector accepts (D-016).
          "  AND occurred_at >= toDateTime64({occurred_floor:String}, 3, 'UTC')",
          'GROUP BY name',
        ].join('\n'),
        {
          site_id: siteId,
          names,
          earlier_from: instant(input.earlierFrom),
          from: instant(input.from),
          up_to: instant(input.upTo),
          occurred_floor: instant(new Date(input.earlierFrom.getTime() - DAY_MS)),
        },
      )
      for (const row of found) {
        if (Number(row.fresh) > 0) fresh.set(row.name, Number(row.fresh))
        if (Number(row.earlier) > 0) earlier.set(row.name, Number(row.earlier))
      }
      return { fresh, earlier }
    },

    async chargeSources(siteId, provider, objectIds) {
      const sources = new Map<string, ChargeSource>()
      if (objectIds.length === 0) return sources
      const found = await rows<{
        object_id: string
        matched_via: string
        referrer_domain: string
        utm_source: string
        utm_medium: string
      }>(
        [
          'SELECT object_id,',
          '  argMax(matched_via, version) AS matched_via,',
          '  argMax(lt_referrer_domain, version) AS referrer_domain,',
          '  argMax(lt_utm_source, version) AS utm_source,',
          '  argMax(lt_utm_medium, version) AS utm_medium',
          'FROM revenue_attributions',
          'WHERE site_id = {site_id:UUID}',
          '  AND provider = {provider:String}',
          '  AND object_id IN {ids:Array(String)}',
          'GROUP BY object_id',
        ].join('\n'),
        { site_id: siteId, provider, ids: objectIds },
      )
      for (const row of found) {
        // `none` is an attribution that found no journey: not a source.
        if (row.matched_via === 'none') continue
        sources.set(row.object_id, {
          referrerDomain: row.referrer_domain,
          utmSource: row.utm_source,
          utmMedium: row.utm_medium,
        })
      }
      return sources
    },

    async close() {
      await client.close()
    },
  }
}
