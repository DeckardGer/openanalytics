#!/usr/bin/env node
/**
 * Would a content blocker stop the tracker? A compatibility smoke test against
 * the real lists.
 *
 * Blockers stop analytics two ways: by the host a request goes to (lists of
 * known tracker domains) and by generic patterns on hosts, paths and script
 * names (`/umami.js`, `/collector/v1/event`, `*$ping,third-party`). The first
 * is what the first-party proxy exists to step around; the second is something
 * a path or file name of ours could walk into at any time, and nobody would
 * find out until a customer's numbers dropped. This script finds the obvious
 * cases first.
 *
 * It evaluates every URL the tracker requests — the script, the event batch,
 * the heartbeat and the config fetch, each with the request type the browser
 * gives it — in four placements:
 *
 *   third-party   the collector on its own domain, the page on another
 *                 (the hosted service; a self-host serving several domains)
 *   same-site     the collector on a subdomain of the page's own domain
 *   first-party   the collector paths at the page origin's root
 *   proxy         the default first-party proxy: `/_o/s.js`, `/_o/v1/…`
 *
 * against each **list set** in `LIST_SETS` — the lists one blocker loads
 * together. Each set is its own engine: an exception in one family's list
 * lifts a block only where a blocker actually loads both, never across
 * families no blocker combines.
 *
 * **The build fails when any surviving rule that names something of ours
 * applies, in any set.** Every block rule that matches is weighed, not only the
 * first: a generic rule matching first must not hide a named one behind it. A
 * block by a rule that names nothing — EasyPrivacy's `*$ping,third-party`,
 * which drops every cross-site `sendBeacon` whatever its URL — is reported and
 * allowed: no path or file name can change it, and serving through the proxy
 * is the answer.
 *
 * ## What it is not
 *
 * A smoke test, not a guarantee. The matcher (`blocklist-matcher.mjs`)
 * implements the subset of filter syntax that decides a network block and
 * skips, and counts, what it does not model; the sets are the subset of each
 * blocker's defaults fetched here; cosmetic, scriptlet and DNS-level blocking
 * are out of scope; and a list can add a rule tomorrow. A green run says no
 * rule in these lists, as this matcher reads them, blocks a name of ours
 * today. It is a reason to rename a path before a customer notices, not proof
 * that no blocker anywhere stops the tracker.
 *
 * The paths come from `packages/contracts/src/first-party-proxy.ts`, the same
 * constants the dashboard prints its snippets from, and
 * `tests/tracker/first-party-proxy-boot.test.ts` holds the tracker to them.
 *
 * ## The lists
 *
 * Fetched at run time and cached under `.cache/blocklists/` (gitignored), not
 * vendored: they change daily, are several megabytes, and are other projects'
 * work under their own licences — GPL-3.0 / CC BY-SA 3.0 (EasyList), GPL-3.0
 * (uBlock Origin, AdGuard). Each cached copy is the list exactly as served, its
 * own header and licence notice intact, and a `NOTICE` beside them names each
 * list's source and licence. CI restores the cache with `actions/cache`, so a
 * list host being down falls back to the last copy rather than failing an
 * unrelated pull request; with no copy at all the run fails, because a check
 * that silently evaluated nothing would pass forever.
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

/**
 * The lists each blocker loads together, as far as this check fetches them.
 * Exceptions apply within a set and never across sets. Each set is a subset of
 * that blocker's defaults (uBlock Origin also ships its unbreak, badware and
 * quick-fix lists, and AdGuard its base filter), so a set can only block more
 * here than in the real extension, never less, through a missing list.
 */
export const LIST_SETS = [
  {
    name: 'uBlock Origin defaults',
    lists: ['easylist', 'easyprivacy', 'ublock-filters', 'ublock-privacy'],
  },
  // Adblock Plus, and the many blockers that take EasyList and EasyPrivacy alone.
  { name: 'EasyList + EasyPrivacy', lists: ['easylist', 'easyprivacy'] },
  { name: 'AdGuard Tracking Protection', lists: ['adguard-tracking'] },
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

/**
 * Evaluate every placement against every list set. Pure: the caller supplies
 * one engine per set, as `{ name, engine }`.
 *
 * A request fails when, in any set, a rule that names something survives the
 * set's exceptions — every surviving rule is weighed, so the order rules sit
 * in a list cannot decide it.
 */
export function evaluate(engines, placementList) {
  const results = []
  for (const placement of placementList) {
    for (const request of placement.requests) {
      const sets = []
      const failingSets = []
      const rules = new Set()
      for (const { name, engine } of engines) {
        const verdict = engine.evaluate({ ...request, pageUrl: placement.page })
        if (!verdict.blocked) continue
        sets.push(name)
        for (const rule of verdict.surviving) rules.add(`${rule.raw}  [${rule.source}]`)
        if (verdict.surviving.some((rule) => !isNameless(rule))) failingSets.push(name)
      }
      results.push({
        placement: placement.name,
        request: request.name,
        url: request.url,
        type: request.type,
        blocked: sets.length > 0,
        sets,
        failingSets,
        rules: [...rules].sort(),
        failing: failingSets.length > 0,
      })
    }
  }
  return results
}

/** Beside the cached lists: where each came from, and under which licence. */
function writeNotice() {
  mkdirSync(CACHE_DIR, { recursive: true })
  writeFileSync(
    join(CACHE_DIR, 'NOTICE'),
    [
      'Filter lists downloaded by scripts/blocklist-check.mjs, cached unmodified',
      'with their own headers and licence notices. Not part of OpenAnalytics and',
      "never committed; each remains its authors' work under its own licence.",
      '',
      ...LISTS.map((list) => `${list.name}.txt  ${list.url}  (${list.license})`),
      '',
    ].join('\n'),
  )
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
      // Exactly as served: the list's own header carries its licence.
      writeNotice()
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

  const parsed = new Map()
  for (const list of LISTS) {
    const { text } = await loadList(list, { offline })
    const result = parseList(text, list.name)
    const skipped = [...result.unsupported.values()].reduce((sum, count) => sum + count, 0)
    console.log(
      `[blocklist] ${list.name.padEnd(17)} ${String(result.rules.length).padStart(7)} network rules` +
        `  (${skipped} skipped: options that never block on their own)  version ${versionOf(text)}`,
    )
    parsed.set(list.name, result)
  }
  const engines = LIST_SETS.map((set) => ({
    name: set.name,
    engine: createEngine(set.lists.map((name) => parsed.get(name))),
  }))
  const results = evaluate(engines, placements(contract))

  console.log('')
  for (const result of results) {
    if (!all && !result.blocked) continue
    const verdict = result.failing ? 'BLOCKED' : result.blocked ? 'blocked*' : 'ok'
    console.log(
      `${verdict.padEnd(9)} ${result.placement.padEnd(12)} ${result.request.padEnd(19)} ${result.url}` +
        (result.blocked ? `\n          in ${result.sets.join('; ')}` : '') +
        result.rules.map((rule) => `\n          by ${rule}`).join(''),
    )
  }
  const allowed = results.filter((result) => result.blocked && !result.failing)
  const failing = results.filter((result) => result.failing)
  console.log(
    `\n[blocklist] ${results.length} requests evaluated, ${failing.length} blocked by a name of ours,` +
      ` ${allowed.length} blocked by a rule that names nothing (blocked*, allowed),` +
      ` across ${LIST_SETS.length} list sets. A smoke test: see the header of this script.`,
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
