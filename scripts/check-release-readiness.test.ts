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

/**
 * The bindings the resolved-artifact verifier requires (script lines 533-538),
 * mirrored here so a fixture artifact that is missing one is a deliberate test
 * case rather than an accident of the shim.
 */
const REQUIRED_ARTIFACT_BINDINGS = [
  'DB',
  'CACHE',
  'MEDIA',
  'ASSET_VECTORS',
  'WEBHOOK_QUEUE',
  'PUBLISH_SCHEDULER',
  'ASSETS',
] as const

// The driver below must generate exactly this set, otherwise a binding added to
// the verifier's `required` list would be reported as MISSING by every fixture and
// the negative tests would stop proving anything. Checked at helper-build time.
const GENERATED_BINDINGS = REQUIRED_ARTIFACT_BINDINGS

type CfArtifactOverrides = {
  /** Drop these binding keys from the artifact env block. */
  omitBindings?: string[]
  /** Emit no `type: "scheduled"` triggers at all (the round-7 P0 shape). */
  dropCrons?: boolean
  /** Replace the wrangler-declared cron set with this exact list. */
  crons?: string[]
  /** Override any top-level worker.config.json key (null deletes it). */
  worker?: Record<string, unknown | null>
  /** Override config.json keys; `mode: null` deletes buildContext.mode. */
  account?: string
  mode?: string | null
  /** Override the artifact queue trigger's deadLetterQueue; `null` drops it. */
  dlq?: string | null
  /** Override the artifact ENVIRONMENT binding value; `null` drops the binding. */
  environment?: string | null
  /** Emit artifact exports without the PublishScheduler lifecycle declaration. */
  dropDoExport?: boolean
  /** Do not create the artifact directories at all. */
  skipArtifact?: boolean
}

/**
 * Installs a `cf` CLI stand-in so `check_cf_resolved_artifact()`'s real
 * toolchain call (`bunx cf deploy --mode <env> --dry-run`, script lines 593-598)
 * is unit-testable without network or a dependency install.
 *
 * Resolution mechanism, measured on bun 1.4.4: the dry-run runs with
 * `cwd = <fixture>/apps/api`, and `bunx` prefers the NEAREST ancestor
 * `node_modules/.bin/<tool>` over anything inherited from PATH — it wins even
 * when the shim directory is PATH-first (verified: a repo-root
 * `node_modules/.bin/cf` beat a PATH-prepended shim). So the only deterministic
 * placement is the fixture's own `apps/api/node_modules/.bin/cf`, which also
 * keeps the harness independent of how the outer environment happens to resolve
 * `cf`. The driver is additionally exposed via PATH for callers that invoke it
 * directly. It is deliberately self-contained (never re-execs a "real" cf): bun
 * rewrites PATH per spawn to inject node_modules/.bin dirs, so a passthrough
 * guard could not distinguish itself from the real binary and would recurse.
 *
 * It writes the artifact PER INVOCATION, because the gate loops staging then
 * production against the SAME path
 * (`apps/api/.cloudflare/output/v0/workers/default/worker.config.json`); one
 * static file can never satisfy both environments.
 *
 * @param fixtureRoot directory containing `apps/api/wrangler.toml`
 * @param overrides   how the generated artifact should deviate from wrangler.toml
 */
async function createCfDeployShim(fixtureRoot: string, overrides: CfArtifactOverrides = {}) {
  const binDir = await mkdtemp(path.join(tmpdir(), 'edgecms-cf-shim-'))
  shimDirs.push(binDir)
  const driverPath = path.join(binDir, 'cf-driver.mjs')
  await writeFile(driverPath, buildCfArtifactDriver(fixtureRoot, overrides))
  const wrapper = ['#!/bin/sh', `exec '${process.execPath}' '${driverPath}' "$@"`, ''].join('\n')

  // Authoritative location: nearest node_modules/.bin to the dry-run's cwd.
  const localBin = path.join(fixtureRoot, 'apps/api/node_modules/.bin')
  await mkdir(localBin, { recursive: true })
  const localCf = path.join(localBin, 'cf')
  await writeFile(localCf, wrapper)
  await chmod(localCf, 0o755)

  // PATH fallback, so the shim also wins if the invocation cwd changes.
  const shimCf = path.join(binDir, 'cf')
  await writeFile(shimCf, wrapper)
  await chmod(shimCf, 0o755)

  return binDir
}

/**
 * Source for the shim's driver. Reads the fixture's OWN apps/api/wrangler.toml
 * and derives every expectation from it, so the cron/binding/database-id/name
 * equality assertions in cf_artifact_verdict_script() are genuinely exercised
 * instead of being hardcoded into the fake.
 */
function buildCfArtifactDriver(fixtureRoot: string, overrides: CfArtifactOverrides) {
  return `
const fs = require('node:fs');
const path = require('node:path');

const FIXTURE_ROOT = ${JSON.stringify(fixtureRoot)};
const OVERRIDES = ${JSON.stringify(overrides)};

const argv = process.argv.slice(2);
if (argv[0] !== 'deploy') {
  console.error('cf-shim: unsupported invocation: ' + JSON.stringify(argv));
  process.exit(2);
}
const modeIdx = argv.findIndex((a) => a === '--mode' || a === '-m');
const mode = modeIdx >= 0 ? argv[modeIdx + 1] : '';
if (!mode) {
  // A bogus/absent --mode is exactly what the gate must catch, but the shim has
  // no way to know which environment to synthesise: fail loudly, never guess.
  console.error('cf-shim: no --mode passed (argv=' + JSON.stringify(argv) + ')');
  process.exit(3);
}

const toml = fs.readFileSync(path.join(FIXTURE_ROOT, 'apps/api/wrangler.toml'), 'utf8');

// Section-scoped scan, mirroring the gate's own scanner so both agree on which
// keys belong to [env.X], [env.X.triggers] and [[env.X.d1_databases]].
let name = '';
let accountId = '';
let dbId = '';
let kvId = '';
let cronsRaw = '';
let dlqName = '';
let environmentValue = '';
let section = '';
for (const line of toml.split('\\n')) {
  const header = line.match(/^\\s*(\\[\\[[^\\]]*\\]\\]|\\[[^\\]]*\\])(?:\\s+#.*)?$/);
  if (header) {
    section = header[1].replace(/\\s+/g, '');
    continue;
  }
  const isVars = section === '[env.' + mode + '.vars]';
  const isConsumer = section === '[[env.' + mode + '.queues.consumers]]';
  const isEnv = section === '[env.' + mode + ']';
  const isTrig = section === '[env.' + mode + '.triggers]';
  const isD1 = section === '[[env.' + mode + '.d1_databases]]';
  const isKv = section === '[[env.' + mode + '.kv_namespaces]]';
  if (!isEnv && !isTrig && !isD1 && !isKv && !isVars && !isConsumer) continue;
  if (isEnv) {
    const n = line.match(/^\\s*name\\s*=\\s*"([^"]*)"/);
    if (n) name = n[1];
    const a = line.match(/^\\s*account_id\\s*=\\s*"([^"]*)"/);
    if (a) accountId = a[1];
  }
  if (isD1) {
    const d = line.match(/^\\s*database_id\\s*=\\s*"([^"]*)"/);
    if (d) dbId = d[1];
  }
  if (isKv) {
    const k = line.match(/^\\s*id\\s*=\\s*"([^"]*)"/);
    if (k) kvId = k[1];
  }
  if (isTrig) {
    const c = line.match(/^\\s*crons\\s*=\\s*\\[(.*)\\]/);
    if (c) cronsRaw = c[1];
  }
  if (isVars) {
    const e = line.match(/^\\s*ENVIRONMENT\\s*=\\s*"([^"]*)"/);
    if (e) environmentValue = e[1];
  }
  if (isConsumer) {
    const d = line.match(/^\\s*dead_letter_queue\\s*=\\s*"([^"]*)"/);
    if (d) dlqName = d[1];
  }
}
const declaredCrons = [...cronsRaw.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
const artifactCrons = OVERRIDES.dropCrons
  ? []
  : Array.isArray(OVERRIDES.crons)
    ? OVERRIDES.crons
    : declaredCrons;

const queueName = 'edgecms-webhook-queue-' + mode;
const envBlock = {
  DB: { type: 'd1', name: 'edgecms-db-' + mode, id: dbId },
  CACHE: { type: 'kv', id: kvId },
  MEDIA: { type: 'r2', name: 'edgecms-media-' + mode },
  ASSET_VECTORS: { type: 'vectorize', name: 'edgecms-assets-vectors-' + mode },
  WEBHOOK_QUEUE: { type: 'queue', name: queueName },
  PUBLISH_SCHEDULER: {
    type: 'durable-object',
    worker: name,
    exportName: 'PublishScheduler',
  },
  ASSETS: { type: 'assets' },
  ENVIRONMENT: { type: 'text', value: environmentValue },
};
const REQUIRED_BINDINGS = ${JSON.stringify([...GENERATED_BINDINGS])};
for (const required of REQUIRED_BINDINGS) {
  if (!(required in envBlock)) {
    console.error('cf-shim: fixture driver does not generate required binding ' + required);
    process.exit(4);
  }
}
for (const dropped of OVERRIDES.omitBindings ?? []) delete envBlock[dropped];

const artifactDlq = OVERRIDES.dlq === null ? '' : typeof OVERRIDES.dlq === 'string' ? OVERRIDES.dlq : dlqName;
if (OVERRIDES.environment === null) delete envBlock.ENVIRONMENT;
else if (typeof OVERRIDES.environment === 'string') envBlock.ENVIRONMENT = { type: 'text', value: OVERRIDES.environment };

const workerConfig = {
  name,
  compatibilityDate: '2026-01-01',
  triggers: [
    { type: 'queue', name: queueName, maxBatchSize: 10, maxBatchTimeout: 5, maxRetries: 5, ...(artifactDlq ? { deadLetterQueue: artifactDlq } : {}) },
    ...artifactCrons.map((schedule) => ({ type: 'scheduled', schedule })),
  ],
  env: envBlock,
  // The verifier looks for PublishScheduler as a direct key of exports (script
  // line 585), but the cf CLI nests lifecycle entries one level deeper
  // (exports.lifecycle.PublishScheduler), which is why the real repo prints
  // [WARN] here. Nesting it keeps the fake honest: it can only ever match what
  // the real tool emits, never invent a PASS the toolchain would not give.
  exports: OVERRIDES.dropDoExport ? {} : { lifecycle: { durableObject: { PublishScheduler: { state: 'created', storage: 'sqlite' } } } },
};
const rootConfig = {
  accountId,
  buildContext: { isPreview: false, ...(OVERRIDES.mode === null ? {} : { mode: OVERRIDES.mode ?? mode }) },
};
if (typeof OVERRIDES.account === 'string') rootConfig.accountId = OVERRIDES.account;

for (const [key, value] of Object.entries(OVERRIDES.worker ?? {})) {
  if (value === null) delete workerConfig[key];
  else workerConfig[key] = value;
}

if (!OVERRIDES.skipArtifact) {
  const outDir = path.join(FIXTURE_ROOT, 'apps/api/.cloudflare/output/v0');
  fs.mkdirSync(path.join(outDir, 'workers/default'), { recursive: true });
  fs.writeFileSync(
    path.join(outDir, 'workers/default/worker.config.json'),
    JSON.stringify(workerConfig, null, 2) + '\\n'
  );
  fs.writeFileSync(path.join(outDir, 'config.json'), JSON.stringify(rootConfig, null, 2) + '\\n');
}
console.log('cf-shim deploy --mode ' + mode + ' (dry-run): wrote resolved artifact');
process.exit(0);
`.trim()
}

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
  /**
   * When set, the fixture's deploy scripts use `cf deploy --mode <env>` and a
   * PATH shim stands in for the cf CLI (see createCfDeployShim). The second
   * field controls how the resolved artifact deviates from wrangler.toml.
   */
  cfDeploy?: { scripts?: Record<string, string>; artifact?: CfArtifactOverrides }
}) {
  const root = await mkdtemp(path.join(tmpdir(), 'edgecms-release-check-'))
  const version = '0.1.0'
  // cfDeploy.scripts overrides apiScripts: the artifact gate only governs deploys
  // whose script text contains "cf deploy", so these fixtures must say so.
  const apiScripts = options?.cfDeploy?.scripts ?? options?.apiScripts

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
        scripts: apiScripts ?? {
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
        'account_id = "staging-account-id"',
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
        '[env.staging.triggers]',
        'crons = ["*/5 * * * *", "*/15 * * * *", "*/30 * * * *", "0 3 * * *"]',
        '[[env.staging.queues.consumers]]',
        'queue = "edgecms-webhook-queue-staging"',
        'dead_letter_queue = "edgecms-webhook-dlq-staging"',
        '[env.staging.vars]',
        'ENVIRONMENT = "staging"',
        '',
        '[env.production]',
        'name = "edgecms-api-production"',
        'account_id = "production-account-id"',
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
        '[env.production.triggers]',
        'crons = ["*/5 * * * *", "*/15 * * * *", "*/30 * * * *", "0 3 * * *"]',
        '[[env.production.queues.consumers]]',
        'queue = "edgecms-webhook-queue-production"',
        'dead_letter_queue = "edgecms-webhook-dlq-production"',
        '[env.production.vars]',
        'ENVIRONMENT = "production"',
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

  // cf deploys are governed by check_cf_resolved_artifact(), which shells out to
  // the real `cf` CLI. Point it at a shim so the gate's artifact assertions run
  // deterministically (no network, no node_modules) against an artifact derived
  // from THIS fixture's wrangler.toml.
  let cfShimPath: string | undefined
  if (options?.cfDeploy) {
    cfShimPath = await createCfDeployShim(root, options.cfDeploy.artifact ?? {})
  }

  return { root, cfShimPath }
}

const createdRoots: string[] = []

describe('check-release-readiness.sh', () => {
  it('passes when versions align and wrangler placeholders are gone', async () => {
    const { root: fixtureRoot } = await createFixture()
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
    const { root: fixtureRoot, cfShimPath } = await createFixture({
      cfDeploy: {
        scripts: {
          'deploy:production': 'bun run build:worker && cf deploy --mode production',
          'deploy:staging': 'bun run build:worker && cf deploy --mode staging',
        },
      },
    })
    createdRoots.push(fixtureRoot)

    const { exitCode, stdout } = await runGate(fixtureRoot, {
      env: { ...process.env, PATH: `${cfShimPath}:${process.env.PATH ?? ''}` },
    })

    expect(exitCode).toBe(0)
    expect(stdout).toContain('[PASS] apps/api deploy:production targets env: production')
    expect(stdout).toContain('[PASS] apps/api deploy:staging targets env: staging')
    expect(stdout).toContain('[PASS] packages/client/package.json version: 0.1.0')
    expect(stdout).toContain('[PASS] packages/runtime/package.json version: 0.1.0')
    // The resolved-artifact gate must have actually RUN for both environments,
    // not been skipped: each assertion below is one of its verdict lines.
    for (const envName of ['staging', 'production']) {
      const label = `cf deploy --mode ${envName} resolved artifact`
      expect(stdout).toContain(`[PASS] cf deploy --mode ${envName} --dry-run succeeds`)
      expect(stdout).toContain(`[PASS] ${label}: worker.config.json exists and parses`)
      expect(stdout).toContain(`[PASS] ${label}: worker name`)
      expect(stdout).toContain(`[PASS] ${label}: cron triggers`)
      expect(stdout).toContain(`[PASS] ${label}: queue consumer trigger`)
      expect(stdout).toContain(`[PASS] ${label}: required bindings present`)
      expect(stdout).toContain(`[PASS] ${label}: D1 database id`)
      expect(stdout).toContain(`[PASS] ${label}: build account id`)
      expect(stdout).not.toContain(`[FAIL] ${label}`)
    }
    // Per-env isolation: the artifact written for staging must not be reused for
    // production (the gate loops both against the SAME output path).
    expect(stdout).toContain(`cf deploy --mode staging resolved artifact: worker name`)
    expect(stdout).toContain(`cf deploy --mode production resolved artifact: worker name`)
    expect(stdout).not.toContain('[FAIL] cf deploy')
  })

  it('fails when cf deploy is pointed at an env via --env (cf CLI rejects it)', async () => {
    const { root: fixtureRoot, cfShimPath } = await createFixture({
      cfDeploy: {
        scripts: {
          'deploy:production': 'bun run build:worker && cf deploy --env production',
          'deploy:staging': 'bun run build:worker && cf deploy --mode staging',
        },
      },
    })
    createdRoots.push(fixtureRoot)

    const { exitCode, stdout } = await runGate(fixtureRoot, {
      env: { ...process.env, PATH: `${cfShimPath}:${process.env.PATH ?? ''}` },
    })

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] apps/api deploy:production targets env: production')
    expect(stdout).toContain('--mode production')
    // Cause isolation: this failure must come from the --env/--mode spelling
    // check, NOT from the unrelated cf dry-run being unable to run. Without the
    // shim wired, the test would pass for the wrong reason.
    expect(stdout).not.toContain('[FAIL] cf deploy --mode production --dry-run succeeds')
    expect(stdout).not.toContain('[FAIL] cf deploy --mode staging --dry-run succeeds')
    expect(stdout).toContain('[PASS] cf deploy --mode staging --dry-run succeeds')
  })

  it('fails when the deploy tool is neither cf nor wrangler', async () => {
    const { root: fixtureRoot, cfShimPath } = await createFixture({
      cfDeploy: {
        scripts: {
          'deploy:production': 'bun run build:worker && worker-deploy publish',
          'deploy:staging': 'bun run build:worker && cf deploy --mode staging',
        },
      },
    })
    createdRoots.push(fixtureRoot)

    const { exitCode, stdout } = await runGate(fixtureRoot, {
      env: { ...process.env, PATH: `${cfShimPath}:${process.env.PATH ?? ''}` },
    })

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] apps/api deploy:production targets env: production')
    expect(stdout).toContain('expected')
    // And the unknown-tool case must be reported by the artifact gate itself as
    // "cannot tell which tool deploys", not as a dry-run that could not run.
    expect(stdout).toContain('cannot tell which tool deploys env production')
    expect(stdout).not.toContain('[FAIL] cf deploy --mode production --dry-run succeeds')
    expect(stdout).toContain('[PASS] cf deploy --mode staging --dry-run succeeds')
  })

  it('fails when a publishable package version drifts from root', async () => {
    const { root: fixtureRoot } = await createFixture({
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
    const { root: fixtureRoot } = await createFixture({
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
    const { root: fixtureRoot } = await createFixture()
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
    const { root: fixtureRoot } = await createFixture({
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
    const { root: fixtureRoot } = await createFixture({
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
    const { root: fixtureRoot } = await createFixture({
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
    const { root: fixtureRoot } = await createFixture({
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
    const { root: fixtureRoot } = await createFixture({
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
    const { root: fixtureRoot } = await createFixture()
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
    const { root: fixtureRoot } = await createFixture({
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
    const { root: fixtureRoot } = await createFixture({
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
    const { root: fixtureRoot } = await createFixture({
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
    const { root: fixtureRoot } = await createFixture({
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
    const { root: fixtureRoot } = await createFixture({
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
    const { root: fixtureRoot } = await createFixture({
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
    const { root: fixtureRoot } = await createFixture({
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
    const { root: fixtureRoot } = await createFixture({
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
    const { root: fixtureRoot } = await createFixture({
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
    const { root: fixtureRoot } = await createFixture()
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
    const { root: fixtureRoot } = await createFixture({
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
    const { root: fixtureRoot } = await createFixture({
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
    const { root: fixtureRoot } = await createFixture({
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

// The reason check_cf_resolved_artifact() exists: a production `cf deploy`
// silently shipped ZERO cron triggers because cloudflare.config.ts declared only
// the queue trigger, while wrangler.toml still listed four crons. No textual
// TOML-vs-TS comparison can see that; only the resolved artifact can. These tests
// pin that the gate actually catches it in both directions, and that its
// SKIP_CF_DRY_RUN escape hatch fails closed instead of passing an unproven
// artifact. Without them the gate itself is untested.
describe('check-release-readiness.sh cf resolved-artifact gate', () => {
  const CF_SCRIPTS = {
    'deploy:production': 'bun run build:worker && cf deploy --mode production',
    'deploy:staging': 'bun run build:worker && cf deploy --mode staging',
  }

  async function runCfGate(artifact: CfArtifactOverrides, env?: Record<string, string>) {
    const { root: fixtureRoot, cfShimPath } = await createFixture({
      cfDeploy: { scripts: CF_SCRIPTS, artifact },
    })
    createdRoots.push(fixtureRoot)
    return runGate(fixtureRoot, {
      env: { ...process.env, PATH: `${cfShimPath}:${process.env.PATH ?? ''}`, ...env },
    })
  }

  // THE P0 REGRESSION PROOF: wrangler.toml declares crons, the deployable
  // artifact contains no scheduled triggers at all. This is exactly the shape
  // that shipped to production once. It must be a NO-GO naming the lost crons.
  it('fails when the resolved artifact ships no cron triggers that wrangler.toml declares', async () => {
    const { exitCode, stdout } = await runCfGate({ dropCrons: true })

    expect(exitCode).toBe(1)
    expect(stdout).toContain('Release readiness: NO-GO')
    for (const envName of ['staging', 'production']) {
      expect(stdout).toContain(`[FAIL] cf deploy --mode ${envName} resolved artifact: cron triggers`)
    }
    // The message must enumerate the schedules that would go silent, not just
    // report a generic mismatch, because the operator has to know what died.
    expect(stdout).toContain('MISSING from the deployable artifact: */5 * * * *')
    expect(stdout).toContain('handleScheduled will not fire')
    // Proof this is the artifact check firing, not the dry-run failing to run:
    // the toolchain call itself succeeded and every other verdict passed.
    expect(stdout).toContain('[PASS] cf deploy --mode production --dry-run succeeds')
    expect(stdout).toContain('[PASS] cf deploy --mode staging --dry-run succeeds')
    expect(stdout).toContain('[PASS] cf deploy --mode production resolved artifact: worker name')
    expect(stdout).toContain('[PASS] cf deploy --mode production resolved artifact: D1 database id')
    expect(stdout).not.toContain('[PASS] cf deploy --mode production resolved artifact: cron triggers')
    expect(stdout).not.toContain('[PASS] cf deploy --mode staging resolved artifact: cron triggers')
  })

  /**
   * PATH that keeps bun (the gate needs it for every structural read) but drops
   * the cf shim, so SKIP_CF_DRY_RUN runs cannot regenerate anything.
   */
  function pathWithoutShim() {
    return `${path.dirname(process.execPath)}:/usr/bin:/bin`
  }

  // Mirror direction. An undeclared schedule is a hard FAIL: an artifact-only
  // cron ships unseen by the toml contract, and sweepsForCron() treats an
  // unknown cron as "run every sweep" — multiplied background work and
  // double-fired sweeps. This case asserts the drift FAILS for the environment
  // whose artifact is on disk, never a silent PASS (and no longer a WARN).
  it('surfaces artifact crons that wrangler.toml does not declare and never passes them silently', async () => {
    // The gate loops staging then production against ONE shared output path, so
    // the file on disk when production is judged is production's own artifact.
    // Assertions are therefore scoped to production; staging's verdicts describe a
    // stale file and are covered by their own test below.
    const { root: fixtureRoot, cfShimPath } = await createFixture({
      cfDeploy: {
        scripts: CF_SCRIPTS,
        artifact: { crons: ['*/5 * * * *', '*/15 * * * *', '*/30 * * * *', '0 3 * * *', '0 0 * * 6'] },
      },
    })
    createdRoots.push(fixtureRoot)

    const { stdout } = await runGate(fixtureRoot, {
      env: { ...process.env, PATH: `${cfShimPath}:${process.env.PATH ?? ''}` },
    })

    expect(stdout).toContain('[FAIL] cf deploy --mode production resolved artifact: cron triggers')
    expect(stdout).toContain('undeclared schedule(s) in artifact: 0 0 * * 6')
    expect(stdout).toContain('sweepsForCron() treats an unknown cron')
    // Never silently accepted: an artifact-only cron is a hard failure.
    expect(stdout).not.toContain('[PASS] cf deploy --mode production resolved artifact: cron triggers')
    expect(stdout).toContain('[FAIL] cf deploy --mode production resolved artifact: cron triggers')
    // Every other production verdict genuinely passed, so the cron FAIL is the
    // only failure this scenario reports about the production artifact.
    for (const label of [
      'worker.config.json exists and parses',
      'worker name',
      'queue consumer trigger',
      'queue dead-letter queue',
      'required bindings present',
      'ENVIRONMENT var',
      'D1 database id',
      'build account id',
      'buildContext.mode',
      'Durable Object migrations',
    ]) {
      expect(stdout).toContain(`[PASS] cf deploy --mode production resolved artifact: ${label}`)
    }
  })

  // A wrong environment branch is as dangerous as missing crons: it deploys
  // against another tenant's/stage's database.
  it('fails when the artifact resolves the wrong environment branch', async () => {
    const { exitCode, stdout } = await runCfGate({ worker: { name: 'edgecms-api-staging' } })

    expect(exitCode).toBe(1)
    expect(stdout).toContain('Release readiness: NO-GO')
    // For production the on-disk artifact names staging's worker.
    expect(stdout).toContain('[FAIL] cf deploy --mode production resolved artifact: worker name')
    expect(stdout).toContain('expected edgecms-api-production, got edgecms-api-staging')
    expect(stdout).toContain('resolved the wrong cloudflare.config.ts branch')
    // Staging's own assertion cannot be used as evidence here: by the time the
    // gate reaches it the artifact on disk was regenerated for production, so
    // this scenario only proves the production-side detection.
    expect(stdout).toContain('[PASS] cf deploy --mode production --dry-run succeeds')
  })

  // Ticket 47 (W5-10 P2): the DLQ, ENVIRONMENT, build-account, buildContext.mode
  // and Durable Object verdicts shipped without failing-test proof — deleting
  // any of those assertions in the .sh kept this suite green. Each case below
  // drives exactly one knob wrong and proves its own FAIL label fires.
  it('fails when the artifact queue trigger carries the wrong dead-letter queue', async () => {
    const { exitCode, stdout } = await runCfGate({ dlq: 'edgecms-webhook-dlq-wrong' })

    expect(exitCode).toBe(1)
    expect(stdout).toContain('Release readiness: NO-GO')
    expect(stdout).toContain('[FAIL] cf deploy --mode production resolved artifact: queue dead-letter queue')
    expect(stdout).toContain('expected edgecms-webhook-dlq-production, got edgecms-webhook-dlq-wrong')
    expect(stdout).not.toContain('[PASS] cf deploy --mode production resolved artifact: queue dead-letter queue')
    // The consumer trigger itself is intact, so this is the DLQ check firing.
    expect(stdout).toContain('[PASS] cf deploy --mode production resolved artifact: queue consumer trigger')
  }, 20_000)

  it('fails when the artifact queue trigger has no dead-letter queue at all', async () => {
    const { exitCode, stdout } = await runCfGate({ dlq: null })

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] cf deploy --mode production resolved artifact: queue dead-letter queue')
    expect(stdout).toContain('expected edgecms-webhook-dlq-production, got <missing>')
  }, 20_000)

  it('fails when the artifact ENVIRONMENT var resolves to the wrong environment', async () => {
    const { exitCode, stdout } = await runCfGate({ environment: 'development' })

    expect(exitCode).toBe(1)
    expect(stdout).toContain('Release readiness: NO-GO')
    expect(stdout).toContain('[FAIL] cf deploy --mode production resolved artifact: ENVIRONMENT var')
    expect(stdout).toContain('expected production, got development')
    expect(stdout).not.toContain('[PASS] cf deploy --mode production resolved artifact: ENVIRONMENT var')
  }, 20_000)

  it('fails when the artifact ENVIRONMENT binding is missing entirely', async () => {
    const { exitCode, stdout } = await runCfGate({ environment: null })

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] cf deploy --mode production resolved artifact: ENVIRONMENT var')
    expect(stdout).toContain('expected production, got <missing>')
  }, 20_000)

  it('fails when the artifact resolves under the wrong build account', async () => {
    const { exitCode, stdout } = await runCfGate({ account: 'wrong-account-id' })

    expect(exitCode).toBe(1)
    expect(stdout).toContain('Release readiness: NO-GO')
    expect(stdout).toContain('[FAIL] cf deploy --mode production resolved artifact: build account id')
    expect(stdout).toContain('artifact account wrong-account-id')
    expect(stdout).not.toContain('[PASS] cf deploy --mode production resolved artifact: build account id')
  }, 20_000)

  it('fails when buildContext.mode names a different environment than the judged one', async () => {
    const { exitCode, stdout } = await runCfGate({ mode: 'staging' })

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] cf deploy --mode production resolved artifact: buildContext.mode')
    expect(stdout).toContain('expected production, got staging')
    expect(stdout).not.toContain('[PASS] cf deploy --mode production resolved artifact: buildContext.mode')
  }, 20_000)

  it('fails when buildContext.mode is absent from the artifact config', async () => {
    const { exitCode, stdout } = await runCfGate({ mode: null })

    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] cf deploy --mode production resolved artifact: buildContext.mode')
    expect(stdout).toContain('expected production, got undefined')
  }, 20_000)

  it('fails when the artifact drops the PublishScheduler lifecycle declaration', async () => {
    const { exitCode, stdout } = await runCfGate({ dropDoExport: true })

    expect(exitCode).toBe(1)
    expect(stdout).toContain('Release readiness: NO-GO')
    expect(stdout).toContain('[FAIL] cf deploy --mode production resolved artifact: Durable Object migrations')
    expect(stdout).toContain('no PublishScheduler lifecycle declaration in the artifact exports')
    expect(stdout).not.toContain('[PASS] cf deploy --mode production resolved artifact: Durable Object migrations')
  }, 20_000)

  it('fails when a required binding is absent from the artifact env block', async () => {
    // Two representative bindings, one at each end of the verifier's `required`
    // list (script lines 533-538): DB is the D1 handle every query dereferences,
    // ASSETS is the static-binding entry. Each run costs a full gate pass, so the
    // loop stays at two; adding a third required binding in the script still fails
    // these because the shim generates exactly this list.
    for (const dropped of ['DB', 'ASSETS'] as const) {
      const { exitCode, stdout } = await runCfGate({ omitBindings: [dropped] })

      expect(exitCode).toBe(1)
      expect(stdout).toContain(
        `[FAIL] cf deploy --mode production resolved artifact: required bindings present`
      )
      expect(stdout).toContain(`missing ${dropped}`)
      // Only the dropped binding is reported — no collateral masking.
      expect(stdout).not.toContain('missing DB, CACHE')
      // And the P0 assertion is unaffected by a binding hole, so the two checks
      // cannot mask each other.
      expect(stdout).toContain('[PASS] cf deploy --mode production resolved artifact: cron triggers')
    }
  }, 20_000)

  // d. SKIP_CF_DRY_RUN=1 skips GENERATING the artifact (for CI that already built
  // it) but must never turn "nothing to verify" into a pass (script lines 621-626).
  it('fails closed under SKIP_CF_DRY_RUN=1 when no artifact exists on disk', async () => {
    const { root: fixtureRoot } = await createFixture({
      cfDeploy: { scripts: CF_SCRIPTS, artifact: { skipArtifact: true } },
    })
    createdRoots.push(fixtureRoot)

    // No shim on PATH either: the flag must not need the toolchain, and nothing
    // may generate an artifact behind the gate's back.
    const { exitCode, stdout } = await runGate(fixtureRoot, {
      env: { ...process.env, SKIP_CF_DRY_RUN: '1' },
    })

    expect(exitCode).toBe(1)
    expect(stdout).toContain('Release readiness: NO-GO')
    for (const envName of ['staging', 'production']) {
      expect(stdout).toContain(`[FAIL] cf deploy --mode ${envName} resolved artifact`)
      expect(stdout).toContain('SKIP_CF_DRY_RUN=1 but')
      expect(stdout).toContain('deploy config is NOT VERIFIED')
    }
    // Fail-closed means the skip must not be reported as success, and the
    // toolchain must not have been invoked at all.
    expect(stdout).not.toContain('[PASS] cf deploy --mode production --dry-run succeeds')
    expect(stdout).not.toContain('[PASS] cf deploy --mode staging --dry-run succeeds')
    expect(stdout).not.toContain('cf resolved-artifact gate skipped')
  })

  // And with the flag set but an artifact PRESENT, the gate must still assert on
  // it rather than wave it through: skipping generation is not skipping checking.
  it('still asserts on a prebuilt artifact under SKIP_CF_DRY_RUN=1', async () => {
    const { root: fixtureRoot, cfShimPath } = await createFixture({
      cfDeploy: { scripts: CF_SCRIPTS },
    })
    createdRoots.push(fixtureRoot)

    // First pass generates the artifact via the shim and must be fully green.
    const generated = await runGate(fixtureRoot, {
      env: { ...process.env, PATH: `${cfShimPath}:${process.env.PATH ?? ''}` },
    })
    expect(generated.exitCode).toBe(0)
    expect(generated.stdout).toContain('[PASS] cf deploy --mode production --dry-run succeeds')

    // Second pass, flag set and the cf shim removed from PATH (bun itself stays):
    // nothing can regenerate the artifact, so every verdict must come from reading
    // the file left on disk — which belongs to production, written last.
    const { stdout } = await runGate(fixtureRoot, {
      env: { ...process.env, PATH: pathWithoutShim(), SKIP_CF_DRY_RUN: '1' },
    })

    for (const label of [
      'worker.config.json exists and parses',
      'worker name',
      'cron triggers',
      'queue consumer trigger',
      'queue dead-letter queue',
      'required bindings present',
      'ENVIRONMENT var',
      'D1 database id',
      'build account id',
      'buildContext.mode',
      'Durable Object migrations',
    ]) {
      expect(stdout).toContain(`[PASS] cf deploy --mode production resolved artifact: ${label}`)
    }
    expect(stdout).not.toContain('[FAIL] cf deploy --mode production resolved artifact')
    // The dry-run was skipped, yet the artifact was still verified.
    expect(stdout).not.toContain('[PASS] cf deploy --mode production --dry-run succeeds')
    expect(stdout).not.toContain('SKIP_CF_DRY_RUN=1 but')
  })

  // With the flag set and an artifact PRESENT, staging must not be handed
  // production's file as if it were its own proof.
  it('does not assume a prebuilt artifact is valid for every environment', async () => {
    const { root: fixtureRoot, cfShimPath } = await createFixture({
      cfDeploy: { scripts: CF_SCRIPTS },
    })
    createdRoots.push(fixtureRoot)

    await runGate(fixtureRoot, { env: { ...process.env, PATH: `${cfShimPath}:${process.env.PATH ?? ''}` } })
    const { exitCode, stdout } = await runGate(fixtureRoot, {
      env: { ...process.env, PATH: pathWithoutShim(), SKIP_CF_DRY_RUN: '1' },
    })

    // The gate loops staging then production against ONE shared output path, so
    // the file on disk belongs to whichever mode wrote it last. Staging must be
    // judged against wrangler.toml's staging expectations and fail, rather than
    // inheriting production's verdict as a pass.
    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] cf deploy --mode staging resolved artifact: worker name')
    expect(stdout).toContain('[FAIL] cf deploy --mode staging resolved artifact: D1 database id')
    expect(stdout).toContain('[PASS] cf deploy --mode production resolved artifact: worker name')
    expect(stdout).not.toContain('[PASS] cf deploy --mode staging resolved artifact: worker name')
    expect(stdout).not.toContain('SKIP_CF_DRY_RUN=1 but')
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
