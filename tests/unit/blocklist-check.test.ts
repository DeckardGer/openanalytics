import { FIRST_PARTY_PROXY, TRACKER_ENDPOINTS } from '@openanalytics/contracts'
import { describe, expect, it } from 'vitest'
import { evaluate, placements } from '../../scripts/blocklist-check.mjs'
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

  it('evaluates every request in every placement', () => {
    const results = evaluate(engineOf(), placements(contract))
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
    const results = evaluate(engineOf('/umami.js'), placements(renamed))
    expect(results.filter((result) => result.failing).map((result) => result.placement)).toEqual([
      'proxy',
    ])
  })

  it('reports, without failing on, a rule that names nothing', () => {
    const results = evaluate(engineOf('*$ping,third-party'), placements(contract))
    const hits = results.filter((result) => result.blocked)
    expect(hits.map((hit) => `${hit.placement} ${hit.request}`)).toEqual([
      'third-party events (beacon)',
      'third-party heartbeat (beacon)',
    ])
    expect(hits.every((hit) => !hit.failing)).toBe(true)
  })
})
