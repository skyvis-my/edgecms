import { afterEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  PUBLISHABLE_PACKAGES,
  checkTagVersion,
  collectDeclaredEntryPoints,
  extractPackedFilePaths,
  findMissingEntryPoints,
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

  it('defines the 5 required publishable packages', () => {
    expect(PUBLISHABLE_PACKAGES.map((p) => p.name)).toEqual([
      '@edgecms/schemas',
      'create-edgecms-app',
      '@edgecms/plugin-sdk',
      '@edgecms/runtime',
      '@edgecms/client',
    ])
  })

  it('qualifies all publishable packages via npm pack --dry-run', () => {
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

  // G5: NPM_PUBLISH=1 leaked into a shell must never upgrade the safest mode.
  // An explicit --dry-run is authoritative over both --publish and the env var.
  it('keeps --dry-run authoritative over --publish and NPM_PUBLISH=1', () => {
    expect(parsePublishOptions(['--dry-run'], { NPM_PUBLISH: '1' }).dryRun).toBe(true)
    expect(parsePublishOptions(['--publish', '--dry-run'], { NPM_PUBLISH: '1' }).dryRun).toBe(true)
    // The documented opt-ins still publish.
    expect(parsePublishOptions(['--publish'], {}).dryRun).toBe(false)
    expect(parsePublishOptions([], { NPM_PUBLISH: '1' }).dryRun).toBe(false)
    // No signal at all -> dry-run.
    expect(parsePublishOptions([], {}).dryRun).toBe(true)
  })

  // G10: `args[args.indexOf('--tag') + 1]` evaluated to args[0] when --tag was
  // absent, so `--publish` alone produced the dist-tag "--publish".
  it('defaults the dist-tag to latest and never picks up another flag', () => {
    expect(parsePublishOptions(['--publish'], {}).tag).toBe('latest')
    expect(parsePublishOptions(['--dry-run'], { NPM_PUBLISH: '1' }).tag).toBe('latest')
    expect(parsePublishOptions([], {}).tag).toBe('latest')
    expect(parsePublishOptions(['--publish', '--allow-existing'], {}).tag).toBe('latest')
    expect(parsePublishOptions(['--publish', '--tag', 'next'], {}).tag).toBe('next')
    expect(parsePublishOptions(['--publish', '--tag=next'], {}).tag).toBe('next')
  })

  it('rejects a --tag or --check-tag that lost its value instead of silently proceeding', () => {
    expect(() => parsePublishOptions(['--publish', '--tag'], {})).toThrow(/--tag/)
    expect(() => parsePublishOptions(['--publish', '--tag', '--allow-existing'], {})).toThrow(/--tag/)
    expect(() => parsePublishOptions(['--publish', '--tag='], {})).toThrow(/--tag/)
    // A truncated --check-tag must not skip the tag gate and fall through to publish.
    expect(() => parseCheckTagArg(['--check-tag'])).toThrow(/--check-tag/)
    expect(() => parseCheckTagArg(['--publish', '--check-tag', '--dry-run'])).toThrow(/--check-tag/)
    expect(parseCheckTagArg(['--check-tag=v1.0.0', '--publish'])).toBe('v1.0.0')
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

// G9: stagePublishTarball's final self-check (residual dangling lifecycle
// script / surviving "private") is the last thing standing between a sabotaged
// artifact and a published one. Without a test, turning that self-check into a
// no-op would ship silently. These fixtures drive the FINAL repack through a
// fake npm runner so the returned tarball is exactly the defective shape.
describe('stagePublishTarball final self-check', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  /** Create a `package/` directory tree on disk that can be tarred as-is. */
  function packageTree(label: string, manifest: Record<string, unknown>, files: Record<string, string>) {
    const root = mkdtempSync(path.join(tmpdir(), `edgecms-selfcheck-${label}-`))
    dirs.push(root)
    const pkgDir = path.join(root, 'package')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
    for (const [rel, contents] of Object.entries(files)) {
      const target = path.join(pkgDir, rel)
      mkdirSync(path.dirname(target), { recursive: true })
      writeFileSync(target, contents)
    }
    return pkgDir
  }

  function tarballFrom(pkgDir: string, destination: string) {
    const tgz = path.join(destination, `${path.basename(pkgDir)}-0.0.0.tgz`)
    const res = spawnSync('tar', ['-czf', tgz, '-C', path.dirname(pkgDir), 'package'], {
      encoding: 'utf8',
    })
    expect(res.status).toBe(0)
  }

  /**
   * npm runner that serves the first pack (real staged source) from `sourcePkg`
   * and the final `--ignore-scripts` repack from `finalPkg`, i.e. it simulates a
   * re-pack that re-introduces a defect the scrub removed.
   */
  function selfCheckRunner(sourcePkg: string, finalPkg: string) {
    return (args: string[], _cwd: string) => {
      const destIndex = args.indexOf('--pack-destination')
      const dest = destIndex === -1 ? process.cwd() : args[destIndex + 1]!
      mkdirSync(dest, { recursive: true })
      tarballFrom(args.includes('--ignore-scripts') ? finalPkg : sourcePkg, dest)
      return { status: 0, stdout: '', stderr: '' }
    }
  }

  function workDir() {
    const dir = mkdtempSync(path.join(tmpdir(), 'edgecms-selfcheck-work-'))
    dirs.push(dir)
    return dir
  }

  it('throws when the final artifact still has a consumer lifecycle script with a missing target', () => {
    const source = packageTree(
      'source',
      { name: 'self-check-a', version: '1.0.0', private: true, scripts: { postinstall: 'node scripts/build.mjs' } },
      { 'scripts/build.mjs': '', 'dist/index.js': '' }
    )
    // Same script, target NOT shipped -> every consumer install would fail.
    const final = packageTree(
      'final',
      { name: 'self-check-a', version: '1.0.0', scripts: { postinstall: 'node scripts/build.mjs' } },
      { 'dist/index.js': '' }
    )

    expect(() =>
      stagePublishTarball('/unused', { name: 'self-check-a', dir: 'pkg' }, workDir(), selfCheckRunner(source, final))
    ).toThrow(/still has consumer lifecycle scripts with missing targets/)
  })

  it('throws when the final artifact still declares private', () => {
    const source = packageTree(
      'source',
      { name: 'self-check-b', version: '1.0.0', private: true, scripts: {} },
      { 'dist/index.js': '' }
    )
    // No dangling script (so the residual branch is clean) but `private` survives.
    const final = packageTree(
      'final',
      { name: 'self-check-b', version: '1.0.0', private: true, scripts: { postinstall: 'echo done' } },
      { 'dist/index.js': '' }
    )

    expect(() =>
      stagePublishTarball('/unused', { name: 'self-check-b', dir: 'pkg' }, workDir(), selfCheckRunner(source, final))
    ).toThrow(/still declares "private"/)
  })

  it('returns the artifact when the final repack is clean (control)', () => {
    const source = packageTree(
      'source',
      { name: 'self-check-c', version: '1.0.0', private: true, scripts: { postinstall: 'node scripts/build.mjs' } },
      { 'scripts/build.mjs': '', 'dist/index.js': '' }
    )
    const final = packageTree(
      'final',
      { name: 'self-check-c', version: '1.0.0', scripts: {} },
      { 'dist/index.js': '' }
    )

    const tarball = stagePublishTarball(
      '/unused',
      { name: 'self-check-c', dir: 'pkg' },
      workDir(),
      selfCheckRunner(source, final)
    )
    const { manifest, files } = tarballManifest(tarball)
    expect(manifest.private).toBeUndefined()
    expect(findMissingLifecycleTargets(manifest.scripts, files)).toEqual([])
    expect(existsSync(tarball)).toBe(true)
  })

  // The uploaded artifact itself must contain what the manifest advertises: a
  // repack that loses the declared entry point is rejected even though the
  // lifecycle scripts and `private` checks pass.
  it('throws when the final artifact does not ship a declared entry point', () => {
    const source = packageTree(
      'source-entrypoints',
      {
        name: 'self-check-e',
        version: '1.0.0',
        private: true,
        files: ['dist'],
        exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' } },
        scripts: {},
      },
      { 'dist/index.js': '', 'dist/index.d.ts': '' }
    )
    // Final repack ships package.json only: consumer `import` would fail.
    const final = packageTree(
      'final-entrypoints',
      {
        name: 'self-check-e',
        version: '1.0.0',
        files: ['dist'],
        exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' } },
        scripts: {},
      },
      {}
    )

    expect(() =>
      stagePublishTarball('/unused', { name: 'self-check-e', dir: 'pkg' }, workDir(), selfCheckRunner(source, final))
    ).toThrow(/missing declared entry points/)
  })
})

describe('collectDeclaredEntryPoints', () => {
  it('collects conditional, nested, array, pattern and top-level manifest targets', () => {
    const entries = collectDeclaredEntryPoints({
      main: './dist/index.cjs',
      module: 'dist/index.mjs',
      types: './dist/index.d.ts',
      browser: { './legacy': './dist/legacy.js', './modern': false, lodash: 'underscore' },
      bin: { 'edgecms-cli': './dist/cli.js' },
      exports: {
        '.': {
          types: './dist/index.d.ts',
          import: { default: './dist/esm/index.js' },
          require: './dist/index.cjs',
        },
        './react': './dist/react.js',
        './features/*': './dist/features/*.js',
        './excluded': false,
        './fallbacks': ['./dist/a.mjs', { node: './dist/b.js' }],
      },
    })
    const byKey = new Map(entries.map((e) => [e.key, e]))

    expect(byKey.get('main')?.target).toBe('./dist/index.cjs')
    expect(byKey.get('module')?.target).toBe('dist/index.mjs')
    expect(byKey.get('types')?.target).toBe('./dist/index.d.ts')
    // browser object form: only relative-path VALUES are file targets; `false`
    // is an intentional exclusion and bare names are module remaps.
    expect(byKey.get('browser["./legacy"]')?.target).toBe('./dist/legacy.js')
    expect(byKey.has('browser["./modern"]')).toBe(false)
    expect(byKey.has('browser["lodash"]')).toBe(false)
    expect(byKey.get('bin["edgecms-cli"]')?.target).toBe('./dist/cli.js')
    // Conditional exports, including nested condition maps.
    expect(byKey.get('exports["."]["types"]')?.target).toBe('./dist/index.d.ts')
    expect(byKey.get('exports["."]["import"]["default"]')?.target).toBe('./dist/esm/index.js')
    expect(byKey.get('exports["./react"]')?.target).toBe('./dist/react.js')
    expect(byKey.has('exports["./excluded"]')).toBe(false)
    // Array exports flatten to every variant with indexed keys.
    expect(byKey.get('exports["./fallbacks"][0]')?.target).toBe('./dist/a.mjs')
    expect(byKey.get('exports["./fallbacks"][1]["node"]')?.target).toBe('./dist/b.js')
    // Pattern keys are collected and flagged so they can never be counted as
    // literal-file verifications.
    expect(byKey.get('exports["./features/*"]')).toEqual({
      key: 'exports["./features/*"]',
      target: './dist/features/*.js',
      pattern: true,
    })
    expect(entries.filter((e) => e.pattern).map((e) => e.key)).toEqual(['exports["./features/*"]'])
  })
})

describe('findMissingEntryPoints', () => {
  const packed = new Set([
    'package.json',
    'dist/index.js',
    'dist/index.cjs',
    'dist/index.d.ts',
    'dist/legacy.js',
    'dist/cli.js',
    'dist/features/alpha.js',
  ])

  it('reports each missing conditional-exports target, naming the manifest location', () => {
    const missing = findMissingEntryPoints(
      {
        types: './dist/index.d.ts',
        exports: {
          '.': { types: './dist/index.d.ts', import: './dist/index.js', require: './dist/missing.cjs' },
          './react': './dist/react.js',
        },
      },
      packed
    )
    expect(missing.map((m) => `${m.key}->${m.target}`).sort()).toEqual([
      'exports["."]["require"]->./dist/missing.cjs',
      'exports["./react"]->./dist/react.js',
    ])
    expect(missing.every((m) => m.reason.includes('packed tarball'))).toBe(true)
  })

  it('honors array first-existing fallback semantics', () => {
    // Node resolves array exports by trying variants in order: shipping ONLY
    // the second variant still resolves for every consumer -> not missing.
    expect(
      findMissingEntryPoints({ exports: { '.': ['./dist/gone.js', './dist/index.js'] } }, packed)
    ).toEqual([])
    // No variant ships -> every variant is reported.
    const dead = findMissingEntryPoints(
      { exports: { '.': ['./dist/gone.js', { node: './dist/also-gone.js' }] } },
      packed
    )
    expect(dead.map((m) => m.target)).toEqual(['./dist/gone.js', './dist/also-gone.js'])
  })

  it('asserts pattern exports via their static prefix and skips unassertable ones', () => {
    // Prefix `dist/features/` HAS a packed file -> pattern satisfied.
    expect(findMissingEntryPoints({ exports: { './features/*': './dist/features/*.js' } }, packed)).toEqual([])
    // Prefix `dist/plugins/` has none -> reported (catches a wholly-excluded
    // directory) without pretending to verify a literal file.
    const dead = findMissingEntryPoints({ exports: { './plugins/*': './dist/plugins/*.js' } }, packed)
    expect(dead).toHaveLength(1)
    expect(dead[0].reason).toMatch(/no file under "dist\/plugins\/"/)
    // A pattern with no static directory cannot be asserted at all: skipped
    // from the pass/fail set and recorded by qualifyPackage as a pattern.
    expect(findMissingEntryPoints({ exports: { './*': './*.js' } }, packed)).toEqual([])
  })

  it('checks main/module/types/browser/bin against the packed set', () => {
    const missing = findMissingEntryPoints(
      {
        main: './dist/nope.cjs',
        module: 'dist/nope.mjs',
        types: './dist/index.d.ts',
        browser: { './x': './dist/absent.js', './off': false, dep: 'other-pkg' },
        bin: { 'edgecms-cli': './dist/cli.js', 'gone-cli': './dist/absent-cli.js' },
      },
      packed
    )
    expect(missing.map((m) => m.key).sort()).toEqual([
      'bin["gone-cli"]',
      'browser["./x"]',
      'main',
      'module',
    ])
  })

  it('fails closed on an empty packed set: every concrete target is missing', () => {
    const manifest = {
      types: './dist/index.d.ts',
      bin: './dist/cli.js',
      exports: { '.': { import: './dist/index.js', default: './dist/index.js' } },
    }
    const missing = findMissingEntryPoints(manifest, new Set())
    expect(missing.length).toBeGreaterThan(0)
    expect(new Set(missing.map((m) => m.key))).toEqual(
      new Set(['types', 'bin', 'exports["."]["import"]', 'exports["."]["default"]'])
    )
    // Patterns also fail closed when nothing is shipped.
    expect(findMissingEntryPoints({ exports: { './*': './dist/*.js' } }, new Set())).toHaveLength(1)
  })
})

describe('extractPackedFilePaths', () => {
  it('accepts real npm pack --json entries and strips package/ or / prefixes', () => {
    const files = extractPackedFilePaths(
      { files: [{ path: 'package.json', size: 10 }, { path: 'package/dist/index.js' }, { path: '/dist/x.js' }] },
      'demo'
    )
    expect([...files].sort()).toEqual(['dist/index.js', 'dist/x.js', 'package.json'])
  })

  it('fails closed on missing, empty, pathless or package.json-less listings', () => {
    expect(() => extractPackedFilePaths({}, 'demo')).toThrow(/no usable file list for demo/)
    expect(() => extractPackedFilePaths({ files: [] }, 'demo')).toThrow(/no usable file list for demo/)
    expect(() => extractPackedFilePaths({ files: [{ size: 1 }, { path: '   ' }] }, 'demo')).toThrow(
      /no usable file list for demo/
    )
    expect(() => extractPackedFilePaths({ files: [{ path: 'dist/index.js' }] }, 'demo')).toThrow(
      /does not contain package.json/
    )
  })
})

describe('qualifyPackage entry-point verification (fail-closed, injected pack output)', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function manifestRepo(manifest: Record<string, unknown>): string {
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'edgecms-qualify-'))
    dirs.push(repoRoot)
    const pkgDir = path.join(repoRoot, 'pkg')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify(manifest, null, 2))
    return repoRoot
  }

  // Emulates npm pack --json stdout with a CONTROLLABLE file list so the
  // empty/unavailable-listing branch (which a real pack cannot produce) is
  // exercised mechanically.
  function fakeRunner(paths: unknown) {
    return () => ({
      status: 0,
      stdout: JSON.stringify([
        {
          name: 'gate-fixture',
          version: '1.0.0',
          filename: 'gate-fixture-1.0.0.tgz',
          unpackedSize: 128,
          files: paths,
        },
      ]),
      stderr: '',
    })
  }

  const manifest = {
    name: 'gate-fixture',
    version: '1.0.0',
    exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js', default: './dist/index.js' } },
  }
  const pkg = { name: 'gate-fixture', dir: 'pkg' }

  it('refuses to qualify when the pack output lists no files (missing key, empty array, pathless entries)', () => {
    const root = manifestRepo(manifest)
    expect(() => qualifyPackage(root, pkg, fakeRunner(undefined))).toThrow(/no usable file list for gate-fixture/)
    expect(() => qualifyPackage(root, pkg, fakeRunner([]))).toThrow(/no usable file list for gate-fixture/)
    expect(() => qualifyPackage(root, pkg, fakeRunner([{ size: 2 }]))).toThrow(/no usable file list for gate-fixture/)
    // The old implementation recorded `fileCount: 0` here and returned
    // dryRunPassed: true — the vacuous pass this closes.
  })

  it('fails when exports name a file absent from the pack, naming the package and each target', () => {
    const root = manifestRepo(manifest)
    expect(() =>
      qualifyPackage(
        root,
        pkg,
        fakeRunner([{ path: 'package.json' }, { path: 'dist/other.js' }])
      )
    ).toThrow(
      /Entry-point verification failed for gate-fixture[\s\S]*exports\["\."\]\["types"\][\s\S]*dist\/index\.d\.ts[\s\S]*exports\["\."\]\["import"\][\s\S]*dist\/index\.js[\s\S]*exports\["\."\]\["default"\][\s\S]*dist\/index\.js/
    )
  })

  it('passes when every declared target ships, reporting the verification in the qualification', () => {
    const root = manifestRepo(manifest)
    const qual = qualifyPackage(
      root,
      pkg,
      fakeRunner([
        { path: 'package.json' },
        { path: 'dist/index.js' },
        { path: 'dist/index.d.ts' },
      ])
    )
    expect(qual.dryRunPassed).toBe(true)
    expect(qual.fileCount).toBe(3)
    expect(qual.entryPointsChecked).toBe(3)
    expect(qual.entryPointPatterns).toEqual([])
  })
})

describe('qualifyPackage entry-point verification (real npm)', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function fixtureRepo(manifest: Record<string, unknown>, files: Record<string, string>) {
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'edgecms-qualify-real-'))
    dirs.push(repoRoot)
    const pkgDir = path.join(repoRoot, 'pkg')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ version: '1.0.0', ...manifest }, null, 2))
    for (const [rel, content] of Object.entries(files)) {
      const target = path.join(pkgDir, rel)
      mkdirSync(path.dirname(target), { recursive: true })
      writeFileSync(target, content)
    }
    return repoRoot
  }

  // The injected defect this gate exists for (the round-7 ecbd50a/cd57ea2
  // class): exports advertise dist files that the pack (files: ["dist"] plus
  // a never-built/renamed output) does not actually contain.
  it('fails a real npm pack when exports advertise an unbuilt dist file', () => {
    const exportsManifest = {
      name: 'gate-exports',
      type: 'module',
      files: ['dist'],
      exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js', default: './dist/index.js' } },
    }
    const broken = fixtureRepo(exportsManifest, { 'dist/other.js': '' })
    let message = ''
    try {
      qualifyPackage(broken, { name: 'gate-exports', dir: 'pkg' })
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }
    expect(message).toMatch(/Entry-point verification failed for gate-exports/)
    expect(message).toMatch(/exports\["\."\]\["types"\] -> \.\/dist\/index\.d\.ts/)
    expect(message).toMatch(/exports\["\."\]\["import"\] -> \.\/dist\/index\.js/)
    expect(message).toMatch(/exports\["\."\]\["default"\] -> \.\/dist\/index\.js/)
    // The defect is INJECTED: the same tree with the advertised files present
    // must pass, proving the assertion fires on the missing files, not on the
    // fixture shape.
    mkdirSync(path.join(broken, 'pkg', 'dist'), { recursive: true })
    writeFileSync(path.join(broken, 'pkg', 'dist', 'index.js'), 'export {}')
    writeFileSync(path.join(broken, 'pkg', 'dist', 'index.d.ts'), 'export {}')
    const qual = qualifyPackage(broken, { name: 'gate-exports', dir: 'pkg' })
    expect(qual.dryRunPassed).toBe(true)
    expect(qual.entryPointsChecked).toBe(3)
    expect(qual.fileCount).toBeGreaterThanOrEqual(4)
  }, 120_000)

  it('checks bin targets against the real pack (create-edgecms-app shape)', () => {
    // Measured npm 11.12.1 behavior: an existing bin target is force-included
    // by npm-packlist even when `files` excludes it, but a NEVER-BUILT bin file
    // is silently dropped from the pack with exit code 0 — a consumer `npx`
    // run then fails. The gate catches exactly that second shape.
    const binManifest = {
      name: 'gate-bin',
      type: 'module',
      files: ['dist'],
      bin: { 'gate-cli': './src/cli.js' },
    }
    const broken = fixtureRepo(binManifest, { 'dist/run.js': '' })
    expect(() => qualifyPackage(broken, { name: 'gate-bin', dir: 'pkg' })).toThrow(
      /Entry-point verification failed for gate-bin[\s\S]*bin\["gate-cli"\] -> \.\/src\/cli\.js/
    )
    mkdirSync(path.join(broken, 'pkg', 'src'), { recursive: true })
    writeFileSync(path.join(broken, 'pkg', 'src', 'cli.js'), '#!/usr/bin/env node\n')
    const qual = qualifyPackage(broken, { name: 'gate-bin', dir: 'pkg' })
    expect(qual.dryRunPassed).toBe(true)
  }, 120_000)

  it('pattern exports are prefix-checked with real npm and recorded as patterns', () => {
    const patternManifest = {
      name: 'gate-pattern',
      type: 'module',
      files: ['dist'],
      exports: { '.': './dist/index.js', './*': './dist/*.js' },
    }
    const healthy = fixtureRepo(patternManifest, { 'dist/index.js': '' })
    const qual = qualifyPackage(healthy, { name: 'gate-pattern', dir: 'pkg' })
    expect(qual.entryPointPatterns).toEqual(['exports["./*"]: ./dist/*.js'])

    // Sabotage the same pattern shape: nothing ships under dist/ -> the
    // prefix assertion fails closed instead of skipping the pattern.
    const empty = fixtureRepo({ ...patternManifest, exports: { './*': './dist/*.js' } }, {})
    expect(() => qualifyPackage(empty, { name: 'gate-pattern', dir: 'pkg' })).toThrow(
      /Entry-point verification failed for gate-pattern[\s\S]*no file under "dist\/"/
    )
  }, 120_000)

  it('array exports pass with a resolvable later variant and fail when none ship (real npm)', () => {
    const arrayManifest = {
      name: 'gate-array',
      type: 'module',
      files: ['dist'],
      exports: { '.': ['./dist/esm.js', './dist/legacy.js'] },
    }
    const secondShips = fixtureRepo(arrayManifest, { 'dist/legacy.js': '' })
    expect(qualifyPackage(secondShips, { name: 'gate-array', dir: 'pkg' }).dryRunPassed).toBe(true)
    const noneShips = fixtureRepo(arrayManifest, { 'dist/other.js': '' })
    expect(() => qualifyPackage(noneShips, { name: 'gate-array', dir: 'pkg' })).toThrow(
      /Entry-point verification failed for gate-array[\s\S]*dist\/esm\.js[\s\S]*dist\/legacy\.js/
    )
  }, 120_000)
})
