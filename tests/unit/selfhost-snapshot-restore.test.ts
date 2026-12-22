import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

/**
 * `snapshot.sh`, run for real against a stand-in `docker`.
 *
 * The stand-in runs the helper container's command on directories, and keeps
 * the one Docker behaviour that did the damage: a bind mount whose source does
 * not exist is created, empty, instead of being refused.
 */

const script = fileURLToPath(new URL('../../infra/selfhost/snapshot.sh', import.meta.url))

const DOCKER = `#!/bin/bash
if [ "$1" = compose ]; then
  case "$2" in
    config) printf 'postgres\\nclickhouse\\n' ;;
    ps) echo "cid-\${@: -1}" ;;
    *) echo "compose $2" >> "$OA_TEST/compose.log" ;;
  esac
  exit 0
fi
if [ "$1" = inspect ]; then echo "\${@: -1}" | sed 's/^cid-//'; exit 0; fi
shift
root=$(mktemp -d "$OA_TEST/run.XXXXXX")
while [ $# -gt 0 ]; do
  case "$1" in
    --rm) shift ;;
    -v)
      source=\${2%%:*}; target=\${2#*:}; target=\${target%%:*}
      case "$source" in /*) mkdir -p "$source" ;; *) source="$OA_TEST/volumes/$source" ;; esac
      ln -s "$source" "$root$target"
      shift 2 ;;
    *) break ;;
  esac
done
shift
args=()
for arg in "$@"; do
  args+=("$(printf '%s' "$arg" | sed -E "s#(^|[ '\\"])/(src|out|dst|in)#\\\\1$root/\\\\2/.#g")")
done
"\${args[@]}"
`

describe('snapshot.sh', () => {
  let root: string
  let install: string

  const volume = (name: string): string => join(root, 'volumes', name)
  const run = (args: string[], env: Record<string, string> = {}) =>
    spawnSync('bash', [join(install, 'snapshot.sh'), ...args], {
      encoding: 'utf8',
      env: { PATH: `${join(root, 'bin')}:${process.env['PATH'] ?? ''}`, OA_TEST: root, ...env },
    })
  const composeCalls = (): string =>
    existsSync(join(root, 'compose.log')) ? readFileSync(join(root, 'compose.log'), 'utf8') : ''

  /** A snapshot of `before`, after which both volumes move on to `after`. */
  const snapshotThenChange = (backups: string, env: Record<string, string> = {}): string => {
    const created = run(['create', '--no-start'], env)
    expect(created.stderr).toBe('')
    expect(created.status).toBe(0)
    const [name] = readdirSync(backups)
    for (const store of ['postgres', 'clickhouse'])
      writeFileSync(join(volume(store), 'data'), 'after')
    rmSync(join(root, 'compose.log'))
    return name ?? ''
  }
  const stored = (): string[] =>
    ['postgres', 'clickhouse'].map((store) => readFileSync(join(volume(store), 'data'), 'utf8'))

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'oa-snapshot-')))
    install = join(root, 'repo/infra/selfhost')
    for (const directory of [join(install, 'env'), join(root, 'bin')]) {
      mkdirSync(directory, { recursive: true })
    }
    copyFileSync(script, join(install, 'snapshot.sh'))
    writeFileSync(join(install, 'env/api.env'), 'DATABASE_URL=postgres://u:p@postgres:5432/d\n')
    writeFileSync(join(root, 'bin/docker'), DOCKER, { mode: 0o755 })
    for (const store of ['postgres', 'clickhouse']) {
      mkdirSync(volume(store), { recursive: true })
      writeFileSync(join(volume(store), 'data'), 'before')
    }
  })

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('restores from a relative path', () => {
    const name = snapshotThenChange(join(install, 'backups'))
    expect(run(['restore', '--from', `backups/${name}`, '--no-start']).status).toBe(0)
    expect(stored()).toEqual(['before', 'before'])
  })

  it('restores from an absolute path', () => {
    const name = snapshotThenChange(join(install, 'backups'))
    const restored = run(['restore', '--from', join(install, 'backups', name), '--no-start'])
    expect(restored.stderr).toBe('')
    expect(restored.status).toBe(0)
    expect(stored()).toEqual(['before', 'before'])
  })

  it('writes the archives where OA_BACKUP_DIR says, on another disk', () => {
    const elsewhere = join(root, 'other disk')
    const name = snapshotThenChange(elsewhere, { OA_BACKUP_DIR: elsewhere })
    expect(readdirSync(join(elsewhere, name))).toEqual(
      expect.arrayContaining(['pg-data.tar.gz', 'ch-data.tar.gz', 'manifest']),
    )
  })

  it('refuses a damaged archive with the stack up and the data untouched', () => {
    const name = snapshotThenChange(join(install, 'backups'))
    const archive = join(install, 'backups', name, 'ch-data.tar.gz')
    writeFileSync(archive, readFileSync(archive).subarray(0, 40))

    const restored = run(['restore', '--from', `backups/${name}`, '--no-start'])

    expect(restored.status).not.toBe(0)
    expect(restored.stderr).toContain('Nothing has been changed')
    expect(stored()).toEqual(['after', 'after'])
    expect(composeCalls()).toBe('')
  })
})
