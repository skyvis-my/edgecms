import { describe, expect, it } from 'bun:test'
import { buildSeedSql, parseSeedOptions } from './seed-smoke-db'

describe('seed-smoke-db options', () => {
  it('defaults to local smoke seed values', () => {
    expect(parseSeedOptions([], {})).toEqual({
      env: 'local',
      remote: false,
      allowProduction: false,
      email: 'smoke.admin@example.com',
      password: 'SmokePassw0rd!',
      tenantSlug: 'smoke',
      tenantName: 'Smoke Tenant',
      collectionSlug: 'smoke-posts',
      collectionName: 'Smoke Posts',
    })
  })

  it('treats staging as remote and accepts explicit seed values', () => {
    expect(
      parseSeedOptions([
        '--env',
        'staging',
        '--email=admin@example.test',
        '--tenant-slug',
        'pilot',
        '--collection-slug',
        'articles',
      ])
    ).toMatchObject({
      env: 'staging',
      remote: true,
      email: 'admin@example.test',
      tenantSlug: 'pilot',
      collectionSlug: 'articles',
    })
  })

  it('rejects unsupported environments', () => {
    expect(() => parseSeedOptions(['--env', 'preview'], {})).toThrow('Unsupported seed env: preview')
  })

  it('parses skip-migrations flag', () => {
    expect(parseSeedOptions(['--skip-migrations'], {}).skipMigrations).toBe(true)
    expect(parseSeedOptions(['--no-migrate'], {}).skipMigrations).toBe(true)
  })

  it('parses the local Wrangler state directory', () => {
    expect(parseSeedOptions(['--persist-to', '/tmp/edgecms-smoke'], {}).persistTo).toBe('/tmp/edgecms-smoke')
    expect(() => parseSeedOptions(['--persist-to', '/tmp/edgecms-smoke'], { SEED_ENV: 'staging' })).toThrow(
      '--persist-to requires a local seed',
    )
  })

  it('limits editor fixtures to an isolated local seed', () => {
    expect(parseSeedOptions(['--with-editor', '--persist-to', '/tmp/edgecms-smoke'], {}).withEditor).toBe(true)
    expect(() => parseSeedOptions(['--with-editor'], {})).toThrow('--with-editor requires an isolated local seed')
  })
})

describe('seed-smoke-db SQL', () => {
  it('seeds auth, tenant membership, and smoke collection', () => {
    const options = parseSeedOptions([], {})
    const sql = buildSeedSql(options, 'hash:value', new Date('2026-06-04T00:00:00.000Z'))

    expect(sql).toContain('INSERT INTO "user"')
    expect(sql).toContain('INSERT INTO "account"')
    expect(sql).toContain('INSERT INTO "tenants"')
    expect(sql).toContain('INSERT INTO "tenant_users"')
    expect(sql).toContain('INSERT INTO "collections"')
    expect(sql).toContain("'credential'")
    expect(sql).toContain("'owner'")
    expect(sql).toContain("'smoke-posts'")
    const authTimestamp = Date.parse('2026-06-04T00:00:00Z') / 1000
    expect(sql.match(new RegExp(`${authTimestamp}, ${authTimestamp}`, 'g'))).toHaveLength(2)
  })

  it('keeps smoke seed idempotent with conflict-safe writes', () => {
    const options = parseSeedOptions([], {})
    const sql = buildSeedSql(options, 'hash:value', new Date('2026-06-04T00:00:00.000Z'))

    expect(sql.match(/ON CONFLICT/g)).toHaveLength(5)
    expect(sql).toContain('ON CONFLICT("id") DO UPDATE SET')
    expect(sql).toContain('ON CONFLICT("slug") DO UPDATE SET')
    expect(sql).toContain('ON CONFLICT("tenantId", "userId") DO UPDATE SET')
    expect(sql).toContain('ON CONFLICT("tenantId", "slug") DO UPDATE SET')
    expect(sql).not.toContain('INSERT OR IGNORE')
  })

  it('assigns the opt-in editor to the smoke tenant', () => {
    const options = parseSeedOptions(['--with-editor', '--persist-to', '/tmp/edgecms-smoke'], {})
    const sql = buildSeedSql(options, 'admin-hash', new Date('2026-06-04T00:00:00.000Z'), 'editor-hash')
    expect(sql).toContain("'Smoke Editor', 'smoke.editor@example.com', 'editor'")
    expect(sql).toContain("'smoke-tenant', 'smoke-user-editor', 'editor'")
  })

  it('uses stable smoke identities across repeated local seed builds', () => {
    const options = parseSeedOptions([], {})
    const firstRun = buildSeedSql(options, 'hash:value', new Date('2026-06-04T00:00:00.000Z'))
    const secondRun = buildSeedSql(options, 'hash:value', new Date('2026-06-04T00:00:00.000Z'))

    expect(secondRun).toBe(firstRun)
    expect(firstRun).toContain("'smoke-user'")
    expect(firstRun).toContain("'smoke-tenant'")
    expect(firstRun).toContain("'smoke-collection-posts'")
  })

  it('escapes SQL string values', () => {
    const options = {
      ...parseSeedOptions([], {}),
      tenantName: "Smoke's Tenant",
    }
    const sql = buildSeedSql(options, 'hash:value', new Date('2026-06-04T00:00:00.000Z'))

    expect(sql).toContain("Smoke''s Tenant")
  })
})

describe('applyLocalMigrations', () => {
  it('resolves cleanly when runner exits with 0', async () => {
    const { applyLocalMigrations } = await import('./seed-smoke-db')
    await expect(applyLocalMigrations(async () => 0)).resolves.toBeUndefined()
  })

  it('rejects with error when runner exits with non-zero code', async () => {
    const { applyLocalMigrations } = await import('./seed-smoke-db')
    await expect(applyLocalMigrations(async () => 1)).rejects.toThrow('Local D1 migrations failed')
  })
})
