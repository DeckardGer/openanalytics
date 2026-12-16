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

/** `a.com|~b.a.com` → a decision for one hostname, or `null` for "no list". */
function parseDomainList(value) {
  const include = []
  const exclude = []
  for (const raw of value.split('|')) {
    const entry = raw.trim().toLowerCase()
    if (entry === '') continue
    // A regex domain entry (uBO) cannot be one of our hostnames by accident;
    // treating it as non-matching keeps the rule's other entries meaningful.
    if (entry.startsWith('/') || entry.startsWith('~/')) continue
    if (entry.startsWith('~')) exclude.push(entry.slice(1))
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
 * Split a rule line into `{ pattern, options }`. The options are everything
 * after the last `$` that is not inside a `/regex/` pattern.
 */
function splitOptions(line) {
  // ABP's rule: a pattern that starts and ends with `/` is a regular
  // expression. `/matomo.js$domain=…` starts with one and is not.
  if (line.startsWith('/') && line.length > 2) {
    if (line.endsWith('/')) return { pattern: line, options: '' }
    const close = line.lastIndexOf('/$')
    if (close > 0) return { pattern: line.slice(0, close + 1), options: line.slice(close + 2) }
  }
  const dollar = line.lastIndexOf('$')
  if (dollar <= 0) return { pattern: line, options: '' }
  return { pattern: line.slice(0, dollar), options: line.slice(dollar + 1) }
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
      if (name === 'domain' || name === 'from') {
        rule.domains = parseDomainList(value)
        continue
      }
      if (name === 'to') {
        rule.to = parseDomainList(value)
        continue
      }
      if (name === 'denyallow') {
        rule.denyallow = parseDomainList(value)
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
 * A compiled engine over one or more lists. `badfilter` rules remove the rule
 * they name, as in uBlock Origin and AdGuard.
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
     * `{ blocked, rule, exception }`: the first blocking rule that matched,
     * and the exception that overrode it, if any.
     */
    evaluate(request) {
      const prepared = prepareRequest(request)
      const matched = blocks.filter((rule) => ruleMatches(rule, prepared))
      if (matched.length === 0) return { blocked: false, rule: null, exception: null }

      const importantBlock = matched.find((rule) => rule.important)
      const matchedExceptions = exceptions.filter((rule) => ruleMatches(rule, prepared))
      const importantException = matchedExceptions.find((rule) => rule.important)

      if (importantBlock && !importantException) {
        return { blocked: true, rule: importantBlock, exception: null }
      }
      const exception = importantException ?? matchedExceptions[0] ?? null
      if (exception) return { blocked: false, rule: matched[0], exception }
      return { blocked: true, rule: matched[0], exception: null }
    },
  }
}
