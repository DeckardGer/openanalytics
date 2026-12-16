import { createHmac } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { LookupFunction } from 'node:net'
import ipaddr from 'ipaddr.js'

/**
 * Signed alert webhooks (Postgres migration 0056).
 *
 * A site owner or admin names a URL and a signing secret; the worker posts each
 * alert there as JSON with `X-OpenAnalytics-Signature: t=<unix>,v1=<hex>`, an
 * HMAC-SHA256 of `"<t>.<raw body>"` under the secret. The receiver recomputes
 * it, compares in constant time and rejects a `t` older than a few minutes.
 *
 * **The worker sits inside the private network**, next to ClickHouse, Valkey
 * and Postgres, and the URL is typed by a site admin. So every address the
 * host resolves to is checked before a byte is sent, and the connection is made
 * to the address that was checked (the `lookup` hook below), so a DNS answer
 * that changes between the check and the connect cannot point the request
 * inward. Only an address the IANA special-purpose registries leave as plain
 * global unicast is allowed (`isBlockedWebhookAddress`), and plain `http` is
 * refused. An operator whose receivers are on their own LAN sets
 * `ALERTS_WEBHOOK_ALLOW_PRIVATE_NETWORKS=true`, which lifts both.
 *
 * Redirects are not followed: a 3xx is a refusal, since following one would
 * be a second, unchecked destination.
 *
 * **One deadline covers the whole delivery**: the DNS lookup, the connect, the
 * request and the wait for the status line. A socket's idle timeout alone does
 * not bound a lookup that never answers or a receiver that trickles bytes, and
 * the drain sends one delivery at a time.
 */

/** DNS + connect + request + response headers, end to end. */
const DELIVERY_DEADLINE_MS = 10_000
const MAX_URL_LENGTH = 2048

/**
 * Special-purpose blocks newer than the classification the library ships:
 * RFC 9637 documentation space and RFC 9602 SRv6 SIDs. Everything else comes
 * from `ipaddr.js`, which tracks the IANA IPv4 and IPv6 Special-Purpose
 * Address Registries; this list is only for the gap between a registry entry
 * and a library release, and an entry is deleted once the library names it.
 */
const SUPPLEMENTARY_BLOCKED_V6 = ['3fff::/20', '5f00::/16'].map((cidr) => ipaddr.parseCIDR(cidr))

/**
 * Whether a resolved address is one a webhook must not reach.
 *
 * An allowlist of one class rather than a blocklist of ranges: an address is
 * allowed only when the classification calls it `unicast`, so loopback,
 * private, link-local, CGNAT (a tailnet's range), multicast, broadcast, the
 * documentation and benchmarking blocks, discard-only, ORCHID, 6to4 and Teredo
 * are all refused without each having to be remembered here. An IPv4-mapped or
 * NAT64 (`64:ff9b::/96`) address is judged by the IPv4 address inside it, which
 * is the host the packet actually reaches. An address the parser cannot read
 * is blocked: an unknown is not a public host.
 */
export function isBlockedWebhookAddress(address: string): boolean {
  let parsed: ipaddr.IPv4 | ipaddr.IPv6
  try {
    parsed = ipaddr.parse(address)
  } catch {
    return true
  }
  if (parsed.kind() === 'ipv6') {
    const v6 = parsed as ipaddr.IPv6
    // A zone id names an interface of this machine: never a public receiver.
    if (v6.zoneId !== undefined) return true
    if (v6.isIPv4MappedAddress()) {
      parsed = v6.toIPv4Address()
    } else if (v6.range() === 'rfc6052') {
      parsed = ipaddr.fromByteArray(v6.toByteArray().slice(12)) as ipaddr.IPv4
    } else if (SUPPLEMENTARY_BLOCKED_V6.some((range) => v6.match(range))) {
      return true
    }
  }
  return parsed.range() !== 'unicast'
}

/**
 * A webhook URL in its stored form, or null when it cannot be one: `https`
 * (or `http` where private networks are allowed), a host, no credentials in
 * the URL, at most 2048 characters. The fragment is dropped.
 */
export function normalizeAlertWebhookUrl(
  raw: unknown,
  allowPrivateNetworks: boolean,
): string | null {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (text === '' || text.length > MAX_URL_LENGTH) return null
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && !(allowPrivateNetworks && url.protocol === 'http:')) return null
  if (url.username !== '' || url.password !== '' || url.hostname === '') return null
  url.hash = ''
  return url.toString()
}

/** `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`. */
export function signAlertWebhook(secret: string, timestampSeconds: number, body: string): string {
  const mac = createHmac('sha256', secret)
    .update(`${String(timestampSeconds)}.${body}`)
    .digest('hex')
  return `t=${String(timestampSeconds)},v1=${mac}`
}

/** What the transport is asked to do: post `body` to `url`, connecting to `address`. */
export interface AlertWebhookRequest {
  readonly url: URL
  readonly address: string
  readonly family: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
  /** What is left of the delivery's deadline when the request starts. */
  readonly timeoutMs: number
  /** Aborted at the deadline: the transport must give the socket up. */
  readonly signal?: AbortSignal
}

export type AlertWebhookTransportResult =
  | { readonly kind: 'response'; readonly status: number }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'network' }

export type AlertWebhookOutcome =
  | { readonly ok: true; readonly status: number }
  | {
      readonly ok: false
      readonly reason:
        'invalid_url' | 'blocked_address' | 'unresolvable' | 'timeout' | 'unavailable' | 'rejected'
      readonly retryable: boolean
      readonly status?: number
      readonly detail: string
    }

export interface AlertWebhookSenderConfig {
  readonly allowPrivateNetworks: boolean
  readonly version?: string
  readonly now?: () => Date
  /** The whole delivery's deadline (DNS included); defaults to ten seconds. */
  readonly deadlineMs?: number
  /** DNS, injectable for tests. */
  readonly resolve?: (hostname: string) => Promise<readonly { address: string; family: number }[]>
  /** The HTTP round trip, injectable for tests. */
  readonly request?: (request: AlertWebhookRequest) => Promise<AlertWebhookTransportResult>
}

export interface AlertWebhookSendInput {
  readonly url: string
  readonly secret: string
  readonly body: string
  readonly deliveryId: string
  readonly event: string
}

export type AlertWebhookSender = (input: AlertWebhookSendInput) => Promise<AlertWebhookOutcome>

async function defaultResolve(
  hostname: string,
): Promise<readonly { address: string; family: number }[]> {
  return await dnsLookup(hostname, { all: true, verbatim: true })
}

/**
 * The real round trip. The `lookup` hook hands the socket the address that was
 * already checked, so what the request connects to is exactly what passed;
 * `hostname` stays the URL's, so TLS verifies the certificate against it.
 */
function defaultRequest(request: AlertWebhookRequest): Promise<AlertWebhookTransportResult> {
  return new Promise((resolve) => {
    const lookup: LookupFunction = (_hostname, options, callback) => {
      if (typeof options === 'object' && options !== null && 'all' in options && options.all) {
        ;(callback as unknown as (e: null, a: { address: string; family: number }[]) => void)(
          null,
          [{ address: request.address, family: request.family }],
        )
        return
      }
      callback(null, request.address, request.family)
    }
    const send = request.url.protocol === 'https:' ? httpsRequest : httpRequest
    let settled = false
    const done = (result: AlertWebhookTransportResult) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    const req = send(
      request.url,
      {
        method: 'POST',
        headers: { ...request.headers, 'content-length': String(Buffer.byteLength(request.body)) },
        lookup,
        timeout: request.timeoutMs,
      },
      (res: IncomingMessage) => {
        // The status line is all that is read. The body is destroyed, not
        // drained: a receiver that streams one forever must not hold a socket.
        const status = res.statusCode ?? 0
        res.destroy()
        done({ kind: 'response', status })
      },
    )
    // The socket's `timeout` is an *idle* timeout; this timer is the absolute
    // one, so a slow connect or a trickled response cannot outlive the budget.
    const giveUp = () => {
      req.destroy()
      done({ kind: 'timeout' })
    }
    const timer = setTimeout(giveUp, request.timeoutMs)
    request.signal?.addEventListener('abort', giveUp, { once: true })
    const release = () => {
      clearTimeout(timer)
      request.signal?.removeEventListener('abort', giveUp)
    }
    req.on('close', release)
    req.on('timeout', giveUp)
    req.on('error', () => done({ kind: 'network' }))
    req.end(request.body)
  })
}

export function createAlertWebhookSender(config: AlertWebhookSenderConfig): AlertWebhookSender {
  const resolve = config.resolve ?? defaultResolve
  const transport = config.request ?? defaultRequest
  const now = config.now ?? (() => new Date())

  const deadlineMs = config.deadlineMs ?? DELIVERY_DEADLINE_MS
  const TIMED_OUT = Symbol('deadline')

  return async (input) => {
    const normalized = normalizeAlertWebhookUrl(input.url, config.allowPrivateNetworks)
    if (normalized === null) {
      return { ok: false, reason: 'invalid_url', retryable: false, detail: 'webhook url refused' }
    }
    const url = new URL(normalized)
    const hostname = url.hostname.replace(/^\[|\]$/gu, '')

    // One clock for the whole delivery. `Date.now()`, not `config.now`: that
    // one stamps the signature and a test may freeze it.
    const startedAt = Date.now()
    const controller = new AbortController()
    let deadlineTimer: NodeJS.Timeout | undefined
    const deadline = new Promise<typeof TIMED_OUT>((resolveDeadline) => {
      deadlineTimer = setTimeout(() => {
        controller.abort()
        resolveDeadline(TIMED_OUT)
      }, deadlineMs)
    })
    const timedOut: AlertWebhookOutcome = {
      ok: false,
      reason: 'timeout',
      retryable: true,
      detail: 'webhook timed out',
    }
    try {
      let addresses: readonly { address: string; family: number }[] | typeof TIMED_OUT
      try {
        addresses = await Promise.race([resolve(hostname), deadline])
      } catch {
        return {
          ok: false,
          reason: 'unresolvable',
          retryable: true,
          detail: 'webhook host did not resolve',
        }
      }
      if (addresses === TIMED_OUT) return timedOut
      if (addresses.length === 0) {
        return {
          ok: false,
          reason: 'unresolvable',
          retryable: true,
          detail: 'webhook host did not resolve',
        }
      }
      // Every answer, not only the first: a host with one public and one
      // private address is one connect retry away from the private one.
      if (
        !config.allowPrivateNetworks &&
        addresses.some((a) => isBlockedWebhookAddress(a.address))
      ) {
        return {
          ok: false,
          reason: 'blocked_address',
          retryable: false,
          detail: 'webhook host resolves to a private or reserved address',
        }
      }
      const target = addresses[0] as { address: string; family: number }
      const remaining = deadlineMs - (Date.now() - startedAt)
      if (remaining <= 0) return timedOut

      const timestamp = Math.floor(now().getTime() / 1000)
      const result = await Promise.race([
        transport({
          url,
          address: target.address,
          family: target.family,
          body: input.body,
          timeoutMs: remaining,
          signal: controller.signal,
          headers: {
            'content-type': 'application/json',
            'user-agent': `OpenAnalytics-Alerts/${config.version ?? '0'} (+https://github.com/OpenLabs-so/openanalytics)`,
            'x-openanalytics-event': input.event,
            'x-openanalytics-delivery': input.deliveryId,
            'x-openanalytics-signature': signAlertWebhook(input.secret, timestamp, input.body),
          },
        }),
        deadline,
      ])
      if (result === TIMED_OUT || result.kind === 'timeout') return timedOut
      if (result.kind === 'network') {
        return {
          ok: false,
          reason: 'unavailable',
          retryable: true,
          detail: 'webhook connection failed',
        }
      }
      const status = result.status
      if (status >= 200 && status < 300) return { ok: true, status }
      const retryable = status >= 500 || status === 408 || status === 429
      return {
        ok: false,
        reason: retryable ? 'unavailable' : 'rejected',
        retryable,
        status,
        detail: `webhook responded ${String(status)}`,
      }
    } finally {
      clearTimeout(deadlineTimer)
    }
  }
}
