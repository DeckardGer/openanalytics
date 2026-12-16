import {
  parseEmailOutboxPayload,
  processEmailOutbox,
  type AlertEmailRef,
  type EmailMessage,
  type EmailOutboxStore,
  type EmailTransport,
} from '@openanalytics/integrations'
import { describe, expect, it } from 'vitest'

/**
 * An alert email is authorized twice: when the delivery drain queues it, and
 * again here, the moment before the transport takes it. Minutes or hours can
 * separate the two.
 */

const ref: AlertEmailRef = {
  deliveryId: 'd1',
  siteId: 's1',
  memberId: 'm1',
  revenue: true,
}
const alertPayload = (overrides: Partial<AlertEmailRef> = {}) => ({
  kind: 'alert',
  to: '',
  subject: 'Shop: New sale: $49.00',
  html: '<p>sale</p>',
  alert: {
    delivery_id: overrides.deliveryId ?? ref.deliveryId,
    site_id: ref.siteId,
    member_id: overrides.memberId ?? ref.memberId,
    revenue: overrides.revenue ?? ref.revenue,
  },
})

function harness(options: {
  rows: readonly { id: string; payload: unknown }[]
  authorize?: (ref: AlertEmailRef) => Promise<string | null>
  send?: EmailTransport['send']
  failuresAreFinal?: boolean
  /** A real relay by default; `log` is the install with no mail transport. */
  transportId?: string
  alertsEnabled?: boolean
}) {
  const sent: EmailMessage[] = []
  const marks: string[] = []
  const settled: { ref: AlertEmailRef; outcome: string }[] = []
  const store: EmailOutboxStore = {
    claimDue: async () => options.rows,
    markDelivered: async (id) => {
      marks.push(`delivered:${id}`)
    },
    markFailed: async (id, reason, opts) => {
      marks.push(`failed:${id}:${reason}:${opts?.terminal === true ? 'terminal' : 'retry'}`)
      return { final: opts?.terminal === true || options.failuresAreFinal === true }
    },
  }
  const transport: EmailTransport = {
    id: options.transportId ?? 'resend',
    send:
      options.send ??
      (async (message) => {
        sent.push(message)
        return { ok: true, id: 'p1' }
      }),
  }
  const run = () =>
    processEmailOutbox({
      store,
      transport,
      ...(options.alertsEnabled === undefined ? {} : { alertsEnabled: options.alertsEnabled }),
      ...(options.authorize
        ? {
            alerts: {
              authorize: options.authorize,
              settled: async (r, outcome) => {
                settled.push({ ref: r, outcome })
              },
            },
          }
        : {}),
    })
  return { run, sent, marks, settled }
}

describe('alert email at the transport', () => {
  it('carries no address in the queued payload, and sends to the one read now', async () => {
    const parsed = parseEmailOutboxPayload(alertPayload())
    expect(parsed.to).toBe('')
    expect(parsed.alert).toEqual(ref)

    const h = harness({
      rows: [{ id: 'o1', payload: alertPayload() }],
      authorize: async () => 'owner@example.com',
    })
    expect(await h.run()).toEqual({ claimed: 1, delivered: 1, failed: 0 })
    expect(h.sent.map((m) => m.to)).toEqual(['owner@example.com'])
    expect(h.settled).toEqual([{ ref, outcome: 'delivered' }])
    expect(h.marks).toEqual(['delivered:o1'])
  })

  it('drops a queued revenue email whose recipient is no longer allowed it', async () => {
    const asked: AlertEmailRef[] = []
    const h = harness({
      rows: [{ id: 'o1', payload: alertPayload() }],
      // Demoted, removed or opted out since the mail was queued.
      authorize: async (r) => {
        asked.push(r)
        return null
      },
    })
    expect(await h.run()).toEqual({ claimed: 1, delivered: 0, failed: 1 })
    expect(asked).toEqual([ref])
    expect(h.sent).toEqual([])
    expect(h.settled).toEqual([{ ref, outcome: 'dropped' }])
    // Ended for good, without a retry and without a page.
    expect(h.marks).toEqual(['failed:o1:recipient_not_authorized:terminal'])
  })

  it('fails closed when nothing is wired to authorize an alert email', async () => {
    const h = harness({ rows: [{ id: 'o1', payload: alertPayload() }] })
    expect(await h.run()).toEqual({ claimed: 1, delivered: 0, failed: 1 })
    expect(h.sent).toEqual([])
    expect(h.marks).toEqual(['failed:o1:recipient_not_authorized:terminal'])
  })

  it('refuses an alert payload that names no delivery', async () => {
    const h = harness({
      rows: [{ id: 'o1', payload: { kind: 'alert', to: 'a@b.c', subject: 's', html: 'h' } }],
      authorize: async () => 'owner@example.com',
    })
    expect(await h.run()).toEqual({ claimed: 1, delivered: 0, failed: 1 })
    expect(h.sent).toEqual([])
    expect(h.marks).toEqual(['failed:o1:invalid_payload:terminal'])
  })

  it('reports a failure to the delivery only once it is final', async () => {
    const retrying = harness({
      rows: [{ id: 'o1', payload: alertPayload() }],
      authorize: async () => 'owner@example.com',
      send: async () => ({ ok: false, reason: 'unavailable', detail: 'relay down' }),
    })
    await retrying.run()
    expect(retrying.settled).toEqual([])
    const dead = harness({
      rows: [{ id: 'o1', payload: alertPayload() }],
      authorize: async () => 'owner@example.com',
      send: async () => ({ ok: false, reason: 'unavailable', detail: 'relay down' }),
      failuresAreFinal: true,
    })
    await dead.run()
    expect(dead.settled).toEqual([{ ref, outcome: 'failed' }])
  })

  it('leaves every other kind of mail exactly as it was', async () => {
    const h = harness({
      rows: [
        { id: 'o1', payload: { kind: 'invite', to: 'new@example.com', subject: 's', html: 'h' } },
      ],
      authorize: async () => null,
    })
    expect(await h.run()).toEqual({ claimed: 1, delivered: 1, failed: 0 })
    expect(h.sent.map((m) => m.to)).toEqual(['new@example.com'])
    expect(h.settled).toEqual([])
  })

  it('sends no alert email once the operator has switched alerts off, and says why', async () => {
    const asked: AlertEmailRef[] = []
    const h = harness({
      rows: [
        { id: 'o1', payload: alertPayload() },
        // Ordinary mail is not an alert: the switch is not about it.
        { id: 'o2', payload: { kind: 'magic_link', to: 'a@b.c', subject: 's', html: 'h' } },
      ],
      authorize: async (r) => {
        asked.push(r)
        return 'owner@example.com'
      },
      alertsEnabled: false,
    })
    expect(await h.run()).toEqual({ claimed: 2, delivered: 1, failed: 1 })
    expect(h.sent.map((m) => m.to)).toEqual(['a@b.c'])
    // Not even the address is read for a message that will not be sent.
    expect(asked).toEqual([])
    expect(h.settled).toEqual([{ ref, outcome: 'disabled' }])
    expect(h.marks).toEqual(['failed:o1:alerts_disabled:terminal', 'delivered:o2'])
  })

  it('never reports an alert email delivered when the install has no mail transport', async () => {
    const h = harness({
      rows: [
        { id: 'o1', payload: alertPayload() },
        { id: 'o2', payload: { kind: 'magic_link', to: 'a@b.c', subject: 's', html: 'h' } },
      ],
      authorize: async () => 'owner@example.com',
      transportId: 'log',
    })
    expect(await h.run()).toEqual({ claimed: 2, delivered: 1, failed: 1 })
    // The log transport writes nothing anybody reads: the alert is not handed
    // to it, and the delivery hears that email is not configured.
    expect(h.sent.map((m) => m.to)).toEqual(['a@b.c'])
    expect(h.settled).toEqual([{ ref, outcome: 'not_configured' }])
    expect(h.marks).toEqual(['failed:o1:not_configured:terminal', 'delivered:o2'])
  })
})
