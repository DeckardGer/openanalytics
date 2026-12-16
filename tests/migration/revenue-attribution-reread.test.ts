import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createDatabase,
  createPool,
  createSiteWithOwner,
  getRevenueAttributionState,
  migratePostgres,
  newId,
  type Database,
} from '@openanalytics/postgres'
import { createCapturedLogger } from '@openanalytics/testkit'
import { Client, type Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PRODUCT_MIGRATIONS_DIR } from '../support/postgres-streams.ts'

/**
 * Migration 0056: every site's attribution watermark goes back to the epoch
 * once, so the next pass re-reads the whole revenue history under the new
 * linking rules (subscription renewals, the checkout reference, and the
 * charges a fresh connect's early pass used to strand).
 *
 * Applied to a database that already holds state, which is the only place a
 * data migration means anything: up to 0055 first, rows written, then 0056.
 */

const CONNECTION_STRING = process.env['TEST_POSTGRES_URL']
const describeIfPostgres = CONNECTION_STRING ? describe : describe.skip

describeIfPostgres('migration 0056: re-read the revenue history once', () => {
  const connectionString = CONNECTION_STRING as string
  const schemaName = `m0056_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  const directory = mkdtempSync(join(tmpdir(), 'oa-m0056-'))
  let scoped: string
  let pool: Pool
  let db: Database

  const copyMigrations = (through: string): void => {
    for (const file of readdirSync(PRODUCT_MIGRATIONS_DIR)) {
      if (file.endsWith('.sql') && file.slice(0, 4) <= through) {
        copyFileSync(join(PRODUCT_MIGRATIONS_DIR, file), join(directory, file))
      }
    }
  }

  beforeAll(async () => {
    const admin = new Client({ connectionString })
    await admin.connect()
    try {
      await admin.query(`CREATE SCHEMA ${schemaName}`)
    } finally {
      await admin.end()
    }
    const url = new URL(connectionString)
    url.searchParams.set('options', `-c search_path=${schemaName}`)
    scoped = url.toString()

    copyMigrations('0055')
    const { logger } = createCapturedLogger()
    await migratePostgres({ connectionString: scoped, directory, logger })
    pool = createPool(scoped)
    db = createDatabase(pool)
  }, 120_000)

  afterAll(async () => {
    await pool?.end()
    rmSync(directory, { recursive: true, force: true })
    const admin = new Client({ connectionString })
    await admin.connect()
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`)
    } finally {
      await admin.end()
    }
  })

  it('moves every watermark back to the epoch and leaves the rest of the row alone', async () => {
    const ownerId = newId()
    await pool.query(
      `INSERT INTO users (id, name, email, email_verified) VALUES ($1, 'U', $2, true)`,
      [ownerId, `${ownerId}@example.com`],
    )
    const { siteId } = await createSiteWithOwner(db, {
      slug: `s-${newId()}`,
      name: 'S',
      ownerUserId: ownerId,
    })
    await pool.query(
      `INSERT INTO revenue_attribution_state (site_id, computed_through, run_seq)
       VALUES ($1, '2026-12-01T00:00:00Z', 41)`,
      [siteId],
    )

    copyMigrations('0056')
    const { logger } = createCapturedLogger()
    const result = await migratePostgres({ connectionString: scoped, directory, logger })
    expect(result.applied).toContain('0056')

    const state = await getRevenueAttributionState(db, siteId)
    expect(state?.computedThrough.getTime()).toBe(0)
    expect(state?.runSeq).toBe(41)
  })
})
