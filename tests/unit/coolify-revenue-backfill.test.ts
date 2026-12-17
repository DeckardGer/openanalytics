import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * The worker reads `REVENUE_BACKFILL_DAYS` when a Polar account is connected,
 * but a Coolify service only sees the variables its compose block names, so
 * an operator who wanted more than 90 days of orders had no way to say so.
 */
const compose = readFileSync(
  fileURLToPath(new URL('../../infra/selfhost/docker-compose.coolify.yml', import.meta.url)),
  'utf8',
)

const service = (name: string) => {
  const start = compose.indexOf(`\n  ${name}:\n`)
  const next = compose.slice(start + 1).search(/\n {2}[a-z-]+:\n/)
  return compose.slice(start, next === -1 ? undefined : start + 1 + next)
}

describe('the Coolify blueprint', () => {
  it('passes the worker a revenue backfill window the operator can set', () => {
    expect(service('worker')).toContain('REVENUE_BACKFILL_DAYS: ${OA_REVENUE_BACKFILL_DAYS:-90}')
  })
})
