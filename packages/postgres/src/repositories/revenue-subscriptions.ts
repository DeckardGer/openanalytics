import {
  decideRevenueObject,
  subscriptionChangesBetween,
  type RevenueInvoiceHint,
  type RevenueObjectDecision,
  type RevenueSubscriptionChange,
  type RevenueSubscriptionObservation,
  type RevenueSubscriptionSnapshot,
} from '@openanalytics/domain'
import { and, asc, eq, inArray, lt, sql } from 'drizzle-orm'
import type { Database, Executor } from '../client.ts'
import { newId } from '../ids.ts'
import {
  revenueInvoices,
  revenueSubscriptionChanges,
  revenueSubscriptions,
} from '../schema/revenue.ts'

/**
 * Subscription heads, subscription changes and invoice hints (Perier gap 7;
 * migration 0047).
 *
 * The same three rules the money repositories follow, applied to three tables
 * that hold no money:
 *
 * - A subscription head is decided by `decideRevenueObject` under its row
 *   lock, exactly like `applyRevenueObservation`: newer applies, older skips,
 *   an equal-time differing payload asks the caller to re-fetch. An observation
 *   carrying `changesEventId` (a provider that does not say what changed) also
 *   records the changes between the stored snapshot and the new one, under the
 *   same lock — so the diff is always against the state it replaces.
 * - A change is insert-only and keyed by the provider event, so a redelivery is
 *   a no-op. A change that DID insert bumps its head's `version`, because the
 *   projected lifecycle depends on it.
 * - An invoice hint is filled forward like a checkout hint, and its `version`
 *   moves only when the merged row actually differs.
 *
 * Every projection marker is written with the literal version projected and
 * guarded `projected_version < that`, so a write that lands between the read and
 * the mark leaves the row due rather than losing it (0028).
 */

// --- Subscription heads -------------------------------------------------------

export interface ApplyRevenueSubscriptionInput {
  readonly siteId: string
  readonly provider: string
  readonly observation: RevenueSubscriptionObservation
  readonly payloadHash: string
  /** The tie-break re-fetch's force-apply. */
  readonly force?: boolean
  readonly now?: Date
}

export interface AppliedRevenueSubscription {
  readonly decision: RevenueObjectDecision
  /** Changes derived from the snapshot diff and newly recorded. Zero unless
   * the observation carried `changesEventId` and replaced a stored head. */
  readonly changesDerived: number
}

export async function applyRevenueSubscriptionObservation(
  db: Database,
  input: ApplyRevenueSubscriptionInput,
): Promise<AppliedRevenueSubscription> {
  // Two attempts for the same reason as the money head: two first observations
  // of one subscription racing the insert. The loser re-reads and decides
  // against the winner's row.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await applySubscriptionOnce(db, input)
    if (result) return result
  }
  throw new Error('revenue subscription head could not be materialized')
}

async function applySubscriptionOnce(
  db: Database,
  input: ApplyRevenueSubscriptionInput,
): Promise<AppliedRevenueSubscription | null> {
  const now = input.now ?? new Date()
  const { observation } = input

  return await db.transaction(async (tx) => {
    const [stored] = await tx
      .select({
        id: revenueSubscriptions.id,
        snapshotAt: revenueSubscriptions.snapshotAt,
        payloadHash: revenueSubscriptions.payloadHash,
        version: revenueSubscriptions.version,
        normalized: revenueSubscriptions.normalized,
      })
      .from(revenueSubscriptions)
      .where(
        and(
          eq(revenueSubscriptions.siteId, input.siteId),
          eq(revenueSubscriptions.provider, input.provider),
          eq(revenueSubscriptions.subscriptionId, observation.subscriptionId),
        ),
      )
      .for('update')

    const decision = decideRevenueObject(
      stored ?? null,
      { snapshotAt: observation.snapshotAt, payloadHash: input.payloadHash },
      input.force === true ? { force: true } : {},
    )
    if (decision.action !== 'apply') return { decision, changesDerived: 0 }

    if (stored) {
      // Derived BEFORE the head moves, from the snapshot this apply replaces.
      // Insert-only and keyed by the event like every other change, so a
      // redelivery that somehow got here again records nothing twice. No extra
      // version bump: the head's own new version is projected with them.
      let changesDerived = 0
      if (observation.changesEventId !== undefined) {
        const changes = subscriptionChangesBetween({
          subscriptionId: observation.subscriptionId,
          providerEventId: observation.changesEventId,
          occurredAt: observation.snapshotAt,
          previous: stored.normalized,
          next: observation.normalized,
        })
        if (changes.length > 0) {
          const inserted = await tx
            .insert(revenueSubscriptionChanges)
            .values(
              changes.map((change) => ({
                id: newId(),
                siteId: input.siteId,
                provider: input.provider,
                subscriptionId: change.subscriptionId,
                providerEventId: change.providerEventId,
                kind: change.kind,
                occurredAt: change.occurredAt,
                fromMrrMinor: change.fromMrrMinor,
                toMrrMinor: change.toMrrMinor,
                createdAt: now,
              })),
            )
            .onConflictDoNothing({
              target: [
                revenueSubscriptionChanges.siteId,
                revenueSubscriptionChanges.provider,
                revenueSubscriptionChanges.providerEventId,
                revenueSubscriptionChanges.kind,
              ],
            })
            .returning({ id: revenueSubscriptionChanges.id })
          changesDerived = inserted.length
        }
      }

      await tx
        .update(revenueSubscriptions)
        .set({
          snapshotAt: observation.snapshotAt,
          payloadHash: input.payloadHash,
          version: decision.version,
          normalized: observation.normalized,
          updatedAt: now,
        })
        .where(eq(revenueSubscriptions.id, stored.id))
      return { decision, changesDerived }
    }

    const inserted = await tx
      .insert(revenueSubscriptions)
      .values({
        id: newId(),
        siteId: input.siteId,
        provider: input.provider,
        subscriptionId: observation.subscriptionId,
        snapshotAt: observation.snapshotAt,
        payloadHash: input.payloadHash,
        version: decision.version,
        normalized: observation.normalized,
        firstSeenAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({
        target: [
          revenueSubscriptions.siteId,
          revenueSubscriptions.provider,
          revenueSubscriptions.subscriptionId,
        ],
      })
      .returning({ id: revenueSubscriptions.id })
    return inserted.length > 0 ? { decision, changesDerived: 0 } : null
  })
}

export interface RevenueSubscriptionHeadRow {
  readonly id: string
  readonly siteId: string
  readonly provider: string
  readonly subscriptionId: string
  readonly snapshotAt: Date
  readonly payloadHash: string
  readonly version: number
  readonly normalized: RevenueSubscriptionSnapshot
  readonly firstSeenAt: Date
  readonly updatedAt: Date
  readonly projectedVersion: number
}

/** Test and reconciliation helper: one head by its provider id. */
export async function readRevenueSubscription(
  db: Executor,
  input: { readonly siteId: string; readonly provider: string; readonly subscriptionId: string },
): Promise<RevenueSubscriptionHeadRow | null> {
  const [row] = await db
    .select()
    .from(revenueSubscriptions)
    .where(
      and(
        eq(revenueSubscriptions.siteId, input.siteId),
        eq(revenueSubscriptions.provider, input.provider),
        eq(revenueSubscriptions.subscriptionId, input.subscriptionId),
      ),
    )
  return row ?? null
}

// --- Subscription changes -----------------------------------------------------

/**
 * Insert changes, ignoring ones already recorded, and re-queue the heads they
 * belong to.
 *
 * The bump is `version + 1` with `updated_at` untouched-but-for-now, inside the
 * same transaction as the insert, so a change can never be recorded without
 * its head becoming due. A change for a head that does not exist yet bumps
 * nothing — the head's own first apply (version 1) will be projected with it.
 */
export async function recordRevenueSubscriptionChanges(
  db: Database,
  input: {
    readonly siteId: string
    readonly provider: string
    readonly changes: readonly RevenueSubscriptionChange[]
    readonly now?: Date
  },
): Promise<{ readonly inserted: number }> {
  if (input.changes.length === 0) return { inserted: 0 }
  const now = input.now ?? new Date()

  return await db.transaction(async (tx) => {
    const inserted = await tx
      .insert(revenueSubscriptionChanges)
      .values(
        input.changes.map((change) => ({
          id: newId(),
          siteId: input.siteId,
          provider: input.provider,
          subscriptionId: change.subscriptionId,
          providerEventId: change.providerEventId,
          kind: change.kind,
          occurredAt: change.occurredAt,
          fromMrrMinor: change.fromMrrMinor,
          toMrrMinor: change.toMrrMinor,
          createdAt: now,
        })),
      )
      .onConflictDoNothing({
        target: [
          revenueSubscriptionChanges.siteId,
          revenueSubscriptionChanges.provider,
          revenueSubscriptionChanges.providerEventId,
          revenueSubscriptionChanges.kind,
        ],
      })
      .returning({ subscriptionId: revenueSubscriptionChanges.subscriptionId })

    const touched = [...new Set(inserted.map((row) => row.subscriptionId))]
    if (touched.length > 0) {
      await tx
        .update(revenueSubscriptions)
        .set({ version: sql`${revenueSubscriptions.version} + 1`, updatedAt: now })
        .where(
          and(
            eq(revenueSubscriptions.siteId, input.siteId),
            eq(revenueSubscriptions.provider, input.provider),
            inArray(revenueSubscriptions.subscriptionId, touched),
          ),
        )
    }
    return { inserted: inserted.length }
  })
}

/** Every change of a batch of subscriptions, grouped by subscription id. */
export async function readRevenueSubscriptionChanges(
  db: Executor,
  input: {
    readonly siteId: string
    readonly provider: string
    readonly subscriptionIds: readonly string[]
  },
): Promise<Map<string, RevenueSubscriptionChange[]>> {
  const wanted = [...new Set(input.subscriptionIds)]
  const out = new Map<string, RevenueSubscriptionChange[]>()
  if (wanted.length === 0) return out

  const rows = await db
    .select({
      subscriptionId: revenueSubscriptionChanges.subscriptionId,
      providerEventId: revenueSubscriptionChanges.providerEventId,
      kind: revenueSubscriptionChanges.kind,
      occurredAt: revenueSubscriptionChanges.occurredAt,
      fromMrrMinor: revenueSubscriptionChanges.fromMrrMinor,
      toMrrMinor: revenueSubscriptionChanges.toMrrMinor,
    })
    .from(revenueSubscriptionChanges)
    .where(
      and(
        eq(revenueSubscriptionChanges.siteId, input.siteId),
        eq(revenueSubscriptionChanges.provider, input.provider),
        inArray(revenueSubscriptionChanges.subscriptionId, wanted),
      ),
    )
    // Deterministic order, so the projection replays to identical rows.
    .orderBy(
      asc(revenueSubscriptionChanges.occurredAt),
      asc(revenueSubscriptionChanges.providerEventId),
      asc(revenueSubscriptionChanges.kind),
    )

  for (const row of rows) {
    const list = out.get(row.subscriptionId) ?? []
    list.push(row)
    out.set(row.subscriptionId, list)
  }
  return out
}

// --- Invoice hints ------------------------------------------------------------

const INVOICES_TABLE = 'revenue_invoices'
const fillForward = (column: string) =>
  `COALESCE(NULLIF(excluded.${column}, ''), ${INVOICES_TABLE}.${column})`
const FILLED_COLUMNS = [
  'subscription_id',
  'billing_reason',
  'order_id',
  'charge_id',
  'customer_id',
] as const

/**
 * Upsert invoice hints, filled forward, keyed on `(site, provider, invoice)`.
 *
 * `version` moves only when the merged row differs from the stored one — the
 * `setWhere` guard — so a redelivered `invoice.paid` updates nothing, writes no
 * new ClickHouse generation and re-queues no projection. `occurred_at` keeps the
 * EARLIER of the two: it is when the invoice was paid, and a later event about
 * the same payment does not move that.
 */
export async function recordRevenueInvoiceHints(
  db: Executor,
  input: {
    readonly siteId: string
    readonly provider: string
    readonly hints: readonly RevenueInvoiceHint[]
    readonly now?: Date
  },
): Promise<{ readonly written: number }> {
  if (input.hints.length === 0) return { written: 0 }
  const now = input.now ?? new Date()

  // One row per invoice per statement: Postgres refuses an ON CONFLICT DO
  // UPDATE that would touch the same row twice, and a list page can in
  // principle name an invoice twice. Later entries fill earlier ones forward.
  const merged = new Map<string, RevenueInvoiceHint>()
  for (const hint of input.hints) {
    const prior = merged.get(hint.invoiceId)
    merged.set(
      hint.invoiceId,
      prior === undefined
        ? hint
        : {
            invoiceId: hint.invoiceId,
            subscriptionId: hint.subscriptionId || prior.subscriptionId,
            billingReason: hint.billingReason || prior.billingReason,
            orderId: hint.orderId || prior.orderId,
            chargeId: hint.chargeId || prior.chargeId,
            customerId: hint.customerId || prior.customerId,
            occurredAt:
              hint.occurredAt.getTime() < prior.occurredAt.getTime()
                ? hint.occurredAt
                : prior.occurredAt,
          },
    )
  }

  const changed = sql.raw(
    `(${FILLED_COLUMNS.map(fillForward).join(', ')}, LEAST(excluded.occurred_at, ${INVOICES_TABLE}.occurred_at))` +
      ` IS DISTINCT FROM ` +
      `(${FILLED_COLUMNS.map((c) => `${INVOICES_TABLE}.${c}`).join(', ')}, ${INVOICES_TABLE}.occurred_at)`,
  )

  const written = await db
    .insert(revenueInvoices)
    .values(
      [...merged.values()].map((hint) => ({
        id: newId(),
        siteId: input.siteId,
        provider: input.provider,
        invoiceId: hint.invoiceId,
        subscriptionId: hint.subscriptionId,
        billingReason: hint.billingReason,
        orderId: hint.orderId,
        chargeId: hint.chargeId,
        customerId: hint.customerId,
        occurredAt: hint.occurredAt,
        createdAt: now,
        updatedAt: now,
      })),
    )
    .onConflictDoUpdate({
      target: [revenueInvoices.siteId, revenueInvoices.provider, revenueInvoices.invoiceId],
      set: {
        subscriptionId: sql.raw(fillForward('subscription_id')),
        billingReason: sql.raw(fillForward('billing_reason')),
        orderId: sql.raw(fillForward('order_id')),
        chargeId: sql.raw(fillForward('charge_id')),
        customerId: sql.raw(fillForward('customer_id')),
        occurredAt: sql.raw(`LEAST(excluded.occurred_at, ${INVOICES_TABLE}.occurred_at)`),
        version: sql.raw(`${INVOICES_TABLE}.version + 1`),
        updatedAt: now,
      },
      setWhere: changed,
    })
    .returning({ id: revenueInvoices.id })

  return { written: written.length }
}

export interface RevenueInvoiceRow {
  readonly id: string
  readonly siteId: string
  readonly provider: string
  readonly invoiceId: string
  readonly subscriptionId: string
  readonly billingReason: string
  readonly orderId: string
  readonly chargeId: string
  readonly customerId: string
  readonly occurredAt: Date
  readonly version: number
  readonly projectedVersion: number
  readonly updatedAt: Date
}

/** Test and reconciliation helper: one invoice hint by its provider id. */
export async function readRevenueInvoice(
  db: Executor,
  input: { readonly siteId: string; readonly provider: string; readonly invoiceId: string },
): Promise<RevenueInvoiceRow | null> {
  const [row] = await db
    .select(invoiceColumns)
    .from(revenueInvoices)
    .where(
      and(
        eq(revenueInvoices.siteId, input.siteId),
        eq(revenueInvoices.provider, input.provider),
        eq(revenueInvoices.invoiceId, input.invoiceId),
      ),
    )
  return row ?? null
}

const invoiceColumns = {
  id: revenueInvoices.id,
  siteId: revenueInvoices.siteId,
  provider: revenueInvoices.provider,
  invoiceId: revenueInvoices.invoiceId,
  subscriptionId: revenueInvoices.subscriptionId,
  billingReason: revenueInvoices.billingReason,
  orderId: revenueInvoices.orderId,
  chargeId: revenueInvoices.chargeId,
  customerId: revenueInvoices.customerId,
  occurredAt: revenueInvoices.occurredAt,
  version: revenueInvoices.version,
  projectedVersion: revenueInvoices.projectedVersion,
  updatedAt: revenueInvoices.updatedAt,
}

// --- Projection discovery and marks -----------------------------------------

/** Sites with a subscription head or an invoice hint still to project. */
export async function listSitesWithUnprojectedLifecycle(
  db: Executor,
  input: { readonly limit: number },
): Promise<string[]> {
  // Two small partial-index scans merged here, rather than one UNION, so each
  // stays a plain Drizzle query against its own partial index.
  const [subscriptionSites, invoiceSites] = await Promise.all([
    db
      .selectDistinct({ siteId: revenueSubscriptions.siteId })
      .from(revenueSubscriptions)
      .where(lt(revenueSubscriptions.projectedVersion, revenueSubscriptions.version))
      .orderBy(asc(revenueSubscriptions.siteId))
      .limit(input.limit),
    db
      .selectDistinct({ siteId: revenueInvoices.siteId })
      .from(revenueInvoices)
      .where(lt(revenueInvoices.projectedVersion, revenueInvoices.version))
      .orderBy(asc(revenueInvoices.siteId))
      .limit(input.limit),
  ])
  const all = new Set([...subscriptionSites, ...invoiceSites].map((row) => row.siteId))
  return [...all].sort().slice(0, input.limit)
}

export async function listUnprojectedRevenueSubscriptions(
  db: Executor,
  input: { readonly siteId: string; readonly limit: number },
): Promise<RevenueSubscriptionHeadRow[]> {
  return await db
    .select()
    .from(revenueSubscriptions)
    .where(
      and(
        eq(revenueSubscriptions.siteId, input.siteId),
        lt(revenueSubscriptions.projectedVersion, revenueSubscriptions.version),
      ),
    )
    .orderBy(asc(revenueSubscriptions.updatedAt), asc(revenueSubscriptions.id))
    .limit(input.limit)
}

export async function listUnprojectedRevenueInvoices(
  db: Executor,
  input: { readonly siteId: string; readonly limit: number },
): Promise<RevenueInvoiceRow[]> {
  return await db
    .select(invoiceColumns)
    .from(revenueInvoices)
    .where(
      and(
        eq(revenueInvoices.siteId, input.siteId),
        lt(revenueInvoices.projectedVersion, revenueInvoices.version),
      ),
    )
    .orderBy(asc(revenueInvoices.updatedAt), asc(revenueInvoices.id))
    .limit(input.limit)
}

type ProjectionMark = { readonly id: string; readonly version: number }

/**
 * The batch as one jsonb parameter, for `jsonb_to_recordset`. One mark per
 * row: were an id ever named twice, the higher version is the one a row at a
 * time would have ended on.
 */
function marksJson(marks: readonly ProjectionMark[]): string {
  const byId = new Map<string, number>()
  for (const mark of marks) {
    byId.set(mark.id, Math.max(byId.get(mark.id) ?? 0, mark.version))
  }
  return JSON.stringify([...byId].map(([id, version]) => ({ id, version })))
}

/**
 * Mark projected heads, guarded so a concurrent bump stays due.
 *
 * One statement for the batch. The guards are evaluated per row, exactly as
 * the one-UPDATE-per-mark loop this replaces did: a mark never moves
 * `projected_version` backwards, and never past the version the row is at.
 */
export async function markRevenueSubscriptionsProjected(
  db: Executor,
  input: { readonly marks: readonly ProjectionMark[] },
): Promise<{ readonly marked: number }> {
  if (input.marks.length === 0) return { marked: 0 }
  const result = await db.execute(sql`
    UPDATE ${revenueSubscriptions} AS s
       SET projected_version = m.version
      FROM jsonb_to_recordset(${marksJson(input.marks)}::jsonb) AS m(id uuid, version bigint)
     WHERE s.id = m.id AND s.projected_version < m.version AND s.version >= m.version
    RETURNING s.id
  `)
  return { marked: result.rows.length }
}

/** As `markRevenueSubscriptionsProjected`, for invoice hints. */
export async function markRevenueInvoicesProjected(
  db: Executor,
  input: { readonly marks: readonly ProjectionMark[] },
): Promise<{ readonly marked: number }> {
  if (input.marks.length === 0) return { marked: 0 }
  const result = await db.execute(sql`
    UPDATE ${revenueInvoices} AS i
       SET projected_version = m.version
      FROM jsonb_to_recordset(${marksJson(input.marks)}::jsonb) AS m(id uuid, version bigint)
     WHERE i.id = m.id AND i.projected_version < m.version AND i.version >= m.version
    RETURNING i.id
  `)
  return { marked: result.rows.length }
}
