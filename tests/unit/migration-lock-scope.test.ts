import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * An index build on a table that already holds rows runs alone.
 *
 * The Postgres runner applies each migration in one transaction, and a lock
 * taken in it is held to the commit. So an index built over an existing table
 * in the same file as anything else extends every other lock in that file by
 * the length of the build: 0057 as first written took its foreign keys' locks
 * on `sites` and `site_members` and then built two indexes over the revenue
 * tables, which on a large install stalled site and membership writes for the
 * whole build while the rollout note named only the revenue tables.
 *
 * Checked from 0057 on: earlier migrations are applied history and are never
 * edited.
 */

const directory = fileURLToPath(new URL('../../packages/postgres/migrations/', import.meta.url))
const FIRST_CHECKED = 57

function statementsOf(sql: string): string[] {
  return sql
    .replace(/--[^\n]*/g, '')
    .split(';')
    .map((statement) => statement.replace(/\s+/g, ' ').trim())
    .filter((statement) => statement.length > 0)
}

const files = readdirSync(directory)
  .filter((name) => /^\d{4}_.*\.sql$/.test(name))
  .filter((name) => Number(name.slice(0, 4)) >= FIRST_CHECKED)
  .sort()

describe('a migration that builds an index over an existing table does nothing else', () => {
  it('checks at least the alerts migrations', () => {
    expect(files.map((name) => name.slice(0, 4))).toEqual(
      expect.arrayContaining(['0057', '0058', '0059']),
    )
  })

  for (const name of files) {
    it(name, () => {
      const statements = statementsOf(readFileSync(`${directory}${name}`, 'utf8'))
      const created = new Set(
        statements.flatMap((statement) => {
          const match = /^CREATE TABLE (?:IF NOT EXISTS )?([a-z_]+)/i.exec(statement)
          return match?.[1] === undefined ? [] : [match[1]]
        }),
      )
      const overExisting = statements.filter((statement) => {
        const match = /^CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?[a-z_0-9]+ ON ([a-z_]+)/i.exec(
          statement,
        )
        return match?.[1] !== undefined && !created.has(match[1])
      })
      if (overExisting.length > 0) expect(statements).toEqual(overExisting.slice(0, 1))
    })
  }
})
