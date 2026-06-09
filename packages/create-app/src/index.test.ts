import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'bun:test'
import {
  assertCanWriteTarget,
  copyTemplate,
  getTemplateDir,
  parseArgs,
  runCreateApp,
  validateStarterEnvExample,
} from './index'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'edgecms-create-app-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('create-edgecms-app', () => {
  it('prints help output', () => {
    expect(runCreateApp(['--help'])).toContain('create-edgecms-app <target-dir>')
  })

  it('parses the starter template and force flags', () => {
    expect(parseArgs(['demo', '--template', 'starter', '--force'])).toEqual({
      force: true,
      help: false,
      targetDir: 'demo',
      template: 'starter',
    })
  })

  it('generates a starter app into a temp dir', () => {
    const cwd = makeTempDir()
    const message = runCreateApp(['demo'], cwd)
    const packageJson = JSON.parse(readFileSync(join(cwd, 'demo', 'package.json'), 'utf8')) as {
      scripts: Record<string, string>
    }

    expect(message).toContain('Created EdgeCMS starter app')
    expect(packageJson.scripts.validate).toBe('bun run typecheck && bun run smoke')
    expect(packageJson.scripts['seed:smoke']).toBe('bun scripts/seed.ts')
    expect(readFileSync(join(cwd, 'demo', '.env.example'), 'utf8')).toContain('EDGE_CMS_URL')
    expect(readFileSync(join(cwd, 'demo', 'apps', 'api', 'src', 'index.ts'), 'utf8')).toContain(
      'createEdgeCmsApi',
    )
  })

  it('keeps generated starter preflight and validation commands copy-paste safe', () => {
    const cwd = makeTempDir()

    runCreateApp(['demo'], cwd)

    const targetDir = join(cwd, 'demo')
    const envExample = readFileSync(join(targetDir, '.env.example'), 'utf8')
    const packageJson = JSON.parse(readFileSync(join(targetDir, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>
    }

    expect(envExample).toContain('EDGE_CMS_URL=http://localhost:8787')
    expect(envExample).toContain('EDGE_CMS_ADMIN_URL=http://localhost:5173')
    expect(envExample).toContain('EDGE_CMS_TENANT=smoke')
    expect(envExample).toContain('EDGE_CMS_COLLECTION=smoke-posts')
    expect(packageJson.scripts.validate).toBe('bun run typecheck && bun run smoke')
    expect(packageJson.scripts.typecheck).toContain('typecheck')
    expect(readFileSync(join(targetDir, 'scripts', 'smoke.ts'), 'utf8')).toContain(
      'Starter smoke passed.'
    )
  })

  it('resolves the source starter template before package bundling', () => {
    expect(readFileSync(join(getTemplateDir('starter'), 'package.json'), 'utf8')).toContain(
      '"name": "edgecms-starter"',
    )
  })

  it('generates copy-safe smoke fixture data for first-run seeding', () => {
    const cwd = makeTempDir()

    runCreateApp(['demo'], cwd)

    const envExample = readFileSync(join(cwd, 'demo', '.env.example'), 'utf8')
    for (const key of ['EDGE_CMS_URL', 'EDGE_CMS_ADMIN_URL', 'EDGE_CMS_TENANT', 'EDGE_CMS_COLLECTION']) {
      expect(envExample).toContain(`${key}=`)
    }

    const seedFixture = JSON.parse(
      readFileSync(join(cwd, 'demo', 'fixtures', 'smoke-seed.json'), 'utf8'),
    ) as {
      tenant?: { slug?: string }
      collection?: { slug?: string }
      entry?: { slug?: string; status?: string }
      media?: { filename?: string }
      trustedPluginStatus?: { pluginId?: string; status?: string }
      webhook?: { event?: string; destination?: string; dryRun?: boolean }
    }

    expect(seedFixture.tenant?.slug).toBe('smoke')
    expect(seedFixture.collection?.slug).toBe('smoke-posts')
    expect(seedFixture.entry?.slug).toBe('hello-edgecms')
    expect(seedFixture.entry?.status).toBe('published')
    expect(seedFixture.media?.filename).toBe('smoke-hero.txt')
    expect(seedFixture.trustedPluginStatus?.status).toBe('loaded')
    expect(seedFixture.webhook).toMatchObject({
      event: 'entry.published',
      destination: 'https://frontend.example.test/api/revalidate',
      dryRun: true,
    })
  })

  it('fails env preflight before starter smoke when required adoption config is missing', () => {
    expect(() =>
      validateStarterEnvExample(`
EDGE_CMS_URL=http://localhost:8787
EDGE_CMS_ADMIN_URL=http://localhost:5173
EDGE_CMS_COLLECTION=smoke-posts
`),
    ).toThrow('missing EDGE_CMS_TENANT')

    expect(() =>
      validateStarterEnvExample(`
EDGE_CMS_URL=http://localhost:8787
EDGE_CMS_ADMIN_URL=http://localhost:5173
EDGE_CMS_TENANT=
EDGE_CMS_COLLECTION=smoke-posts
`),
    ).toThrow('EDGE_CMS_TENANT is empty')
  })

  it('refuses an existing non-empty target dir unless forced', () => {
    const cwd = makeTempDir()
    mkdirSync(join(cwd, 'demo'))
    writeFileSync(join(cwd, 'demo', 'keep.txt'), 'user content')

    expect(() => runCreateApp(['demo'], cwd)).toThrow('Target directory exists and is not empty')
    expect(() => runCreateApp(['demo', '--force'], cwd)).not.toThrow()
    expect(readFileSync(join(cwd, 'demo', 'keep.txt'), 'utf8')).toBe('user content')
  })

  it('keeps README commands aligned with package scripts', () => {
    const cwd = makeTempDir()
    const targetDir = join(cwd, 'demo')

    copyTemplate(getTemplateDir('starter'), targetDir)

    const packageJson = JSON.parse(readFileSync(join(targetDir, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>
    }
    const readme = readFileSync(join(targetDir, 'README.md'), 'utf8')

    for (const scriptName of ['dev', 'dev:api', 'dev:admin', 'seed:smoke', 'smoke', 'validate']) {
      expect(readme).toContain(`bun run ${scriptName}`)
      expect(packageJson.scripts[scriptName]).toBeString()
    }
  })

  it('documents starter smoke failure fixes and public read proof path', () => {
    const cwd = makeTempDir()
    const targetDir = join(cwd, 'demo')

    copyTemplate(getTemplateDir('starter'), targetDir)

    const readme = readFileSync(join(targetDir, 'README.md'), 'utf8')
    const smokeScript = readFileSync(join(targetDir, 'scripts', 'smoke.ts'), 'utf8')

    expect(readme).toContain('## Failure Guide')
    expect(readme).toContain(
      'http://localhost:8787/api/tenants/smoke/api/public/smoke-posts/hello-edgecms',
    )
    expect(smokeScript).toContain('Unexpected ${key} starter value')
    expect(smokeScript).toContain('Public read proof path:')
  })

  it('runs generated starter smoke script', () => {
    const cwd = makeTempDir()
    const targetDir = join(cwd, 'demo')

    runCreateApp(['demo'], cwd)

    const seedResult = spawnSync(process.execPath, ['scripts/seed.ts', '--reset'], {
      cwd: targetDir,
      encoding: 'utf8',
    })
    expect(seedResult.status).toBe(0)
    expect(seedResult.stdout).toContain('Smoke seed reset and applied.')

    const result = spawnSync(process.execPath, ['scripts/smoke.ts'], {
      cwd: targetDir,
      encoding: 'utf8',
    })

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Starter smoke passed.')
    expect(result.stdout).toContain(
      'http://localhost:8787/api/tenants/smoke/api/public/smoke-posts/hello-edgecms',
    )
  })

  it('resets generated starter smoke seed artifact in one command', () => {
    const cwd = makeTempDir()
    const targetDir = join(cwd, 'demo')

    runCreateApp(['demo'], cwd)
    mkdirSync(join(targetDir, '.edgecms'), { recursive: true })
    writeFileSync(join(targetDir, '.edgecms', 'stale.txt'), 'stale', { flag: 'w' })

    const result = spawnSync(process.execPath, ['scripts/seed.ts', '--reset'], {
      cwd: targetDir,
      encoding: 'utf8',
    })
    const appliedSeed = JSON.parse(
      readFileSync(join(targetDir, '.edgecms', 'smoke-seed-applied.json'), 'utf8'),
    ) as { tenantSlug?: string; collectionSlug?: string; entrySlug?: string; webhookEvent?: string }

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Smoke seed reset and applied.')
    expect(appliedSeed).toMatchObject({
      tenantSlug: 'smoke',
      collectionSlug: 'smoke-posts',
      entrySlug: 'hello-edgecms',
      webhookEvent: 'entry.published',
    })
  })

  it('typechecks generated starter workspaces', () => {
    const cwd = makeTempDir()
    const targetDir = join(cwd, 'demo')

    runCreateApp(['demo'], cwd)

    const installResult = spawnSync(process.execPath, ['install'], {
      cwd: targetDir,
      encoding: 'utf8',
    })

    expect(installResult.status).toBe(0)

    for (const project of ['apps/api/tsconfig.json', 'apps/admin/tsconfig.json']) {
      const result = spawnSync(process.execPath, ['x', 'tsc', '-p', project], {
        cwd: targetDir,
        encoding: 'utf8',
      })

      expect(result.status).toBe(0)
    }
  })
})
