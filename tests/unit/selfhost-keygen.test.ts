import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

/**
 * The key generation step, run as the shell script it is.
 *
 * Every service waits for it, on every redeploy, so with the keys already in
 * place it must finish without a network. The alpine image has no `openssl`:
 * here the only way to get one is the stand-in `apk`, which can be cut off.
 */

const infra = fileURLToPath(new URL('../../infra/selfhost/', import.meta.url))
const TOOLS = ['sh', 'mkdir', 'chmod', 'ls', 'cat']

/** The `sh -ec` body of a compose service, as the container receives it. */
function keygenScript(file: string): string {
  const compose = readFileSync(join(infra, file), 'utf8')
  const lines = compose.slice(compose.indexOf('\n  keygen:\n')).split('\n')
  const start = lines.findIndex((line) => /^\s+- \|$/.test(line)) + 1
  const indent = /^ */.exec(lines[start] ?? '')?.[0] ?? ''
  const end = lines.findIndex(
    (line, index) => index >= start && line !== '' && !line.startsWith(indent),
  )
  return lines
    .slice(start, end)
    .map((line) => line.slice(indent.length))
    .join('\n')
    .replaceAll('$$', '$')
}

describe.each([
  'docker-compose.coolify.yml',
  'docker-compose.keys.yml',
  'dokploy/docker-compose.yml',
])('%s key generation', (file) => {
  let root: string
  let bin: string

  const tool = (name: string, body: string): void => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'oa-keygen-'))
    bin = join(root, 'bin')
    // The volumes a compose file mounts exist before the script starts.
    const volumes = ['keys/api', 'keys/gateway', 'keys/realtime', 'keyring']
    execFileSync('mkdir', ['-p', bin, ...volumes.map((volume) => join(root, volume))])
    for (const name of TOOLS) {
      symlinkSync(
        execFileSync('/usr/bin/which', [name], { encoding: 'utf8' }).trim(),
        join(bin, name),
      )
    }
    tool('chown', ':')
    // Writes to its `-out`, or prints, and never the same thing twice.
    tool(
      'openssl.packaged',
      `out=/dev/stdout; while [ $# -gt 0 ]; do [ "$1" = -out ] && out=$2; shift; done; echo "key-$$" > "$out"`,
    )
    online()
  })

  afterEach(() => {
    execFileSync('chmod', ['-R', 'u+rwx', root])
    rmSync(root, { recursive: true })
  })

  const online = (): void =>
    tool('apk', `cat "${bin}/openssl.packaged" > "${bin}/openssl"; chmod 755 "${bin}/openssl"`)
  const offline = (): void => {
    rmSync(join(bin, 'openssl'), { force: true })
    tool('apk', 'exit 1')
  }
  const run = (): void => {
    const script = keygenScript(file).replaceAll(/\/(keys|keyring)\b(?=[/ ]|$)/gm, `${root}/$1`)
    execFileSync(join(bin, 'sh'), ['-ec', script], { env: { PATH: bin }, stdio: 'pipe' })
  }
  const written = (): Record<string, string> =>
    Object.fromEntries(
      ['keys/api', 'keys/gateway', 'keys/realtime', 'keyring'].flatMap((directory) =>
        readdirSync(join(root, directory)).map((name) => [
          `${directory}/${name}`,
          readFileSync(join(root, directory, name), 'utf8'),
        ]),
      ),
    )

  it('generates both pairs on a first run', () => {
    run()
    expect(Object.keys(written())).toEqual(
      expect.arrayContaining([
        'keys/api/query.private.pem',
        'keys/api/realtime.private.pem',
        'keys/gateway/query.public.pem',
        'keys/realtime/realtime.public.pem',
      ]),
    )
  })

  it('needs no network once the keys exist, and changes none of them', () => {
    run()
    const before = written()
    offline()

    expect(run).not.toThrow()
    expect(written()).toEqual(before)
  })

  it('still fails loudly when a key is missing and cannot be made', () => {
    offline()
    expect(run).toThrow()
  })
})
