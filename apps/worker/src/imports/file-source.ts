import { createReadStream } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { link, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ImportRunFailure, defaultCutoverDate, type ImportRunSummary } from '@openanalytics/domain'
import { writeStreamToFile } from './archive.ts'

export const RUN_ID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/

// Only the CLI sees the operator's path. Retries read the same private snapshot
// in the worker container. No job payload can name an arbitrary host file.
function directory(runId: string) {
  if (!RUN_ID.test(runId)) throw new ImportRunFailure('upload_unverifiable', 'Invalid run id')
  return join(tmpdir(), 'oa-file-' + runId)
}

export function removeSnapshot(runId: string) {
  return rm(directory(runId), { recursive: true, force: true })
}

export async function snapshotFile(runId: string, file: string, maxBytes: number) {
  const dir = directory(runId)
  await mkdir(dir, { mode: 0o700 })
  try {
    const path = join(dir, 'archive.zip')
    await writeStreamToFile(createReadStream(file), path, maxBytes)
    return path
  } catch (error) {
    await removeSnapshot(runId)
    throw error
  }
}

// The first staging attempt pins its aliases beside the private worker ZIP.
// Publish the file atomically without replacing a snapshot a concurrent retry
// already chose. A lease loss between event and session inserts must never
// let the two chunks use different identities.
export async function snapshotAliases(
  runId: string,
  load: () => Promise<Map<string, string[]>>,
  identity: string,
) {
  const path = join(directory(runId), 'aliases.json')
  const read = async () => {
    const data = await readFile(path, 'utf8')
    try {
      const snapshot = JSON.parse(data)
      // An old array-only snapshot predates cookie seeding. Even with no
      // progress recorded, an insert may have committed before lease loss.
      if (snapshot.identity !== identity || !Array.isArray(snapshot.aliases)) throw new Error()
      return new Map<string, string[]>(snapshot.aliases)
    } catch {
      throw new ImportRunFailure('upload_unverifiable', 'Invalid alias snapshot')
    }
  }
  try {
    return await read()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const aliases = await load()
  const temp = path + '.' + randomUUID()
  try {
    await writeFile(temp, JSON.stringify({ identity, aliases: [...aliases] }), {
      mode: 0o600,
      flag: 'wx',
    })
    await link(temp, path)
    return aliases
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    return await read()
  } finally {
    await rm(temp, { force: true })
  }
}

export async function localArchivePath(runId: string, maxBytes: number) {
  const path = join(directory(runId), 'archive.zip')
  const info = await stat(path).catch(() => null)
  if (!info?.isFile()) throw new ImportRunFailure('upload_expired', 'Worker snapshot missing')
  if (info.size > maxBytes)
    throw new ImportRunFailure('entry_too_large', 'Archive exceeds byte limit')
  return path
}

// An earlier cutover can hide part of the archive. Refuse choices that would
// hide it entirely or leave a gap at the end.
export function coversCutover(range: ImportRunSummary['date_range'], cutover: string) {
  if (!range) return false
  const last = defaultCutoverDate({ maxImportedDate: range.to, firstEventAt: null })
  return last !== null && cutover > range.from && cutover <= last
}
