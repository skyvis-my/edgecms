import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export type PackageInfo = {
  name: string
  dir: string
}

export const PUBLISHABLE_PACKAGES: readonly PackageInfo[] = [
  { name: 'create-edgecms-app', dir: 'packages/create-app' },
  { name: '@edgecms/plugin-sdk', dir: 'packages/plugin-sdk' },
  { name: '@edgecms/runtime', dir: 'packages/runtime' },
  { name: '@edgecms/client', dir: 'packages/client' },
] as const

export type PublishOptions = {
  dryRun: boolean
  tag: string
  access: 'public' | 'restricted'
  allowExisting: boolean
}

export type PackQualification = {
  name: string
  version: string
  filename: string
  fileCount: number
  unpackedSize: number
  dryRunPassed: boolean
}

export type TagVersionCheck = {
  ok: boolean
  tag: string
  expectedVersion: string
  checked: { file: string; version: string }[]
  mismatches: { file: string; version: string }[]
}

export function parsePublishOptions(
  args: string[],
  env: Record<string, string | undefined> = process.env
): PublishOptions {
  const isPublish = args.includes('--publish') || env.NPM_PUBLISH === '1'
  const isDryRun = args.includes('--dry-run') || !isPublish
  const tag =
    args.find((a) => a.startsWith('--tag='))?.slice(6) ??
    args[args.indexOf('--tag') + 1] ??
    'latest'
  const access = (args.find((a) => a.startsWith('--access='))?.slice(9) ?? 'public') as
    | 'public'
    | 'restricted'
  const allowExisting = args.includes('--allow-existing')
  return { dryRun: isDryRun, tag, access, allowExisting }
}

export function parseCheckTagArg(args: string[]): string | undefined {
  const inline = args.find((a) => a.startsWith('--check-tag='))?.slice('--check-tag='.length)
  if (inline !== undefined) return inline
  const idx = args.indexOf('--check-tag')
  return idx === -1 ? undefined : args[idx + 1]
}

/**
 * Validate that a git release tag (e.g. v0.2.0) matches the version in the root
 * package.json and every publishable package manifest. Fails loudly on any
 * mismatch so a tag can never publish a different version than it names.
 */
export function checkTagVersion(repoRoot: string, tag: string): TagVersionCheck {
  const expectedVersion = tag.replace(/^v/, '')
  const files = ['package.json', ...PUBLISHABLE_PACKAGES.map((p) => `${p.dir}/package.json`)]
  const checked: { file: string; version: string }[] = []
  const mismatches: { file: string; version: string }[] = []
  for (const file of files) {
    const manifest = JSON.parse(readFileSync(join(repoRoot, file), 'utf8'))
    const version = String(manifest.version ?? '')
    checked.push({ file, version })
    if (version !== expectedVersion) mismatches.push({ file, version })
  }
  return { ok: mismatches.length === 0, tag, expectedVersion, checked, mismatches }
}

export function qualifyPackage(repoRoot: string, pkg: PackageInfo): PackQualification {
  const pkgDir = join(repoRoot, pkg.dir)
  const result = spawnSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: pkgDir,
    encoding: 'utf8',
  })
  if (result.status !== 0) {
    throw new Error(`npm pack --dry-run failed for ${pkg.name}:\n${result.stderr || result.stdout}`)
  }
  const jsonIndex = result.stdout.indexOf('[')
  if (jsonIndex === -1) {
    throw new Error(`Invalid npm pack output for ${pkg.name}:\n${result.stdout}`)
  }
  const [pack] = JSON.parse(result.stdout.slice(jsonIndex))
  return {
    name: pack.name ?? pkg.name,
    version: pack.version ?? '0.0.0',
    filename: pack.filename ?? `${pkg.name}.tgz`,
    fileCount: pack.files?.length ?? 0,
    unpackedSize: pack.unpackedSize ?? 0,
    dryRunPassed: true,
  }
}

type NpmRunner = (args: string[], cwd: string) => { status: number | null; stdout: string; stderr: string }

function findTarball(dir: string): string {
  const tgz = readdirSync(dir).find((f) => f.endsWith('.tgz'))
  if (!tgz) throw new Error(`npm pack produced no tarball in ${dir}`)
  return join(dir, tgz)
}

/**
 * Stage a publishable tarball in a temp directory WITHOUT mutating any tracked
 * file: pack the real package (lifecycle scripts run in the real workspace),
 * extract, strip `private` from the extracted manifest only, then re-pack with
 * --ignore-scripts. The tracked package.json is never written.
 */
export function stagePublishTarball(
  repoRoot: string,
  pkg: PackageInfo,
  workDir: string,
  runNpm: NpmRunner
): string {
  const slug = pkg.name.replace(/[^a-z0-9]+/gi, '-')
  const packDir = join(workDir, `${slug}-pack`)
  const stageDir = join(workDir, `${slug}-stage`)
  const finalDir = join(workDir, `${slug}-final`)
  mkdirSync(packDir, { recursive: true })
  mkdirSync(stageDir, { recursive: true })
  mkdirSync(finalDir, { recursive: true })

  const packed = runNpm(['pack', '--pack-destination', packDir], join(repoRoot, pkg.dir))
  if (packed.status !== 0) {
    throw new Error(`npm pack failed for ${pkg.name}:\n${packed.stderr || packed.stdout}`)
  }
  const tarball = findTarball(packDir)
  const extracted = spawnSync('tar', ['-xzf', tarball, '-C', stageDir], { encoding: 'utf8' })
  if (extracted.status !== 0) {
    throw new Error(`Failed to extract tarball for ${pkg.name}:\n${extracted.stderr}`)
  }
  const stagedManifestPath = join(stageDir, 'package', 'package.json')
  const stagedManifest = JSON.parse(readFileSync(stagedManifestPath, 'utf8'))
  delete stagedManifest.private
  writeFileSync(stagedManifestPath, JSON.stringify(stagedManifest, null, 2) + '\n', 'utf8')

  const repacked = runNpm(
    ['pack', '--ignore-scripts', '--pack-destination', finalDir],
    join(stageDir, 'package')
  )
  if (repacked.status !== 0) {
    throw new Error(`npm pack (staged) failed for ${pkg.name}:\n${repacked.stderr || repacked.stdout}`)
  }
  return findTarball(finalDir)
}

export type PublishResult = {
  success: boolean
  qualifications: PackQualification[]
  dryRun: boolean
  published: string[]
  skipped: string[]
}

export async function runPublishPackages(
  options: PublishOptions,
  repoRoot: string = process.cwd()
): Promise<PublishResult> {
  console.log(`Starting package qualification (dryRun=${options.dryRun})...`)
  const qualifications: PackQualification[] = []

  for (const pkg of PUBLISHABLE_PACKAGES) {
    const qual = qualifyPackage(repoRoot, pkg)
    qualifications.push(qual)
    console.log(
      `✓ Qualified ${qual.name}@${qual.version} (${qual.fileCount} files, ${qual.unpackedSize} bytes)`
    )
  }

  if (options.dryRun) {
    console.log('Dry-run qualification complete. Packages are qualified for publication.')
    return { success: true, qualifications, dryRun: true, published: [], skipped: [] }
  }

  // Publish path
  const token = process.env.NODE_AUTH_TOKEN || process.env.NPM_TOKEN
  if (!token) {
    throw new Error('Publication requires NODE_AUTH_TOKEN or NPM_TOKEN in environment')
  }

  const workDir = mkdtempSync(join(tmpdir(), 'edgecms-publish-'))
  const userconfig = join(workDir, 'npmrc')
  writeFileSync(userconfig, '//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n', 'utf8')
  const npmEnv = { ...process.env, NODE_AUTH_TOKEN: token, NPM_TOKEN: token }
  const runNpm: NpmRunner = (args, cwd) => {
    const res = spawnSync('npm', [...args, '--userconfig', userconfig], {
      cwd,
      encoding: 'utf8',
      env: npmEnv,
    })
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
  }

  const published: string[] = []
  const skipped: string[] = []
  try {
    // Pre-validate ALL packages before publishing ANY: auth first, then
    // version availability for every package. npm versions are immutable, so
    // a collision detected after partial publishes would strand the release.
    const who = runNpm(['whoami'], repoRoot)
    if (who.status !== 0) {
      throw new Error(`npm auth pre-check failed (npm whoami):\n${who.stderr || who.stdout}`)
    }
    console.log(`✓ npm auth pre-check passed (user: ${who.stdout.trim()})`)

    const conflicts: string[] = []
    const publishable: { pkg: PackageInfo; version: string }[] = []
    for (let i = 0; i < PUBLISHABLE_PACKAGES.length; i++) {
      const pkg = PUBLISHABLE_PACKAGES[i]
      const version = qualifications[i].version
      const view = runNpm(['view', `${pkg.name}@${version}`, 'version'], repoRoot)
      if (view.status === 0) {
        if (options.allowExisting) {
          skipped.push(`${pkg.name}@${version}`)
          console.log(`⚠ ${pkg.name}@${version} already published; skipping (--allow-existing)`)
          continue
        }
        conflicts.push(`${pkg.name}@${version}`)
        continue
      }
      if (!/E404|404|not found/i.test(view.stderr + view.stdout)) {
        throw new Error(
          `Cannot verify version availability for ${pkg.name}@${version}:\n${view.stderr || view.stdout}`
        )
      }
      publishable.push({ pkg, version })
    }
    if (conflicts.length > 0) {
      throw new Error(
        `Pre-validation failed: versions already exist on npm: ${conflicts.join(', ')}. ` +
          'Nothing was published. Bump versions, or re-run with --allow-existing to skip them.'
      )
    }
    console.log('✓ Pre-validation passed for all packages (auth + version availability + dry-run pack)')

    for (let i = 0; i < publishable.length; i++) {
      const { pkg, version } = publishable[i]
      const remaining = publishable.slice(i + 1).map((p) => `${p.pkg.name}@${p.version}`)
      try {
        const tarball = stagePublishTarball(repoRoot, pkg, workDir, runNpm)
        console.log(`Publishing ${pkg.name}@${version} to npm (tag: ${options.tag})...`)
        const pub = runNpm(
          ['publish', tarball, '--access', options.access, '--tag', options.tag, '--ignore-scripts'],
          workDir
        )
        if (pub.status !== 0) {
          throw new Error(`npm publish failed:\n${pub.stderr || pub.stdout}`)
        }
        published.push(`${pkg.name}@${version}`)
        console.log(`✓ Published ${pkg.name}@${version} successfully`)
      } catch (err) {
        throw new Error(
          `PARTIAL PUBLISH FAILURE for ${pkg.name}@${version}: ${err instanceof Error ? err.message : String(err)}\n` +
            `Already published (immutable on npm): ${published.length > 0 ? published.join(', ') : '<none>'}\n` +
            `Not published: ${[`${pkg.name}@${version}`, ...remaining].join(', ')}\n` +
            'Fix the cause, then re-run with --allow-existing to publish only the remainder.'
        )
      }
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }

  return { success: true, qualifications, dryRun: false, published, skipped }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const checkTag = parseCheckTagArg(args)
  if (checkTag !== undefined) {
    const report = checkTagVersion(process.cwd(), checkTag)
    for (const entry of report.checked) {
      console.log(`${entry.file}: ${entry.version}`)
    }
    if (!report.ok) {
      console.error(
        `Tag ${report.tag} expects version ${report.expectedVersion}, but manifests differ: ` +
          report.mismatches.map((m) => `${m.file}=${m.version}`).join(', ')
      )
      process.exit(1)
    }
    console.log(`✓ Tag ${report.tag} matches all manifest versions (${report.expectedVersion})`)
    process.exit(0)
  }
  const options = parsePublishOptions(args)
  runPublishPackages(options)
    .then((res) => {
      console.log(JSON.stringify(res, null, 2))
      process.exit(0)
    })
    .catch((err) => {
      console.error(err)
      process.exit(1)
    })
}