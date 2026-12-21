import { gzipSync } from 'node:zlib'
import {
  createApiKey,
  createDatabase,
  needsDatacenterRanges,
  createPool,
  createSiteWithOwner,
  listCrawlerRanges,
  listDatacenterRanges,
  newId,
  readSiteIngestSettings,
  resolveIngestConfig,
  upsertSiteIngestSettings,
  type Database,
} from '@openanalytics/postgres'
import { applyPostgresStreams } from '../support/postgres-streams.ts'
import { MAX_HEARTBEAT_INTERVAL_SECONDS } from '@openanalytics/contracts'
import {
  DEFAULT_TRACKER_SETTINGS,
  EMPTY_INGEST_EXCLUSIONS,
  InvalidHeartbeatIntervalError,
  decideIngestAdmission,
} from '@openanalytics/domain'
import { createRecordingMetrics, type Metrics } from '@openanalytics/observability'
import { createCapturedLogger } from '@openanalytics/testkit'
import { Client, type Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * Tracking key → versioned site ingest config (migration 0014; plan 04
 * Milestone 5 item 2, docs snapshot 02 §7.1 item 3).
 *
 * The lookup the collector performs before it accepts anything. What is proven
 * here is what a unit test with a fake store cannot: that only a live public key
 * resolves, that a site with no settings row still answers, and that a settings
 * write moves `config_version` — the value the ETag, the CDN copy and the
 * collector's ingest-config cache are all keyed by.
 */

const CONNECTION_STRING = process.env['TEST_POSTGRES_URL']
const describeIfPostgres = CONNECTION_STRING ? describe : describe.skip

describeIfPostgres('site ingest config resolution', () => {
  const connectionString = CONNECTION_STRING as string
  const schemaName = `m5ingest_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let pool: Pool
  let db: Database

  const newUser = async (): Promise<string> => {
    const userId = newId()
    await pool.query(
      `INSERT INTO users (id, name, email, email_verified) VALUES ($1, 'U', $2, true)`,
      [userId, `${userId}@example.com`],
    )
    return userId
  }

  const newSiteWithKey = async (): Promise<{
    siteId: string
    userId: string
    trackingKey: string
  }> => {
    const userId = await newUser()
    const { siteId } = await createSiteWithOwner(db, {
      slug: `s-${newId()}`,
      name: 'Shop',
      ownerUserId: userId,
    })
    const key = await createApiKey(db, {
      siteId,
      type: 'tracking_write',
      createdByUserId: userId,
    })
    return { siteId, userId, trackingKey: key.rawToken }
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
    const scoped = url.toString()
    const { logger } = createCapturedLogger()
    await applyPostgresStreams({ connectionString: scoped, logger })
    pool = createPool(scoped)
    db = createDatabase(pool)
  })

  afterAll(async () => {
    await pool?.end()
    const admin = new Client({ connectionString })
    await admin.connect()
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`)
    } finally {
      await admin.end()
    }
  })

  it('refreshes ranges for active sites even with the legacy ingest switch off', async () => {
    const { siteId, trackingKey } = await newSiteWithKey()
    expect((await resolveIngestConfig(db, trackingKey))?.settings.filterDatacenters).toBe(false)
    await upsertSiteIngestSettings(db, { siteId, timezone: 'UTC' })
    expect((await readSiteIngestSettings(db, siteId))?.settings.filterDatacenters).toBe(false)
    await upsertSiteIngestSettings(db, { siteId, filterDatacenters: false })
    await upsertSiteIngestSettings(db, { siteId, exclusions: EMPTY_INGEST_EXCLUSIONS })
    expect((await resolveIngestConfig(db, trackingKey))?.settings.filterDatacenters).toBe(false)
    expect(await needsDatacenterRanges(db)).toBe(true)
  })

  it('refreshes hosting and relay ranges independently of crawler keys and fails open at expiry', async () => {
    const { refreshDatacenterRangesOnce } =
      await import('../../apps/worker/src/datacenter-refresh.ts')
    const { createDatacenterStore } = await import('../../apps/collector/src/datacenters.ts')
    await newSiteWithKey()
    const { logger } = createCapturedLogger()
    const metrics = createRecordingMetrics()
    let time = Date.parse('2026-12-19T00:00:00Z')
    const now = () => time
    const aws = {
      prefixes: [
        { service: 'EC2', ip_prefix: '198.51.100.0/24' },
        { service: 'CLOUDFRONT', ip_prefix: '198.51.100.128/25' },
        { service: 'WORKSPACES_GATEWAYS', ip_prefix: '45.32.0.128/25' },
        { service: 'AMAZON', ip_prefix: '203.0.113.0/24' },
        { service: 'EC2', ip_prefix: '172.224.226.0/24' },
      ],
      ipv6_prefixes: [{ service: 'EC2', ipv6_prefix: '2001:db8:1::/48' }],
    }
    const vultr = 'https://geofeed.constant.com/?csv'
    const requests: string[] = []
    const files: Record<string, string | Uint8Array<ArrayBuffer>> = {
      [vultr]: '# published feed\n  # location\n45.32.0.0/21,US,US-NJ,Piscataway,\n',
      'https://geoip.linode.com/': '# comment\n2600:3c00::/32,US,US-TX,Richardson,\n',
      'https://docs.oracle.com/en-us/iaas/tools/public_ip_ranges.json': JSON.stringify({
        regions: [
          {
            cidrs: [
              { cidr: '203.0.113.0/28', tags: ['OCI'] },
              { cidr: '203.0.113.16/28', tags: ['OSN'] },
              { cidr: '203.0.113.32/28', tags: ['OCI', 'OBJECT_STORAGE'] },
            ],
          },
        ],
      }),
      'https://download.db-ip.com/free/dbip-asn-lite-2026-12.csv.gz': new Uint8Array(
        gzipSync(
          [
            '203.0.113.101,203.0.113.112,24940,"Hetzner, Online"',
            '2001:db8:4::,2001:db8:4::ff,16276,OVH',
            ...[16509, 15169, 8075, 20940, 13335, 54113, 22616].map(
              (asn, i) =>
                '203.0.113.' + (120 + i) + ',203.0.113.' + (120 + i) + ',' + asn + ',mixed',
            ),
          ].join('\n'),
        ),
      ),
      'https://ip-ranges.amazonaws.com/ip-ranges.json': JSON.stringify(aws),
      'https://www.gstatic.com/ipranges/cloud.json': JSON.stringify({
        prefixes: [
          { service: 'Google Cloud', scope: 'us-east1', ipv4Prefix: '192.0.2.0/25' },
          { service: 'Google Cloud', scope: 'global', ipv4Prefix: '192.0.2.128/25' },
        ],
      }),
      'https://www.digitalocean.com/geo/google.csv': '2001:db8:2::/48,US,US-NY,New York,\n',
      'https://mask-api.icloud.com/egress-ip-ranges.csv': '172.224.226.0/27,GB,GB-EN,London,\n',
    }
    const fetchImpl: typeof fetch = async (url, init) => {
      expect(init?.redirect).toBe('error')
      expect(Object.keys(init?.headers ?? {})).toEqual(['accept'])
      requests.push(String(url))
      return new Response(files[String(url)])
    }
    const run = () =>
      refreshDatacenterRangesOnce({
        db,
        logger,
        metrics: metrics as Metrics,
        fetchImpl,
        now: () => new Date(time),
      })
    const store = createDatacenterStore({
      load: (previous) => listDatacenterRanges(db, previous),
      now,
    })
    await store.refresh()
    expect(store.matches('198.51.100.1')).toBeNull()
    await run()
    await store.refresh()
    for (const [ip, source] of [
      ['45.32.0.1', 'vultr'],
      ['2600:3c00::1', 'linode'],
      ['203.0.113.1', 'oracle'],
      ['203.0.113.101', 'dbip'],
      ['203.0.113.112', 'dbip'],
      ['2001:db8:4::ff', 'dbip'],
      ['198.51.100.1', 'aws'],
      ['::ffff:198.51.100.1', 'aws'],
      ['192.0.2.1', 'gcp'],
      ['2001:db8:1::1', 'aws'],
      ['2001:db8:2::1', 'digitalocean'],
    ] as const) {
      expect(store.matches(ip)).toBe(source)
    }
    // Residential, WARP, Private Relay (even inside EC2), CloudFront, global Google.
    for (const ip of [
      '203.0.113.77',
      '203.0.113.17',
      '203.0.113.33',
      '203.0.113.100',
      '203.0.113.113',
      '45.32.0.150',
      ...Array.from({ length: 7 }, (_, i) => '203.0.113.' + (120 + i)),
      '104.28.0.1',
      '172.224.226.1',
      '198.51.100.220',
      '192.0.2.155',
    ]) {
      expect(store.matches(ip)).toBe(false)
    }
    expect(await listCrawlerRanges(db)).toEqual([])
    const before = await listDatacenterRanges(db)
    expect(before).toHaveLength(9)
    expect(await listDatacenterRanges(db, before)).toBe(before)
    time += 6 * 86400000
    files[vultr] = '# comments only'
    files['https://geoip.linode.com/'] = '# new\n2600:3c01::/32,US,US-TX,Richardson,\n'
    expect((await run()).ran).toBe(false)
    const after = await listDatacenterRanges(db, before)
    expect(after.find((r) => r.source === 'dc-vultr')).toBe(
      before.find((r) => r.source === 'dc-vultr'),
    )
    await store.refresh()
    expect(store.matches('2600:3c01::1')).toBe('linode')
    expect(store.matches('45.32.0.1')).toBe('vultr')
    requests.length = 0
    time += 300000
    expect((await run()).ran).toBe(false)
    expect(requests).toEqual([vultr])
    time += 86400001
    // Stale hosting no longer matches, but other sources remain effective.
    expect(store.matches('45.32.0.1')).toBe(false)
    expect(store.matches('198.51.100.1')).toBe('aws')
    files['https://mask-api.icloud.com/egress-ip-ranges.csv'] = 'invalid'
    files['https://ip-ranges.amazonaws.com/ip-ranges.json'] = JSON.stringify({
      ...aws,
      prefixes: [...aws.prefixes, { service: 'EC2', ip_prefix: '0.0.0.0/0' }],
    })
    expect((await run()).ran).toBe(false)
    await store.refresh()
    expect(store.matches('198.51.100.1')).toBe('aws')
    expect(store.matches('203.0.113.77')).toBe(false)
    expect(store.matches('172.224.226.1')).toBe(false)
    time += 6 * 86400000
    expect(store.matches('2600:3c01::1')).toBeNull()
    expect(metrics.countOf('worker_datacenter_range_fetch')).toBeGreaterThanOrEqual(6)
  })

  it('reports the worker switch independently of the stored site preference', async () => {
    const { setDatacenterRefreshEnabled } = await import('@openanalytics/postgres')
    const { siteId } = await newSiteWithKey()
    await setDatacenterRefreshEnabled(db, false)
    expect(await readSiteIngestSettings(db, siteId)).toMatchObject({
      datacenterRefreshEnabled: false,
      settings: { filterDatacenters: false },
    })
    expect((await listDatacenterRanges(db)).some((r) => r.source === 'dc-disabled')).toBe(true)
    await setDatacenterRefreshEnabled(db, true)
    expect((await readSiteIngestSettings(db, siteId))?.datacenterRefreshEnabled).toBe(true)
  })

  // Migration 0055 (cookie mode): `site_ingest_settings.visitor_identity`.
  it('keeps cookie identity opt-in across partial settings changes and enforces the modes in SQL', async () => {
    const { siteId, trackingKey } = await newSiteWithKey()
    expect((await resolveIngestConfig(db, trackingKey))?.settings.visitorIdentity).toBe(
      'cookieless',
    )
    await upsertSiteIngestSettings(db, { siteId, timezone: 'UTC' })
    expect((await readSiteIngestSettings(db, siteId))?.settings.visitorIdentity).toBe('cookieless')
    await upsertSiteIngestSettings(db, { siteId, visitorIdentity: 'cookie' })
    await upsertSiteIngestSettings(db, { siteId, interactionSampling: 0 })
    expect((await resolveIngestConfig(db, trackingKey))?.settings.visitorIdentity).toBe('cookie')
    await expect(
      pool.query("UPDATE site_ingest_settings SET visitor_identity='invalid' WHERE site_id=$1", [
        siteId,
      ]),
    ).rejects.toMatchObject({ code: '23514' })
    await upsertSiteIngestSettings(db, { siteId, visitorIdentity: 'cookieless' })
    expect((await readSiteIngestSettings(db, siteId))?.settings.visitorIdentity).toBe('cookieless')
  })

  it('resolves a live public key to a versioned ingest config', async () => {
    const { siteId, userId, trackingKey } = await newSiteWithKey()

    const resolved = await resolveIngestConfig(db, trackingKey)

    expect(resolved).not.toBeNull()
    expect(resolved?.config.siteId).toBe(siteId)
    expect(resolved?.config.billingUserId).toBe(userId)
    expect(resolved?.config.status).toBe('active')
    expect(resolved?.config.ingestGeneration).toBe(1)
    expect(resolved?.config.configVersion).toBe(1)
    // The version the worker corrects a stale snapshot against (02 §7.1 item 10).
    // Zero from the product read: there is no assignment history to version, and
    // the surface that keeps one replaces both this and `billingUserId` in its own
    // config decorator (`apps/collector/src/cloud/index.ts`).
    expect(resolved?.config.billingAssignmentVersion).toBe(0)
  })

  it('serves the documented defaults for a site with no settings row', async () => {
    // Migration 0014 is a pure expand with no backfill, so most sites have no
    // row. If this returned nulls instead of the defaults, every existing site's
    // tracker would receive a malformed configuration the moment 0014 landed.
    const { trackingKey } = await newSiteWithKey()

    const resolved = await resolveIngestConfig(db, trackingKey)

    expect(resolved?.settings).toEqual(DEFAULT_TRACKER_SETTINGS)
  })

  it('returns a site with no subscription row rather than dropping it', async () => {
    // A site whose owner has bought nothing resolves, and the read never names a
    // subscription: it joins no such table since the open-core split, so there is
    // no inner join left that could resolve the key to nothing and make the
    // collector answer SITE_NOT_FOUND for a site that plainly exists.
    const { trackingKey } = await newSiteWithKey()

    const resolved = await resolveIngestConfig(db, trackingKey)

    expect(resolved).not.toBeNull()
    expect(resolved?.config.status).toBe('active')
    // The payer, filled from the site's owner of record; a deployment that keeps
    // assignment history corrects it in its own decorator.
    expect(resolved?.config.billingUserId).not.toBe('')
    expect(resolved?.config.billingAssignmentVersion).toBe(0)
  })

  it('refuses a private read key on the ingest path', async () => {
    // Docs snapshot 01 §3.2: the public tracking key is write-only, and the
    // converse holds too — a private read key is not an ingest credential.
    const userId = await newUser()
    const { siteId } = await createSiteWithOwner(db, {
      slug: `s-${newId()}`,
      name: 'Shop',
      ownerUserId: userId,
    })
    const privateKey = await createApiKey(db, {
      siteId,
      type: 'private_read',
      createdByUserId: userId,
    })

    expect(await resolveIngestConfig(db, privateKey.rawToken)).toBeNull()
  })

  it('refuses a revoked key', async () => {
    const { siteId, trackingKey } = await newSiteWithKey()
    await pool.query(`UPDATE api_keys SET revoked_at = now() WHERE site_id = $1`, [siteId])

    expect(await resolveIngestConfig(db, trackingKey)).toBeNull()
  })

  it('refuses an expired key, and carries the expiry so a cache cannot outlive it', async () => {
    const { siteId, trackingKey } = await newSiteWithKey()

    // Still live, but with an expiry: the resolved config has to carry it, so a
    // cached entry is refused by `decideIngestAdmission` once the key lapses
    // even if the cache entry itself has not yet aged out (02 §7.2).
    const soon = new Date(Date.now() + 60_000)
    await pool.query(`UPDATE api_keys SET expires_at = $2 WHERE site_id = $1`, [siteId, soon])

    const resolved = await resolveIngestConfig(db, trackingKey)
    expect(resolved?.config.keyExpiresAt?.getTime()).toBe(soon.getTime())

    const afterExpiry = decideIngestAdmission({
      config: resolved!.config,
      now: new Date(soon.getTime() + 1),
    })
    expect(afterExpiry.admitted).toBe(false)
    expect(afterExpiry.admitted === false && afterExpiry.reason).toBe('key_expired')

    // And once it has actually lapsed, the query itself stops resolving it.
    await pool.query(
      `UPDATE api_keys SET expires_at = now() - interval '1 second' WHERE site_id = $1`,
      [siteId],
    )
    expect(await resolveIngestConfig(db, trackingKey)).toBeNull()
  })

  it('resolves nothing for a key that was never issued', async () => {
    expect(await resolveIngestConfig(db, 'oa_pk_not-a-real-key')).toBeNull()
  })

  it('carries the site origin allowlist', async () => {
    const { siteId, trackingKey } = await newSiteWithKey()
    await pool.query(`INSERT INTO site_domains (id, site_id, domain) VALUES ($1, $2, $3)`, [
      newId(),
      siteId,
      'Shop.Example.COM',
    ])

    const resolved = await resolveIngestConfig(db, trackingKey)
    expect(resolved?.config.allowedDomains).toEqual(['shop.example.com'])
  })

  it('bumps config_version when settings are written, in the same transaction', async () => {
    // The version is what invalidates the CDN copy, the tracker's local copy and
    // the collector's ingest-config cache together (ADR-0008). A settings write
    // that left it alone would leave every browser on the old configuration.
    const { siteId, trackingKey } = await newSiteWithKey()

    const first = await upsertSiteIngestSettings(db, {
      siteId,
      timezone: 'Asia/Baku',
      redactQueryKeys: ['token', 'email'],
      interactionSampling: 0.25,
      features: { web_vitals: false },
    })
    expect(first.configVersion).toBe(2)

    const resolved = await resolveIngestConfig(db, trackingKey)
    expect(resolved?.config.configVersion).toBe(2)
    expect(resolved?.settings.timezone).toBe('Asia/Baku')
    expect(resolved?.settings.redactQueryKeys).toEqual(['token', 'email'])
    expect(resolved?.settings.interactionSampling).toBeCloseTo(0.25)
    expect(resolved?.settings.features.web_vitals).toBe(false)
    // Unstated flags keep their defaults rather than being reset.
    expect(resolved?.settings.features.heartbeat).toBe(true)

    const second = await upsertSiteIngestSettings(db, { siteId, timezone: 'Europe/Berlin' })
    expect(second.configVersion).toBe(3)

    const again = await resolveIngestConfig(db, trackingKey)
    expect(again?.settings.timezone).toBe('Europe/Berlin')
    // A partial update must not silently discard the rest of the row.
    expect(again?.settings.redactQueryKeys).toEqual(['token', 'email'])
  })

  it('reads a site settings by id, defaults and all (ADR-0064 F4)', async () => {
    // The management surface's read. Separate from `resolveIngestConfig`, which
    // is keyed by a public tracking key — this one is keyed by site id and also
    // carries `config_version`, because the settings screen needs to see that
    // its own write is the one browsers will now fetch.
    const { siteId } = await newSiteWithKey()

    // A site with no settings ROW is not an error and is not a 404: it is the
    // state most sites are in, and it answers with the product defaults.
    const before = await readSiteIngestSettings(db, siteId)
    expect(before?.settings).toEqual(DEFAULT_TRACKER_SETTINGS)
    expect(before?.configVersion).toBe(1)

    const written = await upsertSiteIngestSettings(db, {
      siteId,
      timezone: 'Asia/Baku',
      interactionSampling: 0.5,
      features: { interactions: false },
      attributedRevenue: true,
    })

    const after = await readSiteIngestSettings(db, siteId)
    expect(after?.configVersion).toBe(written.configVersion)
    expect(after?.settings.timezone).toBe('Asia/Baku')
    expect(after?.settings.interactionSampling).toBeCloseTo(0.5)
    expect(after?.settings.attributedRevenue).toBe(true)
    // An unnamed flag keeps its value rather than being reset by the write.
    expect(after?.settings.features).toEqual({
      web_vitals: true,
      engagement: true,
      interactions: false,
      heartbeat: true,
    })

    expect(await readSiteIngestSettings(db, newId())).toBeNull()
  })

  it('serves attributed revenue off until a site opts in (ADR-0064 D4a)', async () => {
    // The one column in this table whose default is `false`, and the reason is
    // the whole of D4a: with it off the browser sends no revenue-linking hint at
    // all, so a site that never chose attribution cannot be attributing by
    // accident. A site with no settings row at all must read the same way.
    const { siteId, trackingKey } = await newSiteWithKey()

    const beforeAnyRow = await resolveIngestConfig(db, trackingKey)
    expect(beforeAnyRow?.settings.attributedRevenue).toBe(false)

    // A write that says nothing about it must not turn it on either.
    await upsertSiteIngestSettings(db, { siteId, timezone: 'Asia/Baku' })
    expect((await resolveIngestConfig(db, trackingKey))?.settings.attributedRevenue).toBe(false)

    const opted = await upsertSiteIngestSettings(db, { siteId, attributedRevenue: true })
    const resolved = await resolveIngestConfig(db, trackingKey)
    expect(resolved?.settings.attributedRevenue).toBe(true)
    // And it moves the version, because the browser has to hear about it.
    expect(resolved?.config.configVersion).toBe(opted.configVersion)
  })

  it('refuses a settings row outside the contract bounds', async () => {
    const { siteId } = await newSiteWithKey()

    // The CHECK constraints mirror the M4 contract's own bounds, so a bad value
    // cannot reach a browser as a configuration the tracker would clamp anyway.
    await expect(
      upsertSiteIngestSettings(db, { siteId, interactionSampling: 1.5 }),
    ).rejects.toThrow()
    await expect(
      upsertSiteIngestSettings(db, { siteId, heartbeatIntervalSeconds: 1 }),
    ).rejects.toThrow()
  })

  it('refuses a heartbeat interval the presence window cannot hold (ADR-0035 D8)', async () => {
    const { siteId, trackingKey } = await newSiteWithKey()

    // 300 s used to be the ceiling — the whole presence window — so every
    // visitor's presence expired exactly as their next beat arrived. The
    // rejection is the repository's, not the driver's: a constraint violation
    // would say the row was invalid and not why, and the thing this prevents is
    // a board that flickers, which reads as a bug in everything except the
    // setting that caused it.
    await expect(
      upsertSiteIngestSettings(db, {
        siteId,
        heartbeatIntervalSeconds: MAX_HEARTBEAT_INTERVAL_SECONDS + 1,
      }),
    ).rejects.toBeInstanceOf(InvalidHeartbeatIntervalError)

    // Refused before the transaction opens, so nothing was written and
    // config_version did not move — a rejected write must not invalidate every
    // browser's cached tracker config for a change that never happened.
    const before = await resolveIngestConfig(db, trackingKey)
    expect(before?.settings.heartbeatIntervalSeconds).toBe(
      DEFAULT_TRACKER_SETTINGS.heartbeatIntervalSeconds,
    )

    // The boundary itself is allowed: three of it fit exactly in the window.
    await expect(
      upsertSiteIngestSettings(db, {
        siteId,
        heartbeatIntervalSeconds: MAX_HEARTBEAT_INTERVAL_SECONDS,
      }),
    ).resolves.toBeDefined()

    // And the column's own CHECK is the backstop for a writer that is not this
    // function — a hand-run UPDATE during an incident, say (migration 0039).
    await expect(
      pool.query(
        `UPDATE site_ingest_settings SET heartbeat_interval_seconds = 300 WHERE site_id = $1`,
        [siteId],
      ),
    ).rejects.toThrow()
  })

  it('stores exclusions, replaces them whole, and bumps config_version (migration 0051)', async () => {
    const { siteId, trackingKey } = await newSiteWithKey()

    // No row: nothing excluded, and the read surface says so explicitly.
    expect((await resolveIngestConfig(db, trackingKey))?.exclusions).toEqual(
      EMPTY_INGEST_EXCLUSIONS,
    )
    expect((await readSiteIngestSettings(db, siteId))?.exclusions).toEqual(EMPTY_INGEST_EXCLUSIONS)

    const first = await upsertSiteIngestSettings(db, {
      siteId,
      exclusions: {
        ipRanges: ['203.0.113.0/24'],
        paths: ['/admin/*'],
        countries: ['DE'],
        hostnames: ['*.staging.example.com'],
      },
    })
    const resolved = await resolveIngestConfig(db, trackingKey)
    expect(resolved?.exclusions).toEqual({
      ipRanges: ['203.0.113.0/24'],
      paths: ['/admin/*'],
      countries: ['DE'],
      hostnames: ['*.staging.example.com'],
    })
    // The collector's cache is keyed by the version, so the write has to move it.
    expect(resolved?.config.configVersion).toBe(first.configVersion)

    // A write that does not mention exclusions leaves them alone…
    await upsertSiteIngestSettings(db, { siteId, timezone: 'Asia/Baku' })
    expect((await readSiteIngestSettings(db, siteId))?.exclusions.paths).toEqual(['/admin/*'])

    // …and one that does replaces all four lists.
    await upsertSiteIngestSettings(db, {
      siteId,
      exclusions: { ipRanges: [], paths: ['/preview'], countries: [], hostnames: [] },
    })
    expect((await readSiteIngestSettings(db, siteId))?.exclusions).toEqual({
      ipRanges: [],
      paths: ['/preview'],
      countries: [],
      hostnames: [],
    })
  })

  it('refuses an exclusion list over its bound at the column', async () => {
    const { siteId } = await newSiteWithKey()
    await upsertSiteIngestSettings(db, { siteId, timezone: 'UTC' })
    await expect(
      pool.query(`UPDATE site_ingest_settings SET exclude_hostnames = $2 WHERE site_id = $1`, [
        siteId,
        Array.from({ length: 21 }, (_, index) => `h${index}.example.com`),
      ]),
    ).rejects.toThrow()
  })

  it('removes the settings row along with the site', async () => {
    const { siteId } = await newSiteWithKey()
    await upsertSiteIngestSettings(db, { siteId, timezone: 'Asia/Baku' })

    await pool.query(`DELETE FROM sites WHERE id = $1`, [siteId])

    const { rows } = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM site_ingest_settings WHERE site_id = $1`,
      [siteId],
    )
    expect(rows[0]?.n).toBe(0)
  })
})
