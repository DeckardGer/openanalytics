/**
 * A minimal, dependency-free matcher for the network half of the Adblock Plus
 * filter syntax, as EasyList, EasyPrivacy, uBlock Origin's lists and AdGuard's
 * lists write it.
 *
 * It exists for one job — telling `scripts/blocklist-check.mjs` whether a URL
 * the tracker requests would be blocked — so it implements the part of the
 * syntax that decides that and refuses the rest:
 *
 * - patterns: `||host` anchors, `|` start/end anchors, `^` separators, `*`
 *   wildcards, plain substrings and `/regex/` rules;
 * - exceptions (`@@`) and `important`, which beats a non-important exception;
 * - options: party (`third-party`/`3p`, `first-party`/`1p`, their `~`
 *   negations, `strict1p`/`strict3p`), resource types and their negations,
 *   `domain=`/`from=`, `to=`, `denyallow=`, `method=`, `match-case`, and
 *   `badfilter`;
 * - `redirect=`/`rewrite=`/`empty`/`mp4` count as blocking (the request does
 *   not reach the server either way).
 *
 * A rule carrying any option it does not model — `removeparam`, `csp`,
 * `header=`, `redirect-rule` and the like, none of which stop a request on its
 * own — is skipped rather than guessed at, and counted, so the report can say
 * how much of each list it actually evaluated. Cosmetic rules are skipped
 * outright: they hide elements and never touch a request.
 *
 * What it deliberately does not do is the Public Suffix List. "Third party"
 * compares registrable domains, and this matcher takes the last two labels of
 * each hostname as that. The check only evaluates hostnames it chose itself,
 * all under single-label public suffixes, so that is exact for every input it
 * is given; it is not a general-purpose matcher and says so here.
 */

const RESOURCE_TYPES = new Map([
  ['script', 'script'],
  ['xmlhttprequest', 'xmlhttprequest'],
  ['xhr', 'xmlhttprequest'],
  ['ping', 'ping'],
  ['beacon', 'ping'],
  ['image', 'image'],
  ['stylesheet', 'stylesheet'],
  ['css', 'stylesheet'],
  ['subdocument', 'subdocument'],
  ['frame', 'subdocument'],
  ['media', 'media'],
  ['font', 'font'],
  ['object', 'object'],
  ['other', 'other'],
  ['websocket', 'websocket'],
  ['webrtc', 'webrtc'],
  ['document', 'document'],
  ['doc', 'document'],
  ['popup', 'popup'],
  ['object-subrequest', 'object'],
])

/** Options that change nothing about whether a matching request is blocked. */
const NEUTRAL_OPTIONS = new Set(['important', 'match-case', 'all', 'badfilter', 'empty', 'mp4'])

/** Options that only ever turn a block into something else, or nothing. */
const BLOCKING_VALUE_OPTIONS = new Set(['redirect', 'rewrite'])

const PARTY_OPTIONS = new Map([
  ['third-party', { thirdParty: true }],
  ['3p', { thirdParty: true }],
  ['~first-party', { thirdParty: true }],
  ['~1p', { thirdParty: true }],
  ['first-party', { thirdParty: false }],
  ['1p', { thirdParty: false }],
  ['~third-party', { thirdParty: false }],
  ['~3p', { thirdParty: false }],
  ['strict1p', { strict: 'first' }],
  ['strict3p', { strict: 'third' }],
])

/** The registrable-domain approximation described above. */
export function siteOf(hostname) {
  return hostname.toLowerCase().split('.').slice(-2).join('.')
}

function hostMatches(hostname, entry) {
  if (entry instanceof RegExp) return entry.test(hostname)
  if (entry.endsWith('.*')) {
    // `example.*`: any public suffix. With the two-label approximation that is
    // "the label before the suffix is `example`".
    const stem = entry.slice(0, -2)
    const labels = hostname.split('.')
    const stemLabels = stem.split('.')
    for (let i = 0; i + stemLabels.length < labels.length; i++) {
      if (labels.slice(i, i + stemLabels.length).join('.') === stem) return true
    }
    return false
  }
  return hostname === entry || hostname.endsWith('.' + entry)
}

/**
 * Split `a.com|~/re|gex/|b.com` into its entries. A uBO regex entry runs from
 * its opening `/` to the `/` that ends the entry, so a `|` inside it is part
 * of the regex, not a separator.
 */
function splitDomainEntries(value) {
  const entries = []
  let index = 0
  while (index < value.length) {
    const negated = value[index] === '~'
    const start = negated ? index + 1 : index
    let end
    if (value[start] === '/') {
      end = start + 1
      while (end < value.length) {
        if (value[end] === '\\') {
          end += 2
          continue
        }
        if (value[end] === '/' && (end + 1 === value.length || value[end + 1] === '|')) break
        end += 1
      }
      end += 1
    } else {
      end = value.indexOf('|', start)
      if (end === -1) end = value.length
    }
    entries.push({ negated, text: value.slice(start, end).trim() })
    index = end + 1
  }
  return entries
}

/**
 * `a.com|~b.a.com|/regex/` → include and exclude lists, or `null` when a regex
 * entry does not compile. A regex entry (uBO) is kept and tested against the
 * hostname: dropping it would leave a rule with no include list, which reads as
 * "every domain" and makes the rule broader than its list wrote it.
 */
function parseDomainList(value) {
  const include = []
  const exclude = []
  for (const { negated, text } of splitDomainEntries(value)) {
    if (text === '') continue
    let entry = text.toLowerCase()
    if (text.length > 2 && text.startsWith('/') && text.endsWith('/')) {
      try {
        entry = new RegExp(text.slice(1, -1), 'i')
      } catch {
        return null
      }
    }
    if (negated) exclude.push(entry)
    else include.push(entry)
  }
  return { include, exclude }
}

function domainListAllows(list, hostname) {
  if (list.exclude.some((entry) => hostMatches(hostname, entry))) return false
  if (list.include.length === 0) return true
  return list.include.some((entry) => hostMatches(hostname, entry))
}

function escapeRegex(text) {
  return text.replace(/[.+?${}()[\]\\/]/g, '\\$&')
}

/**
 * Compile an ABP pattern to a RegExp source, and collect the literal runs
 * a URL must contain for the pattern to have any chance of matching — a cheap
 * pre-filter, because the lists hold hundreds of thousands of rules and almost
 * none of them are about our URLs.
 */
function compilePattern(pattern) {
  let source = ''
  let rest = pattern

  if (rest.startsWith('||')) {
    source += '^[a-z][a-z0-9+.-]*:\\/\\/(?:[^/?#]*\\.)?'
    rest = rest.slice(2)
  } else if (rest.startsWith('|')) {
    source += '^'
    rest = rest.slice(1)
  }

  let endAnchor = false
  if (rest.endsWith('|')) {
    endAnchor = true
    rest = rest.slice(0, -1)
  }

  for (const char of rest) {
    if (char === '*') source += '.*'
    else if (char === '^') source += '(?:[^\\w\\-.%]|$)'
    else if (char === '|') source += '\\|'
    else source += escapeRegex(char)
  }
  if (endAnchor) source += '$'

  const literals = rest.split(/[*^|]/).filter((part) => part.length > 0)
  return { source, literals }
}

/**
 * Split a rule line into `{ pattern, options }`.
 *
 * The options start at the first `$` that is followed by an option name.
 * Neither "the last `$`" nor "a line that starts and ends with `/` is a regex"
 * survives uBO's regex domains: `/s.js$domain=/^(?:a|b)\.com$/` has a `$`
 * inside its option value and ends with `/`, and is a path rule with options.
 * A `$` inside a regex pattern (`/events$/$xhr`) is followed by `/`, not a
 * name, so it is passed over.
 */
const OPTIONS_ANCHOR = /^~?[a-z0-9][a-z0-9_-]*(?:=|,|$)/i

function splitOptions(line) {
  for (let dollar = line.indexOf('$'); dollar !== -1; dollar = line.indexOf('$', dollar + 1)) {
    if (OPTIONS_ANCHOR.test(line.slice(dollar + 1))) {
      return { pattern: line.slice(0, dollar), options: line.slice(dollar + 1) }
    }
  }
  return { pattern: line, options: '' }
}

/** True for a line that can never affect a network request. */
function isCosmeticOrMeta(line) {
  if (line === '' || line.startsWith('!') || line.startsWith('[')) return true
  if (line.startsWith('#') && !line.startsWith('#@')) return true // hosts-file comment
  return /#[@?$%]*#|#@?\$\?#|\$\$|\$@\$|#@?%#/.test(line)
}

const HOSTNAME_ONLY = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i

/**
 * Parse one line. Returns a rule, `null` for a line that is not a network rule,
 * or `{ unsupported: reason }` for a network rule this matcher declines to
 * evaluate.
 */
export function parseRule(text, source = '') {
  const line = text.trim()
  if (isCosmeticOrMeta(line)) return null

  let body = line
  const exception = body.startsWith('@@')
  if (exception) body = body.slice(2)

  // A hosts-file line (`0.0.0.0 example.com`) is a domain block.
  const hosts = /^(?:0\.0\.0\.0|127\.0\.0\.1)\s+(\S+)$/.exec(body)
  if (hosts) body = `||${hosts[1]}^`

  const { pattern: rawPattern, options: rawOptions } = splitOptions(body)

  const rule = {
    raw: line,
    source,
    exception,
    important: false,
    matchCase: false,
    badfilter: false,
    party: null,
    strict: null,
    types: null,
    negatedTypes: null,
    domains: null,
    to: null,
    denyallow: null,
    methods: null,
  }

  if (rawOptions !== '') {
    for (const option of rawOptions.split(',')) {
      const trimmed = option.trim()
      if (trimmed === '') continue
      const eq = trimmed.indexOf('=')
      const name = (eq === -1 ? trimmed : trimmed.slice(0, eq)).toLowerCase()
      const value = eq === -1 ? '' : trimmed.slice(eq + 1)

      if (PARTY_OPTIONS.has(name)) {
        const party = PARTY_OPTIONS.get(name)
        if (party.strict) rule.strict = party.strict
        else rule.party = party.thirdParty ? 'third' : 'first'
        continue
      }
      if (name === 'important') rule.important = true
      if (name === 'match-case') rule.matchCase = true
      if (name === 'badfilter') rule.badfilter = true
      if (NEUTRAL_OPTIONS.has(name)) continue
      if (BLOCKING_VALUE_OPTIONS.has(name)) continue

      const negated = name.startsWith('~')
      const typeName = negated ? name.slice(1) : name
      if (RESOURCE_TYPES.has(typeName) && value === '') {
        const type = RESOURCE_TYPES.get(typeName)
        if (negated) (rule.negatedTypes ??= new Set()).add(type)
        else (rule.types ??= new Set()).add(type)
        continue
      }
      if (name === 'domain' || name === 'from' || name === 'to' || name === 'denyallow') {
        const list = parseDomainList(value)
        if (list === null) return { unsupported: 'invalid-domain-regex' }
        if (name === 'to') rule.to = list
        else if (name === 'denyallow') rule.denyallow = list
        else rule.domains = list
        continue
      }
      if (name === 'method') {
        rule.methods = parseDomainList(value) // same `a|~b` shape
        continue
      }
      return { unsupported: name }
    }
  }

  // An exception scoped to page-level behaviour (`$document`, `$elemhide`)
  // never applies to a subresource; the type loop above already rejected the
  // hiding options, and a `$document` exception is kept and simply never
  // matches the request types the check asks about.

  let pattern = rawPattern
  if (!exception && HOSTNAME_ONLY.test(pattern) && !/[|*^/]/.test(pattern)) {
    // uBlock Origin reads a bare hostname as a domain block.
    pattern = `||${pattern}^`
  }

  if (pattern.length > 2 && pattern.startsWith('/') && pattern.endsWith('/')) {
    try {
      rule.regex = new RegExp(pattern.slice(1, -1), rule.matchCase ? '' : 'i')
    } catch {
      return { unsupported: 'invalid-regex' }
    }
    rule.literals = []
  } else {
    const { source: regexSource, literals } = compilePattern(pattern === '' ? '*' : pattern)
    rule.regexSource = regexSource
    rule.literals = rule.matchCase ? literals : literals.map((part) => part.toLowerCase())
  }
  rule.key = `${exception ? '@@' : ''}${rawPattern}$${normalizeOptions(rawOptions)}`
  return rule
}

function normalizeOptions(options) {
  return options
    .split(',')
    .map((option) => option.trim().toLowerCase())
    .filter((option) => option !== '' && option !== 'badfilter')
    .sort()
    .join(',')
}

function ruleRegex(rule) {
  if (rule.regex) return rule.regex
  rule.regex = new RegExp(rule.regexSource, rule.matchCase ? '' : 'i')
  return rule.regex
}

/**
 * Everything about a request the rules ask, computed once rather than once per
 * rule. `request` is `{ url, type, pageUrl, method }`, with `type` one of the
 * resource types above.
 */
export function prepareRequest(request) {
  const hostname = new URL(request.url).hostname.toLowerCase()
  const pageHost = new URL(request.pageUrl).hostname.toLowerCase()
  return {
    url: request.url,
    lower: request.url.toLowerCase(),
    type: request.type,
    method: (request.method ?? 'get').toLowerCase(),
    hostname,
    pageHost,
    thirdParty: siteOf(hostname) !== siteOf(pageHost),
  }
}

/** Whether one rule applies to one prepared request. */
export function ruleMatches(rule, prepared) {
  // The literal pre-filter first: it rejects nearly every rule for nearly
  // every URL, and costs one substring search each.
  const haystack = rule.matchCase ? prepared.url : prepared.lower
  for (const literal of rule.literals) {
    if (!haystack.includes(literal)) return false
  }

  if (rule.types && !rule.types.has(prepared.type)) return false
  if (rule.negatedTypes && rule.negatedTypes.has(prepared.type)) return false
  // No type option: ABP applies a rule to every type except the page itself.
  if (!rule.types && (prepared.type === 'document' || prepared.type === 'popup')) return false

  const { hostname, pageHost } = prepared
  if (rule.party === 'third' && !prepared.thirdParty) return false
  if (rule.party === 'first' && prepared.thirdParty) return false
  if (rule.strict === 'first' && hostname !== pageHost) return false
  if (rule.strict === 'third' && hostname === pageHost) return false

  if (rule.domains && !domainListAllows(rule.domains, pageHost)) return false
  if (rule.to && !domainListAllows(rule.to, hostname)) return false
  if (rule.denyallow && rule.denyallow.include.some((entry) => hostMatches(hostname, entry))) {
    return false
  }
  if (rule.methods && !domainListAllows(rule.methods, prepared.method)) return false

  return ruleRegex(rule).test(prepared.url)
}

/** Parse a whole list. */
export function parseList(text, source) {
  const rules = []
  const unsupported = new Map()
  for (const line of text.split(/\r?\n/)) {
    const rule = parseRule(line, source)
    if (rule === null) continue
    if ('unsupported' in rule) {
      unsupported.set(rule.unsupported, (unsupported.get(rule.unsupported) ?? 0) + 1)
      continue
    }
    rules.push(rule)
  }
  return { rules, unsupported }
}

/**
 * A compiled engine over the lists one blocker loads together. `badfilter`
 * rules remove the rule they name, as in uBlock Origin and AdGuard, and an
 * exception lifts a block from any list in the same engine — so build one
 * engine per blocker configuration, never one over lists no blocker combines.
 */
export function createEngine(lists) {
  const all = lists.flatMap((list) => list.rules)
  const disabled = new Set(all.filter((rule) => rule.badfilter).map((rule) => rule.key))
  const live = all.filter((rule) => !rule.badfilter && !disabled.has(rule.key))
  const blocks = live.filter((rule) => !rule.exception)
  const exceptions = live.filter((rule) => rule.exception)

  return {
    size: live.length,
    /**
     * `{ blocked, surviving, matched, exception }`. `surviving` is every block
     * rule that still applies once exceptions are weighed — all of them, in no
     * particular order, so a caller judging *which* rules block cannot be
     * fooled by whichever happened to come first in a list. An exception lifts
     * every ordinary block; an `important` block survives it, and only an
     * `important` exception lifts that.
     */
    evaluate(request) {
      const prepared = prepareRequest(request)
      const matched = blocks.filter((rule) => ruleMatches(rule, prepared))
      if (matched.length === 0) {
        return { blocked: false, surviving: [], matched, exception: null }
      }

      const matchedExceptions = exceptions.filter((rule) => ruleMatches(rule, prepared))
      const importantException = matchedExceptions.find((rule) => rule.important) ?? null
      const exception = importantException ?? matchedExceptions[0] ?? null

      const surviving =
        importantException !== null
          ? []
          : exception !== null
            ? matched.filter((rule) => rule.important)
            : matched
      return { blocked: surviving.length > 0, surviving, matched, exception }
    },
  }
}
