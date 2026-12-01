import { afterEach, describe, expect, it } from 'bun:test'
import { chmod, mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

async function writeFixtureFile(root: string, relativePath: string, contents: string) {
  const target = path.join(root, relativePath)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, contents)
}

async function runGate(
  repoRoot: string,
  options?: { env?: Record<string, string>; script?: string; args?: string[] }
) {
  const proc = Bun.spawn(
    ['bash', options?.script ?? 'scripts/check-release-readiness.sh', ...(options?.args ?? [repoRoot])],
    {
      cwd: process.cwd(),
      env: options?.env,
      stdout: 'pipe',
      stderr: 'pipe',
    }
  )
  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const exitCode = await proc.exited
  return { exitCode, stdout, stderr }
}

/**
 * Builds a `bun` shim directory that prepends a stdout notice to ONE specific
 * invocation, simulating a toolchain wrapper that corrupts a machine-readable
 * report (deprecation banners, version notices, a stray debug log). Everything
 * else delegates to the real bun binary, so the gate genuinely runs.
 */
async function createBunReportShim(marker: string): Promise<string> {
  const binDir = await mkdtemp(path.join(tmpdir(), 'edgecms-bun-shim-'))
  const shim = [
    '#!/bin/sh',
    `for arg in "$@"; do`,
    `  case "$arg" in`,
    `    *'${marker}'*) echo "bun: simulated toolchain notice on stdout" ;;`,
    `  esac`,
    `done`,
    `exec '${process.execPath}' "$@"`,
    '',
  ].join('\n')
  const shimPath = path.join(binDir, 'bun')
  await writeFile(shimPath, shim)
  await chmod(shimPath, 0o755)
  return binDir
}

const shimDirs: string[] = []

afterEach(async () => {
  await Promise.all(createdRoots.splice(0).map((root) => rm(root, { force: true, recursive: true })))
  await Promise.all(shimDirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true })))
})

async function createFixture(options?: {
  wranglerToml?: string
  stagingWorkflow?: string
  productionWorkflow?: string
  apiVersion?: string
  changelog?: string
  adminVersion?: string
  apiPackageVersion?: string
  schemasVersion?: string
  rootScripts?: Record<string, string>
  apiScripts?: Record<string, string>
  packageVersions?: Record<string, string>
}) {
  const root = await mkdtemp(path.join(tmpdir(), 'edgecms-release-check-'))
  const version = '0.1.0'

  await writeFixtureFile(
    root,
    'package.json',
    JSON.stringify(
      {
        name: 'edgecms',
        version,
        scripts: options?.rootScripts ?? {
          'perf:public-read:local': 'bun scripts/public-read-performance.ts --mode local',
          'perf:public-read:remote': 'bun scripts/public-read-performance.ts --mode remote',
        },
      },
      null,
      2
    )
  )
  await writeFixtureFile(
    root,
    'apps/admin/package.json',
    JSON.stringify({ name: 'edgecms-admin', version: options?.adminVersion ?? version }, null, 2)
  )
  await writeFixtureFile(
    root,
    'apps/api/package.json',
      JSON.stringify(
      {
        name: 'edgecms-api',
        version: options?.apiPackageVersion ?? version,
        scripts: options?.apiScripts ?? {
          'deploy:production': 'wrangler deploy --env production',
          'deploy:staging': 'wrangler deploy --env staging',
        },
      },
      null,
      2
    )
  )
  await writeFixtureFile(
    root,
    'packages/schemas/package.json',
    JSON.stringify(
      { name: '@edgecms/schemas', version: options?.schemasVersion ?? version },
      null,
      2
    )
  )
  // Mirrors scripts/publish-packages.ts PUBLISHABLE_PACKAGES (the release gate
  // loops this list; keep the fixture in sync when the list changes).
  for (const [dir, pkgName] of [
    ['packages/create-app', 'create-edgecms-app'],
    ['packages/plugin-sdk', '@edgecms/plugin-sdk'],
    ['packages/runtime', '@edgecms/runtime'],
    ['packages/client', '@edgecms/client'],
  ] as const) {
    await writeFixtureFile(
      root,
      `${dir}/package.json`,
      JSON.stringify({ name: pkgName, version: options?.packageVersions?.[dir] ?? version }, null, 2)
    )
  }
  await writeFixtureFile(
    root,
    'apps/api/src/version.ts',
    `export const API_VERSION = '${options?.apiVersion ?? version}' as const\n`
  )
  await writeFixtureFile(
    root,
    'CHANGELOG.md',
    options?.changelog ??
      ['# Changelog', '', '## [Unreleased]', '', `## [${version}] - 2026-03-12`, ''].join('\n')
  )
  await writeFixtureFile(
    root,
    'apps/api/wrangler.toml',
    options?.wranglerToml ??
      [
        'name = "edgecms-api"',
        '',
        '[env.staging]',
        'name = "edgecms-api-staging"',
        '[[env.staging.d1_databases]]',
        'database_id = "real-staging-db-id"',
        'migrations_dir = "drizzle/migrations"',
        '[[env.staging.kv_namespaces]]',
        'id = "real-staging-kv-id"',
        '[[env.staging.durable_objects.bindings]]',
        'name = "PUBLISH_SCHEDULER"',
        'class_name = "PublishScheduler"',
        '[[env.staging.migrations]]',
        'tag = "v1"',
        'new_sqlite_classes = ["PublishScheduler"]',
        '',
        '[env.production]',
        'name = "edgecms-api-production"',
        '[[env.production.d1_databases]]',
        'database_id = "real-production-db-id"',
        'migrations_dir = "drizzle/migrations"',
        '[[env.production.kv_namespaces]]',
        'id = "real-production-kv-id"',
        '[[env.production.durable_objects.bindings]]',
        'name = "PUBLISH_SCHEDULER"',
        'class_name = "PublishScheduler"',
        '[[env.production.migrations]]',
        'tag = "v1"',
        'new_sqlite_classes = ["PublishScheduler"]',
        '',
      ].join('\n')
  )
  await writeFixtureFile(
    root,
    '.github/workflows/deploy-staging.yml',
    options?.stagingWorkflow ??
      [
        'steps:',
        '  - run: bun install --frozen-lockfile',
        '  - run: bun run check:release',
        '  - run: cd apps/api && bun run deploy:staging',
        '',
      ].join('\n')
  )
  await writeFixtureFile(
    root,
    '.github/workflows/deploy-production.yml',
    options?.productionWorkflow ??
      [
        'steps:',
        '  - run: bun install --frozen-lockfile',
        '  - run: bun run check:release',
        '  - run: cd apps/api && bun run deploy:production',
        '',
      ].join('\n')
  )

  return root
}

const createdRoots: string[] = []

describe('check-release-readiness.sh', () => {
  it('passes when versions align and wrangler placeholders are gone', async () => {
    const fixtureRoot = await createFixture()
    createdRoots.push(fixtureRoot)

    const proc = Bun.spawn(['bash', 'scripts/check-release-readiness.sh', fixtureRoot], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const stderr = await new Response(proc.stderr).text()
    const exitCode = await proc.exited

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
    expect(stdout).toContain('[PASS] wrangler.toml env.staging Durable Object migrations cover: PublishScheduler')
    expect(stdout).toContain('[PASS] wrangler.toml env.production Durable Object migrations cover: PublishScheduler')
  })

  it('passes when production deploy script targets --mode production (cf CLI)', async () => {
    const fixtureRoot = await createFixture({
      apiScripts: {
        'deploy:production': 'bun run build:worker && cf deploy --mode production',
        'deploy:staging': 'bun run build:worker && cf deploy --mode staging',
      },
    })
    createdRoots.push(fixtureRoot)

    const proc = Bun.spawn(['bash', 'scripts/check-release-readiness.sh', fixtureRoot], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited

    expect(exitCode).toBe(0)
    expect(stdout).toContain('[PASS] apps/api deploy:production targets env: production')
    expect(stdout).toContain('[PASS] apps/api deploy:staging targets env: staging')
    expect(stdout).toContain('[PASS] packages/client/package.json version: 0.1.0')
    expect(stdout).toContain('[PASS] packages/runtime/package.json version: 0.1.0')
  })

  it('fails when cf deploy is pointed at an env via --env (cf CLI rejects it)', async () => {
    const fixtureRoot = await createFixture({
      apiScripts: {
        'deploy:production': 'bun run build:worker && cf deploy --env production',
        'deploy:staging': 'bun run build:worker && cf deploy --mode staging',
      },
    })
    createdRoots.push(fixtureRoot)

    const proc = Bun.spawn(['bash', 'scripts/check-release-readiness.sh', fixtureRoot], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] apps/api deploy:production targets env: production')
    expect(stdout).toContain('--mode production')
  })

  it('fails when the deploy tool is neither cf nor wrangler', async () => {
    const fixtureRoot = await createFixture({
      apiScripts: {
        'deploy:production': 'bun run build:worker && worker-deploy publish',
        'deploy:staging': 'bun run build:worker && cf deploy --mode staging',
      },
    })
    createdRoots.push(fixtureRoot)

    const proc = Bun.spawn(['bash', 'scripts/check-release-readiness.sh', fixtureRoot], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] apps/api deploy:production targets env: production')
    expect(stdout).toContain('expected')
  })

  it('fails when a publishable package version drifts from root', async () => {
    const fixtureRoot = await createFixture({
      packageVersions: { 'packages/runtime': '0.0.9' },
    })
    createdRoots.push(fixtureRoot)

    const proc = Bun.spawn(['bash', 'scripts/check-release-readiness.sh', fixtureRoot], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] packages/runtime/package.json version matches root package.json')
    expect(stdout).toContain('expected 0.1.0, got 0.0.9')
    expect(stdout).toContain('[PASS] packages/client/package.json version: 0.1.0')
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
    createdRoots.push(fixtureRoot)

    const proc = Bun.spawn(['bash', 'scripts/check-release-readiness.sh', fixtureRoot], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited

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
    createdRoots.push(fixtureRoot)

    const proc = Bun.spawn(['bash', 'scripts/check-release-readiness.sh', fixtureRoot], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited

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
    createdRoots.push(fixtureRoot)

    const proc = Bun.spawn(['bash', 'scripts/check-release-readiness.sh', fixtureRoot], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited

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
    createdRoots.push(fixtureRoot)

    const proc = Bun.spawn(['bash', 'scripts/check-release-readiness.sh', fixtureRoot], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited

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
    createdRoots.push(fixtureRoot)

    const proc = Bun.spawn(['bash', 'scripts/check-release-readiness.sh', fixtureRoot], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] package.json wires local public read perf proof')
    expect(stdout).toContain('missing script perf:public-read:local')
  })

  it('fails when a DO binding has no env migrations coverage', async () => {
    const fixtureRoot = await createFixture({
      wranglerToml: [
        'name = "edgecms-api"',
        '',
        '[env.staging]',
        '[[env.staging.d1_databases]]',
        'database_id = "real-staging-db-id"',
        'migrations_dir = "drizzle/migrations"',
        '[[env.staging.durable_objects.bindings]]',
        'name = "PUBLISH_SCHEDULER"',
        'class_name = "PublishScheduler"',
        '[[env.staging.migrations]]',
        'tag = "v1"',
        'new_sqlite_classes = ["PublishScheduler"]',
        '',
        '[env.production]',
        '[[env.production.d1_databases]]',
        'database_id = "real-production-db-id"',
        'migrations_dir = "drizzle/migrations"',
        '[[env.production.durable_objects.bindings]]',
        'name = "PUBLISH_SCHEDULER"',
        'class_name = "PublishScheduler"',
        '',
      ].join('\n'),
    })
    createdRoots.push(fixtureRoot)

    const proc = Bun.spawn(['bash', 'scripts/check-release-readiness.sh', fixtureRoot], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] wrangler.toml env.production Durable Object migrations')
    expect(stdout).toContain('missing [[env.production.migrations]] coverage for classes: PublishScheduler')
    expect(stdout).toContain('[PASS] wrangler.toml env.staging Durable Object migrations cover: PublishScheduler')
  })

  it('allows emulator-only IDs outside remote environment blocks', async () => {
    const fixtureRoot = await createFixture({
      wranglerToml: [
        'name = "edgecms-api"',
        '[[d1_databases]]',
        'binding = "DB"',
        'database_id = "LOCAL_DATABASE_ID"',
        '[[kv_namespaces]]',
        'binding = "CACHE"',
        'id = "LOCAL_KV_NAMESPACE_ID"',
        '',
        '[env.staging]',
        '[[env.staging.d1_databases]]',
        'database_id = "real-staging-db-id"',
        'migrations_dir = "drizzle/migrations"',
        '',
        '[env.production]',
        '[[env.production.d1_databases]]',
        'database_id = "real-production-db-id"',
        'migrations_dir = "drizzle/migrations"',
        '',
      ].join('\n'),
    })
    createdRoots.push(fixtureRoot)

    const proc = Bun.spawn(['bash', 'scripts/check-release-readiness.sh', fixtureRoot], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited

    expect(exitCode).toBe(0)
    expect(stdout).toContain('Release readiness: GO')
  })

  it('uses the same D1 binding for recovery, preview and migration in each environment', async () => {
    for (const environment of ['staging', 'production']) {
      const workflow = await Bun.file(`.github/workflows/deploy-${environment}.yml`).text()
      expect(workflow).toContain(`wrangler d1 time-travel info DB --env ${environment} --json`)
      expect(workflow).toContain(`wrangler d1 execute DB --env ${environment} --remote`)
      expect(workflow).toContain(`wrangler d1 migrations apply DB --env ${environment} --remote`)
      expect(workflow).toContain(`path: ${environment}-d1-bookmark.json`)
      expect(workflow).not.toContain('wrangler d1 export')
    }
  })

  it('configures a platform dead-letter queue for each webhook consumer', async () => {
    const config = Bun.TOML.parse(await Bun.file('apps/api/wrangler.toml').text()) as {
      queues: { consumers: Array<{ queue: string; dead_letter_queue?: string }> }
      env: Record<string, { queues: { consumers: Array<{ queue: string; dead_letter_queue?: string }> } }>
    }
    for (const [environment, target] of Object.entries({ local: config, ...config.env })) {
      const suffix = environment === 'local' ? '' : `-${environment}`
      expect(target.queues.consumers).toContainEqual(expect.objectContaining({
        queue: `edgecms-webhook-queue${suffix}`,
        dead_letter_queue: `edgecms-webhook-dlq${suffix}`,
      }))
    }
  })

  // G-1: a missing bun runtime used to yield empty version strings that
  // compared equal, printing four vacuous [PASS] lines. The gate must fail
  // closed instead of manufacturing release confidence.
  it('fails closed with no vacuous version passes when bun is missing from PATH', async () => {
    const fixtureRoot = await createFixture()
    createdRoots.push(fixtureRoot)

    const proc = Bun.spawn(['bash', 'scripts/check-release-readiness.sh', fixtureRoot], {
      cwd: process.cwd(),
      env: { PATH: '/usr/bin:/bin' },
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited

    expect(exitCode).toBe(1)
    expect(stdout).toContain('Release readiness: NO-GO')
    expect(stdout).toContain('[FAIL] bun runtime available')
    expect(stdout).toContain('[FAIL] package.json version readable')
    expect(stdout).toContain('[FAIL] apps/admin/package.json version matches root package.json')
    // No [PASS] line may report an empty version.
    expect(stdout).not.toMatch(/^\[PASS\] .*version.*: *$/m)
    // And no DO check may vacuously pass when nothing could be parsed.
    expect(stdout).not.toContain('Durable Object migrations (no DO bindings)')
  })

  // G-2: a trailing comment on [[env.X.durable_objects.bindings]] used to
  // break the section matcher, so the check reported "(no DO bindings)" even
  // though an uncovered DO class existed.
  it('fails when a commented DO bindings header hides uncovered classes', async () => {
    const fixtureRoot = await createFixture({
      wranglerToml: [
        'name = "edgecms-api"',
        '',
        '[env.staging]',
        '[[env.staging.d1_databases]]',
        'database_id = "real-staging-db-id"',
        'migrations_dir = "drizzle/migrations"',
        '[[env.staging.durable_objects.bindings]] # scheduler partition',
        'name = "PUBLISH_SCHEDULER"',
        'class_name = "PublishScheduler"',
        '[[env.staging.migrations]]',
        'tag = "v1"',
        'new_sqlite_classes = ["SomethingElse"]',
        '',
        '[env.production]',
        '[[env.production.d1_databases]]',
        'database_id = "real-production-db-id"',
        'migrations_dir = "drizzle/migrations"',
        '[[env.production.durable_objects.bindings]] # scheduler partition',
        'name = "PUBLISH_SCHEDULER"',
        'class_name = "PublishScheduler"',
        '[[env.production.migrations]]',
        'tag = "v1"',
        'new_sqlite_classes = ["PublishScheduler"]',
        '',
      ].join('\n'),
    })
    createdRoots.push(fixtureRoot)

    const proc = Bun.spawn(['bash', 'scripts/check-release-readiness.sh', fixtureRoot], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] wrangler.toml env.staging Durable Object migrations')
    expect(stdout).toContain('missing [[env.staging.migrations]] coverage for classes: PublishScheduler')
    expect(stdout).not.toContain('[PASS] wrangler.toml env.staging Durable Object migrations (no DO bindings)')
    expect(stdout).toContain('[PASS] wrangler.toml env.production Durable Object migrations cover: PublishScheduler')
  })

  it('fails loudly when a present DO bindings header parses zero classes', async () => {
    const fixtureRoot = await createFixture({
      wranglerToml: [
        'name = "edgecms-api"',
        '',
        '[env.staging]',
        '[[env.staging.d1_databases]]',
        'database_id = "real-staging-db-id"',
        'migrations_dir = "drizzle/migrations"',
        '[[env.staging.durable_objects.bindings]] # scheduler partition',
        'name = "PUBLISH_SCHEDULER"',
        '',
        '[env.production]',
        '[[env.production.d1_databases]]',
        'database_id = "real-production-db-id"',
        'migrations_dir = "drizzle/migrations"',
        '',
      ].join('\n'),
    })
    createdRoots.push(fixtureRoot)

    const proc = Bun.spawn(['bash', 'scripts/check-release-readiness.sh', fixtureRoot], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] wrangler.toml env.staging Durable Object migrations')
    expect(stdout).toContain('parse failure')
    expect(stdout).toContain('no class_name entries were parsed')
  })

  // G-3: the placeholder scanner used to latch "remote" on the first env
  // header and never reset, so a default-binding placeholder after any env
  // block was misclassified (hard FAIL instead of WARN) depending on file
  // ordering.
  it('classifies default placeholders by section, not by file order', async () => {
    const fixtureRoot = await createFixture({
      wranglerToml: [
        'name = "edgecms-api"',
        '',
        '[env.staging]',
        '[[env.staging.d1_databases]]',
        'database_id = "real-staging-db-id"',
        'migrations_dir = "drizzle/migrations"',
        '',
        '[env.production]',
        '[[env.production.d1_databases]]',
        'database_id = "real-production-db-id"',
        'migrations_dir = "drizzle/migrations"',
        '',
        '[[d1_databases]]',
        'binding = "DB"',
        'database_id = "LOCAL_DATABASE_ID"',
        '',
      ].join('\n'),
    })
    createdRoots.push(fixtureRoot)

    const proc = Bun.spawn(['bash', 'scripts/check-release-readiness.sh', fixtureRoot], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited

    expect(exitCode).toBe(0)
    expect(stdout).toContain('[PASS] wrangler.toml Cloudflare binding placeholders removed')
    expect(stdout).toContain('[WARN] wrangler.toml default bindings use Wrangler emulator IDs')
  })

  it('still fails on env placeholders that appear after default bindings', async () => {
    const fixtureRoot = await createFixture({
      wranglerToml: [
        'name = "edgecms-api"',
        '',
        '[[d1_databases]]',
        'binding = "DB"',
        'database_id = "real-local-db-id"',
        '',
        '[env.staging]',
        '[[env.staging.d1_databases]]',
        'database_id = "STAGING_DATABASE_ID"',
        'migrations_dir = "drizzle/migrations"',
        '',
        '[env.production]',
        '[[env.production.d1_databases]]',
        'database_id = "real-production-db-id"',
        'migrations_dir = "drizzle/migrations"',
        '',
      ].join('\n'),
    })
    createdRoots.push(fixtureRoot)

    const proc = Bun.spawn(['bash', 'scripts/check-release-readiness.sh', fixtureRoot], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] wrangler.toml Cloudflare binding placeholders removed')
    expect(stdout).toContain('STAGING_DATABASE_ID')
  })

  // G-4: the workflow gate used to compare grep line numbers, which proved
  // string position, not the job graph.
  it('fails when check:release lives in a job the deploy job does not need', async () => {
    const fixtureRoot = await createFixture({
      productionWorkflow: [
        'jobs:',
        '  lint:',
        '    steps:',
        '      - run: bun install --frozen-lockfile',
        '      - run: bun run check:release',
        '  build:',
        '    steps:',
        '      - run: bun run build',
        '  deploy:',
        '    needs: [build]',
        '    steps:',
        '      - run: cd apps/api && bun run deploy:production',
        '',
      ].join('\n'),
    })
    createdRoots.push(fixtureRoot)

    const proc = Bun.spawn(['bash', 'scripts/check-release-readiness.sh', fixtureRoot], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] .github/workflows/deploy-production.yml gates deploy:production with check:release')
    expect(stdout).toContain('transitively needs')
    expect(stdout).toContain('check:release must run before bun run deploy:production')
  })

  it('fails when the gated ancestor step is continue-on-error', async () => {
    const fixtureRoot = await createFixture({
      productionWorkflow: [
        'jobs:',
        '  gate:',
        '    steps:',
        '      - run: bun run check:release',
        '        continue-on-error: true',
        '  deploy:',
        '    needs: [gate]',
        '    steps:',
        '      - run: cd apps/api && bun run deploy:production',
        '',
      ].join('\n'),
    })
    createdRoots.push(fixtureRoot)

    const proc = Bun.spawn(['bash', 'scripts/check-release-readiness.sh', fixtureRoot], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] .github/workflows/deploy-production.yml gates deploy:production with check:release')
    expect(stdout).toContain('transitively needs')
  })

  it('fails when the deploy step itself is continue-on-error even with an in-job gate', async () => {
    const fixtureRoot = await createFixture({
      productionWorkflow: [
        'jobs:',
        '  deploy:',
        '    steps:',
        '      - run: bun run check:release',
        '      - run: cd apps/api && bun run deploy:production',
        '        continue-on-error: true',
        '',
      ].join('\n'),
    })
    createdRoots.push(fixtureRoot)

    const proc = Bun.spawn(['bash', 'scripts/check-release-readiness.sh', fixtureRoot], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] .github/workflows/deploy-production.yml gates deploy:production with check:release')
    expect(stdout).toContain('sets continue-on-error, so a failed deploy would not fail the workflow')
  })

  it('fails when check:release only appears in a YAML comment or echo, not in a step', async () => {
    const fixtureRoot = await createFixture({
      productionWorkflow: [
        'jobs:',
        '  deploy:',
        '    steps:',
        '      # - run: bun run check:release',
        '      - run: echo bun run check:release',
        '      - run: cd apps/api && bun run deploy:production',
        '',
      ].join('\n'),
    })
    createdRoots.push(fixtureRoot)

    const proc = Bun.spawn(['bash', 'scripts/check-release-readiness.sh', fixtureRoot], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] .github/workflows/deploy-production.yml gates deploy:production with check:release')
    expect(stdout).toContain('check:release must run before bun run deploy:production')
  })

  it('accepts graph-based gating even when the gate job is declared after the deploy job', async () => {
    const fixtureRoot = await createFixture({
      productionWorkflow: [
        'jobs:',
        '  deploy:',
        '    needs: [gate]',
        '    steps:',
        '      - run: cd apps/api && bun run deploy:production',
        '  gate:',
        '    steps:',
        '      - run: bun run check:release',
        '',
      ].join('\n'),
    })
    createdRoots.push(fixtureRoot)

    const proc = Bun.spawn(['bash', 'scripts/check-release-readiness.sh', fixtureRoot], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited

    expect(exitCode).toBe(0)
    expect(stdout).toContain('[PASS] .github/workflows/deploy-production.yml gates deploy:production with check:release')
  })
})

// G3: the placeholder queries ran as `$(wrangler_query ... || true)`, so a
// report that could NOT be evaluated produced the same empty string as "no
// placeholders found" and the gate printed [PASS] exactly when it had failed to
// check. A non-zero evaluator status must be a NO-GO.
describe('check-release-readiness.sh fail-closed report evaluation', () => {
  it('fails closed when the wrangler report cannot be evaluated', async () => {
    const fixtureRoot = await createFixture()
    createdRoots.push(fixtureRoot)
    // Corrupt ONLY the report builder's stdout, so WRANGLER_REPORT is non-empty
    // but unparseable: the -z guard on line 454 lets it through and every
    // wrangler_query then exits 2.
    const shimDir = await createBunReportShim('remote_placeholders: remotePlaceholders')
    shimDirs.push(shimDir)

    const { exitCode, stdout } = await runGate(fixtureRoot, {
      env: { PATH: `${shimDir}:${process.env.PATH ?? ''}` },
    })

    expect(exitCode).toBe(1)
    expect(stdout).toContain('Release readiness: NO-GO')
    expect(stdout).toContain('[FAIL] wrangler.toml Cloudflare binding placeholders removed')
    expect(stdout).not.toContain('[PASS] wrangler.toml Cloudflare binding placeholders removed')
    expect(stdout).toContain('[FAIL] wrangler.toml default bindings placeholder classification')
    // The remote placeholder check must never be reported as a warning instead
    // of a failure when the read itself failed.
    expect(stdout).not.toContain('[WARN] wrangler.toml Cloudflare binding placeholders removed')
    expect(stdout).not.toContain('[PASS] wrangler.toml env.staging D1 migrations_dir')
    expect(stdout).not.toContain('[PASS] wrangler.toml env.staging Durable Object migrations')
  })

  // G4: a misspelled/removed [[env.X.durable_objects.bindings]] table parsed to
  // zero classes AND zero binding headers, which the script reported as
  // [PASS] "(no DO bindings)" — the same output as an environment that genuinely
  // has no Durable Objects. When the default section does bind a DO class, an
  // env section that parses none is a coverage hole.
  it('fails when an env DO bindings table is misspelled while the default section binds classes', async () => {
    const fixtureRoot = await createFixture({
      wranglerToml: [
        'name = "edgecms-api"',
        '',
        '[[d1_databases]]',
        'binding = "DB"',
        'database_id = "real-local-db-id"',
        '[[durable_objects.bindings]]',
        'name = "PUBLISH_SCHEDULER"',
        'class_name = "PublishScheduler"',
        '[[migrations]]',
        'tag = "v1"',
        'new_sqlite_classes = ["PublishScheduler"]',
        '',
        '[env.staging]',
        '[[env.staging.d1_databases]]',
        'database_id = "real-staging-db-id"',
        'migrations_dir = "drizzle/migrations"',
        '# misspelled table: wrangler binds NOTHING here',
        '[[env.staging.durable_object_bindings]]',
        'name = "PUBLISH_SCHEDULER"',
        'class_name = "PublishScheduler"',
        '[[env.staging.migrations]]',
        'tag = "v1"',
        'new_sqlite_classes = ["PublishScheduler"]',
        '',
        '[env.production]',
        '[[env.production.d1_databases]]',
        'database_id = "real-production-db-id"',
        'migrations_dir = "drizzle/migrations"',
        '[[env.production.durable_objects.bindings]]',
        'name = "PUBLISH_SCHEDULER"',
        'class_name = "PublishScheduler"',
        '[[env.production.migrations]]',
        'tag = "v1"',
        'new_sqlite_classes = ["PublishScheduler"]',
        '',
      ].join('\n'),
    })
    createdRoots.push(fixtureRoot)

    const { exitCode, stdout } = await runGate(fixtureRoot)

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] wrangler.toml env.staging Durable Object migrations')
    expect(stdout).toContain('default [[durable_objects.bindings]] section binds PublishScheduler')
    expect(stdout).not.toContain('[PASS] wrangler.toml env.staging Durable Object migrations (no DO bindings)')
    // A correctly configured environment still passes, so the new rule cannot
    // blanket-fail every env.
    expect(stdout).toContain('[PASS] wrangler.toml env.production Durable Object migrations cover: PublishScheduler')
  })

  it('keeps passing for an environment with no DO bindings when nothing binds DOs at all', async () => {
    const fixtureRoot = await createFixture({
      wranglerToml: [
        'name = "edgecms-api"',
        '',
        '[[d1_databases]]',
        'binding = "DB"',
        'database_id = "real-local-db-id"',
        '',
        '[env.staging]',
        '[[env.staging.d1_databases]]',
        'database_id = "real-staging-db-id"',
        'migrations_dir = "drizzle/migrations"',
        '',
        '[env.production]',
        '[[env.production.d1_databases]]',
        'database_id = "real-production-db-id"',
        'migrations_dir = "drizzle/migrations"',
        '',
      ].join('\n'),
    })
    createdRoots.push(fixtureRoot)

    const { exitCode, stdout } = await runGate(fixtureRoot)

    expect(exitCode).toBe(0)
    expect(stdout).toContain('[PASS] wrangler.toml env.staging Durable Object migrations (no DO bindings)')
    expect(stdout).toContain('[PASS] wrangler.toml env.production Durable Object migrations (no DO bindings)')
  })

  // G1: check_public_read_perf_script only matched the presence of the perf
  // commands. An --allow-empty flag on the REMOTE proof would make "the deployed
  // API returns nothing" a passing performance measurement, so the wiring check
  // must reject it.
  it('fails when the remote public read perf proof is wired with --allow-empty', async () => {
    const fixtureRoot = await createFixture({
      rootScripts: {
        'perf:public-read:local': 'bun scripts/public-read-performance.ts --mode local --expected-kind list --allow-empty',
        'perf:public-read:remote':
          'bun scripts/public-read-performance.ts --mode remote --expected-kind list --allow-empty',
      },
    })
    createdRoots.push(fixtureRoot)

    const { exitCode, stdout } = await runGate(fixtureRoot)

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] package.json wires deployed public read perf proof')
    expect(stdout).toContain('--allow-empty')
    expect(stdout).toContain('[PASS] package.json wires local public read perf proof')
  })
})

// The sibling `bun run check:*` gates that share this release-gate contract:
// a scan that could not run, or that scanned nothing, must never exit 0.
describe('check-merge-markers.sh fail-closed scanning', () => {
  const MERGE = '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n'

  async function markerRepo(options?: {
    omit?: string[]
    markers?: Record<string, string>
    files?: Record<string, string>
  }) {
    const root = await mkdtemp(path.join(tmpdir(), 'edgecms-merge-marker-'))
    createdRoots.push(root)
    const dirs = ['apps', 'docs', 'packages', 'scripts'].filter((d) => !options?.omit?.includes(d))
    for (const dir of dirs) await mkdir(path.join(root, dir), { recursive: true })
    const files = options?.files ?? { 'apps/src/a.ts': 'const x = 1\n', 'docs/readme.md': '# Docs\n' }
    for (const [rel, contents] of Object.entries(files)) {
      await writeFixtureFile(root, rel, contents)
    }
    for (const [rel, contents] of Object.entries(options?.markers ?? {})) {
      await writeFixtureFile(root, rel, contents)
    }
    return root
  }

  function runMarkerGate(root: string) {
    return runGate(root, { script: 'scripts/check-merge-markers.sh' })
  }

  it('passes a clean repository and reports how much it scanned', async () => {
    const root = await markerRepo()
    const { exitCode, stdout } = await runMarkerGate(root)
    expect(exitCode).toBe(0)
    expect(stdout).toMatch(/no conflict markers in \d+ scanned file\(s\)/)
  })

  it('fails (does not vacuously pass) when a required scan path is missing', async () => {
    const root = await markerRepo({ omit: ['apps'], files: { 'docs/readme.md': '# Docs\n' } })
    const { exitCode, stdout, stderr } = await runMarkerGate(root)
    expect(exitCode).toBe(1)
    expect(stdout + stderr).toContain('apps')
    expect(stdout + stderr).toMatch(/NO-GO/)
  })

  it('detects merge markers outside apps/docs (packages, scripts, root, workflows)', async () => {
    const root = await markerRepo({
      files: {
        'apps/src/a.ts': 'const x = 1\n',
        'packages/client/src/index.ts': MERGE,
        'scripts/helper.ts': 'export const a = 1\n',
        'README.md': `# EdgeCMS\n\n${MERGE}\n`,
        '.github/workflows/ci.yml': `name: CI\n${MERGE}`,
      },
    })
    const { exitCode, stdout, stderr } = await runMarkerGate(root)
    expect(exitCode).toBe(1)
    expect(stdout + stderr).toContain('packages/client/src/index.ts')
    expect(stdout + stderr).toContain('README.md')
    expect(stdout + stderr).toContain('.github/workflows/ci.yml')
  })

  it('fails when the scan paths contain zero files at all', async () => {
    const root = await markerRepo({ files: {} })
    const { exitCode, stdout, stderr } = await runMarkerGate(root)
    expect(exitCode).toBe(1)
    expect(stdout + stderr).toMatch(/no files/)
  })
})

describe('docs gate fail-closed on empty scans', () => {
  it('docs-claim-scan.ts exits non-zero when the scan root has no markdown', async () => {
    const empty = await mkdtemp(path.join(tmpdir(), 'edgecms-empty-docs-'))
    createdRoots.push(empty)
    await writeFixtureFile(empty, 'notes.txt', 'This package is published to npm.\n')

    const proc = Bun.spawn(['bun', 'scripts/docs-claim-scan.ts', empty], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const stdout = await new Response(proc.stdout).text()
    const stderr = await new Response(proc.stderr).text()
    const exitCode = await proc.exited

    expect(exitCode).toBe(1)
    expect(stdout).not.toContain('Docs claim scan passed')
    expect(stdout + stderr).toMatch(/no markdown files/)
  })

  it('docs-link-check.ts exits non-zero when the scan root has no markdown', async () => {
    const empty = await mkdtemp(path.join(tmpdir(), 'edgecms-empty-links-'))
    createdRoots.push(empty)
    await writeFixtureFile(empty, 'index.html', '<a href="missing.md">x</a>\n')

    const proc = Bun.spawn(['bun', 'scripts/docs-link-check.ts', empty], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const stdout = await new Response(proc.stdout).text()
    const stderr = await new Response(proc.stderr).text()
    const exitCode = await proc.exited

    expect(exitCode).toBe(1)
    expect(stdout).not.toContain('Docs link check passed')
    expect(stdout + stderr).toMatch(/no markdown files/)
  })

  it('both docs gates still fail loudly on a missing scan root', async () => {
    const missing = path.join(tmpdir(), 'edgecms-definitely-not-here-' + Date.now())
    for (const script of ['scripts/docs-claim-scan.ts', 'scripts/docs-link-check.ts']) {
      const proc = Bun.spawn(['bun', script, missing], {
        cwd: process.cwd(),
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const stderr = await new Response(proc.stderr).text()
      const exitCode = await proc.exited
      expect({ script, exitCode }).toEqual({ script, exitCode: 1 })
      expect(stderr).toContain('does not exist')
    }
  })
})
