import { resolveReferrerSource } from '@openanalytics/contracts'

/**
 * Rows keyed by a referrer host, folded into one row per source.
 *
 * The gateway groups by the raw host, so `facebook.com` and `l.facebook.com`
 * come back as two rows that the dashboard names the same. The Sources card
 * folds its rows by the source's name; the revenue breakdowns fold the same
 * way here, before they rank and cut, so a source is one row with all of its
 * money. A folded row keeps the value of its first host in the gateway's
 * order — its largest — which names the same source, so every surface that
 * resolves the value (the dashboard, an MCP client) still names it right.
 *
 * `null` (unattributed) and `""` (no referrer) are not hosts and are never
 * folded into anything.
 */
export function foldBySource<TRow>(
  rows: readonly TRow[],
  valueOf: (row: TRow) => string | null,
  merge: (into: TRow, row: TRow) => TRow,
): { rows: TRow[]; hosts: Map<TRow, string[]> } {
  const bySource = new Map<string, TRow>()
  const hosts = new Map<TRow, string[]>()
  const folded: TRow[] = []
  for (const row of rows) {
    const value = valueOf(row)
    if (value === null || value === '') {
      folded.push(row)
      hosts.set(row, value === null ? [] : [value])
      continue
    }
    const key = resolveReferrerSource(value).name
    const existing = bySource.get(key)
    if (existing === undefined) {
      bySource.set(key, row)
      folded.push(row)
      hosts.set(row, [value])
      continue
    }
    const merged = merge(existing, row)
    const members = [...(hosts.get(existing) ?? []), value]
    hosts.delete(existing)
    hosts.set(merged, members)
    bySource.set(key, merged)
    folded[folded.indexOf(existing)] = merged
  }
  return { rows: folded, hosts }
}
