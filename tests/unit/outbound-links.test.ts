import { OUTBOUND_LINK_EVENT } from '@openanalytics/contracts'
import {
  OUTBOUND_URL_MAX_LENGTH,
  normalizeOutboundProperties,
  outboundDestination,
  sanitizeEventProperties,
} from '@openanalytics/domain'
import { describe, expect, it } from 'vitest'

/**
 * The collector's half of outbound-link privacy (`packages/domain/src/outbound.ts`).
 *
 * The tracker sends `url` as the link's host and path with email- and
 * number-shaped text already redacted; everything else is decided here, where a
 * cached bundle and a client that is not the tracker are held to the same rule.
 */

describe('outboundDestination', () => {
  it('keeps the canonical host and the path, and nothing else', () => {
    expect(outboundDestination('github.com/openlabs/openanalytics')).toEqual({
      host: 'github.com',
      url: 'github.com/openlabs/openanalytics',
    })
    expect(outboundDestination('WWW.GitHub.com:443/openlabs/?tab=repos#top')).toEqual({
      host: 'github.com',
      url: 'github.com/openlabs',
    })
  })

  it('reduces a bare origin, with or without a slash, to the host', () => {
    expect(outboundDestination('news.ycombinator.com/')).toEqual({
      host: 'news.ycombinator.com',
      url: 'news.ycombinator.com',
    })
    expect(outboundDestination('www.example.org')).toEqual({
      host: 'example.org',
      url: 'example.org',
    })
  })

  it('redacts token- and email-shaped segments, as stored and percent-decoded', () => {
    expect(outboundDestination('example.org/u/jane%40example.com/profile')?.url).toBe(
      'example.org/u/[redacted]/profile',
    )
    expect(outboundDestination('example.org/reset/9f8e7d6c5b4a39281706f5e4d3c2b1a0')?.url).toBe(
      'example.org/reset/[redacted]',
    )
    expect(outboundDestination('example.org/s;jsessionid=abc/x')?.url).toBe('example.org/s')
    // A long slug that carries no digit is a page name, not a token.
    expect(
      outboundDestination('example.org/blog/2026/a-long-but-perfectly-ordinary-article-slug')?.url,
    ).toBe('example.org/blog/2026/a-long-but-perfectly-ordinary-article-slug')
  })

  it('keeps a long host the generic opaque-token rule would have destroyed', () => {
    // The whole value is long, spaceless and mixed: `sanitizeProperties` would
    // store `[redacted]` for it, which is why the outbound event has its own pass.
    expect(outboundDestination('d1a2b3c4d5e6f7.cloudfront.net/assets/v2/app.js')).toEqual({
      host: 'd1a2b3c4d5e6f7.cloudfront.net',
      url: 'd1a2b3c4d5e6f7.cloudfront.net/assets/v2/app.js',
    })
  })

  it('cuts the destination to the length the breakdown can tell apart', () => {
    const long = outboundDestination(`example.org/${'a'.repeat(300)}`)
    expect(long?.url).toHaveLength(OUTBOUND_URL_MAX_LENGTH)
  })

  it('refuses what is not a host and path', () => {
    for (const value of ['', '   ', '/just/a/path', 'jane@example.com/x', 'bad host/x', 42, null]) {
      expect(outboundDestination(value)).toBeNull()
    }
  })
})

describe('normalizeOutboundProperties', () => {
  it('replaces whatever was sent with exactly host and url', () => {
    expect(
      normalizeOutboundProperties({
        url: 'www.github.com/openlabs/',
        host: 'spoofed.example',
        plan: 'pro',
      }),
    ).toEqual({ host: 'github.com', url: 'github.com/openlabs' })
  })

  it('stores no property at all for a destination it cannot read', () => {
    expect(normalizeOutboundProperties({ url: '/relative' })).toEqual({})
    expect(normalizeOutboundProperties({})).toEqual({})
  })
})

describe('sanitizeEventProperties', () => {
  it('routes the outbound event to its own pass and every other event to the generic one', () => {
    const url = 'my-preview-build-12345.vercel.app/docs'
    expect(sanitizeEventProperties(OUTBOUND_LINK_EVENT, { url })).toEqual({
      host: 'my-preview-build-12345.vercel.app',
      url,
    })
    // The same value on a site's own event keeps the generic rule.
    expect(sanitizeEventProperties('clicked', { url })).toEqual({ url: '[redacted]' })
    expect(sanitizeEventProperties(null, { email: 'a@b.co', plan: 'pro' })).toEqual({
      plan: 'pro',
    })
  })
})
