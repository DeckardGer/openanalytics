import { REVENUE_RENORMALIZE_GENERATIONS } from '@openanalytics/domain'
import type { Logger } from '@openanalytics/observability'
import {
  listRevenueRenormalizeDue,
  readOldestRevenueRenormalizeCandidate,
  requestRevenueBackfill,
  settleRevenueRenormalization,
  type Database,
} from '@openanalytics/postgres'

/**
 * The renormalize sweep: re-read what an install already holds when an
 * adapter learns to read more (Postgres 0056).
 *
 * `REVENUE_RENORMALIZE_GENERATIONS` names, per provider, the adapter
 * generation stored objects must have been re-read under, and
 * `revenue_credentials.renormalized_generation` records what each credential
 * has reached. This loop closes the gap: for a credential below its
 * provider's generation with no backfill running, it either marks it done at
 * once (no stored object could be affected) or requests a backfill told the
 * oldest such object, so the walk reaches it past the connect-time window.
 *
 * It does not mark the credential when it requests the walk. The backfill
 * job does, on finishing (`settleRevenueRenormalization`) -- and only this
 * build's job does. That is the whole reason this is a loop over durable
 * state rather than a job a migration enqueued once: during a rolling upgrade
 * a worker from before the release can claim the job, walk its own window
 * with the adapter it has and complete it. Nothing is lost by that here. The
 * credential is still below its generation, and the next sweep asks again
 * until a worker that knows the generation is the one that finishes.
 *
 * An hour between sweeps, and one when the worker starts. The sweep is one
 * indexed read when nothing is due, which is every tick after the first few;
 * the hour bounds how often an old worker can be handed a walk it will waste.
 */

const DEFAULT_INTERVAL_MS = 3_600_000
/** Credentials one sweep touches; the next takes the rest. */
const BATCH = 50

export interface RevenueRenormalizeDeps {
  readonly db: Database
  readonly logger: Logger
}

export interface RevenueRenormalizeResult {
  readonly due: number
  readonly requested: number
  readonly settled: number
}

export async function renormalizeRevenueOnce(
  deps: RevenueRenormalizeDeps,
): Promise<RevenueRenormalizeResult> {
  let due = 0
  let requested = 0
  let settled = 0
  for (const [provider, generation] of Object.entries(REVENUE_RENORMALIZE_GENERATIONS)) {
    const credentials = await listRevenueRenormalizeDue(deps.db, {
      provider,
      generation,
      limit: BATCH,
    })
    for (const credential of credentials) {
      due += 1
      const oldest = await readOldestRevenueRenormalizeCandidate(deps.db, credential)
      if (oldest === null) {
        // Nothing stored that the adapter reads differently: done, no walk.
        if (await settleRevenueRenormalization(deps.db, credential)) settled += 1
        continue
      }
      const result = await requestRevenueBackfill(deps.db, {
        credentialId: credential.credentialId,
        siteId: credential.siteId,
        renormalizeFrom: oldest,
      })
      if (result.enqueued) {
        requested += 1
        deps.logger.info('revenue_renormalize_requested', {
          site_id: credential.siteId,
          credential_id: credential.credentialId,
          provider,
          generation,
          backfill_generation: result.generation,
        })
      }
    }
  }
  return { due, requested, settled }
}

export function startRevenueRenormalize(
  deps: RevenueRenormalizeDeps & { readonly intervalMs?: number },
): { stop(): Promise<void> } {
  let running = false
  let stopped = false
  const tick = async (): Promise<void> => {
    if (running || stopped) return
    running = true
    try {
      const result = await renormalizeRevenueOnce(deps)
      if (result.due > 0) deps.logger.info('revenue_renormalize_swept', { ...result })
    } catch (err) {
      // A database outage or a bug. Logged and swallowed: this loop shares a
      // process with batch ingest, and the next sweep retries everything.
      deps.logger.error('revenue_renormalize_tick_failed', { err, retryable: true })
    } finally {
      running = false
    }
  }
  void tick()
  const timer = setInterval(() => void tick(), deps.intervalMs ?? DEFAULT_INTERVAL_MS)
  timer.unref()
  return {
    async stop() {
      stopped = true
      clearInterval(timer)
      while (running) await new Promise((resolve) => setTimeout(resolve, 20))
    },
  }
}
