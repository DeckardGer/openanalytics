import { FIRST_PARTY_PROXY, TRACKER_ENDPOINTS } from '@openanalytics/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetBrowser } from './harness.ts'

/**
 * The tracker behind a first-party proxy, booted from a real `<script>` tag.
 *
 * The tracker has no proxy mode, and needs none: it appends its endpoint paths
 * to `data-collector`, and a site that proxies sets that attribute to its own
 * prefix — `/_o` — instead of the collector's origin. What this file pins is
 * that this stays true: every request the tracker makes is the prefix plus one
 * of the contract's `TRACKER_ENDPOINTS`, so the four routes a proxy forwards
 * are the only four it will ever be asked for, and the paths
 * `scripts/blocklist-check.mjs` evaluates are the paths a browser requests.
 */

const TRACKING_KEY = 'oa_pub_live_abcdef123456'
const PREFIX = FIRST_PARTY_PROXY.defaultPrefix

interface Sent {
  readonly url: string
  readonly via: 'fetch' | 'beacon'
}

let sent: Sent[] = []
const originalFetch = globalThis.fetch
const originalSendBeacon = globalThis.navigator.sendBeacon

beforeEach(() => {
  resetBrowser()
  sent = []
  const globals = globalThis as unknown as Record<string, unknown>
  globals['fetch'] = (url: string) => {
    sent.push({ url, via: 'fetch' })
    return Promise.resolve(
      url.includes('/config')
        ? new Response(JSON.stringify({ config_version: 1 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        : new Response(null, { status: 202 }),
    )
  }
  ;(globalThis.navigator as unknown as Record<string, unknown>)['sendBeacon'] = (url: string) => {
    sent.push({ url, via: 'beacon' })
    return true
  }
})

afterEach(() => {
  ;(globalThis as unknown as Record<string, { stop(): void }>)['oa']?.stop()
  for (const node of Array.from(document.head.querySelectorAll('script'))) node.remove()
  resetBrowser()
  const globals = globalThis as unknown as Record<string, unknown>
  globals['fetch'] = originalFetch
  ;(globalThis.navigator as unknown as Record<string, unknown>)['sendBeacon'] = originalSendBeacon
})

async function boot(collector: string): Promise<void> {
  // No `src`: happy-dom would try to fetch it. The tracker finds its tag by
  // `data-key`, as it does for any tag `document.currentScript` cannot name.
  const script = document.createElement('script')
  script.setAttribute('data-key', TRACKING_KEY)
  script.setAttribute('data-collector', collector)
  document.head.appendChild(script)
  vi.resetModules()
  await import('../../apps/tracker/src/browser.ts')
}

/** Every request, as its path relative to the prefix, query string dropped. */
const paths = (): string[] =>
  sent.map((request) => {
    expect(request.url.startsWith(`${PREFIX}/`)).toBe(true)
    return request.url.slice(PREFIX.length).split('?')[0] ?? ''
  })

describe('tracker behind a first-party proxy', () => {
  it('sends every request to the prefix, and only to the contract’s endpoints', async () => {
    await boot(PREFIX)
    ;(globalThis as unknown as Record<string, { track(name: string): void }>)['oa']?.track('signup')
    window.dispatchEvent(new Event('pagehide'))

    const seen = paths()
    const allowed: string[] = [
      TRACKER_ENDPOINTS.events,
      TRACKER_ENDPOINTS.heartbeat,
      TRACKER_ENDPOINTS.config,
    ]
    expect(seen.length).toBeGreaterThan(0)
    for (const path of seen) expect(allowed).toContain(path)

    // Each of the three is actually exercised, by the transport the browser
    // would use for it.
    expect(sent).toContainEqual({ url: `${PREFIX}${TRACKER_ENDPOINTS.events}`, via: 'fetch' })
    expect(sent).toContainEqual({ url: `${PREFIX}${TRACKER_ENDPOINTS.events}`, via: 'beacon' })
    expect(sent).toContainEqual({ url: `${PREFIX}${TRACKER_ENDPOINTS.heartbeat}`, via: 'beacon' })
    expect(
      sent.some((request) => request.url.startsWith(`${PREFIX}${TRACKER_ENDPOINTS.config}?key=`)),
    ).toBe(true)
  })

  it('takes the prefix with a trailing slash the same way', async () => {
    await boot(`${PREFIX}/`)
    expect(sent.some((request) => request.url === `${PREFIX}${TRACKER_ENDPOINTS.events}`)).toBe(
      true,
    )
  })
})
