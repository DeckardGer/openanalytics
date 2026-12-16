import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

/**
 * `scripts/leak-scan.mjs` scans the tracked tree of the repository it sits in.
 * So each case here is a throwaway repository with the script copied into it
 * and one file committed beside it, and the assertion is the exit code — the
 * thing CI acts on.
 */

const SCRIPT = resolve(import.meta.dirname, '../../scripts/leak-scan.mjs')
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scan(content: string): { status: number | null; output: string } {
  const dir = mkdtempSync(join(tmpdir(), 'oa-leak-scan-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'scripts'))
  copyFileSync(SCRIPT, join(dir, 'scripts', 'leak-scan.mjs'))
  writeFileSync(join(dir, 'config.txt'), content)
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['add', '.'], { cwd: dir })
  const result = spawnSync(process.execPath, [join(dir, 'scripts', 'leak-scan.mjs')], {
    encoding: 'utf8',
  })
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

/**
 * The shape `generateToken` mints: the scheme and 32 random bytes, base64url.
 * Assembled at run time, so this file is not itself a finding of the scan.
 */
const BODY = 'q9Xr2mLw7Hc4Tz1Vb8Ny5Ks0Jd3Fg6Ae_Pu-WoQiRt'
const key = (scheme: 'pk' | 'sk' | 'ik') => ['oa', scheme, BODY].join('_')
const MINTED_INGEST_KEY = key('ik')

describe('leak-scan', () => {
  it('passes a tree with no credential in it', () => {
    expect(scan('OA_PROXY_KEY=\n').status).toBe(0)
  })

  it('catches a server ingest key, which a first-party proxy holds', () => {
    const result = scan(`OA_PROXY_KEY=${MINTED_INGEST_KEY}\n`)
    expect(result.status).toBe(1)
    expect(result.output).toContain('openanalytics_key')
    // The finding names the file, never the key.
    expect(result.output).not.toContain(MINTED_INGEST_KEY)
  })

  it('still catches a site key and a read key', () => {
    expect(scan(`key: ${key('pk')}\n`).status).toBe(1)
    expect(scan(`key: ${key('sk')}\n`).status).toBe(1)
  })

  it('lets the placeholder the proxy docs print through', () => {
    expect(scan('OA_PROXY_KEY=oa_ik_REPLACE_WITH_YOUR_PROXY_KEY\n').status).toBe(0)
  })
})
