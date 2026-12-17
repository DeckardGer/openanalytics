import {
  REVENUE_SYNC_RESOURCE_KINDS,
  TRIAL_CONVERSION_BILLING_REASON,
  TRIAL_START_BILLING_REASON,
  isSubscriptionInterval,
  revenueObservationHash,
  type RevenueAdapter,
  type RevenueCredentialVerification,
  type RevenueFetchOutcome,
  type RevenueIgnoreReason,
  type RevenueInvoiceHint,
  type RevenueLifecycleAdapter,
  type RevenueLifecycleListOutcome,
  type RevenueLifecycleSyncResource,
  type RevenueListOptions,
  type RevenueListOutcome,
  type RevenueCustomerContact,
  type RevenueMatchHint,
  type RevenueNormalizeOutcome,
  type RevenueNormalizedObject,
  type RevenueObjectKind,
  type RevenueObservation,
  type RevenueSubscriptionFetchOutcome,
  type RevenueSubscriptionItem,
  type RevenueSubscriptionObservation,
  type RevenueSyncFailure,
  type RevenueSyncResource,
  type RevenueWebhookVerification,
} from '@openanalytics/domain'
import { verifyStandardWebhookSignature } from './standard-webhooks-signature.ts'

/**
 * The Polar revenue adapter (ADR-0033, D1/D4; the D9 follow-up row for Polar).
 *
 * The second provider, and the thing it had to prove is that the second provider
 * is an **adapter** rather than an architecture. It is: no migration, no
 * environment variable, no OpenAPI change, no new grant. What it did cost is one
 * refactor the framework had already named — the webhook pipeline now hands an
 * adapter the whole header set, because Polar's event id is in a *header* and
 * `revenue-webhook.ts` could previously pass exactly one.
 *
 * SDK-free like the Stripe adapter beside it, for the same reason: `fetch`, a
 * typed outcome, and no third-party code on a path carrying a customer's own
 * key.
 *
 * The connection model is a customer-created **Organization Access Token** plus
 * a webhook endpoint they create in their Polar dashboard (D-P1). Polar can
 * register endpoints over the API — `POST /v1/webhooks/endpoints` returns the
 * secret — and doing so is a recorded follow-up; v1 keeps the existing two-step
 * connect so that adding a provider stays a catalog flip.
 *
 * ## What was verified against Polar's sandbox, and what was not
 *
 * Everything below was confirmed empirically on 2026-08-27 against
 * `sandbox-api.polar.sh` with a real organization, a real order and real signed
 * deliveries. The findings that contradict the documentation are the reason this
 * section exists rather than a link:
 *
 * - **The signing secret is not used only as the spec says.** Standard Webhooks
 *   says the HMAC key is the base64 *decoded* secret with its `whsec_` prefix
 *   stripped. In August 2026 Polar HMACed under the secret's literal UTF-8
 *   bytes, prefix included; in December 2026 real deliveries to a `whsec_`
 *   endpoint failed under the literal bytes alone. Polar's own SDK tries both,
 *   and so does this adapter. See `standard-webhooks-signature.ts`.
 * - **The event body carries no id.** The envelope is `{type, timestamp, data}`
 *   and nothing else, so the only stable delivery identity is the `webhook-id`
 *   header (D-P4). Confirmed stable across a forced retry — three attempts, one
 *   `webhook-id`, while `webhook-timestamp` and `webhook-signature` were
 *   regenerated for each attempt. That is exactly the dedupe property the ledger
 *   needs, and it is why the replay tolerance can stay at five minutes: a retry
 *   an hour later still arrives freshly signed.
 * - **Collection paths need a trailing slash and object paths must not have
 *   one.** `/v1/orders` answers 307 to `/v1/orders/`; `/v1/orders/{id}/` answers
 *   307 to `/v1/orders/{id}`. Both forms are spelled out below rather than
 *   assembled, because a redirect on an authenticated request is a class of
 *   silent breakage nobody goes looking for.
 * - **Validation failures are 422, not 400.** They land in the same residual-4xx
 *   split the Stripe adapter uses, which is what makes a stale cursor recoverable
 *   rather than a credential flipped to `degraded`.
 * - **Unknown query parameters are ignored silently.** `/v1/refunds/` accepts
 *   `created_after` with a 200 and pays no attention to it, while `/v1/orders/`
 *   rejects a malformed one with a 422 — i.e. orders filters by date and refunds
 *   does not. The window is therefore applied server-side for orders and in this
 *   module for refunds; see `listObjects`.
 * - **Not verified: refund events.** No live `refund.created`, `refund.updated`
 *   or `order.refunded` was observed, because a refund needs a non-zero paid
 *   order and Polar's Stripe account refuses publishable-key card tokenization,
 *   so no card could be charged headlessly. The zero-amount order that *was*
 *   created cannot be refunded. The refund normalizer is written from Polar's
 *   documented schema and its enums (confirmed by probing the API's own
 *   validation errors), and this is recorded in ADR-0033 as the one gap the
 *   sandbox pass did not close.
 *
 * ## The subscription lifecycle (new vs renewal, MRR, churn)
 *
 * Added after the sandbox pass above, and **not** re-verified against a live
 * organization: this build had no Polar credentials. Every fact below is read
 * from Polar's published OpenAPI document (`https://api.polar.sh/openapi.json`,
 * API version `2026-10`) and its API reference, and where the reference is
 * silent, from Polar's open-source server (`polarsource/polar`,
 * `server/polar/subscription/service.py` and `models/subscription.py`). The
 * three places that leans on the source rather than the docs are marked
 * "source, not docs" where they are used.
 *
 * - **An order is its own invoice.** `Order.billing_reason` is `purchase |
 *   subscription_create | subscription_cycle | subscription_update |
 *   subscription_meter_cycle` and `Order.subscription_id` names the
 *   subscription, so every paid order yields an invoice hint keyed on the
 *   order's id and the shared purchase-kind join labels its charge
 *   (https://polar.sh/docs/api-reference/webhooks/order.created).
 * - **A subscription event carries the whole subscription and no previous
 *   state.** Unlike Stripe's `previous_attributes`, there is nothing in a
 *   `subscription.updated` saying what changed. So each observation carries
 *   `changesEventId`, and the head derives plan changes and scheduled/undone
 *   cancellations by comparing the stored snapshot with the new one.
 * - **`subscription.updated` fires for every change**, and the specific events
 *   (`active`, `canceled`, `uncanceled`, `revoked`, `past_due`, `paused`,
 *   `resumed`, `cycled`) are sent in addition to it
 *   (https://polar.sh/docs/api-reference/webhooks/subscription.updated). All of
 *   them are read the same way, so an endpoint subscribed to `updated` alone
 *   loses nothing.
 *
 * ## What this module is and is not allowed to do
 *
 * The two rules are the port's, and they are not softened here:
 *
 * - **It never throws.** Every failure is a typed outcome, because a throw on
 *   the webhook path is a 500 on a signed delivery Polar retries, and a throw on
 *   the sync path is an unclassified job failure with no credential state behind
 *   it.
 * - **No response body leaves it.** `detail` is a status line or a reason word.
 * - **Amounts are integer passthrough.** Every amount is read from one of
 *   Polar's own integer minor-unit fields with `asInteger`. Nothing is parsed
 *   from a decimal, nothing is multiplied by 100, and a non-integer is refused
 *   rather than rounded.
 */

export const POLAR_REVENUE_PROVIDER_ID = 'polar'

/** Production. Sandbox is `https://sandbox-api.polar.sh/v1`, which the adapter
 * takes as a constructor argument so tests and a sandbox proof can point at it
 * without an environment variable existing (D-P8, D-P9). */
export const POLAR_API_BASE = 'https://api.polar.sh/v1'

/**
 * The Polar API version every request names. Polar answers an unversioned
 * request with its newest version, which became `2027-01` on 2027-01-11; the
 * payload shapes this adapter reads were taken from `2026-10` (see the
 * lifecycle notes above), so moving is a change to review, not one to drift
 * into.
 */
export const POLAR_API_VERSION = '2026-10'

/**
 * The probe: `GET /v1/orders/?limit=1` (D-P8).
 *
 * Orders is the resource every other one hangs off, so a token that can read it
 * is a token the sync path can start with. The response body is never read —
 * the question is "does this token work", not "what is in the account".
 */
const PROBE_PATH = '/orders/?limit=1'

/** A customer is waiting on a form submit, so this is a UX bound. */
const PROBE_TIMEOUT_MS = 10_000

/** The sync path's per-request deadline. Nobody is waiting; it is still a bound,
 * because a request with no deadline inside a leased job is a lease that expires
 * while a socket hangs. */
const SYNC_TIMEOUT_MS = 30_000

/** D4's page budget, and Polar's own documented list maximum. */
export const POLAR_LIST_PAGE_SIZE = 100

/**
 * The consumed event allowlist (D4, D-P2).
 *
 * The complete set of types Polar can send was read off the API's own validation
 * error for `POST /v1/webhooks/endpoints` — 41 types — so "unhandled" here means
 * a type that exists and is deliberately not read, never a type nobody checked
 * for. Anything outside this map is ledgered `ignored` and acked: an endpoint
 * subscribed broadly receives the organization's whole stream, and answering an
 * uninteresting type with a 4xx would make a customer's Polar dashboard show a
 * permanently failing endpoint.
 *
 * ## `order.refunded` produces a CHARGE, not a refund — a deviation from D-P2
 *
 * D-P2 maps `order.refunded` to a refund object. That cannot be implemented as
 * written: the event's `data` is an **Order**, so the only id it carries is the
 * order's, and `revenue_objects` is unique on `(site_id, provider, object_id)`
 * with **`object_kind` outside the key** (`0027_revenue_ingest.sql:145`). A
 * refund observation carrying the order's id would collide with the charge head
 * for that same order and the two would overwrite each other, flipping
 * `object_kind` back and forth on one row.
 *
 * So it maps the way Stripe's exactly-analogous `charge.refunded` does: it
 * updates the **charge**, whose status becomes `refunded` or
 * `partially_refunded` and whose gross is untouched — which is what D2d needs,
 * since the refund's own amount belongs in the refund's own bucket. The money
 * object for a refund comes from `refund.created`/`refund.updated`, which carry
 * a real Refund with an id of its own. Nothing is lost and the collision cannot
 * happen. Recorded in the ADR-0033 amendment.
 *
 * ## Why every order event runs through one rule
 *
 * D-P2 consumes `order.created`/`order.updated` as context-only "(unpaid)". They
 * are also emitted for orders that *are* paid — the sandbox delivered
 * `order.created`, `order.updated` and `order.paid` for one purchase — so the
 * rule is the order's own state rather than its event name: a paid-ish order
 * normalizes to a charge, anything else is understood-and-carried-no-money.
 * `order.paid` is always paid, so it always produces a charge; an unpaid
 * `order.created` is still `no_observations`, exactly as decided.
 */
const CONSUMED_EVENTS: Readonly<
  Record<string, 'order' | 'refund' | 'checkout' | 'subscription' | null>
> = {
  'order.paid': 'order',
  'order.refunded': 'order',
  'order.created': 'order',
  'order.updated': 'order',
  'refund.created': 'refund',
  'refund.updated': 'refund',
  /** Matching signal only (D-P2, D-P7). Carries no money object; see
   * `normalizeCheckoutHint`. */
  'checkout.updated': 'checkout',
  'checkout.created': 'checkout',
  /**
   * The subscription lifecycle. No money — the order events above are where a
   * subscription's money arrives — but each one is a full Subscription and
   * updates the subscription head. Every type's `data` is the same schema, so
   * one reader serves all of them; which type arrived is not an input.
   */
  'subscription.created': 'subscription',
  'subscription.active': 'subscription',
  'subscription.updated': 'subscription',
  'subscription.canceled': 'subscription',
  'subscription.uncanceled': 'subscription',
  'subscription.revoked': 'subscription',
  'subscription.past_due': 'subscription',
  'subscription.paused': 'subscription',
  'subscription.resumed': 'subscription',
  'subscription.cycled': 'subscription',
  'subscription.migrated': 'subscription',
}

/** The order statuses that mean money actually moved. Polar's own enum is
 * `draft | pending | paid | refunded | partially_refunded | void`. */
const PAID_ORDER_STATUSES: ReadonlySet<string> = new Set(['paid', 'refunded', 'partially_refunded'])

// --- Shape readers -----------------------------------------------------------

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const asString = (value: unknown): string | null => (typeof value === 'string' ? value : null)

/**
 * A Polar integer minor-unit amount, or null.
 *
 * `Number.isSafeInteger` rather than `Number.isFinite`, for the reason the
 * Stripe adapter gives: a value Polar would never send but a corrupted body
 * might — `1234.5`, `1e21` — must be refused rather than rounded, because a
 * rounded amount is a wrong number that looks exactly like a right one for the
 * rest of its life.
 */
const asInteger = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) ? value : null

/**
 * An ISO-8601 timestamp → Date. Polar sends RFC 3339 with microseconds
 * (`2026-08-27T19:36:23.943060Z`), which `Date.parse` truncates to milliseconds
 * — the precision the ordering decision works in anyway.
 */
function isoToDate(value: unknown): Date | null {
  const raw = asString(value)
  if (raw === null) return null
  const at = Date.parse(raw)
  return Number.isNaN(at) ? null : new Date(at)
}

/** Lowercase ISO-4217, as D5 stores it. */
function currencyOf(object: Record<string, unknown>, key = 'currency'): string | null {
  const raw = asString(object[key])
  return raw === null ? null : raw.toLowerCase()
}

/**
 * A reference that may be an id string or a nested object.
 *
 * Polar sends `customer_id` flat *and* an expanded `customer` on the same order,
 * and which of the two a given payload carries has moved between API versions.
 * Reading only one form is the bug that made every `invoice.paid` ignored in
 * production on 2026-07-26; both are read here from the start.
 */
function referenceId(flat: unknown, nested: unknown): string {
  const direct = asString(flat)
  if (direct !== null && direct !== '') return direct
  const expanded = asRecord(nested)
  return expanded ? (asString(expanded['id']) ?? '') : ''
}

/**
 * The site's own opaque reference on an order or a checkout (D-P7).
 *
 * Precedence, and each step is a different thing a customer may already be
 * doing:
 *
 * 1. `customer.external_id` — Polar's own field for "the id this merchant knows
 *    this customer by". It is exactly D5's `external_user_hash` input and the
 *    same class of value `client_reference_id` has held raw since CP2.
 * 2. `metadata.oa_external_id` — OA's own documented metadata key (D5).
 * 3. `metadata.reference_id` — the key a Polar **checkout link** propagates into
 *    order metadata, which is what a customer following Polar's own docs will
 *    already have set.
 *
 * ## The contract of what is returned, exactly
 *
 * The value is the MERCHANT'S, and this function does not know what it is.
 * `reference_id` in particular is a free-form key: a site that follows Polar's
 * checkout-link docs may have put its own customer number, an order number or
 * a campaign tag there, with no thought of analytics. So:
 *
 * - It is returned raw, and is not an email address (no key read here holds
 *   one by Polar's contract, and nothing derives one). Raw because the api holds no
 *   `ANONYMOUS_IDENTITY_SECRET` and cannot hash it (D6 amendment).
 * - It is stored raw in exactly one place: the Postgres object head. The
 *   worker reads it there and derives two hashes, the `identify()` join key
 *   (`external_user_hash`) and a site-scoped equality hash
 *   (`revenueReferenceHash`), and only those reach ClickHouse.
 * - It matches a visitor ONLY if the site also called `oa.identify()` with
 *   the same string. A reference that matches nothing is not an error and is
 *   not kept anywhere beyond the head.
 * - A value of the tracker's own shape (`oa_` + UUIDv7) is not a person and
 *   is never returned here: see `checkoutReference`.
 * - It is never logged, never in a metric label, never in a response.
 */
function siteReference(object: Record<string, unknown>): string {
  const customer = asRecord(object['customer'])
  const external = customer ? asString(customer['external_id']) : null
  if (external !== null && external !== '') return external

  // `customer_external_id` is the checkout object's flat spelling of the same
  // value; an order carries it under the expanded customer.
  const flat = asString(object['customer_external_id'])
  if (flat !== null && flat !== '') return flat

  const metadata = asRecord(object['metadata'])
  if (!metadata) return ''
  for (const key of ['oa_external_id', 'reference_id']) {
    const value = asString(metadata[key])
    // A checkout reference is not a person: see `checkoutReference`.
    if (value !== null && value !== '' && !CHECKOUT_REFERENCE.test(value)) return value
  }
  return ''
}

/**
 * The customer's email address, beside the customer it belongs to
 * (`RevenueCustomerContact`).
 *
 * An order and a subscription carry the expanded `customer`; a checkout
 * carries the flat `customer_email`, `customer_id` and `customer_external_id`.
 * Null without both an address and a customer id: the id is what the address
 * is filed under, and an open checkout has an address typed into a form and
 * no customer yet.
 *
 * The site's id for the customer is Polar's `external_id` and nothing else.
 * `siteReference` also reads free-form metadata, which is right for a matching
 * hint (a wrong one matches nothing) and wrong here: an address filed under a
 * campaign tag's hash would be shown for every order carrying the tag.
 *
 * `observedAt` is the caller's, and never the order's own `created_at`: the
 * `customer` Polar embeds is the customer record as it is when the payload is
 * written (it has its own `modified_at`), not as it was when the order was
 * placed. So a webhook's address is as of the event's `timestamp`, and a
 * listed page's is as of the read (`null`), whichever order the page is of.
 *
 * In flight only: this is the one function in the file that reads an address,
 * and what it returns goes into `customerContacts` and no other output.
 */
function customerContact(
  object: Record<string, unknown>,
  observedAt: Date | null,
): RevenueCustomerContact | null {
  const customer = asRecord(object['customer'])
  const email =
    (customer ? asString(customer['email']) : null) ?? asString(object['customer_email'])
  const customerId = referenceId(object['customer_id'], object['customer'])
  if (email === null || email === '' || customerId === '') return null
  const externalId =
    (customer ? asString(customer['external_id']) : null) ??
    asString(object['customer_external_id']) ??
    ''
  return { customerId, externalId, email, observedAt }
}

/** `{ customerContacts: [contact] }` when the object carried one, else nothing. */
function contactsOf(
  object: Record<string, unknown>,
  observedAt: Date,
): {
  readonly customerContacts?: readonly RevenueCustomerContact[]
} {
  const contact = customerContact(object, observedAt)
  return contact === null ? {} : { customerContacts: [contact] }
}

/**
 * The shape of the reference `oa.checkoutRef()` mints: `oa_` and a lowercase
 * UUIDv7. Exact, so a site's own id under the same key is never taken for one.
 *
 * One per PAGE LOAD, not one per checkout: the tracker mints it on the first
 * call and returns the same value until the page is left, so two checkouts
 * started from one page carry the same reference. That is harmless for
 * matching (both name the same visitor) and it means the reference is not
 * single-use, so nothing here treats it as a one-time token.
 */
const CHECKOUT_REFERENCE =
  /^oa_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/** Where a reference may be: OA's own key first, then the checkout-link key. */
const CHECKOUT_REFERENCE_KEYS = ['oa_ref', 'reference_id'] as const

/**
 * The site's checkout reference on an order, or null (Polar linking).
 *
 * The tracker's `oa.checkoutRef()` hands the site a reference and records it
 * against the visitor; the site puts it in the Polar checkout's metadata, as
 * `oa_ref` on a checkout it creates or as `reference_id` on a checkout link
 * (the one key a link copies from its query string into the checkout's
 * metadata, https://polar.sh/docs/features/checkout/links). Polar copies
 * checkout metadata onto the order and the subscription it creates
 * (https://polar.sh/docs/features/checkout/session, "Metadata").
 *
 * A renewal order has no checkout. It carries the subscription's metadata
 * (source, not docs: `build_subscription_order` in polarsource/polar sets the
 * order's `user_metadata` from the subscription), and the order payload also
 * expands its subscription, whose metadata is read as the fallback. Renewals
 * link through their subscription in the matcher anyway; this only lets a
 * renewal stand on its own reference when the first order is out of reach.
 *
 * Only a value of exactly the tracker's shape is returned, so nothing a site
 * stores under the same key for its own purposes — a user id, an order
 * number — is ever kept here.
 */
function checkoutReference(object: Record<string, unknown>): string | null {
  const sources = [
    asRecord(object['metadata']),
    asRecord(asRecord(object['subscription'])?.['metadata']),
  ]
  for (const metadata of sources) {
    if (!metadata) continue
    for (const key of CHECKOUT_REFERENCE_KEYS) {
      const value = asString(metadata[key])
      if (value !== null && CHECKOUT_REFERENCE.test(value)) return value
    }
  }
  return null
}

/**
 * The platform fee, or null when it is not readable.
 *
 * Polar is a merchant of record and reports its cut on the order itself —
 * `platform_fee_amount` with `platform_fee_currency` — so, unlike Stripe, a fee
 * costs no expansion and no second request.
 *
 * `null` means **unknown**, and the sandbox showed exactly the case that makes
 * the distinction matter: `platform_fee_amount: 0` alongside
 * `platform_fee_currency: null`. A currency-less fee is a fee Polar has not
 * settled yet, not a fee of zero, and `fee_currency: ''` is the honest record of
 * that. What must not happen is a `fee_minor: 0` that reads as "this cost
 * nothing".
 */
interface PolarFee {
  readonly minor: number
  readonly currency: string
}

function platformFee(object: Record<string, unknown>): PolarFee | null {
  const minor = asInteger(object['platform_fee_amount'])
  const currency = currencyOf(object, 'platform_fee_currency')
  if (minor === null || currency === null || currency === '') return null
  return { minor, currency }
}

// --- Normalizers -------------------------------------------------------------

/**
 * Build the canonical snapshot with every field present.
 *
 * Absent strings are `''` rather than `undefined`, for the two reasons the
 * Stripe adapter gives: the document is hashed for the three-way decision, so a
 * field that is sometimes missing and sometimes empty would hash differently for
 * identical states; and CP3 writes it into ClickHouse `String` columns, which
 * have no null.
 */
function snapshot(
  base: Pick<RevenueNormalizedObject, 'object_kind' | 'status' | 'livemode' | 'currency'>,
  amounts: { gross: number; fee: PolarFee | null },
  occurredAt: Date,
  refs: Partial<
    Pick<
      RevenueNormalizedObject,
      | 'parent_object_id'
      | 'order_id'
      | 'checkout_session_id'
      | 'client_reference_id'
      | 'subscription_id'
      | 'product_id'
      | 'product_name'
      | 'customer_id'
    >
  >,
): RevenueNormalizedObject {
  // A fee is only subtractable from a gross denominated in the same currency.
  // Polar settles a merchant of record's fee in the order's currency in the
  // ordinary case, but the field is its own and the guard costs nothing — and
  // `gross - fee` across two currencies is not a smaller number, it is a
  // meaningless one.
  const sameCurrency = amounts.fee !== null && amounts.fee.currency === base.currency

  return {
    object_kind: base.object_kind,
    status: base.status,
    livemode: base.livemode,
    currency: base.currency,
    gross_minor: amounts.gross,
    fee_minor: amounts.fee?.minor ?? 0,
    fee_currency: amounts.fee?.currency ?? '',
    net_minor: sameCurrency ? amounts.gross - (amounts.fee?.minor ?? 0) : amounts.gross,
    occurred_at: occurredAt.toISOString(),
    parent_object_id: refs.parent_object_id ?? '',
    order_id: refs.order_id ?? '',
    checkout_session_id: refs.checkout_session_id ?? '',
    client_reference_id: refs.client_reference_id ?? '',
    subscription_id: refs.subscription_id ?? '',
    product_id: refs.product_id ?? '',
    product_name: refs.product_name ?? '',
    customer_id: refs.customer_id ?? '',
  }
}

/**
 * An order's status in D5's vocabulary.
 *
 * Mostly a passthrough, because Polar's own enum already contains `refunded` and
 * `partially_refunded` — the two states Stripe makes you derive. The derivation
 * is kept anyway, and only ever *promotes* a `paid` order that carries a
 * non-zero `refunded_amount`: an order whose refund has been recorded on it but
 * whose status has not caught up would otherwise render as a clean sale, which
 * is telling the truth about the payment and lying about the money.
 *
 * The order's own gross is deliberately untouched by this — D2d puts the
 * refund's amount in the refund's bucket, not against the charge.
 */
function orderStatus(object: Record<string, unknown>): string {
  const status = asString(object['status'])
  if (status === 'refunded' || status === 'partially_refunded') return status

  const refunded = asInteger(object['refunded_amount']) ?? 0
  if (refunded > 0) {
    const net = asInteger(object['net_amount']) ?? 0
    return refunded >= net && net > 0 ? 'refunded' : 'partially_refunded'
  }
  return status === null || status === '' ? 'pending' : status
}

/**
 * An Order → a charge observation (D-P3).
 *
 * ## The amount is `net_amount`, and that is a parity decision
 *
 * Polar is a **merchant of record**: it collects tax and remits it, so
 * `total_amount` includes money the seller never receives. The sandbox order
 * confirmed the arithmetic exactly — `subtotal_amount 2500 − discount_amount
 * 2500 = net_amount 0`, and `total_amount 0 = net_amount + tax_amount 0` — so
 * `net_amount` is the post-discount, pre-tax figure, which is both the seller's
 * revenue and the number Polar's own dashboard reports. Using `total_amount`
 * would overstate every order by its tax.
 *
 * Returns null when a required field is missing or the wrong shape, which the
 * caller turns into `unsupported_object_shape` rather than a zero.
 */
function normalizeOrder(
  object: Record<string, unknown>,
  livemode: boolean,
): RevenueObservation | null {
  const objectId = asString(object['id'])
  const currency = currencyOf(object)
  const gross = asInteger(object['net_amount'])
  const created = isoToDate(object['created_at'])
  if (objectId === null || currency === null || gross === null || created === null) return null

  const product = asRecord(object['product'])
  const reference = checkoutReference(object)

  const observation: RevenueObservation = {
    objectId,
    objectKind: 'charge',
    snapshotAt: created,
    normalized: snapshot(
      { object_kind: 'charge', status: orderStatus(object), livemode, currency },
      { gross, fee: platformFee(object) },
      created,
      {
        // Polar's order id is the order identity. There is no PaymentIntent
        // layer here — an order is not retried into several charges the way a
        // Stripe PaymentIntent is — so the object's own id is the join key, and
        // it is what a refund's `order_id` points back at.
        order_id: objectId,
        // The order's own checkout, else the one that started its
        // subscription. A renewal or the first payment after a trial has no
        // checkout of its own, but the order expands its subscription
        // (`OrderSubscription.checkout_id` in the OpenAPI document), and that
        // is the checkout whose success page the buyer came back to. The
        // matcher prefers the subscription's earliest linked payment anyway;
        // this lets such a payment link when there is none.
        checkout_session_id:
          asString(object['checkout_id']) ||
          (asString(asRecord(object['subscription'])?.['checkout_id']) ?? ''),
        client_reference_id: siteReference(object),
        customer_id: referenceId(object['customer_id'], object['customer']),
        subscription_id: referenceId(object['subscription_id'], object['subscription']),
        product_id: referenceId(object['product_id'], object['product']),
        product_name: product ? (asString(product['name']) ?? '') : '',
      },
    ),
  }
  // Set only when there is one: an absent field keeps the payload hash of
  // every order stored before the field existed (`canonicalize` skips it).
  return reference === null
    ? observation
    : { ...observation, normalized: { ...observation.normalized, checkout_reference: reference } }
}

/**
 * A paid Order → the invoice hint that labels its charge.
 *
 * Polar has no separate invoice object to join: the order names its own
 * `billing_reason` and its subscription. The hint is keyed on the order's id
 * in all three places — invoice, order and charge — because the charge head
 * for a Polar order carries that id as both its object id and its `order_id`,
 * so either side of the read join finds it.
 *
 * `occurredAt` is the order's `created_at`, the same instant the charge fact
 * carries, which is what keeps the hint inside the join's time neighbourhood.
 * An order with no `billing_reason` (a payload older than the field) yields a
 * hint with an empty reason, which the projection leaves unlabelled and the
 * read treats as a one-off — the pre-lifecycle behaviour, never a wrong label.
 */
function normalizeOrderHint(object: Record<string, unknown>): RevenueInvoiceHint | null {
  const orderId = asString(object['id'])
  const created = isoToDate(object['created_at'])
  if (orderId === null || orderId === '' || created === null) return null
  return {
    invoiceId: orderId,
    subscriptionId: referenceId(object['subscription_id'], object['subscription']),
    billingReason: orderBillingReason(object, created),
    orderId,
    chargeId: orderId,
    customerId: referenceId(object['customer_id'], object['customer']),
    occurredAt: created,
  }
}

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

/** One billing interval, at its shortest (a month is 28 days here on purpose). */
const INTERVAL_FLOOR_MS: Readonly<Record<string, number>> = {
  day: DAY_MS,
  week: 7 * DAY_MS,
  month: 28 * DAY_MS,
  year: 365 * DAY_MS,
}

/**
 * How long after a trial ends its first paid cycle may be created.
 *
 * At the trial's end in the ordinary case. A trial with no payment method
 * waits in `trial_ended` for the customer to add one, and Polar revokes it 14
 * days after the trial ended, so a conversion can come that late and no later.
 */
const TRIAL_CONVERSION_GRACE_MS = 15 * DAY_MS

/**
 * An order's billing reason, with a trial's two orders told apart.
 *
 * Polar's own word, except in two cases the word gets wrong for a trial (see
 * `TRIAL_START_BILLING_REASON`). Both are decided from this one order and the
 * subscription it expands, nothing else, so the answer cannot depend on which
 * other orders have been imported:
 *
 * - **The trial start.** `subscription_create`, a net amount of zero, and a
 *   subscription whose trial ends after the order was created. A free first
 *   period that is not a trial (a 100% discount, a free product) has no
 *   `trial_end` and stays `subscription_create`.
 * - **The trial's first paid cycle.** `subscription_cycle`, an amount above
 *   zero, and created in the window that starts when the trial ends and is
 *   shorter than one billing interval (and than the 15 days a card-less trial
 *   can wait). One interval is the bound that matters: the SECOND cycle is
 *   created a whole interval after the trial ended, so it is never inside it,
 *   and a renewal years into a subscription that once had a trial is nowhere
 *   near. That is the protection for a history that was imported in part: an
 *   old subscription's cycles are never promoted just because its first
 *   orders are missing.
 *
 * A subscription the order does not expand, or one with no trial dates, keeps
 * Polar's word. So does a day-interval subscription's late card-less
 * conversion, which the one-interval bound gives up on rather than risk
 * calling the second day's renewal a conversion.
 */
function orderBillingReason(object: Record<string, unknown>, created: Date): string {
  const reason = asString(object['billing_reason']) ?? ''
  const subscription = asRecord(object['subscription'])
  const trialEnd = isoToDate(subscription?.['trial_end'])
  if (subscription === null || trialEnd === null) return reason
  const net = asInteger(object['net_amount'])
  if (net === null) return reason

  if (reason === 'subscription_create') {
    return net === 0 && trialEnd.getTime() > created.getTime() ? TRIAL_START_BILLING_REASON : reason
  }
  if (reason === 'subscription_cycle' && net > 0) {
    const interval = asString(subscription['recurring_interval']) ?? ''
    const count = asInteger(subscription['recurring_interval_count']) ?? 1
    const oneInterval = (INTERVAL_FLOOR_MS[interval] ?? DAY_MS) * Math.max(1, count)
    const sinceTrialEnd = created.getTime() - trialEnd.getTime()
    // An hour of slack before: the cycle is created by a scheduler and the
    // two clocks are not one clock.
    if (
      sinceTrialEnd >= -HOUR_MS &&
      sinceTrialEnd < Math.min(oneInterval, TRIAL_CONVERSION_GRACE_MS)
    ) {
      return TRIAL_CONVERSION_BILLING_REASON
    }
  }
  return reason
}

// --- Subscriptions -----------------------------------------------------------

/** Polar's `paused`, renamed. See `normalizeSubscription`. */
const BILLING_PAUSED_STATUS = 'billing_paused'

/** Statuses Polar calls revoked: access is gone and nothing more is billed. */
const REVOKED_STATUSES: ReadonlySet<string> = new Set(['canceled', 'unpaid'])

const isoOrNull = (value: unknown): string | null => isoToDate(value)?.toISOString() ?? null

/**
 * The sum of a subscription's fixed prices in its own currency, or null when
 * that is not the whole list price (a pay-what-you-want, seat-based or
 * unit-based price, whose amount is not a constant on the price).
 */
function fixedPriceSum(object: Record<string, unknown>, currency: string): number | null {
  const prices = object['prices']
  if (!Array.isArray(prices)) return null
  let sum = 0
  let counted = 0
  for (const row of prices) {
    const price = asRecord(row)
    if (!price) return null
    const type = asString(price['amount_type'])
    // Metered prices have no amount before the invoice and are not in
    // `amount` either; they are left out of MRR on both sides.
    if (type === 'metered_unit' || type === 'metered_tiers') continue
    if (type !== 'fixed') return null
    if ((asString(price['price_currency']) ?? '').toLowerCase() !== currency) continue
    const amount = asInteger(price['price_amount'])
    if (amount === null) return null
    sum += amount
    counted += 1
  }
  return counted === 0 ? null : sum
}

/**
 * The amount a discount took off, inverted from the discounted amount, or null
 * when it cannot be inverted (a 100 % discount, or a fixed one that swallowed
 * the whole price).
 */
function listAmountFromDiscount(
  amount: number,
  discount: Record<string, unknown>,
  currency: string,
): number | null {
  if (amount <= 0) return null
  if (asString(discount['type']) === 'percentage') {
    const basisPoints = asInteger(discount['basis_points'])
    if (basisPoints === null || basisPoints <= 0 || basisPoints >= 10_000) return null
    // Half-up integer division: amount × 10000 / (10000 − bp).
    const denominator = 10_000 - basisPoints
    return Math.floor((amount * 10_000 * 2 + denominator) / (2 * denominator))
  }
  // Fixed: `amounts` is the per-currency map; `amount`/`currency` is its
  // deprecated single-currency form, still sent beside it.
  const amounts = asRecord(discount['amounts'])
  const perCurrency = amounts ? asInteger(amounts[currency]) : null
  const legacy =
    (asString(discount['currency']) ?? '').toLowerCase() === currency
      ? asInteger(discount['amount'])
      : null
  const off = perCurrency ?? legacy
  return off === null || off <= 0 ? null : amount + off
}

/**
 * A subscription's recurring **list** amount per billing interval, in minor
 * units — what `subscriptionMrrMinor` normalizes to a month.
 *
 * `Subscription.amount` is Polar's own recurring amount: every static price,
 * with seats and units already multiplied in, **minus the applied discount**
 * (source, not docs: `Subscription.update_amount_and_currency`; the reference
 * only says "the amount of the subscription"). MRR here is list price, by the
 * rule `subscription-lifecycle.ts` states for Stripe, and for a reason Polar
 * makes sharper: it drops a `once` or `repeating` discount from the
 * subscription when it expires, so a discounted amount would show every
 * expired launch code as expansion MRR. So with a discount attached the
 * discount is undone — exactly when every price is a fixed one (their sum),
 * otherwise by inverting it, which a percentage can miss by a minor unit or
 * two through Polar's own rounding. With no discount, `amount` is the list
 * amount and is used as it is.
 *
 * The same known limitation as Stripe follows: a `forever` discount is not in
 * MRR. One more is Polar's alone: for tax-inclusive pricing `amount` includes
 * the tax, and the API exposes no net figure for a subscription.
 */
function subscriptionListAmount(object: Record<string, unknown>, currency: string): number | null {
  const amount = asInteger(object['amount'])
  if (amount === null) return null
  const discount = asRecord(object['discount'])
  if (!discount) return amount
  const list = fixedPriceSum(object, currency) ?? listAmountFromDiscount(amount, discount, currency)
  // A list price below the discounted one is a misreading, not a price.
  return list === null || list < amount ? amount : list
}

/** The id the subscription's one MRR item is labelled with: its first static
 * price by id, so the label does not depend on the order Polar lists them in. */
function firstStaticPriceId(object: Record<string, unknown>): string {
  const prices = object['prices']
  if (!Array.isArray(prices)) return ''
  const ids: string[] = []
  for (const row of prices) {
    const price = asRecord(row)
    const type = price ? asString(price['amount_type']) : null
    if (!price || type === 'metered_unit' || type === 'metered_tiers') continue
    const id = asString(price['id'])
    if (id !== null && id !== '') ids.push(id)
  }
  return ids.sort()[0] ?? ''
}

/**
 * A Polar Subscription → its normalized snapshot.
 *
 * Null without an id, a status, a `created_at` or a currency; none can be
 * defaulted honestly. No email or name is read here — `customer` is expanded
 * on the payload, and only its opaque id leaves this function. (The address
 * is read by `customerContact`, into its own list, for a site that turned
 * customer emails on.)
 *
 * ## One item, quantity one
 *
 * Polar bills a subscription one amount per interval (`recurring_interval` ×
 * `recurring_interval_count`), not a list of separately-quantified items, and
 * a seat price is tiered, so `amount / seats` is not a unit price. The
 * snapshot therefore carries a single item whose unit amount is the whole list
 * amount. A seat change, a unit change or a product change each moves that
 * amount, and so each reads as the plan change it is.
 *
 * ## Status, and the three places Polar's words differ from Stripe's
 *
 * - `paused` is a **paying subscription put on hold**: no order is created
 *   until it resumes (https://polar.sh/docs/api-reference/webhooks/subscription.paused).
 *   Stripe's `paused` means a trial that ended with no payment method, and the
 *   planner reads it that way, so Polar's is renamed `billing_paused` and
 *   carries **no items**: its MRR is zero while on hold. A pause therefore
 *   reads as contraction to zero and a resume as expansion back, and the
 *   subscription stays in the active count — it has not churned.
 * - `trial_ended` is Polar's word for Stripe's `paused`; the planner knows it
 *   by that name and reads the trial as expired.
 * - A revoked subscription (`canceled`, `unpaid`) with no `ended_at` is given
 *   one — `ends_at`, else `modified_at` — so that it nets to zero. `canceled`
 *   always carries `ended_at` (source, not docs); `unpaid` is documented as a
 *   revocation (`subscription.revoked`) without saying which timestamps it
 *   sets, which is why the fallback exists.
 *
 * `cancel_at` is `ends_at` only while `cancel_at_period_end` is true. `ends_at`
 * is also set on a `trial_ended` subscription (its reactivation deadline),
 * which is not a cancellation anybody scheduled.
 */
function normalizeSubscription(
  object: Record<string, unknown>,
  snapshotAt: Date,
  livemode: boolean,
): RevenueSubscriptionObservation | null {
  const subscriptionId = asString(object['id'])
  const created = isoOrNull(object['created_at'])
  const currency = currencyOf(object)
  const rawStatus = asString(object['status'])
  if (
    subscriptionId === null ||
    subscriptionId === '' ||
    created === null ||
    currency === null ||
    currency === '' ||
    rawStatus === null ||
    rawStatus === ''
  ) {
    return null
  }

  const lowered = rawStatus.toLowerCase()
  const onHold = lowered === 'paused'
  const status = onHold ? BILLING_PAUSED_STATUS : lowered

  const interval = asString(object['recurring_interval'])
  const listAmount = subscriptionListAmount(object, currency)
  const items: RevenueSubscriptionItem[] =
    onHold || listAmount === null || !isSubscriptionInterval(interval)
      ? []
      : [
          {
            price_id: firstStaticPriceId(object),
            product_id: referenceId(object['product_id'], object['product']),
            unit_amount_minor: listAmount,
            quantity: 1,
            interval,
            interval_count: asInteger(object['recurring_interval_count']) ?? 1,
          },
        ]

  const cancelAtPeriodEnd = object['cancel_at_period_end'] === true
  const endsAt = isoOrNull(object['ends_at'])
  const endedAt =
    isoOrNull(object['ended_at']) ??
    (REVOKED_STATUSES.has(lowered) ? (endsAt ?? isoOrNull(object['modified_at'])) : null)

  return {
    subscriptionId,
    snapshotAt,
    normalized: {
      status,
      livemode,
      customer_id: referenceId(object['customer_id'], object['customer']),
      currency,
      items,
      created_at: created,
      started_at: isoOrNull(object['started_at']) ?? created,
      trial_start: isoOrNull(object['trial_start']),
      trial_end: isoOrNull(object['trial_end']),
      cancel_at_period_end: cancelAtPeriodEnd,
      cancel_at: cancelAtPeriodEnd ? endsAt : null,
      canceled_at: isoOrNull(object['canceled_at']),
      ended_at: endedAt,
    },
  }
}

/**
 * A listed or fetched subscription's snapshot time: `modified_at`, else
 * `created_at`.
 *
 * Not the money heads' `created_at` rule, and deliberately. An order's amount
 * is fixed when it is created, so its creation time orders it well enough; a
 * subscription's whole purpose here is how it CHANGES, and a listed row
 * stamped with its creation time could never replace a head a webhook had
 * written — a missed `subscription.canceled` would stay missed through every
 * sweep. `modified_at` is the provider's own "this state dates from", so a row
 * changed since the stored head applies and one that is not newer is skipped.
 * A webhook's time is the event's, which is at or after the modification it
 * reports, so a listed row cannot outrank the webhook for the same state.
 */
function listedSubscription(
  object: Record<string, unknown>,
  livemode: boolean,
): RevenueSubscriptionObservation | null {
  const at = isoToDate(object['modified_at']) ?? isoToDate(object['created_at'])
  if (at === null) return null
  const observation = normalizeSubscription(object, at, livemode)
  if (!observation) return null
  return {
    ...observation,
    // A stable id per listed state, so re-listing the same modification
    // derives no change twice.
    changesEventId: `list:${observation.subscriptionId}:${at.toISOString()}`,
  }
}

/**
 * A Refund → a refund observation.
 *
 * The refund's **own** `amount`, with its `tax_amount` excluded — symmetric with
 * the order reading `net_amount`, so a full refund of an order nets to zero
 * against the charge it reverses instead of over-crediting it by the tax Polar
 * remitted on the seller's behalf.
 *
 * `fee` is deliberately left unread rather than set to zero. Polar exposes no
 * fee field on a refund, so whether it reverses its platform fee is a claim
 * about the provider this milestone has not verified against a real refund —
 * and `fee_currency: ''` says "unknown", which is the honest answer.
 * `RevenueTotals` already documents refund rows as contributing no fee, so this
 * matches the shipped contract.
 *
 * **Written from the documented schema, not from an observed event.** See the
 * module header: no live refund could be produced in the sandbox.
 */
function normalizeRefund(
  object: Record<string, unknown>,
  livemode: boolean,
): RevenueObservation | null {
  const objectId = asString(object['id'])
  const currency = currencyOf(object)
  const gross = asInteger(object['amount'])
  const created = isoToDate(object['created_at'])
  if (objectId === null || currency === null || gross === null || created === null) return null

  const orderId = referenceId(object['order_id'], object['order'])

  return {
    objectId,
    objectKind: 'refund',
    snapshotAt: created,
    normalized: snapshot(
      {
        object_kind: 'refund',
        // `succeeded | pending | failed | canceled` — Polar's four are already
        // D5's four, so this is a passthrough rather than a mapping.
        status: asString(object['status']) ?? 'pending',
        livemode,
        currency,
      },
      { gross, fee: null },
      created,
      {
        // The charge this refund reduces. Our charge head for a Polar order is
        // keyed on the order's id, so the parent link resolves directly.
        parent_object_id: orderId,
        order_id: orderId,
        customer_id: referenceId(object['customer_id'], object['customer']),
        subscription_id: referenceId(object['subscription_id'], object['subscription']),
      },
    ),
  }
}

/**
 * A Checkout → a match hint (D-P2, D-P7).
 *
 * Returns null without an id: the id is the hint's uniqueness key, and without
 * it a redelivery would insert a second row rather than update the first.
 *
 * `orderId` is **always empty**, and that is a property of Polar rather than an
 * omission. A checkout does not know the order it will produce — the order is
 * created afterwards and is the object that carries `checkout_id` — so the join
 * runs the other way, from the charge's `checkout_session_id` to this hint's
 * `checkoutSessionId`. `RevenueMatchHint.orderId` already documents the empty
 * case for exactly this shape.
 *
 * The hint carries no email address. The one a confirmed checkout has is read
 * by `customerContact`, into its own list, and kept only for a site that
 * turned customer emails on.
 */
function normalizeCheckoutHint(
  object: Record<string, unknown>,
  eventAt: Date,
): RevenueMatchHint | null {
  const checkoutSessionId = asString(object['id'])
  if (checkoutSessionId === null || checkoutSessionId === '') return null

  return {
    checkoutSessionId,
    orderId: '',
    clientReferenceId: siteReference(object),
    customerId: referenceId(object['customer_id'], object['customer']),
    // The event's time rather than the checkout's `created_at`: a checkout is
    // opened once and updated many times, so its creation time is not when this
    // match became true.
    occurredAt: eventAt,
  }
}

// --- The cursor --------------------------------------------------------------

/**
 * The pagination position, persisted verbatim in `revenue_sync_state.cursor`.
 *
 * Polar paginates by **page number**, which on its own is not safe to resume
 * from: rows created while a walk is in progress shift every later page and a
 * resumed walk would skip whatever moved across a boundary. So the cursor
 * carries the page *and the cutoff instant the walk was pinned to* — the window
 * end at the time the first page was read — and every page re-sends that cutoff
 * as `created_before`. The set being paged is then fixed for the whole walk and
 * a page number means the same thing on resume as it did when it was written.
 *
 * `page|cutoffISO`, opaque to the pipeline exactly as Stripe's `starting_after`
 * is. A cursor this module cannot parse is an `invalid_cursor` — drop it and
 * re-walk the window — rather than a silent restart at page one, which would
 * re-read the whole window and look like progress.
 */
interface PolarCursor {
  readonly page: number
  readonly cutoff: Date
}

function encodeCursor(cursor: PolarCursor): string {
  return `${String(cursor.page)}|${cursor.cutoff.toISOString()}`
}

function decodeCursor(raw: string): PolarCursor | null {
  const bar = raw.indexOf('|')
  if (bar < 0) return null
  const page = Number(raw.slice(0, bar))
  if (!Number.isSafeInteger(page) || page < 1) return null
  const cutoff = Date.parse(raw.slice(bar + 1))
  if (Number.isNaN(cutoff)) return null
  return { page, cutoff: new Date(cutoff) }
}

/**
 * The subscriptions walk's position: the money cursor plus a **phase**.
 *
 * `/v1/subscriptions/` has no `created` or `modified` filter. It has
 * `started_after`/`started_before` and `canceled_at_after`/`canceled_at_before`
 * (https://polar.sh/docs/api-reference/subscriptions/list), so a windowed walk
 * is two passes over two different sets:
 *
 * - `started` — subscriptions that started inside the window. On a backfill
 *   the window opens at the epoch and this is every subscription.
 * - `canceled` — subscriptions whose cancellation was requested inside the
 *   window, whenever they started. Only a reconcile sweep runs it: it is what
 *   repairs a missed `subscription.canceled` for a subscription older than the
 *   window, which a `started` filter alone could never see. A backfill has
 *   already listed everything.
 *
 * `phase:page|cutoffISO`, with the same pinned cutoff as the money cursor.
 */
type SubscriptionPhase = 'started' | 'canceled'
interface PolarSubscriptionCursor extends PolarCursor {
  readonly phase: SubscriptionPhase
}

function encodeSubscriptionCursor(cursor: PolarSubscriptionCursor): string {
  return `${cursor.phase}:${encodeCursor(cursor)}`
}

function decodeSubscriptionCursor(raw: string): PolarSubscriptionCursor | null {
  const colon = raw.indexOf(':')
  if (colon < 0) return null
  const phase = raw.slice(0, colon)
  if (phase !== 'started' && phase !== 'canceled') return null
  const rest = decodeCursor(raw.slice(colon + 1))
  return rest === null ? null : { phase, ...rest }
}

// --- HTTP helpers ------------------------------------------------------------

/** Bounded at five minutes: a header asking a leased job to sleep for an hour is
 * a header to disregard, since the runner's backoff brings the job back sooner
 * and more safely than an in-job sleep of that length. */
const MAX_RETRY_AFTER_MS = 300_000

function retryAfterMs(response: Response): number | undefined {
  const header = response.headers.get('retry-after')
  if (header === null) return undefined
  const seconds = Number(header.trim())
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)
  }
  const at = Date.parse(header)
  if (Number.isNaN(at)) return undefined
  return Math.min(Math.max(at - Date.now(), 0), MAX_RETRY_AFTER_MS)
}

interface PolarGetSuccess {
  readonly ok: true
  readonly body: Record<string, unknown>
}
interface PolarGetFailure {
  readonly ok: false
  readonly reason: 'unavailable' | 'unauthorized' | 'invalid_cursor'
  readonly detail: string
  readonly retryAfterMs?: number
  /** Polar answered 404: the object is not there, as opposed to the request
   * being wrong. Only `fetchObject` has a use for the distinction. */
  readonly missing?: boolean
}

/**
 * One authenticated GET, with every failure typed.
 *
 * The residual-4xx split is the Stripe adapter's and exists for the same reason:
 * every path and query this module sends is built here, so there is no shape of
 * request a *customer* can make invalid — except the one that comes from a
 * **stored value**, the pagination cursor. Folding a bad cursor into
 * `unauthorized` would flip a working credential to `degraded`, terminal the
 * backfill and tell the customer to check a key that works. On a list path a
 * residual 4xx is therefore `invalid_cursor` (drop it and re-walk); everywhere
 * else it stays `unauthorized`, whose recovery — check the token and its scopes
 * — is the actionable one.
 *
 * Polar spells validation failures `422` where Stripe spells them `400`. Both
 * are residual, so both land in the same split without a special case.
 */
async function polarGet(
  fetchImpl: typeof fetch,
  baseUrl: string,
  accessToken: string,
  path: string,
  options: { readonly cursorSensitive?: boolean } = {},
): Promise<PolarGetSuccess | PolarGetFailure> {
  let response: Response
  try {
    response = await fetchImpl(`${baseUrl}${path}`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: 'application/json',
        'polar-version': POLAR_API_VERSION,
      },
      signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
    })
  } catch {
    // DNS, TLS, a reset socket or our own deadline. All of them mean "we could
    // not ask", and none is evidence about the customer's token.
    return { ok: false, reason: 'unavailable', detail: 'polar request did not complete' }
  }

  if (response.status === 429) {
    const after = retryAfterMs(response)
    return {
      ok: false,
      reason: 'unavailable',
      detail: 'polar responded 429',
      ...(after === undefined ? {} : { retryAfterMs: after }),
    }
  }
  if (response.status >= 500) {
    return {
      ok: false,
      reason: 'unavailable',
      detail: `polar responded ${String(response.status)}`,
    }
  }
  if (response.status === 401 || response.status === 403) {
    return {
      ok: false,
      reason: 'unauthorized',
      detail: `polar responded ${String(response.status)}`,
    }
  }

  const residual: PolarGetFailure['reason'] =
    options.cursorSensitive === true ? 'invalid_cursor' : 'unauthorized'

  if (response.status === 404) {
    return { ok: false, reason: residual, detail: 'polar responded 404', missing: true }
  }

  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null
  if (!response.ok || body === null) {
    return { ok: false, reason: residual, detail: `polar responded ${String(response.status)}` }
  }
  return { ok: true, body }
}

/**
 * Collection paths, **with the trailing slash Polar requires**.
 *
 * `/v1/orders` answers 307 to `/v1/orders/`. `fetch` would follow it and the
 * request would still work, which is precisely what makes the missing slash the
 * kind of thing that survives review and doubles every list request in
 * production.
 */
const LIST_PATHS: Readonly<Record<RevenueSyncResource, string>> = {
  charges: '/orders/',
  refunds: '/refunds/',
  disputes: '/disputes/',
}

/** Single-object paths, **without** a trailing slash — the opposite convention,
 * verified: `/v1/orders/{id}/` answers 307 to `/v1/orders/{id}`. */
const OBJECT_PATHS: Readonly<Record<RevenueObjectKind, string>> = {
  charge: '/orders',
  refund: '/refunds',
  dispute: '/disputes',
}

/**
 * Which resources accept `created_after` / `created_before`.
 *
 * **Only orders.** `/v1/refunds/` and `/v1/disputes/` accept the parameters with
 * a 200 and ignore them — verified by sending a deliberately malformed date and
 * watching orders answer 422 while the others answered 200 with a full page. A
 * window "applied" by an ignored parameter is the worst of both worlds: it looks
 * bounded and is not.
 */
const SERVER_SIDE_WINDOW: Readonly<Record<RevenueSyncResource, boolean>> = {
  charges: true,
  refunds: false,
  disputes: false,
}

// --- The adapter -------------------------------------------------------------

export function createPolarRevenueAdapter(
  fetchImpl: typeof fetch = fetch,
  baseUrl: string = POLAR_API_BASE,
): RevenueAdapter & RevenueLifecycleAdapter {
  // Polar has no `livemode` field on any object: sandbox and production are
  // separate hosts holding separate organizations, so the environment IS the
  // base URL and there is nothing on a payload to read. Derived once here rather
  // than guessed per object.
  const livemode = baseUrl === POLAR_API_BASE

  const normalizers: Readonly<
    Record<RevenueObjectKind, (object: Record<string, unknown>) => RevenueObservation | null>
  > = {
    charge: (object) => normalizeOrder(object, livemode),
    refund: (object) => normalizeRefund(object, livemode),
    // Unreachable in v1 — no event maps to it and `listObjects` returns an empty
    // page — but present so the record is total and a future dispute normalizer
    // has one obvious place to land.
    dispute: () => null,
  }

  return {
    providerId: POLAR_REVENUE_PROVIDER_ID,

    async verifyCredential(secretKey: string): Promise<RevenueCredentialVerification> {
      let response: Response
      try {
        response = await fetchImpl(`${baseUrl}${PROBE_PATH}`, {
          method: 'GET',
          headers: {
            authorization: `Bearer ${secretKey}`,
            accept: 'application/json',
            'polar-version': POLAR_API_VERSION,
          },
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        })
      } catch {
        return { outcome: 'unavailable', detail: 'polar probe did not complete' }
      }

      if (response.status === 401 || response.status === 403) {
        // 401 is a token Polar does not recognise (revoked, mistyped, wrong
        // organization); 403 is a token without the orders scope. Both are the
        // customer's to fix in their own dashboard, and the recovery is one
        // sentence for either.
        return { outcome: 'unauthorized', detail: `polar responded ${String(response.status)}` }
      }
      if (response.status === 429 || response.status >= 500) {
        return { outcome: 'unavailable', detail: `polar responded ${String(response.status)}` }
      }
      if (!response.ok) {
        // The request is built entirely by this module, so there is no shape of
        // it a customer could make invalid. A residual 4xx therefore means the
        // token did not buy the read.
        return { outcome: 'unauthorized', detail: `polar responded ${String(response.status)}` }
      }

      // The body is deliberately not read: it is a page of a customer's real
      // orders, and this call's only question is answered by the status line.
      return { outcome: 'ok' }
    },

    /**
     * Signature verification, delegated to the Standard Webhooks verifier.
     *
     * Three headers, not one — which is why the port hands an adapter the whole
     * header set (D-P4). `secretEncoding: 'raw-or-base64'` tries the secret's
     * literal bytes (what sandbox deliveries used in August 2026) and then the
     * specification's decoded key, exactly as Polar's own SDK does; the module
     * it calls explains why.
     */
    verifyWebhook(input): RevenueWebhookVerification {
      const headers = input.headers ?? {}
      const verified = verifyStandardWebhookSignature({
        rawBody: input.rawBody,
        webhookId: headers['webhook-id'],
        webhookTimestamp: headers['webhook-timestamp'],
        signatureHeader: headers['webhook-signature'],
        secret: input.signingSecret,
        secretEncoding: 'raw-or-base64',
        ...(input.now === undefined ? {} : { now: input.now }),
      })
      return verified.ok ? { ok: true } : { ok: false, reason: verified.reason }
    },

    /**
     * A Polar event → zero or more canonical observations.
     *
     * **The event id comes from the header set, not the body** (D-P4): Polar's
     * envelope is `{type, timestamp, data}` and carries no id at all. The
     * `webhook-id` header is the delivery identity and is constant across
     * retries, which is the exact property `revenue_provider_events` needs to
     * dedupe a redelivery. Without it there is nothing to ledger, so a body with
     * no header set is `malformed_event` rather than an event with a fabricated
     * id.
     */
    normalizeEvent(parsedEvent: unknown, context): RevenueNormalizeOutcome {
      const event = asRecord(parsedEvent)
      const eventType = event ? asString(event['type']) : null
      const eventAt = event ? isoToDate(event['timestamp']) : null
      const eventId = context?.headers?.['webhook-id']
      if (!event || eventType === null || eventAt === null || !eventId) {
        return { ok: false, reason: 'malformed_event' }
      }

      const base = { eventId, eventType, eventAt }

      if (!(eventType in CONSUMED_EVENTS)) return ignored(base, 'unhandled_event_type')
      const kind = CONSUMED_EVENTS[eventType]
      if (kind === null || kind === undefined) return ignored(base, 'no_observations')

      const object = asRecord(event['data'])
      if (!object) return ignored(base, 'unsupported_object_shape')

      if (kind === 'checkout') {
        const hint = normalizeCheckoutHint(object, eventAt)
        if (hint) {
          return {
            ok: true,
            event: { ...base, observations: [], hints: [hint], ...contactsOf(object, eventAt) },
          }
        }
        return ignored(base, 'no_observations')
      }

      if (kind === 'subscription') {
        // The event's time, as for a money head. `changesEventId` is the
        // delivery id: Polar says nothing about the previous state, so the
        // head derives what changed from the snapshot it replaces.
        const subscription = normalizeSubscription(object, eventAt, livemode)
        if (!subscription) return ignored(base, 'unsupported_object_shape')
        return {
          ok: true,
          event: {
            ...base,
            observations: [],
            subscriptions: [{ ...subscription, changesEventId: eventId }],
            ...contactsOf(object, eventAt),
          },
        }
      }

      if (kind === 'order' && !PAID_ORDER_STATUSES.has(asString(object['status']) ?? '')) {
        // Understood, and carrying no money yet — a draft or pending order. Its
        // own event will arrive when it is paid.
        return ignored(base, 'no_observations')
      }

      const observation = normalizers[kind === 'order' ? 'charge' : 'refund'](object)
      if (!observation) return ignored(base, 'unsupported_object_shape')

      // A paid order also says what KIND of payment it was. Beside the charge,
      // never inside it: the hint can relabel a charge and cannot change one.
      const hint = kind === 'order' ? normalizeOrderHint(object) : null

      return {
        ok: true,
        event: {
          ...base,
          // **The event's time, not the object's.** The webhook's ordering input
          // is when the provider said this state was true; the object's own
          // `created_at` never moves, so using it would make every update to one
          // order carry the same snapshot time and collapse into a permanent
          // equal-timestamp tie.
          observations: [{ ...observation, snapshotAt: eventAt }],
          ...(hint === null ? {} : { invoiceHints: [hint] }),
          // An order carries the customer; a refund carries only their id.
          ...(kind === 'order' ? contactsOf(object, eventAt) : {}),
        },
      }
    },

    /**
     * One page of a list endpoint.
     *
     * ## The walk is oldest-first, which Stripe could not do
     *
     * ADR-0033 D4 says the backfill walks its window oldest first, and CP2 had to
     * record a deviation because Stripe's list endpoints are reverse-chronological
     * with no ordering parameter. Polar takes `sorting=created_at`, so **this
     * adapter satisfies D4 as written** — the deviation is Stripe's alone, and
     * an interrupted Polar backfill holds a contiguous oldest-first prefix of the
     * window.
     *
     * It has to be asked for explicitly: Polar's own default is `-created_at`,
     * newest first.
     *
     * ## Disputes return one empty final page
     *
     * `/v1/disputes/` is a **real endpoint** — it validates its own `sorting`
     * enum, where a fabricated path 404s — so the honest statement is not that
     * Polar has no disputes but that this adapter does not read them (D-P2). Two
     * reasons, both the same one the Stripe adapter gives for not reading a
     * dispute's fee: Polar emits **no `dispute.*` webhook events at all** (read
     * off the API's own list of 41 event types), so nothing would keep a dispute
     * head current between sweeps; and no dispute object could be produced in the
     * sandbox, so its shape is unverified and a normalizer written against it
     * would be a guess. Recorded as a follow-up in ADR-0033 rather than shipped
     * unproven.
     *
     * (The first reason has since aged: Polar's API description at version
     * 2026-10 lists `dispute.created` and `dispute.updated`. Disputes are
     * still not read — the second reason stands — and those two events are
     * acknowledged as `unhandled_event_type`.)
     */
    async listObjects(
      secretKey: string,
      resource: RevenueSyncResource,
      options: RevenueListOptions,
    ): Promise<RevenueListOutcome> {
      if (resource === 'disputes') {
        return { ok: true, page: { observations: [], nextCursor: null, hasMore: false } }
      }

      let cursor: PolarCursor
      if (options.cursor !== null && options.cursor !== '') {
        const decoded = decodeCursor(options.cursor)
        if (decoded === null) {
          // A cursor written by an older build, or a corrupted row. Recoverable
          // by dropping it and re-walking — which is the caller's decision, and
          // the reason this is its own reason rather than `unauthorized`.
          return { ok: false, reason: 'invalid_cursor', detail: 'polar cursor is unreadable' }
        }
        cursor = decoded
      } else {
        // First page of the walk: pin the cutoff to the window end, so every
        // later page pages through a set that cannot grow underneath it.
        cursor = { page: 1, cutoff: options.windowEnd }
      }

      const limit = Math.min(Math.max(options.pageSize, 1), POLAR_LIST_PAGE_SIZE)
      const query = new URLSearchParams({
        limit: String(limit),
        page: String(cursor.page),
        // Ascending — D4's oldest-first, and not the default.
        sorting: 'created_at',
      })
      if (SERVER_SIDE_WINDOW[resource]) {
        query.set('created_after', options.windowStart.toISOString())
        query.set('created_before', cursor.cutoff.toISOString())
      }

      const result = await polarGet(
        fetchImpl,
        baseUrl,
        secretKey,
        `${LIST_PATHS[resource]}?${query.toString()}`,
        // The one request this module makes that carries a stored value.
        { cursorSensitive: options.cursor !== null && options.cursor !== '' },
      )
      if (!result.ok) return failure(result)

      const items = result.body['items']
      if (!Array.isArray(items)) {
        // A list response with no `items` array is not a page we can walk, and
        // treating it as an empty page would silently complete a resource that
        // was never read. `unavailable` rather than `unauthorized`: the token
        // clearly worked, something else did not.
        return { ok: false, reason: 'unavailable', detail: 'polar list response has no items' }
      }

      const kind = REVENUE_SYNC_RESOURCE_KINDS[resource]
      const normalize = normalizers[kind]
      const observations: RevenueObservation[] = []
      // An order is its own invoice, so the charges page carries the hints too
      // and labelling costs no second walk of `/v1/orders/`.
      const invoiceHints: RevenueInvoiceHint[] = []
      // One per customer: a backfilled page is mostly renewals of the same
      // few customers, and every order of one customer embeds the same
      // record, the customer as they are at this read. So which row it is
      // taken from does not matter, and its time is the read's (`null`).
      const contacts = new Map<string, RevenueCustomerContact>()
      // Only meaningful for a resource whose window this module has to apply
      // itself; see `SERVER_SIDE_WINDOW`.
      let pastWindow = false

      for (const row of items) {
        const object = asRecord(row)
        if (!object) continue
        const observation = normalize(object)
        // A list row's snapshot time is the OBJECT's own `created_at` (D4), which
        // is what the normalizer already set — so nothing overrides it here, and
        // that is the property making a backfill row structurally unable to
        // outrank a newer webhook for the same object.
        if (!observation) continue

        if (!SERVER_SIDE_WINDOW[resource]) {
          const at = observation.snapshotAt.getTime()
          if (at < options.windowStart.getTime()) continue
          if (at > options.windowEnd.getTime()) {
            // The walk is ascending, so everything after this row is later still.
            pastWindow = true
            continue
          }
        }
        observations.push(observation)
        if (resource === 'charges' && PAID_ORDER_STATUSES.has(asString(object['status']) ?? '')) {
          const hint = normalizeOrderHint(object)
          if (hint) invoiceHints.push(hint)
        }
        if (resource === 'charges') {
          const contact = customerContact(object, null)
          if (contact) contacts.set(contact.customerId, contact)
        }
      }

      const pagination = asRecord(result.body['pagination'])
      const maxPage = pagination ? (asInteger(pagination['max_page']) ?? 0) : 0
      const hasMore = !pastWindow && cursor.page < maxPage

      return {
        ok: true,
        page: {
          observations,
          ...(invoiceHints.length === 0 ? {} : { invoiceHints }),
          ...(contacts.size === 0 ? {} : { customerContacts: [...contacts.values()] }),
          // Null at the end of the walk rather than the next page number, so a
          // caller that stores it verbatim records "finished" rather than a
          // position it would resume from and re-read.
          nextCursor: hasMore
            ? encodeCursor({ page: cursor.page + 1, cutoff: cursor.cutoff })
            : null,
          hasMore,
        },
      }
    },

    async fetchObject(
      secretKey: string,
      objectKind: RevenueObjectKind,
      objectId: string,
    ): Promise<RevenueFetchOutcome> {
      if (objectKind === 'dispute') {
        // Nothing reads disputes in v1, so there is no object to be
        // authoritative about. Reported as "the provider has no such object",
        // which is the answer that lets a tie resolve as a skip instead of a
        // retry that could never succeed.
        return { ok: true, observation: null, missing: true }
      }

      const result = await polarGet(
        fetchImpl,
        baseUrl,
        secretKey,
        `${OBJECT_PATHS[objectKind]}/${encodeURIComponent(objectId)}`,
      )
      if (!result.ok) {
        // A 404 is a *success* for the caller's purpose: the tie-break asks
        // "what is true now", and "this object does not exist" is an answer.
        // Reporting it as a failure would leave the ledger row `received` and
        // make Polar redeliver forever over an object it has itself forgotten.
        if (result.missing === true) return { ok: true, observation: null, missing: true }
        return failure(result)
      }

      const observation = normalizers[objectKind](result.body)
      if (!observation) {
        return { ok: false, reason: 'unavailable', detail: 'polar object could not be read' }
      }
      return { ok: true, observation }
    },

    /**
     * One page of subscriptions. Invoices are one empty final page.
     *
     * ## Why `invoices` lists nothing
     *
     * Polar's invoice is the order, and `listObjects('charges')` already
     * returns each paid order's hint on the page that carries its charge.
     * Walking `/v1/orders/` a second time under this name would spend the page
     * budget twice to learn nothing new.
     *
     * ## The subscriptions walk
     *
     * Oldest-started first, page-numbered, pinned to a cutoff like the orders
     * walk: `started_before` is always sent, so a subscription that starts
     * while the walk is in progress cannot shift a page. Every status is
     * returned — the endpoint filters on `status` only when asked (source, not
     * docs) — which matters because a churned subscription is exactly what
     * churn is computed from. `started_after`/`started_before` are exclusive
     * bounds; the sweep's windows overlap by hours, so the boundary instant is
     * read by the next one.
     *
     * Needs `subscriptions:read`. A token connected before this existed
     * usually lacks it, and the answer is a 403: `unauthorized`, which the
     * sync counts and logs for the lifecycle walk **without** degrading the
     * credential — money keeps syncing, and the fix is a new token.
     */
    async listLifecycle(
      secretKey: string,
      resource: RevenueLifecycleSyncResource,
      options: RevenueListOptions,
    ): Promise<RevenueLifecycleListOutcome> {
      if (resource === 'invoices') {
        return {
          ok: true,
          page: { subscriptions: [], invoiceHints: [], nextCursor: null, hasMore: false },
        }
      }

      const hasCursor = options.cursor !== null && options.cursor !== ''
      let cursor: PolarSubscriptionCursor
      if (hasCursor) {
        const decoded = decodeSubscriptionCursor(options.cursor as string)
        if (decoded === null) {
          return { ok: false, reason: 'invalid_cursor', detail: 'polar cursor is unreadable' }
        }
        cursor = decoded
      } else {
        cursor = { phase: 'started', page: 1, cutoff: options.windowEnd }
      }

      // A backfill opens the window at the epoch: every subscription, however
      // old, is part of today's MRR. Only a bounded window has a second phase.
      const bounded = options.windowStart.getTime() > 0

      const query = new URLSearchParams({
        limit: String(Math.min(Math.max(options.pageSize, 1), POLAR_LIST_PAGE_SIZE)),
        page: String(cursor.page),
        // Ascending, and not the default (`-started_at`).
        sorting: 'started_at',
      })
      if (cursor.phase === 'started') {
        if (bounded) query.set('started_after', options.windowStart.toISOString())
        query.set('started_before', cursor.cutoff.toISOString())
      } else {
        query.set('canceled_at_after', options.windowStart.toISOString())
        query.set('canceled_at_before', cursor.cutoff.toISOString())
      }

      const result = await polarGet(
        fetchImpl,
        baseUrl,
        secretKey,
        `/subscriptions/?${query.toString()}`,
        { cursorSensitive: hasCursor },
      )
      if (!result.ok) return failure(result)

      const items = result.body['items']
      if (!Array.isArray(items)) {
        return { ok: false, reason: 'unavailable', detail: 'polar list response has no items' }
      }

      const subscriptions: RevenueSubscriptionObservation[] = []
      for (const row of items) {
        const object = asRecord(row)
        const observation = object === null ? null : listedSubscription(object, livemode)
        if (observation) subscriptions.push(observation)
      }

      const pagination = asRecord(result.body['pagination'])
      const maxPage = pagination ? (asInteger(pagination['max_page']) ?? 0) : 0
      let next: PolarSubscriptionCursor | null = null
      if (cursor.page < maxPage) {
        next = { ...cursor, page: cursor.page + 1 }
      } else if (cursor.phase === 'started' && bounded) {
        next = { phase: 'canceled', page: 1, cutoff: cursor.cutoff }
      }

      return {
        ok: true,
        page: {
          subscriptions,
          invoiceHints: [],
          nextCursor: next === null ? null : encodeSubscriptionCursor(next),
          hasMore: next !== null,
        },
      }
    },

    /** The head tie-break: the subscription as Polar holds it now. */
    async fetchSubscription(
      secretKey: string,
      subscriptionId: string,
    ): Promise<RevenueSubscriptionFetchOutcome> {
      const result = await polarGet(
        fetchImpl,
        baseUrl,
        secretKey,
        `/subscriptions/${encodeURIComponent(subscriptionId)}`,
      )
      if (!result.ok) {
        if (result.missing === true) return { ok: true, observation: null }
        return failure(result)
      }
      const observation = listedSubscription(result.body, livemode)
      if (!observation) {
        return { ok: false, reason: 'unavailable', detail: 'polar subscription could not be read' }
      }
      return { ok: true, observation }
    },
  }
}

function ignored(
  base: { eventId: string; eventType: string; eventAt: Date },
  reason: RevenueIgnoreReason,
): RevenueNormalizeOutcome {
  return { ok: true, event: { ...base, observations: [], ignored: reason } }
}

/** A typed GET failure, narrowed to the adapter's public failure shape. */
function failure(result: PolarGetFailure): RevenueSyncFailure {
  return {
    ok: false,
    reason: result.reason,
    detail: result.detail,
    ...(result.retryAfterMs === undefined ? {} : { retryAfterMs: result.retryAfterMs }),
  }
}

export { revenueObservationHash }
