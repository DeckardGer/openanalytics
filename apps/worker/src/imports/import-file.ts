import { createImportedAggregatesWriter } from '@openanalytics/clickhouse'
import { stat } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import {
  ImportRunFailure,
  findImportProvider,
  loadServiceEnv,
  zonedDateStart,
  resolveCutoverDate,
  type ImportRunSummary,
  type ServiceEnv,
} from '@openanalytics/domain'
import {
  createDatabase,
  countHistoryEmails,
  createImportRun,
  createPool,
  newId,
  queueImportPublish,
  readImportRun,
  readSiteImportContext,
  resolveImportSite,
  rollbackImportRun,
  type Database,
  type ImportRunRow,
} from '@openanalytics/postgres'
import { openZipArchive } from './archive.ts'
import { RUN_ID, coversCutover, removeSnapshot, snapshotFile } from './file-source.ts'

const usage = `Run inside the worker container (one worker, no bucket required).
node apps/worker/dist/imports/import-file.js --site SLUG_OR_ID
  --provider datafast|plausible|umami --file ARCHIVE.zip --cutover YYYY-MM-DD [--timezone AREA/CITY]
  --review RUN_ID
  --publish RUN_ID
  --rollback RUN_ID

The first form stages only. Supply the export timezone for archives without metadata.
Review the run before publishing. Publishing replaces the entire previous import.
Imported days precede the cutover. Live data starts on the cutover day.`

class CommandError extends Error {}

const rangeError =
  'The cutover must follow the first imported day and be at most one day after the last imported day.'

export function parseCommand(args: string[]) {
  const options = {
    site: { type: 'string' },
    provider: { type: 'string' },
    file: { type: 'string' },
    cutover: { type: 'string' },
    timezone: { type: 'string' },
    review: { type: 'string' },
    publish: { type: 'string' },
    rollback: { type: 'string' },
  } as const
  const parsed = (() => {
    try {
      return parseArgs({ args, options, tokens: true })
    } catch {
      throw new CommandError(usage)
    }
  })()
  const { site, provider, file, cutover, timezone } = parsed.values
  if (!site || parsed.tokens.length !== Object.keys(parsed.values).length)
    throw new CommandError(usage)
  for (const action of ['review', 'publish', 'rollback'] as const) {
    const runId = parsed.values[action]
    if (runId !== undefined) {
      if (parsed.tokens.length !== 2 || !RUN_ID.test(runId)) throw new CommandError(usage)
      return { site, action, runId }
    }
  }
  if (!provider || !file || !cutover) throw new CommandError(usage)
  if (!findImportProvider(provider)?.available)
    throw new CommandError('Unknown or unavailable import provider.')
  return { site, action: 'stage' as const, provider, file, cutover, timezone }
}

export function checkTimezone(comment: string, explicit: string | undefined, site: string) {
  const prefix = 'OpenAnalytics-Timezone: '
  const embedded = comment.startsWith(prefix) ? comment.slice(prefix.length) : undefined
  if (!embedded && !explicit)
    throw new CommandError('ZIP has no timezone. Supply --timezone with the export timezone.')
  if ((embedded ?? explicit) !== site || (explicit !== undefined && explicit !== site)) {
    throw new CommandError(
      `Export timezone differs from the site's reporting timezone (${site}). Check the export and site settings.`,
    )
  }
}

export function checkCutover(
  cutover: string,
  firstEventAt: Date | null,
  range?: ImportRunSummary['date_range'],
) {
  const result = resolveCutoverDate({ requested: cutover, proposed: null, firstEventAt })
  if (!result.ok)
    throw new CommandError(
      result.code === 'too_late'
        ? 'The cutover cannot be later than the day after the first live UTC day.'
        : 'Expected a calendar date for --cutover (YYYY-MM-DD).',
    )
  if (range !== undefined && !coversCutover(range, cutover)) throw new CommandError(rangeError)
}

type Command = ReturnType<typeof parseCommand>
type Site = NonNullable<Awaited<ReturnType<typeof resolveImportSite>>>

async function stage(
  db: Database,
  site: Site,
  command: Extract<Command, { action: 'stage' }>,
  env: ServiceEnv<'worker'>,
) {
  const { provider, cutover, file } = command
  const info = await stat(file).catch(() => null)
  if (!info?.isFile())
    throw new CommandError('Cannot find a regular ZIP file. Check --file inside the worker.')
  if (info.size > env.IMPORT_MAX_ARCHIVE_BYTES)
    throw new CommandError(
      `File too big. IMPORT_MAX_ARCHIVE_BYTES is ${env.IMPORT_MAX_ARCHIVE_BYTES}.`,
    )
  const runId = newId()
  const path = await snapshotFile(runId, file, env.IMPORT_MAX_ARCHIVE_BYTES).catch(() => {
    throw new CommandError(
      'Cannot copy archive. Check file permissions, size and free space in the worker.',
    )
  })
  try {
    const archive = await openZipArchive({
      path,
      budgets: {
        maxEntries: env.IMPORT_MAX_ENTRIES,
        maxEntryBytes: env.IMPORT_MAX_ENTRY_BYTES,
        maxTotalUncompressedBytes: env.IMPORT_MAX_TOTAL_UNCOMPRESSED_BYTES,
        maxRowBytes: env.IMPORT_MAX_ROW_BYTES,
      },
    })
    await archive.close()
    checkTimezone(archive.comment, command.timezone, site.timezone)
    const result = await createImportRun(db, {
      siteId: site.id,
      provider,
      localFile: { runId, cutover, timezone: site.timezone },
    })
    if (!result.ok)
      throw new CommandError(
        result.conflict === 'site_unavailable'
          ? 'Site unavailable.'
          : `Import already in progress (${result.runId ?? 'see Settings'}). Review or discard it in Settings → Import & Export.`,
      )
    return runId
  } catch (error) {
    await removeSnapshot(runId)
    throw error
  }
}

async function waitForRun(
  db: Database,
  siteId: string,
  importRunId: string,
): Promise<ImportRunRow> {
  const deadline = Date.now() + 10 * 60_000
  while (true) {
    const run = await readImportRun(db, { siteId, importRunId })
    if (!run) throw new CommandError('No such import on this site.')
    if (run.state === 'failed') {
      if (run.errorCode === 'cutover_out_of_range') throw new CommandError(rangeError)
      throw new CommandError(
        `Import failed (${run.errorCode ?? 'unknown'}). Check Settings → Import & Export.`,
      )
    }
    if (!['uploaded', 'validating', 'processing', 'publishing'].includes(run.state)) return run
    if (Date.now() > deadline)
      throw new CommandError(
        `Run still ${run.state}. Check the worker and retry --review with the same run ID.`,
      )
    await delay(1000)
  }
}

export function review(
  run: Pick<ImportRunRow, 'id' | 'state' | 'provider' | 'summary'>,
  previous: string | null,
) {
  const summary = run.summary as unknown as ImportRunSummary | null
  if (!summary?.date_range || !summary.proposed_cutover_date)
    throw new CommandError('No staged dates to publish.')
  const cutover = summary.proposed_cutover_date
  console.log(
    `${run.provider} · ${run.state} · ${summary.date_range.from} through ${summary.date_range.to} · ${summary.total_rows} rows`,
  )
  for (const [report, counts] of Object.entries(summary.reports))
    console.log(`  ${report} ${counts.rows}`)
  if (summary.payments_to_credit !== undefined)
    console.log(`  Polar payments to credit ${summary.payments_to_credit}`)
  if (summary.emails_to_file !== undefined)
    console.log(`  DataFast emails to file ${summary.emails_to_file}`)
  if (summary.joined_visitors !== undefined)
    console.log(`  DataFast visitors joined to live browsers ${summary.joined_visitors}`)
  if (summary.crawler_history) {
    const { days, requests, crawlers } = summary.crawler_history
    console.log(`  ${requests} requests from ${crawlers} crawlers across ${days} days`)
  }
  if (summary.monthly) {
    console.log(`Daily sums before ${cutover} (first live day)`)
    for (const [month, totals] of Object.entries(summary.monthly).sort()) {
      console.log(`  ${month}  visitors ${totals.visitors}  pageviews ${totals.pageviews}`)
    }
  }
  for (const warning of summary.warnings)
    console.log(`Warning · ${warning.code} (${warning.count})`)
  if (previous && previous !== run.id)
    console.log('Publishing replaces all previously imported history.')
  return summary
}

async function execute(db: Database, command: Command, env: ServiceEnv<'worker'>) {
  const site = await resolveImportSite(db, command.site)
  if (!site) throw new CommandError('Unknown or ambiguous site. Use the site slug or ID.')
  if (command.action !== 'review') console.log(`Site ${site.slug} (${site.id}) · ${site.timezone}`)
  if (command.action === 'stage') {
    const context = await readSiteImportContext(db, site.id)
    if (!context) throw new CommandError('Site unavailable.')
    checkCutover(command.cutover, context.firstEventAt)
  }
  const runId = command.action === 'stage' ? await stage(db, site, command, env) : command.runId
  if (command.action !== 'review') console.log(`Run ${runId}`)
  const run = await waitForRun(db, site.id, runId)
  if (command.action === 'rollback') {
    const result = await rollbackImportRun(db, { siteId: site.id, importRunId: runId })
    if (!result.ok) throw new CommandError(`Cannot roll back this run (${result.conflict}).`)
    console.log(
      result.restoredRunId ? `Restored ${result.restoredRunId}.` : 'Restored live data only.',
    )
    return
  }
  if (run.state === 'published') {
    console.log(`Published with cutover ${run.cutoverDate}.`)
    return
  }
  if (run.state !== 'ready_for_review')
    throw new CommandError(`Run is ${run.state}, not ready for review.`)
  const current = await readSiteImportContext(db, site.id)
  if (!current || ['deleting', 'deleted'].includes(current.status))
    throw new CommandError('Site unavailable.')
  // Settings, provider addresses and live matches can change during review.
  const staged = run.summary as unknown as ImportRunSummary | null
  if (
    command.action !== 'stage' &&
    staged?.payments_to_credit !== undefined &&
    staged.source_timezone &&
    staged.proposed_cutover_date
  ) {
    if (!env.CLICKHOUSE_URL || !env.CLICKHOUSE_INGEST_USER || !env.CLICKHOUSE_INGEST_PASSWORD)
      throw new CommandError('Missing worker ClickHouse configuration.')
    const reader = createImportedAggregatesWriter({
      url: env.CLICKHOUSE_URL,
      database: env.CLICKHOUSE_DB,
      username: env.CLICKHOUSE_INGEST_USER,
      password: env.CLICKHOUSE_INGEST_PASSWORD,
    })
    try {
      const end = zonedDateStart(staged.proposed_cutover_date, staged.source_timezone)
      run.summary!['payments_to_credit'] = await reader.countHistoryCredits!(
        site.id,
        runId,
        new Date(end).toISOString().slice(0, -1).replace('T', ' '),
      )
      run.summary!['emails_to_file'] = await countHistoryEmails(db, site.id, runId)
    } finally {
      await reader.close()
    }
  }
  const summary = review(run, current.publishedImportRunId)
  if (command.action === 'review') return
  if (command.action !== 'publish') {
    console.log(`Unpublished. To publish use --site ${site.id} --publish ${runId}`)
    return
  }
  const cutoverDate = summary.proposed_cutover_date
  if (!cutoverDate || !summary.source_timezone)
    throw new CommandError('Publish browser uploads in Settings.')
  checkTimezone('', summary.source_timezone, current.reportingTimezone)
  checkCutover(cutoverDate, current.firstEventAt, summary.date_range)
  const moved = await queueImportPublish(db, { siteId: site.id, importRunId: runId, cutoverDate })
  if (!moved) throw new CommandError('Import is no longer awaiting review.')
  const published = await waitForRun(db, site.id, runId)
  if (published.state !== 'published')
    throw new CommandError(`Publish ended in ${published.state}.`)
  console.log(`Published with cutover ${published.cutoverDate}.`)
}

async function main(args: string[]) {
  if (args.includes('--help')) return console.log(usage)
  const command = parseCommand(args)
  const env = loadServiceEnv('worker')
  if (!env.DATABASE_URL) throw new CommandError('Missing DATABASE_URL in worker.')
  if (
    command.action === 'stage' &&
    !(
      env.CLICKHOUSE_URL &&
      env.CLICKHOUSE_INGEST_USER &&
      env.CLICKHOUSE_INGEST_PASSWORD &&
      env.CLICKHOUSE_MAINTENANCE_USER &&
      env.CLICKHOUSE_MAINTENANCE_PASSWORD
    )
  )
    throw new CommandError('Missing worker ClickHouse ingest or maintenance configuration.')
  const pool = createPool(env.DATABASE_URL)
  try {
    await execute(createDatabase(pool), command, env)
  } finally {
    await pool.end()
  }
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    console.error(
      error instanceof CommandError
        ? error.message
        : error instanceof ImportRunFailure
          ? `Invalid archive (${error.category}).`
          : 'Import command failed. Check the worker configuration, database and job status.',
    )
    process.exitCode = 1
  }
}
