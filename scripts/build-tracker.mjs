#!/usr/bin/env node
/**
 * Builds the browser tracker bundle and enforces its size budget.
 *
 * Docs snapshot 04, Milestone 4 item 10. The tracker executes on customers'
 * sites, so its size is not our cost — it is theirs, paid on every page load by
 * every visitor. A budget that is only measured in review is not a budget, so it
 * is measured here and enforced in CI.
 *
 * The number and its justification are in
 * `docs/adr/0008-milestone-4-tracker-and-event-contract.md`. It is an
 * engineering budget, not a `GATE` value: raising it is an ADR edit with a
 * measurement, not a product decision.
 *
 * esbuild is a dev dependency. The bundle itself stays dependency-free — that is
 * enforced separately by `pnpm run boundaries`.
 */
import { gzipSync } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { spreadInOptionalChain } from './tracker-syntax.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ENTRY = join(ROOT, 'apps', 'tracker', 'src', 'browser.ts')
const OUT_DIR = join(ROOT, 'apps', 'tracker', 'bundle')
const OUT_FILE = join(OUT_DIR, 'oa.js')

/**
 * Gzipped bytes. The number a visitor's connection actually transfers.
 *
 * Raised from 9,216 by ADR-0064, which measured 9,404 after three changes: the
 * linking gate (+186 B), strict storage mode (+55 B) and the site's
 * attributed-revenue flag (+37 B). The new number is not the measurement — it is
 * the measurement plus room to work in, which is what a budget has to be if the
 * next change is to be a decision rather than an emergency.
 *
 * Raised again from 9,728 by ADR-0081 D1, which measured **9,769 B gzipped**
 * (from 9,304) — the host check, the wording of the one console line it writes,
 * and the allowlist it reads. 41 bytes over, against a budget with no room in
 * it, which is the same way the previous raise arrived. The justification for
 * each number lives in ADR-0008's size-budget section.
 *
 * Cookie visitor identity then took the bundle to 10,198 B, 42 bytes under.
 * A size pass in 2026-12 brought it back to **9,691 B** with no change in
 * behaviour, wire format or browser targets — native `?.` (see `supported`
 * below), more internal names mangled, and smaller spellings of the same code;
 * the commits list each change and what it saved. The budget was not lowered
 * to meet it: the room is for the features still queued behind it.
 *
 * Raised from 10,240 for 0.12.0, which measured **10,262 B** after outbound
 * links, scroll goals, checkout linking, and the round of fixes before release
 * (consent gating checkout capture, scroll timers, scroll work per frame). The
 * new number is that measurement plus room to work in, as above.
 *
 * Measure on the Node version in `.nvmrc`. gzip output is Node's zlib, and a
 * newer Node compresses this bundle about 40 bytes smaller, which is enough to
 * pass locally and fail in CI.
 */
export const GZIP_BUDGET_BYTES = 10_752

/**
 * Uncompressed bytes. Bounds parse and compile cost, which gzip hides.
 *
 * Deliberately not raised alongside the gzip budget in 2026-09: ADR-0081 took
 * raw to 24,811 B, which still fits. It fits with **789 bytes to spare**, so the
 * next change to this bundle meets this ceiling before it meets the other one.
 *
 * After cookie visitor identity (24,820 B) and the 2026-12 size pass it is
 * **23,074 B**, 2,526 bytes under; gzip is again the ceiling met first.
 */
export const RAW_BUDGET_BYTES = 25_600

/**
 * The first line of the served bundle. The tracker is MIT while the rest of the
 * product is AGPL-3.0 (`apps/tracker/LICENSE`), and the file a site owner's
 * visitors download is the one place that fact has to be readable without
 * opening the repository. `legalComments: 'none'` strips every comment the
 * sources carry, so this is the only comment the bundle has, and it is added
 * after minification. The `!` keeps it through any minifier a customer runs
 * over their own assets.
 */
export const TRACKER_BANNER =
  '/*! OpenAnalytics tracker. MIT licensed: github.com/OpenLabs-so/openanalytics/blob/main/apps/tracker/LICENSE */'

const result = await build({
  entryPoints: [ENTRY],
  outfile: OUT_FILE,
  bundle: true,
  minify: true,
  // Only names internal to this IIFE. Never mangle wire/storage fields,
  // DOM properties, tracker methods, track options or public config patches.
  //
  // A name here is renamed on *every* object it is read from, browser objects
  // included, so it must also be a name no module will ever read off a DOM or
  // built-in object. That is why short common names (`start`, `size`, `send`,
  // `current`, `pending`) are left alone even though the tracker's own uses of
  // them are internal: `new Set().size` or `xhr.send` in a future module would
  // break silently, and nothing would catch it before a customer did.
  mangleProps:
    /^(?:trackingKey|collectorUrl|setIntervalImpl|clearIntervalImpl|fetchImpl|beaconImpl|intervalSeconds|onRouteChange|mayCollect|setConsent|privacyPolicy|respectGpc|respectDnt|requireConsent|newActionId|sendHeartbeat|visitorId|onPageView|onError|ruleId|randomBytes|waiting|blocked|transient|signals|enqueue|storage|emit|tracker|namespace|outcome|ignored|changed|sampling|report|collect|ping|restart|take|setPolicy|policy|immediate|beacon|gpc|dnt|schedule|rules|config|pageHost|outboundLinks|scrollDepth|autoPurchase|lookupOnly|expiresAt)$/,

  format: 'iife',
  // Wide enough for the browsers a customer's visitors actually use, without
  // dragging in transpiler helpers for syntax we do not write.
  target: ['es2020', 'chrome80', 'firefox78', 'safari14', 'edge88'],
  // esbuild dates `?.` to Chrome/Edge 91 and would otherwise rewrite every one
  // as `(_a = x) == null ? void 0 : _a.y`, which cost 932 raw and 295 gzipped
  // bytes in 2026-12. The date comes from one compat-table subtest, "spread
  // parameters after optional chaining" — `f?.(...a)`, `o?.m(...a)` — which V8
  // got wrong until 91. Every other form of `?.` works from Chrome 80, Firefox
  // 74 and Safari 13.1, all inside the targets above. So the tracker declares
  // the feature supported and `spreadInOptionalChain` (tracker-syntax.mjs) refuses a bundle
  // that contains the one form that is not.
  supported: { 'optional-chain': true },
  legalComments: 'none',
  banner: { js: TRACKER_BANNER },
  write: false,
})

const output = result.outputFiles[0]
if (!output) {
  console.error('[tracker] esbuild produced no output')
  process.exit(1)
}
if (!output.text.startsWith(TRACKER_BANNER)) {
  console.error('[tracker] the bundle does not open with its licence line')
  process.exit(1)
}
const spread = spreadInOptionalChain(output.text)
if (spread !== null) {
  console.error(
    `[tracker] spread arguments in an optional chain break Chrome/Edge 80-90: ${spread}\n` +
      'Call through a plain reference instead (see `supported` in scripts/build-tracker.mjs).',
  )
  process.exit(1)
}

mkdirSync(OUT_DIR, { recursive: true })
writeFileSync(OUT_FILE, output.contents)

const raw = output.contents.byteLength
const gzip = gzipSync(output.contents, { level: 9 }).byteLength

const format = (bytes) => `${(bytes / 1024).toFixed(2)} KiB (${bytes} B)`
const percent = (used, budget) => `${((used / budget) * 100).toFixed(0)}%`

console.log(
  `[tracker] bundle   ${format(raw)}  of ${format(RAW_BUDGET_BYTES)}  ${percent(raw, RAW_BUDGET_BYTES)}`,
)
console.log(
  `[tracker] gzipped  ${format(gzip)}  of ${format(GZIP_BUDGET_BYTES)}  ${percent(gzip, GZIP_BUDGET_BYTES)}`,
)

const failures = []
if (gzip > GZIP_BUDGET_BYTES) {
  failures.push(`gzipped bundle is ${format(gzip)}, over the ${format(GZIP_BUDGET_BYTES)} budget`)
}
if (raw > RAW_BUDGET_BYTES) {
  failures.push(`raw bundle is ${format(raw)}, over the ${format(RAW_BUDGET_BYTES)} budget`)
}

if (failures.length > 0) {
  console.error('\n[tracker] size budget exceeded:')
  for (const failure of failures) console.error(`  - ${failure}`)
  console.error(
    '\nEither make it smaller or raise the budget in scripts/build-tracker.mjs and\n' +
      'justify the new number in docs/adr/0008-milestone-4-tracker-and-event-contract.md.',
  )
  process.exit(1)
}

console.log('[tracker] within budget')
