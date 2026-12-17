import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

/**
 * The published dashboard image is built against placeholder origins and the
 * entrypoint swaps this deployment's in at start. Most of the build carries a
 * placeholder as a whole origin, but the first-party proxy docs page prints
 * the collector's bare host as well (nginx's `proxy_ssl_name` and `Host`), and
 * the swap only knew whole origins: v0.12.0's image refused to start, its
 * own guard finding `c.oa-runtime-url.invalid` left in the page.
 *
 * This runs the real entrypoint over a stand-in build, with `next` stubbed.
 */

const ENTRYPOINT = fileURLToPath(new URL('../../apps/web/docker-entrypoint.sh', import.meta.url))

let dir: string | null = null
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = null
})

function built(files: Record<string, string>) {
  dir = mkdtempSync(join(tmpdir(), 'oa-web-entry-'))
  for (const [file, body] of Object.entries(files)) {
    for (const root of ['', '.next-urls/']) {
      mkdirSync(dirname(join(dir, root, file)), { recursive: true })
      writeFileSync(join(dir, root, file), body)
    }
  }
  writeFileSync(join(dir, '.next-urls/FILES'), `${Object.keys(files).join('\n')}\n`)
  mkdirSync(join(dir, 'node_modules/.bin'), { recursive: true })
  writeFileSync(join(dir, 'node_modules/.bin/next'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(dir, 'node_modules/.bin/next'), 0o755)
  return dir
}

const start = (appDir: string, collector: string) =>
  execFileSync('sh', [ENTRYPOINT], {
    env: {
      PATH: process.env['PATH'],
      OA_WEB_APP_DIR: appDir,
      NEXT_PUBLIC_API_URL: 'https://api.example.com',
      NEXT_PUBLIC_REALTIME_URL: 'https://rt.example.com',
      NEXT_PUBLIC_COLLECTOR_URL: collector,
    },
    stdio: 'pipe',
  })

describe('the dashboard entrypoint', () => {
  it('swaps a placeholder printed as a bare host, as the proxy docs print the collector', () => {
    const app = built({
      '.next/server/app/docs/proxy.html':
        'proxy_pass https://c.oa-runtime-url.invalid;\nproxy_ssl_name c.oa-runtime-url.invalid;\nHost c.oa-runtime-url.invalid;',
    })
    start(app, 'https://c.example.com')
    expect(readFileSync(join(app, '.next/server/app/docs/proxy.html'), 'utf8')).toBe(
      'proxy_pass https://c.example.com;\nproxy_ssl_name c.example.com;\nHost c.example.com;',
    )
  })

  it('swaps a bare host for the host name alone when the origin has a port', () => {
    const app = built({
      '.next/server/app/docs/proxy.html':
        'proxy_pass https://c.oa-runtime-url.invalid;\nproxy_ssl_name c.oa-runtime-url.invalid;',
    })
    start(app, 'https://c.example.com:8443')
    expect(readFileSync(join(app, '.next/server/app/docs/proxy.html'), 'utf8')).toBe(
      'proxy_pass https://c.example.com:8443;\nproxy_ssl_name c.example.com;',
    )
  })
})
