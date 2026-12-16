import { FIRST_PARTY_PROXY, TRACKER_ENDPOINTS } from '@openanalytics/contracts'
import { describe, expect, it } from 'vitest'
import { LIST_SETS, evaluate, placements } from '../../scripts/blocklist-check.mjs'
import { createEngine, parseList, parseRule } from '../../scripts/blocklist-matcher.mjs'

/**
 * The blocklist check is only as good as its matcher, and a matcher that
 * matched nothing would pass every build. So each piece of filter syntax the
 * real lists rely on is pinned here against a rule copied from one of them,
 * in both directions.
 */

const PAGE = 'https://www.example.com/'
const engineOf = (...rules: string[]) => createEngine([parseList(rules.join('\n'), 'test')])
const blocked = (rules: string[], url: string, type = 'script', pageUrl = PAGE): boolean =>
  engineOf(...rules).evaluate({ url, type, pageUrl }).blocked

describe('the filter matcher', () => {
  it('matches a plain path substring', () => {
    expect(blocked(['/umami.js'], 'https://www.example.com/js/umami.js')).toBe(true)
    expect(blocked(['/umami.js'], 'https://www.example.com/js/umamix.js')).toBe(false)
  })

  it('reads a path rule that starts with a slash as a path, not a regex', () => {
    // EasyPrivacy: `/matomo.js$domain=~github.com`.
    expect(blocked(['/matomo.js$domain=~github.com'], 'https://www.example.com/matomo.js')).toBe(
      true,
    )
    expect(
      blocked(
        ['/matomo.js$domain=~github.com'],
        'https://x.com/matomo.js',
        'script',
        'https://github.com/',
      ),
    ).toBe(false)
  })

  it('anchors `||` at a hostname label boundary', () => {
    expect(blocked(['||plausible.io^'], 'https://plausible.io/js/script.js')).toBe(true)
    expect(blocked(['||plausible.io^'], 'https://cdn.plausible.io/js/script.js')).toBe(true)
    expect(blocked(['||plausible.io^'], 'https://notplausible.io/js/script.js')).toBe(false)
  })

  it('treats `^` as a separator and `|` as an end anchor', () => {
    expect(blocked(['://plausible.*/api/event|'], 'https://plausible.io/api/event', 'ping')).toBe(
      true,
    )
    expect(blocked(['://plausible.*/api/event|'], 'https://plausible.io/api/events', 'ping')).toBe(
      false,
    )
    expect(blocked(['/tracker^'], 'https://a.com/tracker?x=1', 'xmlhttprequest')).toBe(true)
    expect(blocked(['/tracker^'], 'https://a.com/trackers', 'xmlhttprequest')).toBe(false)
  })

  it('honours party and type options', () => {
    const rule = '*$ping,third-party'
    expect(blocked([rule], 'https://c.analytics.other.com/v1/events', 'ping')).toBe(true)
    expect(blocked([rule], 'https://c.analytics.other.com/v1/events', 'xmlhttprequest')).toBe(false)
    // Same registrable domain: first party, however deep the subdomain.
    expect(blocked([rule], 'https://c.analytics.example.com/v1/events', 'ping')).toBe(false)
    expect(blocked(['/x.js$~script'], 'https://a.com/x.js', 'script')).toBe(false)
    expect(blocked(['/x.js$~script'], 'https://a.com/x.js', 'image')).toBe(true)
  })

  it('lets an exception win, and `important` beat an exception', () => {
    expect(blocked(['/s.js', '@@||example.com/s.js'], 'https://www.example.com/s.js')).toBe(false)
    expect(
      blocked(['/s.js$important', '@@||example.com/s.js'], 'https://www.example.com/s.js'),
    ).toBe(true)
  })

  it('removes a rule a `badfilter` names', () => {
    expect(blocked(['/s.js$script', '/s.js$script,badfilter'], 'https://a.com/s.js')).toBe(false)
  })

  it('reports every block rule that survives, not only the first that matched', () => {
    // The nameless EasyPrivacy rule and a named one both match a beacon. In
    // either order, both are reported.
    for (const rules of [
      ['*$ping,third-party', '/v1/events$ping'],
      ['/v1/events$ping', '*$ping,third-party'],
    ]) {
      const verdict = engineOf(...rules).evaluate({
        url: 'https://c.analytics.other.com/v1/events',
        type: 'ping',
        pageUrl: PAGE,
      })
      expect(verdict.blocked).toBe(true)
      expect(verdict.surviving.map((rule) => rule.raw).sort()).toEqual(
        ['*$ping,third-party', '/v1/events$ping'].sort(),
      )
    }
  })

  it('lets an exception neutralise every ordinary block, and no important one', () => {
    const url = 'https://www.example.com/s.js'
    const verdict = engineOf('/s.js', '||example.com/s.js$important', '@@/s.js').evaluate({
      url,
      type: 'script',
      pageUrl: PAGE,
    })
    expect(verdict.blocked).toBe(true)
    expect(verdict.surviving.map((rule) => rule.raw)).toEqual(['||example.com/s.js$important'])

    const overridden = engineOf('/s.js$important', '@@/s.js$important').evaluate({
      url,
      type: 'script',
      pageUrl: PAGE,
    })
    expect(overridden.blocked).toBe(false)
    expect(overridden.surviving).toEqual([])
  })

  it('keeps a regex domain restriction, rather than reading it as "every domain"', () => {
    // uBO: `domain=/regex/`. Dropping the regex left the include list empty,
    // which made the rule apply on every page.
    const rule = '/s.js$domain=/^shop\\.other\\./'
    expect(blocked([rule], 'https://www.example.com/s.js')).toBe(false)
    expect(
      blocked([rule], 'https://shop.other.com/s.js', 'script', 'https://shop.other.com/'),
    ).toBe(true)
    // A `|` inside the regex is part of it, not a list separator.
    const alternation = '/s.js$domain=/^(?:www|shop)\\.example\\.com$/|~other.com'
    expect(blocked([alternation], 'https://www.example.com/s.js')).toBe(true)
    expect(
      blocked([alternation], 'https://x.example.com/s.js', 'script', 'https://x.example.com/'),
    ).toBe(false)
    // A negated regex excludes.
    expect(blocked(['/s.js$domain=~/^www\\./'], 'https://www.example.com/s.js')).toBe(false)
  })

  it('finds the options at the first `$` that starts an option, wherever else a `$` sits', () => {
    // A line that is only options: an empty pattern, every URL.
    expect(parseRule('$removeparam=utm_source')).toEqual({ unsupported: 'removeparam' })
    expect(parseRule('$csp=script-src none,domain=a.com')).toEqual({ unsupported: 'csp' })
    expect(blocked(['$xhr,domain=example.com'], 'https://x.com/a', 'xmlhttprequest')).toBe(true)
    // An option name may start with a digit.
    expect(blocked(['||tracker.com^$3p'], 'https://tracker.com/a.js')).toBe(true)
    // A `$` inside an option's own regex value is not where the options start.
    expect(parseRule('/x.js$script,header=etag:/^W\\/"[0-9a-f]{64}"$/')).toEqual({
      unsupported: 'header',
    })
  })

  it('reads regex rules', () => {
    expect(
      blocked(['/\\/v[0-9]\\/events$/$xhr'], 'https://a.com/v1/events', 'xmlhttprequest'),
    ).toBe(true)
  })

  it('skips cosmetic rules and rules whose only effect is not a block', () => {
    expect(parseRule('example.com##.ad')).toBeNull()
    expect(parseRule('##.ad')).toBeNull()
    expect(parseRule('! comment')).toBeNull()
    expect(parseRule('||example.com^$removeparam=utm_source')).toEqual({
      unsupported: 'removeparam',
    })
  })
})

describe('the blocklist check', () => {
  const contract = { TRACKER_ENDPOINTS, FIRST_PARTY_PROXY }
  /** One engine for one test list, as the check builds them per list set. */
  const enginesOf = (...rules: string[]) => [{ name: 'test', engine: engineOf(...rules) }]
  /** The check's own list sets, over lists given rule by rule. */
  const setsOver = (lists: Record<string, string[]>) =>
    LIST_SETS.map((set) => ({
      name: set.name,
      engine: createEngine(
        set.lists.map((name) => parseList((lists[name] ?? []).join('\n'), name)),
      ),
    }))

  it('evaluates every request in every placement', () => {
    const results = evaluate(enginesOf(), placements(contract))
    expect(new Set(results.map((result) => result.placement))).toEqual(
      new Set(['third-party', 'same-site', 'first-party', 'proxy']),
    )
    const proxyUrls = results.filter((r) => r.placement === 'proxy').map((r) => r.url)
    expect(proxyUrls).toContain(`https://www.example.com/_o/s.js`)
    expect(proxyUrls).toContain(`https://www.example.com/_o${TRACKER_ENDPOINTS.events}`)
  })

  it('fails on a name a generic rule matches', () => {
    const renamed = {
      TRACKER_ENDPOINTS,
      FIRST_PARTY_PROXY: { ...FIRST_PARTY_PROXY, scriptName: 'umami.js' },
    }
    const results = evaluate(enginesOf('/umami.js'), placements(renamed))
    expect(results.filter((result) => result.failing).map((result) => result.placement)).toEqual([
      'proxy',
    ])
  })

  it('reports, without failing on, a rule that names nothing', () => {
    const results = evaluate(enginesOf('*$ping,third-party'), placements(contract))
    const hits = results.filter((result) => result.blocked)
    expect(hits.map((hit) => `${hit.placement} ${hit.request}`)).toEqual([
      'third-party events (beacon)',
      'third-party heartbeat (beacon)',
    ])
    expect(hits.every((hit) => !hit.failing)).toBe(true)
  })

  it('fails on a named rule a nameless one matched first, in either order', () => {
    for (const rules of [
      ['*$ping,third-party', '/v1/events$ping,third-party'],
      ['/v1/events$ping,third-party', '*$ping,third-party'],
    ]) {
      const failing = evaluate(enginesOf(...rules), placements(contract)).filter(
        (result) => result.failing,
      )
      expect(failing.map((hit) => `${hit.placement} ${hit.request}`)).toEqual([
        'third-party events (beacon)',
      ])
      expect(failing[0]?.rules).toContain('/v1/events$ping,third-party  [test]')
    }
  })

  it('judges each list set on its own: no family lifts a block of another', () => {
    // An AdGuard exception says nothing about what uBlock Origin or Adblock
    // Plus does with EasyPrivacy's rule.
    const results = evaluate(
      setsOver({
        easyprivacy: ['/_o/s.js$script'],
        'adguard-tracking': ['@@/_o/s.js$script'],
      }),
      placements(contract),
    )
    const script = results.find((r) => r.placement === 'proxy' && r.request === 'script')
    expect(script?.failing).toBe(true)
    expect(script?.sets).toEqual(
      expect.arrayContaining(['uBlock Origin defaults', 'EasyList + EasyPrivacy']),
    )
    expect(script?.sets).not.toContain('AdGuard Tracking Protection')
  })

  it('lets an exception lift a block inside the set that carries both', () => {
    // uBlock Origin loads EasyPrivacy and its own filters together, so its own
    // exception applies there — but not to a blocker that loads EasyPrivacy
    // without it.
    const results = evaluate(
      setsOver({
        easyprivacy: ['/_o/s.js$script'],
        'ublock-filters': ['@@/_o/s.js$script'],
      }),
      placements(contract),
    )
    const script = results.find((r) => r.placement === 'proxy' && r.request === 'script')
    expect(script?.sets).toEqual(['EasyList + EasyPrivacy'])
  })
})
