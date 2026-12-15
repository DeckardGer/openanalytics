/**
 * What the connect panel tells a customer to grant and subscribe, per
 * provider.
 *
 * Data rather than markup, and in its own module, for two reasons. The panel
 * used to render Stripe's permission list for whichever provider was being
 * connected, which for Polar was a list of resources that do not exist there.
 * And these lists are the operator-facing half of the adapters' allowlists: a
 * row short is a payment state that silently never updates, so a test holds
 * them (`revenue-connect-guide.test.ts`) instead of a reviewer's memory.
 */

export interface RevenueConnectGuide {
  /** What the credential is called in the provider's own dashboard. */
  readonly credentialLabel: string
  readonly credentialPlaceholder: string
  /** Where to create it, when the provider has a stable address for that. */
  readonly createCredentialUrl?: string
  readonly createCredentialLabel?: string
  /** The read access to grant: `[resource or scope, why we ask]`. */
  readonly permissions: ReadonlyArray<readonly [string, string]>
  /** Every event type the adapter consumes. */
  readonly webhookEvents: readonly string[]
  /** The choices the provider's add-endpoint form asks for besides events. */
  readonly webhookFormatAdvice: string
  readonly signingSecretPlaceholder: string
}

/**
 * The restricted-key permissions, verbatim from the connect guide.
 *
 * Rendered rather than paraphrased on purpose: a customer who grants one
 * permission short gets a connection that probes fine and then silently
 * under-reports, and "amounts and currency" is not a thing anyone can
 * reconstruct from memory. The *why* column is what stops the list reading as
 * an over-broad ask.
 */
const STRIPE_PERMISSIONS: ReadonlyArray<readonly [string, string]> = [
  ["Charges", "Amounts, currency, status, refund linkage"],
  ["Refunds", "So a refund lands in its own bucket"],
  ["Disputes", "Chargebacks; funds withdrawn and reinstated"],
  ["Customers", "Metadata used to match a payment to a visitor"],
  ["Checkout Sessions", "`client_reference_id`, the second matching signal"],
  ["PaymentIntents", "Order identity across charge retries"],
  ["Invoices", "New vs renewal: each payment's billing reason"],
  ["Subscriptions", "MRR, trials, cancellations and churn"],
  ["Products", "Display names for product breakdowns"],
  ["Prices", "Display names for product breakdowns"],
  ["Balance transactions", "Provider fees"],
]

/**
 * The webhook endpoint's event subscription, verbatim from the connect guide
 * (ADR-0033's consumed allowlist). Shown where the customer copies the
 * endpoint address, because Stripe's add-endpoint form asks "which events?"
 * right there and this screen used to leave that question unanswered.
 *
 * "Select all events" is the recommended answer — everything outside this
 * list is acknowledged and ignored, never retried and never an error — so
 * the list exists for the customer who prefers a narrow subscription. For
 * them it must be complete: one event type short is a payment state that
 * silently never updates.
 */
const STRIPE_WEBHOOK_EVENTS = [
  "charge.succeeded",
  "charge.updated",
  "charge.captured",
  "charge.refunded",
  "refund.created",
  "refund.updated",
  "refund.failed",
  "charge.dispute.created",
  "charge.dispute.closed",
  "charge.dispute.funds_withdrawn",
  "charge.dispute.funds_reinstated",
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.paid",
  "invoice.payment_succeeded",
  "invoice_payment.paid",
]

/**
 * Polar's Organization Access Token scopes. Three, and each is one list
 * endpoint the sync reads: orders (which carry their own billing reason, so
 * there is no invoice scope to ask for), refunds and subscriptions.
 *
 * `subscriptions:read` was added with the subscription lifecycle. A token
 * made before that still syncs payments; it cannot list subscriptions, so MRR
 * then comes from webhooks alone.
 */
const POLAR_SCOPES: ReadonlyArray<readonly [string, string]> = [
  ["orders:read", "Amounts, currency, status, and new vs renewal"],
  ["refunds:read", "So a refund lands in its own bucket"],
  ["subscriptions:read", "MRR, trials, cancellations and churn"],
]

/**
 * Polar's consumed events (`CONSUMED_EVENTS` in the Polar adapter).
 *
 * Polar sends `subscription.updated` for every subscription change and the
 * more specific events in addition, so the specific ones add nothing a narrow
 * subscription would miss — they are listed because a customer who ticks
 * "canceled" and not "updated" must not end up with half a lifecycle.
 */
const POLAR_WEBHOOK_EVENTS = [
  "order.created",
  "order.updated",
  "order.paid",
  "order.refunded",
  "refund.created",
  "refund.updated",
  "checkout.created",
  "checkout.updated",
  "subscription.created",
  "subscription.updated",
  "subscription.active",
  "subscription.canceled",
  "subscription.uncanceled",
  "subscription.revoked",
  "subscription.past_due",
  "subscription.paused",
  "subscription.resumed",
  "subscription.cycled",
  "subscription.migrated",
]

const GUIDES: Readonly<Record<string, RevenueConnectGuide>> = {
  stripe: {
    credentialLabel: "Restricted API key",
    credentialPlaceholder: "rk_live_…",
    createCredentialUrl: "https://dashboard.stripe.com/apikeys/create",
    createCredentialLabel: "Open Stripe’s create-key screen ↗",
    permissions: STRIPE_PERMISSIONS,
    webhookEvents: STRIPE_WEBHOOK_EVENTS,
    webhookFormatAdvice:
      "If the form asks for a payload style, choose Snapshot; thin payloads are not consumed.",
    signingSecretPlaceholder: "whsec_…",
  },
  polar: {
    credentialLabel: "Organization Access Token",
    credentialPlaceholder: "polar_oat_…",
    permissions: POLAR_SCOPES,
    webhookEvents: POLAR_WEBHOOK_EVENTS,
    webhookFormatAdvice: "Choose the Raw format; the Discord and Slack formats are not consumed.",
    signingSecretPlaceholder: "polar_whs_…",
  },
}

/** The guide for a provider, or null for one this screen has no list for. */
export function revenueConnectGuide(providerId: string): RevenueConnectGuide | null {
  return GUIDES[providerId] ?? null
}
