import { ApiError } from '@openanalytics/contracts'
import { Hono } from 'hono'
import type { ClickHouseReader } from './clickhouse.ts'
import { withTimeout, type Admission, type DoorVariables } from './limits.ts'
import {
  historyPlan,
  findOperation,
  queryRequestSchema,
  type AdmissionClass,
} from './operations.ts'
import { queryCacheKey, type CachedQueryResult, type QueryCache } from './query-cache.ts'
import { SharedReads } from './shared-reads.ts'

/**
 * `POST /v1/query` — the entire read surface of the gateway.
 *
 * The body has already been read and its signature verified by the time this
 * runs, so the handler's job is: parse, resolve the operation ID against the
 * allowlist, bind typed parameters, serve from the bounded cache when it can,
 * else execute under a deadline with ClickHouse-side cost guards.
 */

export interface QueryRouteDeps {
  readonly reader: ClickHouseReader
  readonly timeoutMs: number
  /** ClickHouse-side cost guards attached to every executed read. */
  readonly clickhouseSettings: Readonly<Record<string, string | number>>
  /** Omitted only in tests that assert on the uncached path. */
  readonly cache?: QueryCache
  /** TTL for a `cacheProfile: 'finalized'` operation; falls back to the cache
   * default when unset. The long band for provably-finalized session ranges. */
  readonly finalizedCacheTtlMs?: number
  /**
   * The limiter of each admission class (`QueryOperation.admissionClass`). A
   * read of a class with no limiter here runs under the door limit alone.
   */
  readonly admission?: Readonly<Partial<Record<AdmissionClass, Admission>>>
}

function parseBody(rawBody: string): unknown {
  try {
    return JSON.parse(rawBody) as unknown
  } catch {
    throw new ApiError('VALIDATION_FAILED', 'Request body is not valid JSON')
  }
}

export function createQueryRoute(deps: QueryRouteDeps): Hono<{ Variables: DoorVariables }> {
  const route = new Hono<{ Variables: DoorVariables }>()
  const sharedReads = new SharedReads<CachedQueryResult>()

  route.post('/query', async (c) => {
    const parsed = queryRequestSchema.safeParse(parseBody(c.get('rawBody')))
    if (!parsed.success) {
      throw new ApiError('VALIDATION_FAILED', 'Query request is malformed', {
        details: {
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.') || '(root)',
            message: issue.message,
          })),
        },
      })
    }

    // Allowlist resolution happens before anything else touches the network:
    // an unknown ID must never become a connection attempt, let alone a query
    // (docs snapshot 05, D-208).
    const operation = findOperation(parsed.data.operation)
    if (operation === undefined) {
      throw new ApiError('VALIDATION_FAILED', 'Unknown operation', {
        details: { operation: parsed.data.operation, reason: 'UNKNOWN_OPERATION' },
      })
    }

    const bound = operation.bindParams(parsed.data.params)
    const history = 'site_id' in bound ? parsed.data.history : undefined
    const sql = history || 'history_runs' in bound ? historyPlan(operation.id)! : operation.sql
    const parameters =
      history && sql !== operation.sql
        ? {
            ...bound,
            ...(sql.includes('{history_run:UUID}') && { history_run: history.run }),
            history_cutover: history.cutover.replace('T', ' ').replace('Z', ''),
          }
        : bound
    const logger = c.get('logger')
    // Aborted when the caller hangs up — the api drops its call when the
    // browser drops its request. A read nobody will receive stops there, in
    // the queue or in ClickHouse, and gives its slots back.
    const caller = c.req.raw.signal
    const startedAt = performance.now()

    // Cache lookup happens after binding, so the key is built from validated,
    // canonical parameters (site_id among them — the cache never mixes sites).
    // The caller's cache generation prefixes the key (ADR-0030, decision 6), so
    // a site whose `config_version` moved cannot read an entry computed under the
    // previous one. Absent behaves as 0, which is what every caller sent before
    // the field existed.
    const readKey = `${parsed.data.cache_epoch ?? 0}\u0000${queryCacheKey(operation.id, parameters)}`
    const cacheKey = deps.cache && operation.cacheable ? readKey : undefined
    if (cacheKey !== undefined && deps.cache) {
      const hit = deps.cache.get(cacheKey)
      if (hit !== undefined) {
        logger.info('query_served', {
          operation: operation.id,
          row_count: hit.rows.length,
          truncated: hit.truncated,
          cached: true,
          duration_ms: 0,
        })
        return c.json({
          operation: operation.id,
          rows: hit.rows,
          meta: {
            row_count: hit.rows.length,
            truncated: hit.truncated,
            elapsed_ms: 0,
            cached: true,
          },
        })
      }
    }

    // After the cache, so an answer already held costs no slot. The wait for a
    // slot is charged to the request's one deadline: a read admitted late has
    // that much less time to run, and the caller never waits past it.
    const admissionClass = operation.admissionClass(parameters)
    const admission = admissionClass === null ? undefined : deps.admission?.[admissionClass]
    const execute = async (waitedMs: number) => {
      // Admitted with nothing left of the deadline: the slot came free as the
      // budget ran out. Sending ClickHouse a statement it has a millisecond to
      // answer is work for nothing, so it is refused like a wait that timed out.
      const remainingMs = deps.timeoutMs - waitedMs
      if (remainingMs < 1) {
        throw new ApiError('SERVICE_UNAVAILABLE', 'Gateway is at capacity', {
          details: { admission: true },
        })
      }
      return await withTimeout(
        remainingMs,
        (signal) =>
          deps.reader.query({
            sql,
            parameters,
            signal,
            queryId: c.get('requestId'),
            settings: deps.clickhouseSettings,
          }),
        caller,
      )
    }

    const read = async (): Promise<CachedQueryResult> => {
      // Time already spent behind an identical read whose caller then left.
      const spentMs = performance.now() - startedAt
      const result =
        admission === undefined
          ? await execute(spentMs)
          : await admission.run(
              deps.timeoutMs - spentMs,
              (waitedMs) => execute(spentMs + waitedMs),
              {
                signal: caller,
                // Optional only for a route mounted without the door, in a test.
                ...(c.get('doorSlot') ? { doorSlot: c.get('doorSlot') } : {}),
              },
            )
      const truncated = result.rows.length > operation.maxRows
      const rows = truncated ? result.rows.slice(0, operation.maxRows) : result.rows
      // Stored before the read counts as finished, so a request arriving then
      // finds one or the other.
      if (cacheKey !== undefined && deps.cache) {
        // A finalized-range operation earns the long TTL; everything else gets
        // the cache's short default (ADR-0011's finalized-range refinement).
        const ttlMs = operation.cacheProfile === 'finalized' ? deps.finalizedCacheTtlMs : undefined
        deps.cache.set(cacheKey, { rows, truncated }, ttlMs)
      }
      return { rows, truncated }
    }

    let rows: CachedQueryResult['rows']
    let truncated: boolean
    let shared: boolean
    try {
      const answer = await sharedReads.run(readKey, caller, read, c.get('doorSlot'))
      ;({ rows, truncated } = answer.value)
      shared = answer.shared
    } catch (error) {
      if (caller.aborted) {
        // Nobody is listening for this answer, so it is neither a failure
        // nor a shed: one line, and a status the gone caller never sees.
        logger.info('query_abandoned', { operation: operation.id })
        throw new ApiError('SERVICE_UNAVAILABLE', 'The caller went away', {
          details: { operation: operation.id, abandoned: true },
        })
      }
      if (error instanceof ApiError && admissionClass !== null) {
        logger.warn('query_shed', { operation: operation.id, admission: admissionClass })
      }
      if (error instanceof ApiError) throw error
      // A timeout and a dead ClickHouse are both "try again later" to the
      // caller; the distinguishing detail belongs in the log, keyed by
      // request_id, not in the response.
      const timedOut = error instanceof Error && error.name === 'AbortError'
      logger.error('query_failed', {
        code: 'SERVICE_UNAVAILABLE',
        operation: operation.id,
        timed_out: timedOut,
        retryable: true,
        err: error,
      })
      throw new ApiError('SERVICE_UNAVAILABLE', 'Analytics query could not be completed', {
        status: timedOut ? 504 : 503,
        details: { operation: operation.id },
      })
    }

    const elapsedMs = Math.round(performance.now() - startedAt)

    logger.info('query_served', {
      operation: operation.id,
      row_count: rows.length,
      truncated,
      cached: false,
      // Answered by an identical read already running, not by its own.
      shared,
      duration_ms: elapsedMs,
    })

    return c.json({
      operation: operation.id,
      rows,
      meta: {
        row_count: rows.length,
        // Surfaced rather than silently applied: a caller must be able to tell a
        // complete answer from a capped one (AGENTS.md, interpretable emptiness).
        truncated,
        elapsed_ms: elapsedMs,
        cached: false,
      },
    })
  })

  return route
}
