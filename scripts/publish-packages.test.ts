import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  PUBLISHABLE_PACKAGES,
  checkTagVersion,
  parseCheckTagArg,
  parsePublishOptions,
  qualifyPackage,
} from './publish-packages'

describe('publish-packages', () => {
  it('parses default options as dryRun', () => {
    const opts = parsePublishOptions([])
    expect(opts.dryRun).toBe(true)
    expect(opts.tag).toBe('latest')
    expect(opts.access).toBe('public')
  })

  it('parses --publish flag to disable dryRun', () => {
    const opts = parsePublishOptions(['--publish'])
    expect(opts.dryRun).toBe(false)
  })

  it('parses custom tag and access flags', () => {
    const opts = parsePublishOptions(['--publish', '--tag=beta', '--access=restricted'])
    expect(opts.dryRun).toBe(false)
    expect(opts.tag).toBe('beta')
    expect(opts.access).toBe('restricted')
  })

  it('defines the 4 required publishable packages', () => {
    expect(PUBLISHABLE_PACKAGES.map((p) => p.name)).toEqual([
      'create-edgecms-app',
      '@edgecms/plugin-sdk',
      '@edgecms/runtime',
      '@edgecms/client',
    ])
  })

  it('qualifies all 4 packages via npm pack --dry-run', () => {
    const repoRoot = process.cwd()
    for (const pkg of PUBLISHABLE_PACKAGES) {
      const qualification = qualifyPackage(repoRoot, pkg)
      expect(qualification.name).toBe(pkg.name)
      expect(qualification.dryRunPassed).toBe(true)
      expect(qualification.fileCount).toBeGreaterThan(0)
    }
  }, 30_000)

  it('parses --allow-existing for partial-failure recovery', () => {
    expect(parsePublishOptions(['--publish']).allowExisting).toBe(false)
    expect(parsePublishOptions(['--publish', '--allow-existing']).allowExisting).toBe(true)
  })

  it('parses --check-tag argument forms', () => {
    expect(parseCheckTagArg(['--check-tag=v0.2.0'])).toBe('v0.2.0')
    expect(parseCheckTagArg(['--check-tag', 'v0.2.0'])).toBe('v0.2.0')
    expect(parseCheckTagArg(['--publish'])).toBeUndefined()
  })
})

describe('checkTagVersion', () => {
  const roots: string[] = []
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((r) => rm(r, { force: true, recursive: true })))
  })

  async function fixture(versions: Record<string, string>) {
    const root = await mkdtemp(path.join(tmpdir(), 'edgecms-tag-check-'))
    roots.push(root)
    const files = ['package.json', ...PUBLISHABLE_PACKAGES.map((p) => `${p.dir}/package.json`)]
    for (const file of files) {
      const target = path.join(root, file)
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, JSON.stringify({ version: versions[file] ?? '0.2.0' }))
    }
    return root
  }

  it('passes when tag matches root and every publishable manifest', async () => {
    const root = await fixture({})
    const report = checkTagVersion(root, 'v0.2.0')
    expect(report.ok).toBe(true)
    expect(report.mismatches).toEqual([])
    expect(report.checked.length).toBe(1 + PUBLISHABLE_PACKAGES.length)
  })

  it('fails loudly when any manifest lags the tag', async () => {
    const root = await fixture({ 'packages/client/package.json': '0.1.0' })
    const report = checkTagVersion(root, 'v0.2.0')
    expect(report.ok).toBe(false)
    expect(report.mismatches).toEqual([{ file: 'packages/client/package.json', version: '0.1.0' }])
  })

  it('fails when the root manifest lags the tag', async () => {
    const root = await fixture({ 'package.json': '0.1.0' })
    const report = checkTagVersion(root, 'v0.2.0')
    expect(report.ok).toBe(false)
    expect(report.mismatches.map((m) => m.file)).toContain('package.json')
  })
})
