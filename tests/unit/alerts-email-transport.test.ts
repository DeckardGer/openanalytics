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
    id: 'log',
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
})
