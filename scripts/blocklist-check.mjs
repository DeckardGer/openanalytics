#!/usr/bin/env node
/**
 * Would a content blocker stop the tracker? Measured against the real lists.
 *
 * Blockers stop analytics two ways: by the host a request goes to (lists of
 * known tracker domains) and by generic patterns on hosts, paths and script
 * names (`/umami.js`, `/collector/v1/event`, `*$ping,third-party`). The first
 * is what the first-party proxy exists to step around; the second is something
 * a path or file name of ours could walk into at any time, and nobody would
 * find out until a customer's numbers dropped. This script finds out first.
 *
 * It evaluates every URL the tracker requests — the script, the event batch,
 * the heartbeat and the config fetch, each with the request type the browser
 * gives it — in four placements, against EasyList, EasyPrivacy, uBlock Origin's
 * own filters and privacy list, and AdGuard's Tracking Protection filter:
 *
 *   third-party   the collector on its own domain, the page on another
 *                 (the hosted service; a self-host serving several domains)
 *   same-site     the collector on a subdomain of the page's own domain
 *   first-party   the collector paths at the page origin's root
 *   proxy         the default first-party proxy: `/_o/s.js`, `/_o/v1/…`
 *
 * **The build fails on any block a name of ours caused.** A block by a rule
 * that names nothing — EasyPrivacy's `*$ping,third-party`, which drops every
 * cross-site `sendBeacon` whatever its URL — is reported and allowed: no path
 * or file name can change it, and serving through the proxy is the answer.
 * Every other block fails, in every placement.
 *
 * The paths come from `packages/contracts/src/first-party-proxy.ts`, the same
 * constants the dashboard prints its snippets from, and
 * `tests/tracker/first-party-proxy-boot.test.ts` holds the tracker to them.
 *
 * ## The lists
 *
 * Fetched at run time and cached under `.cache/blocklists/` (gitignored), not
 * vendored: they change daily, are several megabytes, and are licensed
 * GPL-3.0 / CC BY-SA 3.0 (EasyList), GPL-3.0 (uBlock Origin, AdGuard) — fine to
 * download and evaluate, pointless to copy into the tree. CI restores the cache
 * with `actions/cache`, so a list host being down falls back to the last copy
 * rather than failing an unrelated pull request; with no copy at all the run
 * fails, because a check that silently evaluated nothing would pass forever.
 *
 * Usage:
 *   node scripts/blocklist-check.mjs              fetch if older than a day, check
 *   node scripts/blocklist-check.mjs --offline    use the cache only
 *   node scripts/blocklist-check.mjs --json out.json
 *   node scripts/blocklist-check.mjs --all        print allowed requests too
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createEngine, parseList } from './blocklist-matcher.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CACHE_DIR = join(ROOT, '.cache', 'blocklists')
const MAX_AGE_MS = 24 * 60 * 60 * 1000

export const LISTS = [
  {
    name: 'easylist',
    url: 'https://easylist.to/easylist/easylist.txt',
    license: 'GPL-3.0 / CC BY-SA 3.0',
  },
  {
    name: 'easyprivacy',
    url: 'https://easylist.to/easylist/easyprivacy.txt',
    license: 'GPL-3.0 / CC BY-SA 3.0',
  },
  {
    name: 'ublock-filters',
    url: 'https://ublockorigin.github.io/uAssets/filters/filters.txt',
    license: 'GPL-3.0',
  },
  {
    name: 'ublock-privacy',
    url: 'https://ublockorigin.github.io/uAssets/filters/privacy.txt',
    license: 'GPL-3.0',
  },
  {
    name: 'adguard-tracking',
    url: 'https://filters.adtidy.org/extension/ublock/filters/3.txt',
    license: 'GPL-3.0',
  },
]

/** Placeholders, never a real customer. `.com` keeps the party test exact. */
const PAGE = 'https://www.example.com/landing'
const FOREIGN_PAGE = 'https://www.customer-shop.com/landing'
const COLLECTOR_HOST = 'https://c.analytics.example.com'
/**
 * The config fetch carries a `tracking_write` key. The leak scan's allowlisted
 * fixture, so this file is not itself a finding.
 */
const SAMPLE_TRACKING_KEY = 'oa_pk_7f3a91c25be84d0fa1c6d2e5b8074391'

/** Every request the tracker makes from one placement. */
export function requestsFor(base, scriptPath, endpoints) {
  return [
    { name: 'script', url: base + scriptPath, type: 'script', method: 'get' },
    {
      name: 'events (fetch)',
      url: base + endpoints.events,
      type: 'xmlhttprequest',
      method: 'post',
    },
    { name: 'events (beacon)', url: base + endpoints.events, type: 'ping', method: 'post' },
    { name: 'heartbeat (beacon)', url: base + endpoints.heartbeat, type: 'ping', method: 'post' },
    {
      name: 'heartbeat (fetch)',
      url: base + endpoints.heartbeat,
      type: 'xmlhttprequest',
      method: 'post',
    },
    {
      name: 'config',
      url: `${base}${endpoints.config}?key=${SAMPLE_TRACKING_KEY}`,
      type: 'xmlhttprequest',
      method: 'get',
    },
  ]
}

export function placements({ TRACKER_ENDPOINTS, FIRST_PARTY_PROXY }) {
  const proxyBase = new URL(PAGE).origin + FIRST_PARTY_PROXY.defaultPrefix
  return [
    {
      name: 'third-party',
      page: FOREIGN_PAGE,
      requests: requestsFor(COLLECTOR_HOST, TRACKER_ENDPOINTS.script, TRACKER_ENDPOINTS),
    },
    {
      name: 'same-site',
      page: PAGE,
      requests: requestsFor(COLLECTOR_HOST, TRACKER_ENDPOINTS.script, TRACKER_ENDPOINTS),
    },
    {
      name: 'first-party',
      page: PAGE,
      requests: requestsFor(new URL(PAGE).origin, TRACKER_ENDPOINTS.script, TRACKER_ENDPOINTS),
    },
    {
      name: 'proxy',
      page: PAGE,
      requests: requestsFor(proxyBase, `/${FIRST_PARTY_PROXY.scriptName}`, TRACKER_ENDPOINTS),
    },
  ]
}

/**
 * A rule that names nothing: no literal, no regex — `*$ping,third-party`. It
 * blocks a request for what it is, not for what it is called.
 */
export function isNameless(rule) {
  return rule.literals.length === 0 && rule.regexSource !== undefined
}

/** Evaluate every placement. Pure: the caller supplies the engine. */
export function evaluate(engine, placementList) {
  const results = []
  for (const placement of placementList) {
    for (const request of placement.requests) {
      const verdict = engine.evaluate({ ...request, pageUrl: placement.page })
      results.push({
        placement: placement.name,
        request: request.name,
        url: request.url,
        type: request.type,
        blocked: verdict.blocked,
        rule: verdict.rule ? `${verdict.rule.raw}  [${verdict.rule.source}]` : null,
        exception: verdict.exception ? `${verdict.exception.raw}` : null,
        failing: verdict.blocked && !isNameless(verdict.rule),
      })
    }
  }
  return results
}

async function loadList(list, { offline }) {
  const file = join(CACHE_DIR, `${list.name}.txt`)
  let age = Infinity
  try {
    age = Date.now() - statSync(file).mtimeMs
  } catch {
    /* no cached copy */
  }

  if (!offline && age > MAX_AGE_MS) {
    try {
      const response = await fetch(list.url, {
        signal: AbortSignal.timeout(60_000),
        headers: { 'user-agent': 'blocklist-check (CI)' },
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const text = await response.text()
      // A list that came back as an error page would make every check pass.
      if (!/^\s*(?:\[|!)/.test(text) || text.length < 10_000) {
        throw new Error('the response is not a filter list')
      }
      mkdirSync(CACHE_DIR, { recursive: true })
      writeFileSync(file, text)
      return { text, fresh: true }
    } catch (error) {
      if (age === Infinity) {
        throw new Error(`${list.name}: fetch failed (${error.message}) and no cached copy exists`)
      }
      console.warn(
        `[blocklist] ${list.name}: fetch failed (${error.message}); using the cached copy`,
      )
    }
  }
  if (age === Infinity) throw new Error(`${list.name}: no cached copy (run without --offline)`)
  return { text: readFileSync(file, 'utf8'), fresh: false }
}

function versionOf(text) {
  return (
    /^!\s*(?:Version|Last modified|TimeUpdated):\s*(.+)$/im.exec(text)?.[1]?.trim() ?? 'unknown'
  )
}

async function main(argv) {
  const offline = argv.includes('--offline')
  const all = argv.includes('--all')
  const jsonIndex = argv.indexOf('--json')
  const jsonOut = jsonIndex === -1 ? null : argv[jsonIndex + 1]

  const contract = await import(
    pathToFileURL(join(ROOT, 'packages', 'contracts', 'src', 'first-party-proxy.ts')).href
  )

  const parsed = []
  for (const list of LISTS) {
    const { text } = await loadList(list, { offline })
    const result = parseList(text, list.name)
    const skipped = [...result.unsupported.values()].reduce((sum, count) => sum + count, 0)
    console.log(
      `[blocklist] ${list.name.padEnd(17)} ${String(result.rules.length).padStart(7)} network rules` +
        `  (${skipped} skipped: options that never block on their own)  version ${versionOf(text)}`,
    )
    parsed.push(result)
  }
  const engine = createEngine(parsed)
  const results = evaluate(engine, placements(contract))

  console.log('')
  for (const result of results) {
    if (!all && !result.blocked) continue
    const verdict = result.failing ? 'BLOCKED' : result.blocked ? 'blocked*' : 'ok'
    console.log(
      `${verdict.padEnd(9)} ${result.placement.padEnd(12)} ${result.request.padEnd(19)} ${result.url}` +
        (result.rule ? `\n          by ${result.rule}` : ''),
    )
  }
  const allowed = results.filter((result) => result.blocked && !result.failing)
  const failing = results.filter((result) => result.failing)
  console.log(
    `\n[blocklist] ${results.length} requests evaluated, ${failing.length} blocked by a name of ours,` +
      ` ${allowed.length} blocked by a rule that names nothing (blocked*, allowed)`,
  )

  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(results, null, 2) + '\n')

  if (failing.length > 0) {
    console.error(
      '\n[blocklist] A path, host or script name the tracker uses matches a generic blocking rule.\n' +
        'Rename it (keeping the old one as an alias), or serve it from a name the lists do not match.\n' +
        'See packages/contracts/src/first-party-proxy.ts.',
    )
    process.exit(1)
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`[blocklist] ${error.message}`)
    process.exit(1)
  })
}
