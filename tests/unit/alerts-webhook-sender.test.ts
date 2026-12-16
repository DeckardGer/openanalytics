import { createHmac } from 'node:crypto'
import {
  createAlertWebhookSender,
  isBlockedWebhookAddress,
  normalizeAlertWebhookUrl,
  signAlertWebhook,
  type AlertWebhookRequest,
} from '@openanalytics/integrations'
import { describe, expect, it } from 'vitest'

const SECRET = 'whsec_test_0123456789abcdef0123456789'

describe('webhook url', () => {
  it('accepts https and refuses everything a receiver could not be', () => {
    expect(normalizeAlertWebhookUrl('https://hooks.example.com/oa', false)).toBe(
      'https://hooks.example.com/oa',
    )
    expect(normalizeAlertWebhookUrl('http://hooks.example.com/oa', false)).toBeNull()
    expect(normalizeAlertWebhookUrl('http://n8n.lan/oa', true)).toBe('http://n8n.lan/oa')
    expect(normalizeAlertWebhookUrl('https://user:pw@example.com/', false)).toBeNull()
    expect(normalizeAlertWebhookUrl('ftp://example.com/', true)).toBeNull()
    expect(normalizeAlertWebhookUrl('not a url', true)).toBeNull()
  })
})

describe('blocked addresses', () => {
  it('refuses loopback, private, link-local, CGNAT and their mapped forms', () => {
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '172.20.0.5',
      '192.168.1.1',
      '169.254.169.254',
      '100.109.140.3',
      '0.0.0.0',
      '::1',
      'fd00::1',
      'fe80::1',
      '::ffff:10.0.0.1',
      '::ffff:127.0.0.1',
    ]) {
      expect(isBlockedWebhookAddress(address), address).toBe(true)
    }
    for (const address of ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']) {
      expect(isBlockedWebhookAddress(address), address).toBe(false)
    }
  })
})

describe('signature', () => {
  it('is an HMAC-SHA256 over "<timestamp>.<body>", in the t=,v1= shape', () => {
    const body = '{"id":"a1"}'
    const header = signAlertWebhook(SECRET, 1_765_000_000, body)
    const expected = createHmac('sha256', SECRET).update(`1765000000.${body}`).digest('hex')
    expect(header).toBe(`t=1765000000,v1=${expected}`)
  })
})

describe('webhook sender', () => {
  const now = () => new Date('2026-12-16T12:00:00Z')

  function sender(options: {
    readonly addresses: readonly string[]
    readonly status?: number
    readonly fail?: 'timeout' | 'network'
    readonly allowPrivateNetworks?: boolean
  }) {
    const requests: AlertWebhookRequest[] = []
    const send = createAlertWebhookSender({
      allowPrivateNetworks: options.allowPrivateNetworks ?? false,
      now,
      resolve: async () =>
        options.addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
      request: async (request) => {
        requests.push(request)
        if (options.fail === 'timeout') return { kind: 'timeout' }
        if (options.fail === 'network') return { kind: 'network' }
        return { kind: 'response', status: options.status ?? 200 }
      },
    })
    return { send, requests }
  }

  it('signs, names the event and the delivery, and connects to the address it checked', async () => {
    const { send, requests } = sender({ addresses: ['93.184.216.34'] })
    const outcome = await send({
      url: 'https://hooks.example.com/oa',
      secret: SECRET,
      body: '{"id":"a1"}',
      deliveryId: 'd1',
      event: 'sale',
    })
    expect(outcome).toEqual({ ok: true, status: 200 })
    const request = requests[0]
    expect(request?.address).toBe('93.184.216.34')
    expect(request?.headers['x-openanalytics-event']).toBe('sale')
    expect(request?.headers['x-openanalytics-delivery']).toBe('d1')
    expect(request?.headers['content-type']).toBe('application/json')
    const ts = Math.floor(now().getTime() / 1000)
    expect(request?.headers['x-openanalytics-signature']).toBe(
      signAlertWebhook(SECRET, ts, '{"id":"a1"}'),
    )
  })

  it('refuses a host that resolves to a private address, before any request', async () => {
    const { send, requests } = sender({ addresses: ['93.184.216.34', '10.0.0.8'] })
    const outcome = await send({
      url: 'https://hooks.example.com/oa',
      secret: SECRET,
      body: '{}',
      deliveryId: 'd1',
      event: 'test',
    })
    expect(outcome).toMatchObject({ ok: false, reason: 'blocked_address', retryable: false })
    expect(requests).toHaveLength(0)
  })

  it('allows a private address when the operator said so', async () => {
    const { send } = sender({ addresses: ['192.168.1.20'], allowPrivateNetworks: true })
    expect(
      await send({
        url: 'http://n8n.lan/hook',
        secret: SECRET,
        body: '{}',
        deliveryId: 'd',
        event: 'test',
      }),
    ).toEqual({ ok: true, status: 200 })
  })

  it('retries a 5xx, a 429 and a timeout, and not a 4xx', async () => {
    const input = {
      url: 'https://h.example.com/',
      secret: SECRET,
      body: '{}',
      deliveryId: 'd',
      event: 'test',
    }
    expect(await sender({ addresses: ['93.184.216.34'], status: 503 }).send(input)).toMatchObject({
      ok: false,
      retryable: true,
      status: 503,
    })
    expect(await sender({ addresses: ['93.184.216.34'], status: 429 }).send(input)).toMatchObject({
      ok: false,
      retryable: true,
    })
    expect(
      await sender({ addresses: ['93.184.216.34'], fail: 'timeout' }).send(input),
    ).toMatchObject({
      ok: false,
      reason: 'timeout',
      retryable: true,
    })
    expect(await sender({ addresses: ['93.184.216.34'], status: 404 }).send(input)).toMatchObject({
      ok: false,
      reason: 'rejected',
      retryable: false,
    })
    expect(await sender({ addresses: ['93.184.216.34'], status: 301 }).send(input)).toMatchObject({
      ok: false,
      reason: 'rejected',
    })
  })
})

describe('special-purpose addresses', () => {
  it('refuses the documentation, benchmarking and translation ranges', () => {
    for (const address of [
      // RFC 5737 documentation, RFC 2544 benchmarking, the 6to4 relay anycast.
      '192.0.2.1',
      '198.51.100.7',
      '203.0.113.9',
      '198.18.0.1',
      '192.88.99.1',
      '255.255.255.255',
      // RFC 3849 and RFC 9637 documentation, discard-only, ORCHID, SRv6 SIDs.
      '2001:db8::1',
      '3fff::1',
      '100::1',
      '2001:20::1',
      '5f00::1',
      // Tunnels that carry an IPv4 address the check would not otherwise see.
      '2002:c0a8:101::1',
      '2001::1',
      // NAT64 of a loopback and of a private address.
      '64:ff9b::7f00:1',
      '64:ff9b::a00:1',
      'fe80::1%eth0',
      'not an address',
    ]) {
      expect(isBlockedWebhookAddress(address), address).toBe(true)
    }
  })

  it('judges a translated address by the IPv4 address inside it', () => {
    // NAT64 and IPv4-mapped forms of a public address are that address.
    expect(isBlockedWebhookAddress('64:ff9b::5db8:d822')).toBe(false)
    expect(isBlockedWebhookAddress('::ffff:93.184.216.34')).toBe(false)
    expect(isBlockedWebhookAddress('2606:4700::1111')).toBe(false)
  })
})

describe('the end-to-end deadline', () => {
  const input = {
    url: 'https://h.example.com/',
    secret: SECRET,
    body: '{}',
    deliveryId: 'd',
    event: 'test',
  }

  it('covers a DNS lookup that never answers', async () => {
    const send = createAlertWebhookSender({
      allowPrivateNetworks: false,
      deadlineMs: 30,
      resolve: () => new Promise(() => undefined),
      request: async () => ({ kind: 'response', status: 200 }),
    })
    const started = Date.now()
    expect(await send(input)).toMatchObject({ ok: false, reason: 'timeout', retryable: true })
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('covers a transport that never answers, and tells it to stop', async () => {
    let aborted = false
    let budget = 0
    const send = createAlertWebhookSender({
      allowPrivateNetworks: false,
      deadlineMs: 40,
      resolve: async () => {
        await new Promise((resolve) => setTimeout(resolve, 15))
        return [{ address: '93.184.216.34', family: 4 }]
      },
      request: (request) =>
        new Promise(() => {
          budget = request.timeoutMs
          request.signal?.addEventListener('abort', () => {
            aborted = true
          })
        }),
    })
    expect(await send(input)).toMatchObject({ ok: false, reason: 'timeout', retryable: true })
    expect(aborted).toBe(true)
    // What DNS spent is not given to the request again.
    expect(budget).toBeLessThanOrEqual(30)
  })
})
