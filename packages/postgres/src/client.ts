import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import * as schema from './schema/index.ts'

/**
 * Drizzle client over a `pg` Pool.
 *
 * The pool is created separately from the client so the owning service controls
 * its lifecycle (a Vercel function and a long-lived worker want very different
 * pool settings, and both must be able to `end()` it). The migration runner
 * keeps its own single `Client` on the separate migration credential
 * (`packages/postgres/src/migrate.ts`); this client uses the runtime credential
 * and never runs DDL.
 */

export type Schema = typeof schema

export interface PoolOptions {
  /** Told about a connection that failed while nothing was querying on it. */
  readonly onError?: (error: Error) => void
}

/**
 * A pool that survives losing its connections.
 *
 * The listeners are not optional, for the reason `createQueueClient` gives: an
 * `error` event nobody listens for throws, and every service holds idle
 * connections, so a Postgres restart would end the api, the collector and the
 * worker with it. `pg` has already dropped the connection by then and the next
 * query opens a new one. A query in flight still rejects to its own caller.
 *
 * Two of them, because the pool detaches its own listener while a client is
 * checked out: a connection lost inside a transaction but between two
 * statements emits on the client alone.
 */
export function createPool(connectionString: string, options: PoolOptions = {}): Pool {
  const pool = new Pool({ connectionString })
  const report = (error: Error): void => options.onError?.(error)
  pool.on('error', report)
  // `connect` fires once per connection, when it is opened rather than checked out.
  pool.on('connect', (client) => {
    client.on('error', () => undefined)
  })
  return pool
}

export function createDatabase(pool: Pool) {
  return drizzle(pool, { schema })
}

export type Database = ReturnType<typeof createDatabase>

/**
 * A database handle *or* an open transaction on one.
 *
 * A repository function that takes this can be called on its own — where it runs
 * in its own implicit transaction — or composed into a caller's transaction so
 * its write commits atomically with the caller's. That is not a convenience: the
 * deletion-start transaction (ADR-0030, D4 step 2) has to write the deletion
 * request, flip the site to `deleting` and enqueue the job as one unit, because
 * a crash between any two of them leaves a site nobody will ever delete.
 */
export type Executor = Database | Parameters<Parameters<Database['transaction']>[0]>[0]
