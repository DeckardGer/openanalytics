import { randomUUID } from 'node:crypto'
import { backfillFirstSeen } from '@openanalytics/clickhouse'
import { resolveEnvFileReferences } from '@openanalytics/domain'
import { createLogger, createServiceMetadata } from '@openanalytics/observability'
import { createDatabase, createPool } from '@openanalytics/postgres'
import { createFirstSeenFence } from './first-seen-fence.ts'

/**
 * `node apps/worker/dist/sessions/backfill-first-seen.js [--dry-run] [--if-needed] [--site <uuid>]... [--statement-seconds N]`
 *
 * The history half of ClickHouse migration 0034: fills `visitor_first_seen`
 * — what new and returning visitors are read from — from the stored session
 * facts. What it writes and why it is safe to repeat is in
 * `packages/clickhouse/src/backfill-first-seen.ts`.
 *
 * ## Why it lives with the worker
 *
 * It needs two stores. ClickHouse holds the facts, and only Postgres knows
 * whether a site is being deleted — a deleting site still has every one of its
 * facts until the purge, and filling it would write a deleted site's visitors
 * into a table nothing would ever empty again. So each site is filled under
 * the finalizer's own lease, the one a deletion takes before it purges, and
 * only while Postgres calls the site `active` or `suspended`
 * (`first-seen-fence.ts`).
 *
 * ## Modes
 *
 * - `--if-needed` is what the self-hosted migrate container runs on every
 *   start. It reads the backfill ledger and exits at once when a fill of the
 *   current model completed, so an ordinary start reads no session history
 * - with no flag it reconciles every site, ledger or not: the repair, and the
 *   rebuild after `ALTER TABLE visitor_first_seen DELETE WHERE site_id = …`
 * - `--site` names the sites. A run over named sites never records itself
 * - `--dry-run` counts and writes nothing, and takes no lease
 *
 * ## Credentials
 *
 * The migration identity: `CLICKHOUSE_MIGRATION_USER`/`_PASSWORD` (the only
 * one that may write `visitor_first_seen` directly and the ledger) and
 * `POSTGRES_MIGRATION_URL` or `DATABASE_URL`. `*_FILE` is resolved here
 * because this is its own first read of the environment (ADR-0065).
 *
 * Exit codes: 0 done, including nothing to do; 2 done but a site's lease was
 * held and the fill has to be run again; 64 bad arguments; 78 misconfigured;
 * 1 anything else.
 */

const logger = createLogger({
  service: createServiceMetadata({
    name: 'worker',
    version: process.env['SERVICE_VERSION'] ?? '0.0.0',
    commit: process.env['GIT_COMMIT'] ?? 'unknown',
    environment: process.env['ENVIRONMENT'] ?? 'local',
  }),
})

const env = resolveEnvFileReferences(process.env)

const databaseUrl = env['POSTGRES_MIGRATION_URL'] ?? env['DATABASE_URL']
const clickhouseUrl = env['CLICKHOUSE_URL']
const username = env['CLICKHOUSE_MIGRATION_USER']
const password = env['CLICKHOUSE_MIGRATION_PASSWORD']
// The migrate container spells it CLICKHOUSE_DATABASE, the worker CLICKHOUSE_DB.
const database = env['CLICKHOUSE_DATABASE'] ?? env['CLICKHOUSE_DB'] ?? 'analytics'

if (!databaseUrl || !clickhouseUrl || !username || password === undefined) {
  process.stderr.write(
    'POSTGRES_MIGRATION_URL or DATABASE_URL, CLICKHOUSE_URL and CLICKHOUSE_MIGRATION_USER/_PASSWORD are required\n',
  )
  process.exit(78) // EX_CONFIG
}

const args = process.argv.slice(2)
function optionValues(flag: string): string[] {
  const values: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index + 1]
    if (args[index] === flag && value !== undefined) values.push(value)
  }
  return values
}

const sites = optionValues('--site')
if (sites.some((site) => !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(site))) {
  process.stderr.write('--site takes a site UUID\n')
  process.exit(64)
}
const statementRaw = optionValues('--statement-seconds')[0]
const statementSeconds = statementRaw === undefined ? undefined : Number(statementRaw)
if (
  statementSeconds !== undefined &&
  (!Number.isInteger(statementSeconds) || statementSeconds < 1 || statementSeconds > 3600)
) {
  process.stderr.write('--statement-seconds takes a whole number of seconds, 1 to 3600\n')
  process.exit(64)
}

const pool = createPool(databaseUrl)
let exitCode = 0
try {
  const result = await backfillFirstSeen({
    url: clickhouseUrl,
    username,
    password,
    database,
    logger,
    fence: createFirstSeenFence({
      db: createDatabase(pool),
      claimedBy: `backfill-first-seen:${randomUUID()}`,
    }),
    dryRun: args.includes('--dry-run'),
    ifNeeded: args.includes('--if-needed'),
    ...(sites.length === 0 ? {} : { sites }),
    ...(statementSeconds === undefined ? {} : { statementSeconds }),
  })
  logger.info('backfill_first_seen_finished', {
    store: 'clickhouse',
    ...result,
    sitesSkipped: result.sitesSkipped.length,
  })
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  if (!result.complete) exitCode = 2
} catch (err) {
  logger.error('backfill_first_seen_failed', { store: 'clickhouse', retryable: true, err })
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
  exitCode = 1
} finally {
  await pool.end()
}
process.exit(exitCode)
