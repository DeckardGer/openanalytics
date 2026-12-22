import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { eventBatchSchema, heartbeatRequestSchema } from '@openanalytics/contracts'
import { createHarness, resetBrowser, settle, TRACKING_KEY } from './harness.ts'

const opted = { config: { cookie: true }, visitorConsent: true }
const name = 'oa_v_' + TRACKING_KEY
const returning = 'a'.repeat(32)
const remember = () => {
  document.cookie = name + '=' + returning + ';Domain=example.com;Path=/;Max-Age=31536000'
}
const retire = (h: ReturnType<typeof createHarness>, fallback: string) => {
  if (fallback === 'pagehide') window.dispatchEvent(new Event('pagehide'))
  else if (fallback === 'network failure') h.tracker.applyConfig({ cookie: null })
  else vi.advanceTimersByTime(10_000)
}

beforeEach(() => resetBrowser())
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  delete (window.navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl
  delete (window.navigator as { doNotTrack?: string }).doNotTrack
  document.cookie = name + '=;Domain=example.com;Path=/;Max-Age=-1'
})

it('keeps the landing view, signup, identify and presence together when config takes 4s', () => {
  vi.useFakeTimers()
  vi.spyOn(document, 'referrer', 'get').mockReturnValue('https://search.example.org/')
  const h = createHarness({ visitorConsent: true })
  h.advance(4000)
  vi.advanceTimersByTime(4000)
  h.tracker.track('signup')
  h.runTimers()
  expect(document.cookie).toBe('')
  h.tracker.applyConfig({ cookie: true })
  h.tracker.identify('customer')
  h.tracker.flush()
  vi.advanceTimersByTime(10_000)
  expect(h.events().map((event) => event['type'])).toEqual([
    'page_view',
    'custom_event',
    'identify',
  ])
  expect(h.events()[0]).toMatchObject({
    referrer: 'https://search.example.org/',
    page: { url: 'https://shop.example.com/pricing?utm_source=google' },
  })
  const id = h.batches().at(-1)?.body['client_visitor_id']
  expect(id).toMatch(/^[a-f0-9]{32}$/)
  expect(h.heartbeats()).toHaveLength(1)
  expect(h.sent.every((request) => request.body['client_visitor_id'] === id)).toBe(true)
  h.stop()
})

it.each(['timeout', 'pagehide', 'network failure'])(
  'sends a new visitor landing view once and stays cookieless after %s even if config arrives later',
  (fallback) => {
    vi.useFakeTimers()
    const h = createHarness({ visitorConsent: true })
    retire(h, fallback)
    expect(h.batches()[0]?.via).toBe(fallback === 'pagehide' ? 'beacon' : 'fetch')
    expect(h.eventsOfType('page_view')).toHaveLength(1)
    h.tracker.applyConfig({ cookie: true })
    h.tracker.track('signup')
    h.tracker.flush()
    h.fireHeartbeatInterval()
    vi.advanceTimersByTime(10_000)
    expect(h.eventsOfType('page_view')).toHaveLength(1)
    expect(h.eventsOfType('custom_event')).toHaveLength(1)
    expect(h.sent.every((request) => !request.body['client_visitor_id'])).toBe(true)
    expect(document.cookie).toBe('')
    h.stop()
  },
)

it.each(['timeout', 'pagehide', 'network failure'])(
  'returns to the ID the browser already has when config arrives after %s',
  (fallback) => {
    vi.useFakeTimers()
    remember()
    const h = createHarness({ visitorConsent: true })
    retire(h, fallback)
    // Until the site confirms cookie mode, nothing carries the ID.
    expect(h.eventsOfType('page_view')).toHaveLength(1)
    expect(h.sent.every((request) => !request.body['client_visitor_id'])).toBe(true)
    h.tracker.applyConfig({ cookie: null })
    h.fireHeartbeatInterval()
    expect(h.heartbeats().at(-1)?.body['client_visitor_id']).toBeUndefined()

    h.tracker.applyConfig({ cookie: true })
    h.tracker.track('signup')
    h.tracker.flush()
    h.fireHeartbeatInterval()
    expect(h.eventsOfType('page_view')).toHaveLength(1)
    expect(h.batches().at(-1)?.body['client_visitor_id']).toBe(returning)
    expect(h.heartbeats().at(-1)?.body['client_visitor_id']).toBe(returning)
    h.stop()
  },
)

it('returns to an ID kept in the storage fallback when cookies throw', () => {
  vi.spyOn(document, 'cookie', 'get').mockImplementation(() => {
    throw new Error('blocked')
  })
  window.localStorage.setItem(name, returning + Date.parse('2026-07-20T10:00:00Z'))
  const h = createHarness({ visitorConsent: true })
  window.dispatchEvent(new Event('pagehide'))
  h.tracker.applyConfig({ cookie: true })
  h.fireHeartbeatInterval()
  expect(h.heartbeats().at(-1)?.body['client_visitor_id']).toBe(returning)
  h.stop()
})

it.each(['withdrawal', 'denial', 'GPC', 'cookieless config'])(
  'never returns to an existing ID on a late config after %s',
  (reason) => {
    remember()
    const h = createHarness({ visitorConsent: true })
    window.dispatchEvent(new Event('pagehide'))
    if (reason === 'withdrawal') h.tracker.visitorConsent(false)
    else if (reason === 'denial') h.tracker.consent('denied')
    else if (reason === 'cookieless config') h.tracker.applyConfig({ cookie: false })
    else
      Object.defineProperty(window.navigator, 'globalPrivacyControl', {
        value: true,
        configurable: true,
      })
    // Even an ID another tab writes back is not this page's to pick up.
    if (reason === 'withdrawal') remember()
    h.tracker.applyConfig({ cookie: true })
    h.tracker.track('signup')
    h.tracker.flush()
    h.fireHeartbeatInterval()
    expect(h.sent.every((request) => !request.body['client_visitor_id'])).toBe(true)
    h.stop()
  },
)

it('keeps a new visitor on one identity even if another tab creates an ID later', () => {
  const h = createHarness({ visitorConsent: true })
  window.dispatchEvent(new Event('pagehide'))
  h.tracker.applyConfig({ cookie: true })
  remember()
  h.tracker.applyConfig({ cookie: true })
  h.tracker.track('signup')
  h.tracker.flush()
  expect(h.sent.every((request) => !request.body['client_visitor_id'])).toBe(true)
  // An explicit grant is a new instruction, and still applies.
  h.tracker.visitorConsent(true)
  h.fireHeartbeatInterval()
  expect(h.heartbeats().at(-1)?.body['client_visitor_id']).toBe(returning)
  h.stop()
})

it('requires both permission and site opt-in, never retroactively linking pre-consent events', () => {
  const off = createHarness({ ...opted, config: { cookie: false } })
  expect(document.cookie).toBe('')
  expect(off.sent[0]?.body['client_visitor_id']).toBeUndefined()
  off.stop()
  const h = createHarness({ config: opted.config })
  h.tracker.consent('granted')
  h.tracker.track('before')
  expect(document.cookie).toBe('')
  h.tracker.visitorConsent(true)
  expect(document.cookie).toContain(name + '=')
  h.tracker.track('after')
  h.runTimers()
  expect(h.batches().at(-2)?.body['client_visitor_id']).toBeUndefined()
  expect(h.batches().at(-1)?.body['client_visitor_id']).toMatch(/^[a-f0-9]{32}$/)
  expect(h.batches()).toHaveLength(3)
  h.tracker.visitorConsent(false)
  expect(document.cookie).toBe('')
  h.fireHeartbeatInterval()
  expect(h.heartbeats().at(-1)?.body['client_visitor_id']).toBeUndefined()
  h.stop()
})

it('shares the scoped first-party cookie across reloads and clears it on a switch or withdrawal', () => {
  const writes = vi.spyOn(document, 'cookie', 'set')
  const h = createHarness(opted)
  const id = eventBatchSchema.parse(h.batches()[0]?.body).client_visitor_id
  expect(id).toMatch(/^[a-f0-9]{32}$/)
  expect(heartbeatRequestSchema.parse(h.heartbeats()[0]?.body).client_visitor_id).toBe(id)
  expect(document.cookie).toContain(name + '=' + id)
  const cookie = writes.mock.calls[0]?.[0] ?? ''
  expect(cookie).toMatch(/domain=example.com/i)
  expect(cookie).toMatch(/max-age=31536000/i)
  expect(cookie).toMatch(/samesite=lax/i)
  expect(cookie).toMatch(/; *secure/i)
  expect(window.localStorage.getItem(name)).toBeNull()
  h.stop()
  const next = createHarness(opted)
  expect(next.batches()[0]?.body['client_visitor_id']).toBe(id)
  next.tracker.applyConfig({ cookie: false })
  expect(document.cookie).toBe('')
  next.tracker.applyConfig({ cookie: true })
  next.fireHeartbeatInterval()
  expect(next.heartbeats().at(-1)?.body['client_visitor_id']).not.toBe(id)
  next.tracker.consent('denied')
  expect(document.cookie).toBe('')
  next.stop()
})

it('falls back to an expiring origin-local token when cookies throw and revokes it too', () => {
  vi.spyOn(document, 'cookie', 'get').mockImplementation(() => {
    throw new Error('blocked')
  })
  const h = createHarness(opted)
  const id = h.batches()[0]?.body['client_visitor_id']
  expect(id).toMatch(/^[0-9a-f]{32}$/)
  expect(window.localStorage.getItem(name)).toContain(id)
  h.fireHeartbeatInterval()
  expect(h.heartbeats().at(-1)?.body['client_visitor_id']).toBe(id)
  h.advance(366 * 86400000)
  h.fireHeartbeatInterval()
  expect(h.heartbeats().at(-1)?.body['client_visitor_id']).not.toBe(id)
  h.tracker.visitorConsent(false)
  expect(window.localStorage.getItem(name)).toBeNull()
  h.stop()
})

it('never puts the raw token in retry storage or sends it after withdrawal', async () => {
  const h = createHarness(opted)
  const id = h.sent[0]?.body['client_visitor_id']
  expect(id).toBeTruthy()
  h.respondWith(503)
  h.tracker.track('offline')
  h.runTimers()
  await settle()
  expect(localStorage.getItem('oa.retry')).not.toContain(id)
  h.tracker.visitorConsent(false)
  h.respondWith(202)
  h.tracker.flush()
  expect(h.batches().at(-1)?.body['client_visitor_id']).toBeUndefined()
  h.stop()
})

it('keeps strict storage cookieless', () => {
  const writes = vi.spyOn(document, 'cookie', 'set')
  const strict = createHarness({ ...opted, storage: 'none' })
  expect(strict.sent.every((s) => !s.body['client_visitor_id'])).toBe(true)
  expect(writes).not.toHaveBeenCalled()
  expect(window.localStorage.getItem(name)).toBeNull()
  strict.stop()
})

it.each([
  ['globalPrivacyControl', true, 'respectGpc'],
  ['doNotTrack', '1', 'respectDnt'],
] as const)(
  'honours %s=%s for cookie identity unless the site disables %s',
  (signal, value, flag) => {
    Object.defineProperty(window.navigator, signal, { value, configurable: true })
    const blocked = createHarness(opted)
    expect(blocked.sent).toHaveLength(0)
    expect(document.cookie).toBe('')
    expect(window.localStorage.getItem(name)).toBeNull()
    blocked.stop()

    const allowed = createHarness({ ...opted, privacyPolicy: { [flag]: false } })
    const id = eventBatchSchema.parse(allowed.batches()[0]?.body).client_visitor_id
    expect(id).toMatch(/^[a-f0-9]{32}$/)
    expect(document.cookie).toContain(name + '=' + id)
    expect(allowed.heartbeats()[0]?.body['client_visitor_id']).toBe(id)
    allowed.stop()
  },
)

it('continues to collect cookieless if both browser storage getters throw', () => {
  vi.spyOn(document, 'cookie', 'get').mockImplementation(() => {
    throw new Error('blocked')
  })
  for (const key of ['localStorage', 'sessionStorage'] as const) {
    vi.spyOn(window, key, 'get').mockImplementation(() => {
      throw new Error('blocked')
    })
  }
  const h = createHarness(opted)
  expect(h.batches()[0]?.body['client_visitor_id']).toBeUndefined()
  expect(h.batches()).toHaveLength(1)
  h.stop()
})

it('leaves cookie storage untouched on ordinary cookieless consent changes', () => {
  const writes = vi.spyOn(document, 'cookie', 'set')
  const h = createHarness()
  h.tracker.consent('denied')
  expect(writes).not.toHaveBeenCalled()
  h.stop()
})

it('tries the next domain if the browser rejects a public suffix', async () => {
  const { visitorToken } = await import('../../apps/tracker/src/visitor.ts')
  const { safeStorage } = await import('../../apps/tracker/src/storage.ts')
  let value = ''
  const doc = {
    get cookie() {
      return value
    },
    set cookie(raw: string) {
      if (raw.includes('Domain=example.co.uk;')) value = raw.split(';')[0]!
    },
  }
  const host = {
    crypto: window.crypto,
    document: doc,
    location: { protocol: 'https:', hostname: 'store.example.co.uk' },
  } as unknown as Window & typeof globalThis
  const token = visitorToken(host, safeStorage(window.localStorage), TRACKING_KEY, Date.now())
  expect(value).toBe(name + '=' + token)
})

it('does not link events from a withdrawal while the initial config is pending', () => {
  const h = createHarness({ visitorConsent: true })
  h.tracker.visitorConsent(false)
  h.tracker.track('during')
  h.tracker.visitorConsent(true)
  h.tracker.applyConfig({ cookie: true })
  h.tracker.track('after')
  h.runTimers()
  expect(h.batches().at(-2)?.body['client_visitor_id']).toBeUndefined()
  expect(h.batches().at(-1)?.body['client_visitor_id']).toBeTruthy()
  expect(h.batches().at(-1)?.body['events']).toHaveLength(1)
  h.stop()
})

it('discards a pending landing page when collection is denied before config arrives', () => {
  const h = createHarness({ visitorConsent: true })
  h.tracker.consent('denied')
  h.tracker.applyConfig({ cookie: true })
  window.dispatchEvent(new Event('pagehide'))
  expect(h.sent).toHaveLength(0)
  h.stop()
})

it('uses a host-only cookie without Domain= on IPv4, IPv6 and localhost, and respects PSL hosts', async () => {
  const { visitorToken } = await import('../../apps/tracker/src/visitor.ts')
  const { safeStorage } = await import('../../apps/tracker/src/storage.ts')

  for (const hostname of ['127.0.0.1', 'localhost', '[::1]']) {
    const writes: string[] = []
    let value = ''
    const doc = {
      get cookie() {
        return value
      },
      set cookie(raw: string) {
        writes.push(raw)
        if (!raw.includes('Domain=')) value = raw.split(';')[0]!
      },
    }
    const host = {
      crypto: window.crypto,
      document: doc,
      location: { protocol: 'http:', hostname },
    } as unknown as Window & typeof globalThis
    const token = visitorToken(host, safeStorage(window.localStorage), TRACKING_KEY, Date.now())
    expect(token).toMatch(/^[a-f0-9]{32}$/)
    expect(writes).toHaveLength(1)
    expect(writes[0]).not.toMatch(/Domain=/i)
  }

  for (const [hostname, accepted] of [
    ['my-app.vercel.app', 'my-app.vercel.app'],
    ['site.github.io', 'site.github.io'],
  ] as const) {
    let value = ''
    const doc = {
      get cookie() {
        return value
      },
      set cookie(raw: string) {
        if (raw.includes(`Domain=${accepted};`)) value = raw.split(';')[0]!
      },
    }
    const host = {
      crypto: window.crypto,
      document: doc,
      location: { protocol: 'https:', hostname },
    } as unknown as Window & typeof globalThis
    const token = visitorToken(host, safeStorage(window.localStorage), TRACKING_KEY, Date.now())
    expect(value).toBe(name + '=' + token)
  }
})

it('clears a leftover visitor cookie when a returning page receives cookieless config', () => {
  document.cookie = name + '=' + 'a'.repeat(32) + ';Domain=example.com;Path=/;Max-Age=31536000'
  const h = createHarness()
  h.tracker.applyConfig({ cookie: false })
  expect(document.cookie).toBe('')
  h.stop()
})

it.each(['reordered', 'replaced', 'blocked', 'fallback restored'])(
  'keeps the first valid visitor token on this page when cookies are %s',
  (change) => {
    const first = 'a'.repeat(32)
    const second = 'b'.repeat(32)
    // Model two scopes with the same name. The cookie header exposes neither
    // scope nor creation time, and a later read can enumerate them differently.
    const jar = new Map([
      ['host', first],
      ['example.com', second],
    ])
    let blocked = change === 'fallback restored'
    let reversed = false
    vi.spyOn(document, 'cookie', 'get').mockImplementation(() => {
      if (blocked) throw new Error('blocked')
      const values = [...jar.values()]
      return (reversed ? values.reverse() : values).map((id) => name + '=' + id).join('; ')
    })
    vi.spyOn(document, 'cookie', 'set').mockImplementation((raw) => {
      const scope = /;Domain=([^;]+)/.exec(raw)?.[1] ?? 'host'
      if (raw.includes('Max-Age=-1')) jar.delete(scope)
      else jar.set(scope, raw.slice(name.length + 1).split(';')[0]!)
    })
    localStorage.setItem(name, (blocked ? first : second) + Date.parse('2026-07-20T10:30:00Z'))
    const h = createHarness(opted)
    try {
      expect(h.batches()[0]?.body['client_visitor_id']).toBe(first)
      blocked = change === 'blocked'
      reversed = true
      if (change === 'replaced') jar.delete('host')
      h.tracker.visitorConsent(true)
      h.tracker.applyConfig({ cookie: true })
      h.tracker.track('returned')
      h.tracker.flush()
      h.fireHeartbeatInterval()
      expect(h.sent.map((s) => s.body['client_visitor_id'])).toEqual(h.sent.map(() => first))
      blocked = false
      h.tracker.visitorConsent(false)
      expect(jar.size).toBe(0)
      h.tracker.visitorConsent(true)
      h.fireHeartbeatInterval()
      expect(h.heartbeats().at(-1)?.body['client_visitor_id']).not.toBe(first)
    } finally {
      h.stop()
    }
  },
)

it('keeps the page cookieless if storage first becomes available after the landing view', () => {
  let blocked = true
  vi.spyOn(document, 'cookie', 'get').mockImplementation(() => {
    if (blocked) throw new Error('blocked')
    return name + '=' + 'b'.repeat(32)
  })
  vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
    throw new Error('blocked')
  })
  const h = createHarness(opted)
  try {
    blocked = false
    h.fireHeartbeatInterval()
    expect(h.sent.every((r) => !r.body['client_visitor_id'])).toBe(true)
  } finally {
    h.stop()
  }
})
