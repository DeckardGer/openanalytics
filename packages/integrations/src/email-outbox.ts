import type { EmailLogFn, EmailMessage, EmailTransport } from './email.ts'

/**
 * The outbox representation of an email and its delivery.
 *
 * Verification and invite mail is written to the `outbox` table as a row with
 * this payload, in the same flow as the state change that triggers it, and the
 * worker delivers it by draining the outbox through a transport. This module is
 * the seam between the two and holds no database or provider dependency, so the
 * mapping is unit-testable on its own.
 */

export const EMAIL_OUTBOX_TOPIC = 'email.send'

export interface EmailOutboxPayload {
  readonly kind:
    | 'verification'
    | 'invite'
    | 'magic_link'
    | 'billing_transfer_offer'
    | 'rapid_burn'
    /** A marketing-form submission forwarded to us (ADR-0041). The only kind
     * whose *content* is stranger-supplied; its recipient is not, and that is
     * the distinction the whole endpoint rests on. */
    | 'form_notification'
    /** The operator proving their own mail settings work (migration 0043). The
     * only kind nobody asked to receive — which is why its recipient is always
     * the address of the account that pressed the button, never a field. */
    | 'deployment_test'
    /** An alert a site member opted in to by email (migration 0057). Its
     * recipient is a member's own account address, read at send time; nothing
     * submitted to the site reaches it. */
    | 'alert'
  readonly to: string
  readonly subject: string
  readonly html: string
  readonly text?: string
  /**
   * Present on, and only on, `kind: 'alert'`: which delivery this message
   * belongs to and which member it is for. An alert's `to` is empty in the
   * queue — the address is read when the message is sent, together with
   * whether that member may still receive it.
   */
  readonly alert?: AlertEmailRef
}

/** One queued alert email: the delivery it reports to, and the member it is for. */
export interface AlertEmailRef {
  readonly deliveryId: string
  readonly siteId: string
  readonly memberId: string
  /** The message carries revenue (a revenue alert, or a summary rendered with
   * its revenue lines), so only an owner may receive it. */
  readonly revenue: boolean
}

/** The stored (snake_case) form of an `AlertEmailRef`. */
export function alertEmailRefJson(ref: AlertEmailRef): Record<string, unknown> {
  return {
    delivery_id: ref.deliveryId,
    site_id: ref.siteId,
    member_id: ref.memberId,
    revenue: ref.revenue,
  }
}

function parseAlertEmailRef(value: unknown): AlertEmailRef | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const { delivery_id: deliveryId, site_id: siteId, member_id: memberId, revenue } = record
  if (
    typeof deliveryId !== 'string' ||
    typeof siteId !== 'string' ||
    typeof memberId !== 'string' ||
    typeof revenue !== 'boolean'
  ) {
    return null
  }
  return { deliveryId, siteId, memberId, revenue }
}

export function toEmailMessage(payload: EmailOutboxPayload): EmailMessage {
  return {
    to: payload.to,
    subject: payload.subject,
    html: payload.html,
    ...(payload.text === undefined ? {} : { text: payload.text }),
  }
}

/** Validates a stored payload before it is delivered; a malformed row is a
 * delivery failure, not a thrown exception that stalls the whole batch. */
export function parseEmailOutboxPayload(value: unknown): EmailOutboxPayload {
  if (typeof value !== 'object' || value === null) {
    throw new Error('email outbox payload must be an object')
  }
  const record = value as Record<string, unknown>
  const kind = record['kind']
  const to = record['to']
  const subject = record['subject']
  const html = record['html']
  const text = record['text']

  if (
    kind !== 'verification' &&
    kind !== 'invite' &&
    kind !== 'magic_link' &&
    kind !== 'billing_transfer_offer' &&
    kind !== 'rapid_burn' &&
    kind !== 'form_notification' &&
    kind !== 'deployment_test' &&
    kind !== 'alert'
  ) {
    throw new Error('email outbox payload has an unknown kind')
  }
  if (typeof to !== 'string' || typeof subject !== 'string' || typeof html !== 'string') {
    throw new Error('email outbox payload is missing a required string field')
  }
  const base: EmailOutboxPayload = {
    kind,
    to,
    subject,
    html,
    ...(typeof text === 'string' ? { text } : {}),
  }
  if (kind !== 'alert') return base
  // An alert with no reference cannot be reauthorized, so it is not sendable.
  const alert = parseAlertEmailRef(record['alert'])
  if (alert === null) throw new Error('alert email payload names no delivery')
  return { ...base, alert }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * Verification email content. The product name comes from typed config, never a
 * hard-coded brand string (docs snapshot 05, D-005), so a rebrand does not touch
 * this code.
 */
export function buildVerificationEmailPayload(input: {
  to: string
  url: string
  productName: string
}): EmailOutboxPayload {
  const product = escapeHtml(input.productName)
  const url = escapeHtml(input.url)
  return {
    kind: 'verification',
    to: input.to,
    subject: `Verify your ${input.productName} email`,
    html:
      `<p>Confirm your email to finish setting up your ${product} account.</p>` +
      `<p><a href="${url}">Verify email</a></p>`,
    text: `Confirm your email to finish setting up your ${input.productName} account: ${input.url}`,
  }
}

/**
 * Magic-link email content. One email serves both faces of the door — an
 * unknown address gets an account on first click, a known one gets a session —
 * so the copy promises "sign in" and nothing about creating anything. The
 * 15-minute expiry sentence must agree with `MAGIC_LINK_EXPIRES_IN_SECONDS`
 * in `@openanalytics/auth`.
 */
export function buildMagicLinkEmailPayload(input: {
  to: string
  url: string
  productName: string
}): EmailOutboxPayload {
  const product = escapeHtml(input.productName)
  const url = escapeHtml(input.url)
  return {
    kind: 'magic_link',
    to: input.to,
    subject: `Sign in to ${input.productName}`,
    html:
      `<p>Click the link below to sign in to ${product}.</p>` +
      `<p><a href="${url}">Sign in</a></p>` +
      `<p>This link expires in 15 minutes. If you did not request it, ignore this email.</p>`,
    text:
      `Sign in to ${input.productName}: ${input.url}\n` +
      `This link expires in 15 minutes. If you did not request it, ignore this email.`,
  }
}

/** Invitation email content. Like verification, the product and site names come
 * from typed config, not a hard-coded brand (docs snapshot 05, D-005). */
export function buildInviteEmailPayload(input: {
  to: string
  acceptUrl: string
  productName: string
  siteName: string
}): EmailOutboxPayload {
  const product = escapeHtml(input.productName)
  const site = escapeHtml(input.siteName)
  const url = escapeHtml(input.acceptUrl)
  return {
    kind: 'invite',
    to: input.to,
    subject: `You have been invited to ${input.siteName} on ${input.productName}`,
    html:
      `<p>You have been invited to the ${site} site on ${product}.</p>` +
      `<p><a href="${url}">Accept the invitation</a></p>`,
    text: `You have been invited to the ${input.siteName} site on ${input.productName}: ${input.acceptUrl}`,
  }
}

/**
 * The billing-transfer offer notification (ADR-0023).
 *
 * Sent to the nominated owner, because nothing happens until they answer. It
 * names who asked and when the offer lapses: an offer with no visible deadline
 * is one people leave in the inbox, and a seven-day window is only a protection
 * if the person can see it.
 *
 * It deliberately carries no accept link. Accepting means agreeing to pay, the
 * endpoint requires a recent re-authentication, and a one-click link in an email
 * is exactly the shape that gets clicked without reading.
 */
export function buildBillingTransferOfferEmailPayload(input: {
  to: string
  reviewUrl: string
  productName: string
  siteName: string
  /** The offerer's display name, or their address when they have no name. */
  fromName: string
  expiresAt: Date
}): EmailOutboxPayload {
  const product = escapeHtml(input.productName)
  const site = escapeHtml(input.siteName)
  const url = escapeHtml(input.reviewUrl)
  const from = escapeHtml(input.fromName)
  const expires = input.expiresAt.toISOString().slice(0, 10)
  return {
    kind: 'billing_transfer_offer',
    to: input.to,
    subject: `${input.fromName} asks you to take over billing for ${input.siteName}`,
    html:
      `<p>${from} has asked you to become the billing owner of the ${site} site on ${product}.</p>` +
      `<p>If you accept, ${site} moves onto your plan and is counted against its site limit. ` +
      `Nothing changes until you accept.</p>` +
      `<p><a href="${url}">Review the request</a> — it expires on ${expires}.</p>`,
    text:
      `${input.fromName} has asked you to become the billing owner of the ${input.siteName} site ` +
      `on ${input.productName}. If you accept, the site moves onto your plan. Nothing changes ` +
      `until you accept. Review it at ${input.reviewUrl} — it expires on ${expires}.`,
  }
}

/**
 * The rapid-burn notice (G-005; ADR-0021's follow-up, completed by ADR-0030 D1).
 *
 * Sent to the site's billing owner, because they are the only person a usage
 * warning is actionable for. It carries counts and nothing else — no event
 * contents, no page paths — for the same reason the outbox row it is built from
 * does: this is a delivery job rendering a threshold crossing, not a report.
 *
 * It deliberately does not say "you will be cut off". Crossing the daily
 * fraction is not a breach of anything: the plan limit is monthly, the collector
 * keeps accepting past it (D-103's buffer), and the notice exists so a customer
 * finds out on day two rather than on the invoice.
 */
export function buildRapidBurnEmailPayload(input: {
  to: string
  productName: string
  siteName: string
  /** The UTC day the crossing was observed on, `YYYY-MM-DD`. */
  utcDay: string
  /** Billable events counted for the site on that day. */
  dailyBillable: number
  /** The plan's monthly billable-event allowance. */
  windowLimit: number
}): EmailOutboxPayload {
  const product = escapeHtml(input.productName)
  const site = escapeHtml(input.siteName)
  const day = escapeHtml(input.utcDay)
  // Both names are customer-supplied (the site's) or config (the brand), and both
  // are escaped before they reach the HTML body.
  const counted = input.dailyBillable.toLocaleString('en-US')
  const limit = input.windowLimit.toLocaleString('en-US')
  return {
    kind: 'rapid_burn',
    to: input.to,
    subject: `${input.siteName} is using its ${input.productName} plan quickly`,
    html:
      `<p>On ${day} (UTC), ${site} recorded ${counted} billable events — a large share of ` +
      `its monthly allowance of ${limit}.</p>` +
      `<p>Nothing has been blocked and no events were dropped. This is a heads-up so the ` +
      `month does not end in a surprise: if this rate continues, ${site} will reach its ` +
      `${product} plan limit early.</p>`,
    text:
      `On ${input.utcDay} (UTC), ${input.siteName} recorded ${counted} billable events — a ` +
      `large share of its monthly allowance of ${limit}. Nothing has been blocked and no ` +
      `events were dropped; this is a heads-up so the month does not end in a surprise.`,
  }
}

/**
 * A marketing-form submission, forwarded to us (ADR-0041).
 *
 * The one builder in this module whose body is written by a stranger, so it is
 * the one where the escaping is load-bearing rather than defensive: every value
 * goes through `escapeHtml` and lands in the **body only**. The subject is the
 * registry's, unmodified, and `to` is the configured recipient the caller never
 * saw — a submitted value reaches neither.
 *
 * Field order follows the form's declaration rather than the submitted object's
 * key order, so two submissions of the same form read identically however the
 * client happened to serialize them.
 */
export function buildFormNotificationEmailPayload(input: {
  to: string
  subject: string
  formId: string
  /** In the form's declared order; already validated and trimmed. */
  fields: readonly { name: string; value: string }[]
}): EmailOutboxPayload {
  const rows = input.fields
    .map(
      (field) =>
        `<p><strong>${escapeHtml(field.name)}</strong><br>${escapeHtml(field.value).replace(
          /\n/g,
          '<br>',
        )}</p>`,
    )
    .join('')
  const text = input.fields.map((field) => `${field.name}:\n${field.value}`).join('\n\n')
  return {
    kind: 'form_notification',
    to: input.to,
    subject: input.subject,
    html: `<p>New submission from the ${escapeHtml(input.formId)} form.</p>${rows}`,
    text: `New submission from the ${input.formId} form.\n\n${text}`,
  }
}

/**
 * The message the deployment's mail settings prove themselves with.
 *
 * It goes through the outbox like every other send rather than being delivered
 * from the request that asked for it, which is the whole architecture in one
 * decision: the api holds no mail credential (`SMTP_PASS` is on its forbidden
 * list) and the worker is the only process that delivers. So this endpoint
 * cannot report "sent" — it reports "queued", and the operator watches the row.
 * That is slower to answer and it is the honest answer: what it proves is that
 * the transport the *worker* resolved works, which is the thing that was in
 * doubt.
 *
 * The copy says which relay it came from, because an operator testing a change
 * needs to tell this message apart from the one the previous settings sent.
 */
export function buildDeploymentTestEmailPayload(input: {
  to: string
  productName: string
  /** The mail host the worker is expected to deliver through. */
  transportLabel: string
}): EmailOutboxPayload {
  const product = escapeHtml(input.productName)
  const label = escapeHtml(input.transportLabel)
  return {
    kind: 'deployment_test',
    to: input.to,
    subject: `${input.productName} mail is working`,
    html:
      `<p>Your ${product} deployment sent this to prove its mail settings work.</p>` +
      `<p>It was delivered through <strong>${label}</strong>. Invitations, sign-in links and ` +
      `verification email take the same route.</p>`,
    text:
      `Your ${input.productName} deployment sent this to prove its mail settings work. ` +
      `It was delivered through ${input.transportLabel}. Invitations, sign-in links and ` +
      `verification email take the same route.`,
  }
}

export interface DueOutboxRow {
  readonly id: string
  readonly payload: unknown
}

/** The database side of delivery, injected so this orchestration stays testable
 * without Postgres. */
export interface EmailOutboxStore {
  claimDue(limit: number): Promise<readonly DueOutboxRow[]>
  markDelivered(id: string, providerId: string): Promise<void>
  /**
   * `terminal` says the failure has no later attempt that could succeed, so the
   * store must end the row rather than requeue it. The distinction lives here
   * rather than in the store because only this file knows what the three
   * transport reasons mean: see the call sites below.
   */
  markFailed(
    id: string,
    reason: string,
    options?: { readonly terminal?: boolean },
  ): Promise<{ readonly final: boolean } | void>
}

/**
 * The alerts side of the email drain (Postgres migration 0057), injected so
 * this package needs no database.
 */
export interface AlertEmailHooks {
  /**
   * The member's address if they may still receive this message, else null.
   * Asked immediately before the send: the delivery drain picked the
   * recipients when it queued the mail, and a member can be removed, demoted
   * or opt out before a slow relay takes it.
   */
  authorize(ref: AlertEmailRef): Promise<string | null>
  /** What became of the message, so the delivery can leave `queued`. */
  settled(ref: AlertEmailRef, outcome: AlertEmailOutcome): Promise<void>
}

/**
 * What became of one alert email: `delivered` to a real relay, `dropped`
 * (the member may no longer receive it), `failed` at the relay,
 * `not_configured` (this install has no mail transport, so it was never
 * handed to one) or `disabled` (the operator switched alerts off,
 * `ALERTS_ENABLED=false`, while it was queued).
 */
export type AlertEmailOutcome = 'delivered' | 'dropped' | 'failed' | 'not_configured' | 'disabled'

export interface ProcessEmailOutboxDeps {
  readonly store: EmailOutboxStore
  readonly transport: EmailTransport
  readonly limit?: number
  readonly log?: EmailLogFn
  /** Absent, every alert email is dropped: reauthorization fails closed. */
  readonly alerts?: AlertEmailHooks
  /**
   * `ALERTS_ENABLED`, default on. Off, a queued alert email is not sent: it
   * ends as `alerts_disabled` and its delivery is told so. The switch stops
   * the alert drains, and mail already in the outbox is part of what it stops.
   */
  readonly alertsEnabled?: boolean
}

export interface ProcessEmailOutboxResult {
  readonly claimed: number
  readonly delivered: number
  readonly failed: number
}

/**
 * Drains one batch of due email rows through a transport. A malformed payload or
 * a provider failure marks that single row failed and moves on; it never throws
 * the batch away.
 */
export async function processEmailOutbox(
  deps: ProcessEmailOutboxDeps,
): Promise<ProcessEmailOutboxResult> {
  const due = await deps.store.claimDue(deps.limit ?? 20)
  let delivered = 0
  let failed = 0

  for (const row of due) {
    let message: EmailMessage
    let alert: AlertEmailRef | undefined
    try {
      const payload = parseEmailOutboxPayload(row.payload)
      message = toEmailMessage(payload)
      alert = payload.alert
    } catch {
      // Terminal: a payload that does not parse today parses no better in a
      // minute. Four more attempts would change nothing except when the row
      // reaches its terminal status.
      await deps.store.markFailed(row.id, 'invalid_payload', { terminal: true })
      failed += 1
      continue
    }

    if (alert !== undefined) {
      // Ended, not left pending: an alert held until the switch is turned back
      // on would arrive describing a moment long gone. The delivery records
      // why, so nothing reads as sent and nothing vanishes.
      const unsendable =
        deps.alertsEnabled === false
          ? ({ reason: 'alerts_disabled', outcome: 'disabled' } as const)
          : // The log transport delivers nothing anybody reads. Ordinary mail
            // keeps its old behaviour (and the worker's boot warning); an alert
            // is not reported delivered when it went nowhere.
            deps.transport.id === 'log'
            ? ({ reason: 'not_configured', outcome: 'not_configured' } as const)
            : null
      if (unsendable !== null) {
        deps.log?.('alert_email_not_sent', {
          delivery_id: alert.deliveryId,
          outboxId: row.id,
          reason: unsendable.reason,
          terminal: true,
        })
        await deps.store.markFailed(row.id, unsendable.reason, { terminal: true })
        await deps.alerts?.settled(alert, unsendable.outcome)
        failed += 1
        continue
      }
      // Authorized again, now. Terminal when refused: the member's standing
      // may change back, but this message was for the moment it was queued in.
      const address = deps.alerts === undefined ? null : await deps.alerts.authorize(alert)
      if (address === null) {
        deps.log?.('alert_email_dropped', {
          delivery_id: alert.deliveryId,
          outboxId: row.id,
          terminal: true,
        })
        await deps.store.markFailed(row.id, 'recipient_not_authorized', { terminal: true })
        await deps.alerts?.settled(alert, 'dropped')
        failed += 1
        continue
      }
      message = { ...message, to: address }
    }

    // The row id as the provider's idempotency key. It is the only value in
    // scope that is unique per queued message AND survives a reclaim unchanged
    // — which is exactly the pair of properties deduplication needs, since the
    // duplicate this guards against is the outbox handing the same row out
    // twice after a worker died mid-send.
    const outcome = await deps.transport.send(message, { idempotencyKey: row.id })
    if (outcome.ok) {
      // The delivery hears first. If the process dies between the two writes
      // the row is handed out again, the provider's idempotency key absorbs
      // the resend, and `settled` is keyed by member, so it counts once.
      if (alert !== undefined) await deps.alerts?.settled(alert, 'delivered')
      await deps.store.markDelivered(row.id, outcome.id)
      delivered += 1
    } else {
      // Of the three reasons, exactly one is permanent.
      //
      // `unavailable` is the provider being down, slow or throttling us, and
      // that is what the retry schedule exists for. `unauthorized` is a refused
      // credential — a real outage that an operator has to fix, so it keeps
      // spending its attempts and reaches `dead`, where it pages. `invalid` is
      // the message itself being unsendable, most often an address the provider
      // will not accept; no schedule fixes that, and the one email on this
      // system whose recipient is typed by an anonymous stranger is the feedback
      // acknowledgement (`feedback_ack`), so `dead` would mean paging `critical`
      // over a typo in a public form.
      const terminal = outcome.reason === 'invalid'
      deps.log?.('email_delivery_failed', { reason: outcome.reason, outboxId: row.id, terminal })
      const marked = await deps.store.markFailed(row.id, outcome.reason, { terminal })
      // Only a failure with no later attempt is the delivery's business.
      if (alert !== undefined && (terminal || marked?.final === true)) {
        await deps.alerts?.settled(alert, 'failed')
      }
      failed += 1
    }
  }

  return { claimed: due.length, delivered, failed }
}
