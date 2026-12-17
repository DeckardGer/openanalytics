import { loadServiceEnv } from '@openanalytics/domain'
import type { Auth, SiteRole } from '@openanalytics/auth'
import type { Database } from '@openanalytics/postgres'
import type * as PostgresModule from '@openanalytics/postgres'
import { createServiceMetadata } from '@openanalytics/observability'
import { createCapturedLogger, testEnv } from '@openanalytics/testkit'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * `DELETE /v1/sites/{site_id}/keys/{key_id}` — what the route says for each of
 * the repository's answers.
 *
 * The decision itself (is this the site's last live tracking key?) is made in
 * `revokeApiKey` under a row lock and has a Postgres suite. What lives only at
 * this route is the translation: a refusal is a 409 with its own code, so the
 * keys page can tell "this is the key your snippet uses" apart from "this key
 * is already gone", and neither is reported as a success.
 */

const SITE = '3f2a1c64-9a1a-4e2f-9c1e-2a0f1d3b5c77'
const KEY = 'b8d6a3f0-1111-4c2e-9d3a-0e5f6a7b8c9d'
const OWNER = 'u-owner'
const VIEWER = 'u-viewer'

const memberships = new Map<string, { role: SiteRole; isBillingOwner: boolean }>([
  [OWNER, { role: 'owner', isBillingOwner: true }],
  [VIEWER, { role: 'viewer', isBillingOwner: false }],
])

type RevokeOutcome = Awaited<ReturnType<typeof PostgresModule.revokeApiKey>>

const world: { outcome: RevokeOutcome; calls: { id: string; siteId: string }[] } = {
  outcome: { revoked: true },
  calls: [],
}

vi.mock('@openanalytics/postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof PostgresModule>()
  return {
    ...actual,
    getMembership: async (_db: unknown, params: { siteId: string; userId: string }) =>
      memberships.get(params.userId) ?? null,
    revokeApiKey: async (_db: unknown, input: { id: string; siteId: string }) => {
      world.calls.push({ id: input.id, siteId: input.siteId })
      return world.outcome
    },
  }
})

const { createApp } = await import('../../apps/api/src/app.ts')

const auth = {
  api: {
    getSession: async ({ headers }: { headers: Headers }) => {
      const id = headers.get('x-test-user')
      if (id === null) return null
      return {
        user: {
          id,
          email: `${id}@example.test`,
          emailVerified: true,
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        },
        session: { createdAt: new Date() },
      }
    },
  },
  handler: async () => new Response(null),
} as unknown as Auth

const { logger } = createCapturedLogger()
const app = createApp({
  service: createServiceMetadata({ name: 'api', version: '0.0.0-test', environment: 'test' }),
  logger,
  env: loadServiceEnv('api', testEnv()),
  auth,
  db: {} as Database,
})

const revoke = (user: string) =>
  app.fetch(
    new Request(`http://api.test/v1/sites/${SITE}/keys/${KEY}`, {
      method: 'DELETE',
      headers: { 'x-test-user': user },
    }),
  )

beforeEach(() => {
  world.outcome = { revoked: true }
  world.calls = []
})

describe('DELETE /v1/sites/{site_id}/keys/{key_id}', () => {
  it('answers 204 when the key was revoked', async () => {
    const res = await revoke(OWNER)
    expect(res.status).toBe(204)
    expect(world.calls).toEqual([{ id: KEY, siteId: SITE }])
  })

  it('refuses the site’s last live tracking key with a 409 the page can name', async () => {
    world.outcome = { revoked: false, reason: 'last_tracking_key' }
    const res = await revoke(OWNER)
    expect(res.status).toBe(409)
    const body = (await res.json()) as {
      error: { code: string; message: string; details: Record<string, unknown> }
    }
    expect(body.error.code).toBe('LAST_TRACKING_KEY')
    // The message says why and what to do instead, in words a person can act on.
    expect(body.error.message).toMatch(/tracking snippet/i)
    expect(body.error.message).toMatch(/create a new tracking key/i)
    expect(body.error.details).toEqual({ key_id: KEY })
  })

  it('404s a key that is not live on this site', async () => {
    world.outcome = { revoked: false, reason: 'not_found' }
    const res = await revoke(OWNER)
    expect(res.status).toBe(404)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('NOT_FOUND')
  })

  it('refuses a viewer before the repository is asked', async () => {
    const res = await revoke(VIEWER)
    expect(res.status).toBe(403)
    expect(world.calls).toEqual([])
  })
})
