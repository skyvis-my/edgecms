import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

async function writeFixtureFile(root: string, relativePath: string, contents: string) {
  const target = path.join(root, relativePath)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, contents)
}

const fixtureVersion = '0.1.0'

const fixtureDefaults = {
  rootScripts: {
    'perf:public-read:local': 'bun scripts/public-read-performance.ts --mode local',
    'perf:public-read:remote': 'bun scripts/public-read-performance.ts --mode remote',
  },
  changelog: [
    '# Changelog',
    '',
    '## [Unreleased]',
    '',
    `## [${fixtureVersion}] - 2026-03-12`,
    '',
  ].join('\n'),
  wranglerToml: [
    'name = "edgecms-api"',
    '',
    '[env.staging]',
    'name = "edgecms-api-staging"',
    '[[env.staging.d1_databases]]',
    'database_id = "real-staging-db-id"',
    'migrations_dir = "drizzle/migrations"',
    '[[env.staging.kv_namespaces]]',
    'id = "real-staging-kv-id"',
    '',
    '[env.production]',
    'name = "edgecms-api-production"',
    '[[env.production.d1_databases]]',
    'database_id = "real-production-db-id"',
    'migrations_dir = "drizzle/migrations"',
    '[[env.production.kv_namespaces]]',
    'id = "real-production-kv-id"',
    '',
  ].join('\n'),
  stagingWorkflow: [
    'steps:',
    '  - run: bun install --frozen-lockfile',
    '  - run: bun run check:release',
    '  - run: cd apps/api && bun run deploy:staging',
    '',
  ].join('\n'),
  productionWorkflow: [
    'steps:',
    '  - run: bun install --frozen-lockfile',
    '  - run: bun run check:release',
    '  - run: cd apps/api && bun run deploy:production',
    '',
  ].join('\n'),
}

interface FixtureOptions {
  wranglerToml?: string
  stagingWorkflow?: string
  productionWorkflow?: string
  apiVersion?: string
  changelog?: string
  adminVersion?: string
  apiPackageVersion?: string
  schemasVersion?: string
  rootScripts?: Record<string, string>
}

interface ResolvedFixture {
  version: string
  adminVersion: string
  apiPackageVersion: string
  schemasVersion: string
  apiVersion: string
  rootScripts: Record<string, string>
  changelog: string
  wranglerToml: string
  stagingWorkflow: string
  productionWorkflow: string
}

function resolveFixture(options: FixtureOptions = {}): ResolvedFixture {
  return {
    version: fixtureVersion,
    adminVersion: options.adminVersion ?? fixtureVersion,
    apiPackageVersion: options.apiPackageVersion ?? fixtureVersion,
    schemasVersion: options.schemasVersion ?? fixtureVersion,
    apiVersion: options.apiVersion ?? fixtureVersion,
    rootScripts: options.rootScripts ?? fixtureDefaults.rootScripts,
    changelog: options.changelog ?? fixtureDefaults.changelog,
    wranglerToml: options.wranglerToml ?? fixtureDefaults.wranglerToml,
    stagingWorkflow: options.stagingWorkflow ?? fixtureDefaults.stagingWorkflow,
    productionWorkflow: options.productionWorkflow ?? fixtureDefaults.productionWorkflow,
  }
}

async function writePackageManifests(root: string, fixture: ResolvedFixture) {
  await writeFixtureFile(
    root,
    'package.json',
    JSON.stringify(
      { name: 'edgecms', version: fixture.version, scripts: fixture.rootScripts },
      null,
      2
    )
  )
  await writeFixtureFile(
    root,
    'apps/admin/package.json',
    JSON.stringify({ name: 'edgecms-admin', version: fixture.adminVersion }, null, 2)
  )
  await writeFixtureFile(
    root,
    'apps/api/package.json',
    JSON.stringify(
      {
        name: 'edgecms-api',
        version: fixture.apiPackageVersion,
        scripts: {
          'deploy:staging': 'wrangler deploy --env staging',
          'deploy:production': 'wrangler deploy --env production',
        },
      },
      null,
      2
    )
  )
  await writeFixtureFile(
    root,
    'packages/schemas/package.json',
    JSON.stringify({ name: '@edgecms/schemas', version: fixture.schemasVersion }, null, 2)
  )
}

async function writeVersionFile(root: string, fixture: ResolvedFixture) {
  await writeFixtureFile(
    root,
    'apps/api/src/version.ts',
    `export const API_VERSION = '${fixture.apiVersion}' as const\n`
  )
}

async function writeChangelogFile(root: string, fixture: ResolvedFixture) {
  await writeFixtureFile(root, 'CHANGELOG.md', fixture.changelog)
}

async function writeWranglerFile(root: string, fixture: ResolvedFixture) {
  await writeFixtureFile(root, 'apps/api/wrangler.toml', fixture.wranglerToml)
}

async function writeDeploymentWorkflows(root: string, fixture: ResolvedFixture) {
  await writeFixtureFile(root, '.github/workflows/deploy-staging.yml', fixture.stagingWorkflow)
  await writeFixtureFile(root, '.github/workflows/deploy-production.yml', fixture.productionWorkflow)
}

const createdRoots: string[] = []

async function createFixture(options?: FixtureOptions) {
  const root = await mkdtemp(path.join(tmpdir(), 'edgecms-release-check-'))
  const fixture = resolveFixture(options)

  await writePackageManifests(root, fixture)
  // R9 P1-16: the lockstep gate imports PUBLISHABLE_PACKAGES from the real
  // publish script and verifies each dir under the fixture root — seed
  // version-aligned manifests for every publishable package.
  for (const dir of ['packages/schemas', 'packages/create-app', 'packages/plugin-sdk', 'packages/runtime', 'packages/client']) {
    await writeFixtureFile(
      root,
      `${dir}/package.json`,
      `${JSON.stringify({ name: dir, version: fixture.version }, null, 2)}\n`
    )
  }
  await writeVersionFile(root, fixture)
  await writeChangelogFile(root, fixture)
  await writeWranglerFile(root, fixture)
  await writeDeploymentWorkflows(root, fixture)
  // R7 P2: the readiness gate's secret-scan step is unconditional and
  // fail-closed on a missing scanner — fixtures must carry the real
  // scanner (its working-tree fallback covers non-git fixture roots).
  await writeFixtureFile(
    root,
    'scripts/secret-scan.ts',
    await readFile(path.join(process.cwd(), 'scripts/secret-scan.ts'), 'utf8')
  )

  createdRoots.push(root)
  return root
}

async function runReadinessCheck(root: string, env?: Record<string, string>) {
  const proc = Bun.spawn(['bash', 'scripts/check-release-readiness.sh', root], {
    cwd: process.cwd(),
    env: { ...process.env, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const exitCode = await proc.exited

  return { stdout, stderr, exitCode }
}

afterEach(async () => {
  await Promise.all(createdRoots.splice(0).map((root) => rm(root, { force: true, recursive: true })))
})

describe('check-release-readiness.sh', () => {
  it('passes when versions align and wrangler placeholders are gone', async () => {
    const fixtureRoot = await createFixture()

    const { exitCode, stderr, stdout } = await runReadinessCheck(fixtureRoot)

    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' })
    expect(stdout).toContain('[PASS] package.json version: 0.1.0')
    expect(stdout).toContain('[PASS] wrangler.toml Cloudflare binding placeholders removed')
    expect(stdout).toContain('[PASS] wrangler.toml defines production environment: production')
    expect(stdout).toContain('[PASS] wrangler.toml env.staging D1 migrations_dir: drizzle/migrations')
    expect(stdout).toContain('[PASS] wrangler.toml env.production D1 migrations_dir: drizzle/migrations')
    expect(stdout).toContain('[PASS] apps/api deploy:production targets env: production')
    expect(stdout).toContain('[PASS] package.json wires local public read perf proof')
    expect(stdout).toContain('[PASS] package.json wires deployed public read perf proof')
    expect(stdout).toContain('[PASS] .github/workflows/deploy-production.yml gates deploy:production with check:release')
  })

  it('passes when production deploy script targets --mode production (cf CLI)', async () => {
    const fixtureRoot = await createFixture({
      wranglerToml: [
        'name = "edgecms-api"',
        '',
        '[env.staging]',
        'name = "edgecms-api-staging"',
        '[[env.staging.d1_databases]]',
        'database_id = "real-staging-db-id"',
        'migrations_dir = "drizzle/migrations"',
        '[[env.staging.kv_namespaces]]',
        'id = "real-staging-kv-id"',
        '',
        '[env.production]',
        'name = "edgecms-api-production"',
        'account_id = "fixture-account-id"',
        '',
        '[env.production.vars]',
        'ENVIRONMENT = "production"',
        '',
        '[env.production.triggers]',
        'crons = ["*/5 * * * *"]',
        '',
        '[[env.production.d1_databases]]',
        'database_id = "real-production-db-id"',
        'migrations_dir = "drizzle/migrations"',
        '',
        '[[env.production.kv_namespaces]]',
        'id = "real-production-kv-id"',
        '',
        '[[env.production.queues.consumers]]',
        'queue = "edgecms-webhook-queue-production"',
        'dead_letter_queue = "edgecms-webhook-dlq-production"',
        '',
      ].join('\n'),
    })
    await writeFixtureFile(
      fixtureRoot,
      'apps/api/package.json',
      JSON.stringify(
        {
          name: 'edgecms-api',
          version: '0.1.0',
          scripts: {
            'deploy:staging': 'wrangler deploy --env staging',
            'deploy:production': 'bun run build:worker && cf deploy --mode production',
          },
        },
        null,
        2
      )
    )
    // Prebuilt resolved artifact (SKIP_CF_DRY_RUN=1): the production branch
    // outputs the cf gate asserts on.
    await writeFixtureFile(
      fixtureRoot,
      'apps/api/.cloudflare/output/v0/workers/default/worker.config.json',
      JSON.stringify({
        name: 'edgecms-api-production',
        triggers: [
          {
            type: 'queue',
            name: 'edgecms-webhook-queue-production',
            deadLetterQueue: 'edgecms-webhook-dlq-production',
          },
          {
            type: 'queue',
            name: 'edgecms-webhook-dlq-production',
          },
          { type: 'scheduled', schedule: '*/5 * * * *' },
        ],
        env: {
          DB: { id: 'real-production-db-id' },
          CACHE: {},
          MEDIA: {},
          ASSET_VECTORS: {},
          WEBHOOK_QUEUE: {},
          PUBLISH_SCHEDULER: {},
          ASSETS: {},
          ENVIRONMENT: 'production',
        },
        exports: { PublishScheduler: { storage: 'sqlite' } },
      })
    )
    await writeFixtureFile(
      fixtureRoot,
      'apps/api/.cloudflare/output/v0/config.json',
      JSON.stringify({
        accountId: 'fixture-account-id',
        buildContext: { mode: 'production' },
      })
    )

    const { exitCode, stdout } = await runReadinessCheck(fixtureRoot, {
      SKIP_CF_DRY_RUN: '1',
    })

    expect(exitCode).toBe(0)
    expect(stdout).toContain('[PASS] apps/api deploy:production targets env: production')
    expect(stdout).toContain(
      '[PASS] cf deploy --mode production resolved artifact: cron triggers'
    )
  })

  it('fails when wrangler.toml still contains placeholder resource IDs', async () => {
    const fixtureRoot = await createFixture({
      wranglerToml: [
        'name = "edgecms-api"',
        '',
        '[env.staging]',
        '[[env.staging.d1_databases]]',
        'database_id = "STAGING_DATABASE_ID"',
        '',
      ].join('\n'),
    })

    const { exitCode, stdout } = await runReadinessCheck(fixtureRoot)

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] wrangler.toml Cloudflare binding placeholders removed')
    expect(stdout).toContain('STAGING_DATABASE_ID')
  })

  it('fails when production deploy script targets a different wrangler environment', async () => {
    const fixtureRoot = await createFixture()
    await writeFixtureFile(
      fixtureRoot,
      'apps/api/package.json',
      JSON.stringify(
        {
          name: 'edgecms-api',
          version: '0.1.0',
          scripts: { 'deploy:production': 'wrangler deploy --env prod' },
        },
        null,
        2
      )
    )

    const { exitCode, stdout } = await runReadinessCheck(fixtureRoot)

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] apps/api deploy:production targets env: production')
    expect(stdout).toContain('wrangler deploy --env prod')
  })

  it('fails when env D1 migrations_dir is missing', async () => {
    const fixtureRoot = await createFixture({
      wranglerToml: [
        'name = "edgecms-api"',
        '',
        '[env.staging]',
        '[[env.staging.d1_databases]]',
        'database_id = "real-staging-db-id"',
        '[[env.staging.kv_namespaces]]',
        'id = "real-staging-kv-id"',
        '',
        '[env.production]',
        '[[env.production.d1_databases]]',
        'database_id = "real-production-db-id"',
        'migrations_dir = "drizzle/migrations"',
        '[[env.production.kv_namespaces]]',
        'id = "real-production-kv-id"',
        '',
      ].join('\n'),
    })

    const { exitCode, stdout } = await runReadinessCheck(fixtureRoot)

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] wrangler.toml env.staging D1 migrations_dir')
    expect(stdout).toContain('expected drizzle/migrations, got <missing>')
  })

  it('fails when deployment workflow skips the release gate before deploy', async () => {
    const fixtureRoot = await createFixture({
      productionWorkflow: [
        'steps:',
        '  - run: bun install --frozen-lockfile',
        '  - run: cd apps/api && bun run deploy:production',
        '',
      ].join('\n'),
    })

    const { exitCode, stdout } = await runReadinessCheck(fixtureRoot)

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] .github/workflows/deploy-production.yml gates deploy:production with check:release')
    expect(stdout).toContain('check:release must run before bun run deploy:production')
  })

  it('fails when public read perf proof commands are not wired', async () => {
    const fixtureRoot = await createFixture({
      rootScripts: {
        'perf:public-read:remote': 'bun scripts/public-read-performance.ts --mode remote',
      },
    })

    const { exitCode, stdout } = await runReadinessCheck(fixtureRoot)

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] package.json wires local public read perf proof')
    expect(stdout).toContain('missing script perf:public-read:local')
  })

  it('library scope skips hosting checks but keeps version checks', async () => {
    const fixtureRoot = await createFixture()
    const { rm, readFile, writeFile: write } = await import('node:fs/promises')
    await rm(path.join(fixtureRoot, '.github/workflows/deploy-staging.yml'))
    await rm(path.join(fixtureRoot, '.github/workflows/deploy-production.yml'))
    const wranglerPath = path.join(fixtureRoot, 'apps/api/wrangler.toml')
    await write(wranglerPath, `${await readFile(wranglerPath, 'utf8')}\n# database_id = "STAGING_DATABASE_ID"\n`)

    const library = await runReadinessCheck(fixtureRoot, { RELEASE_SCOPE: 'library' })
    expect(library.exitCode).toBe(0)
    expect(library.stdout).toContain('[PASS] package.json version: 0.1.0')
    expect(library.stdout).not.toContain('deploy-staging.yml')
    expect(library.stdout).not.toContain('placeholders removed')

    const hosted = await runReadinessCheck(fixtureRoot, { RELEASE_SCOPE: 'hosted' })
    expect(hosted.exitCode).toBe(1)
    expect(hosted.stdout).toContain('[FAIL] wrangler.toml Cloudflare binding placeholders removed')
  })

  it('auto-selects library scope when RELEASE_SCOPE is unset and deploy workflows are absent', async () => {
    const fixtureRoot = await createFixture()
    const { rm, readFile, writeFile: write } = await import('node:fs/promises')
    await rm(path.join(fixtureRoot, '.github/workflows/deploy-staging.yml'))
    await rm(path.join(fixtureRoot, '.github/workflows/deploy-production.yml'))
    const wranglerPath = path.join(fixtureRoot, 'apps/api/wrangler.toml')
    await write(wranglerPath, `${await readFile(wranglerPath, 'utf8')}\n# database_id = "STAGING_DATABASE_ID"\n`)

    const auto = await runReadinessCheck(fixtureRoot, { RELEASE_SCOPE: '' })
    expect(auto.exitCode).toBe(0)
    expect(auto.stdout).toContain('[WARN] RELEASE_SCOPE unset and no deploy workflows present')
    expect(auto.stdout).not.toContain('placeholders removed')
    expect(auto.stdout).not.toContain('deploy-staging.yml')
  })
})
