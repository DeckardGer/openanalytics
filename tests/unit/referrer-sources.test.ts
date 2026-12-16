import { readFileSync } from 'node:fs'
import { REFERRER_SOURCE_HOSTS, resolveReferrerSource } from '@openanalytics/contracts'
import { describe, expect, it } from 'vitest'

/**
 * The api folds revenue rows by source with the contract package's tables,
 * and the Sources card folds its rows with the web's own copy of them
 * (`apps/web/lib/referrers.ts`). Two lists that disagree would put a source
 * in one row on one card and in two on the other, so the web's entries are
 * read from its source here and every one must resolve alike in the
 * contract's. Read as text: the test build cannot compile the web's modules.
 */
describe('the referrer source tables', () => {
  const web = readFileSync(new URL('../../apps/web/lib/referrers.ts', import.meta.url), 'utf8')
  const entries = [
    ...web.matchAll(
      /"([a-z0-9.-]+\.[a-z]+)":\s*\{\s*name:\s*"([^"]+)",\s*domain:\s*"([^"]+)",?\s*\}/g,
    ),
    ...web.matchAll(
      /\["([a-z0-9.-]+\.[a-z]+)",\s*\{\s*name:\s*"([^"]+)",\s*domain:\s*"([^"]+)",?\s*\}\]/g,
    ),
  ].map(([, host, name, domain]) => ({ host: host as string, name, domain }))

  it('name the same hosts', () => {
    expect(entries.length).toBeGreaterThan(50)
    expect(new Set(entries.map((entry) => entry.host))).toEqual(new Set(REFERRER_SOURCE_HOSTS))
  })

  it('resolve every host and its subdomains to the same source', () => {
    for (const { host, name, domain } of entries) {
      expect(resolveReferrerSource(host), host).toEqual({ name, domain })
      expect(resolveReferrerSource(`www.${host}`), host).toEqual({ name, domain })
    }
    expect(resolveReferrerSource('l.facebook.com').name).toBe('Facebook')
    expect(resolveReferrerSource('old.reddit.com').name).toBe('Reddit')
    expect(resolveReferrerSource('www.unknown.example')).toEqual({
      name: 'unknown.example',
      domain: 'unknown.example',
    })
  })

  it('fold the Google country sites with the same pattern', () => {
    expect(web).toContain('const GOOGLE_TLD = /(^|\\.)google\\.[a-z]{2,3}(\\.[a-z]{2})?$/;')
    expect(resolveReferrerSource('google.com.tr').name).toBe('Google')
  })
})
