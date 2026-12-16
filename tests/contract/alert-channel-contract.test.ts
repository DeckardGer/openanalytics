import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { components } from '@openanalytics/contracts'
import { describe, expect, it } from 'vitest'

/**
 * Creating an alert channel, as the contract states it.
 *
 * The route refuses a webhook without its `url` or its `signing_secret`
 * (`400 VALIDATION_FAILED`, apps/api/src/http/alerts.ts), so the document has
 * to say so: a client generated from a schema that marked only `kind`
 * required compiled a request the api always refuses.
 */

type CreateAlertChannel = components['schemas']['CreateAlertChannelRequest']

// The generated client refuses at compile time what the route refuses at
// run time. `tsc -p tests/tsconfig.json` (in `pnpm run verify`) checks these.
export const accepted: CreateAlertChannel[] = [
  { kind: 'email' },
  { kind: 'email', label: 'Team inbox' },
  {
    kind: 'webhook',
    url: 'https://hooks.example.com/oa',
    signing_secret: 'a'.repeat(24),
    label: 'Ops',
    include_revenue: true,
  },
]
// @ts-expect-error a webhook needs its signing secret
export const noSecret: CreateAlertChannel = { kind: 'webhook', url: 'https://hooks.example.com/oa' }
// @ts-expect-error a webhook needs its URL
export const noUrl: CreateAlertChannel = { kind: 'webhook', signing_secret: 'a'.repeat(24) }

describe('CreateAlertChannelRequest in the OpenAPI document', () => {
  const SPEC_PATH = fileURLToPath(
    new URL('../../packages/contracts/openapi/openapi.yaml', import.meta.url),
  )

  /** The lines of one schema block under `components.schemas`. */
  const schema = (spec: string, name: string): string => {
    const start = `\n    ${name}:\n`
    const from = spec.indexOf(start)
    expect(from, name).toBeGreaterThan(-1)
    const rest = spec.slice(from + start.length)
    const end = rest.search(/\n {4}\S/)
    return end === -1 ? rest : rest.slice(0, end)
  }

  it('requires a webhook’s url and signing secret, as the route does', async () => {
    const spec = await readFile(SPEC_PATH, 'utf8')
    const create = schema(spec, 'CreateAlertChannelRequest')
    expect(create).toContain('propertyName: kind')
    const webhook = schema(spec, 'CreateWebhookAlertChannelRequest')
    expect(webhook).toMatch(/required: \[kind, url, signing_secret\]/)
    const email = schema(spec, 'CreateEmailAlertChannelRequest')
    expect(email).toMatch(/required: \[kind\]/)
    expect(email).not.toContain('signing_secret')
  })
})
