import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'
import { assertCanWriteTarget, copyTemplate, getTemplateDir, parseArgs, runCreateApp } from './index'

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
    }

    expect(seedFixture.tenant?.slug).toBe('smoke')
    expect(seedFixture.collection?.slug).toBe('smoke-posts')
    expect(seedFixture.entry?.status).toBe('published')
    expect(seedFixture.media?.filename).toBe('smoke-hero.txt')
    expect(seedFixture.trustedPluginStatus?.status).toBe('loaded')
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
})
