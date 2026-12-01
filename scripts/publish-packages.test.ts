import { afterEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  PUBLISHABLE_PACKAGES,
  checkTagVersion,
  findMissingLifecycleTargets,
  parseCheckTagArg,
  parsePublishOptions,
  qualifyPackage,
  referencedScriptPaths,
  stagePublishTarball,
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

describe('referencedScriptPaths', () => {
  it('extracts package-relative file operands and ignores everything else', () => {
    expect(referencedScriptPaths('node scripts/build.mjs')).toEqual(['scripts/build.mjs'])
    expect(referencedScriptPaths('node ./scripts/build.mjs --noEmit')).toEqual(['scripts/build.mjs'])
    expect(referencedScriptPaths('node scripts/build.mjs && node scripts/check-package.mjs')).toEqual([
      'scripts/build.mjs',
      'scripts/check-package.mjs',
    ])
    // Interpreters, bare npm script names, flags, URLs and absolute paths are
    // not tarball-entry references and must never be flagged.
    expect(referencedScriptPaths('npm run build')).toEqual([])
    expect(referencedScriptPaths('echo install done')).toEqual([])
    expect(referencedScriptPaths('node /usr/local/bin/tool.js')).toEqual([])
    expect(referencedScriptPaths('curl https://x.dev/hook.mjs')).toEqual([])
    expect(referencedScriptPaths('sh ../outside/setup.sh')).toEqual([])
  })
})

describe('findMissingLifecycleTargets', () => {
  const files = new Set(['dist/index.js', 'dist/index.d.ts', 'package.json', 'README.md'])

  it('flags consumer-lifecycle scripts whose target is absent from the artifact', () => {
    const dangling = findMissingLifecycleTargets(
      { postinstall: 'node scripts/build.mjs' },
      files
    )
    expect(dangling).toEqual([
      { script: 'postinstall', command: 'node scripts/build.mjs', missingPaths: ['scripts/build.mjs'] },
    ])
    expect(
      findMissingLifecycleTargets({ preinstall: 'sh scripts/pre.sh', install: 'node hooks/i.mjs' }, files)
        .map((d) => d.script)
    ).toEqual(['preinstall', 'install'])
    // `prepare` runs for git/dir consumers; a dangling one is meaningless in a
    // published artifact too.
    expect(findMissingLifecycleTargets({ prepare: 'node scripts/build.mjs' }, files).length).toBe(1)
  })

  it('keeps lifecycle scripts whose targets ship, and ignores maintainer scripts', () => {
    const shipped = new Set([...files, 'scripts/hook.mjs'])
    expect(findMissingLifecycleTargets({ postinstall: 'node scripts/hook.mjs' }, shipped)).toEqual([])
    // build/check/typecheck are maintainer conveniences that never run during
    // `npm install`; dangling targets there must not be flagged.
    expect(findMissingLifecycleTargets({ build: 'node scripts/build.mjs', check: 'node x.mjs' }, files)).toEqual([])
    // No path operands -> nothing verifiable -> leave alone.
    expect(findMissingLifecycleTargets({ postinstall: 'npm run build' }, files)).toEqual([])
    expect(findMissingLifecycleTargets(undefined, files)).toEqual([])
  })
})

const npmRunner = (args: string[], cwd: string) => {
  const res = spawnSync('npm', args, { cwd, encoding: 'utf8' })
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
}

function tarballManifest(tarball: string): { manifest: Record<string, any>; files: Set<string> } {
  const listing = spawnSync('tar', ['-tzf', tarball], { encoding: 'utf8' })
  expect(listing.status).toBe(0)
  const files = new Set(
    listing.stdout
      .split('\n')
      .map((l) => l.replace(/^\//, '').replace(/^package\//, ''))
      .filter((l) => l !== '' && !l.endsWith('/'))
  )
  const manifest = spawnSync('tar', ['-xzOf', tarball, 'package/package.json'], { encoding: 'utf8' })
  expect(manifest.status).toBe(0)
  return { manifest: JSON.parse(manifest.stdout), files }
}

describe('stagePublishTarball lifecycle scrubbing', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function fixtureRepo(pkgManifest: Record<string, unknown>, extraFiles: Record<string, string> = {}) {
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'edgecms-stage-fixture-'))
    dirs.push(repoRoot)
    const pkgDir = path.join(repoRoot, 'pkg')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify(pkgManifest, null, 2))
    for (const [rel, content] of Object.entries(extraFiles)) {
      const target = path.join(pkgDir, rel)
      mkdirSync(path.dirname(target), { recursive: true })
      writeFileSync(target, content)
    }
    return repoRoot
  }

  it('strips a postinstall whose target is absent from the tarball but keeps shipped ones', () => {
    // Broken-for-consumers shape (the real @edgecms/client pre-fix state):
    // postinstall points at scripts/ which is NOT in `files`.
    const missingRepo = fixtureRepo(
      {
        name: 'dangling-hook',
        version: '1.0.0',
        private: true,
        files: ['dist'],
        scripts: {
          postinstall: 'node scripts/build.mjs',
          build: 'node scripts/build.mjs',
          prepack: 'npm run build',
        },
      },
      { 'scripts/build.mjs': '', 'dist/index.js': '' }
    )
    const missingWork = path.join(missingRepo, 'work')
    mkdirSync(missingWork)
    const tarball = stagePublishTarball(
      missingRepo,
      { name: 'dangling-hook', dir: 'pkg' },
      missingWork,
      npmRunner
    )
    const { manifest, files } = tarballManifest(tarball)
    expect(manifest.private).toBeUndefined()
    expect(manifest.scripts.postinstall).toBeUndefined()
    // Non-consumer scripts are left untouched: the invariant only covers
    // scripts npm runs in the consumer's environment.
    expect(manifest.scripts.build).toBe('node scripts/build.mjs')
    expect(manifest.scripts.prepack).toBe('npm run build')
    expect(findMissingLifecycleTargets(manifest.scripts, files)).toEqual([])
    expect(files.has('dist/index.js')).toBe(true)
    expect(files.has('scripts/build.mjs')).toBe(false)

    // Healthy shape: postinstall target IS shipped -> must be preserved
    // (proves the scrub is target-existence-driven, not a hard-coded list).
    const shippedRepo = fixtureRepo(
      {
        name: 'shipped-hook',
        version: '1.0.0',
        private: true,
        files: ['dist', 'scripts'],
        scripts: { postinstall: 'node scripts/hook.mjs' },
      },
      { 'scripts/hook.mjs': '', 'dist/index.js': '' }
    )
    const shippedWork = path.join(shippedRepo, 'work')
    mkdirSync(shippedWork)
    const shippedTarball = stagePublishTarball(
      shippedRepo,
      { name: 'shipped-hook', dir: 'pkg' },
      shippedWork,
      npmRunner
    )
    const shipped = tarballManifest(shippedTarball)
    expect(shipped.manifest.scripts.postinstall).toBe('node scripts/hook.mjs')
    expect(shipped.files.has('scripts/hook.mjs')).toBe(true)
  }, 60_000)
})

describe('@edgecms/client published artifact (acceptance)', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  // The regression this exists for: the shipped tarball declared
  // `postinstall: node scripts/build.mjs` while `scripts/` is excluded from
  // `files`, so `npm install <tarball>` failed MODULE_NOT_FOUND for every
  // consumer. Acceptance = a stranger's install of the EXACT staged artifact.
  it('staged tarball installs cleanly in a fresh consumer directory', () => {
    const repoRoot = process.cwd()
    const pkg = PUBLISHABLE_PACKAGES.find((p) => p.name === '@edgecms/client')
    expect(pkg).toBeDefined()

    const workDir = mkdtempSync(path.join(tmpdir(), 'edgecms-publish-client-'))
    dirs.push(workDir)
    const tarball = stagePublishTarball(repoRoot!, pkg!, workDir, npmRunner)

    // Structural invariant on the real artifact, before installing it.
    const { manifest, files } = tarballManifest(tarball)
    expect(manifest.private).toBeUndefined()
    expect(files.has('dist/index.js')).toBe(true)
    expect(files.has('dist/react.js')).toBe(true)
    expect(findMissingLifecycleTargets(manifest.scripts, files)).toEqual([])

    // Fresh consumer install. The package has no production deps (react is an
    // optional peer), so --offline proves the install needs no registry access.
    const consumerDir = path.join(workDir, 'consumer')
    mkdirSync(consumerDir, { recursive: true })
    writeFileSync(
      path.join(consumerDir, 'package.json'),
      JSON.stringify({ name: 'stranger', version: '1.0.0' }, null, 2)
    )
    const install = spawnSync(
      'npm',
      ['install', tarball, '--offline', '--no-audit', '--no-fund', '--no-ignore-scripts'],
      { cwd: consumerDir, encoding: 'utf8' }
    )
    expect(
      install.status,
      `npm install failed:\nSTDOUT:\n${install.stdout}\nSTDERR:\n${install.stderr}`
    ).toBe(0)
    expect(existsSync(path.join(consumerDir, 'node_modules', '@edgecms', 'client', 'dist', 'index.js'))).toBe(true)
  }, 240_000)
})
