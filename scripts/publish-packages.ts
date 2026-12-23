import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export type PackageInfo = {
  name: string
  dir: string
}

export const PUBLISHABLE_PACKAGES: readonly PackageInfo[] = [
  { name: '@edgecms/schemas', dir: 'packages/schemas' },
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
  /** Number of concrete entry-point targets (exports/main/module/types/browser/bin) verified against the packed file list. */
  entryPointsChecked: number
  /** Pattern-style exports (e.g. "./*": "./dist/*.js") recorded as prefix-checked, not literal-file-checked. */
  entryPointPatterns: string[]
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
  // G5: an explicit --dry-run is authoritative. It must beat BOTH --publish and
  // the NPM_PUBLISH=1 environment opt-in, so a stray variable inherited by a CI
  // shell can never turn the safest mode into a real publish. The environment
  // only upgrades a run that was not told otherwise.
  const wantsDryRun = args.includes('--dry-run')
  const isPublish = !wantsDryRun && (args.includes('--publish') || env.NPM_PUBLISH === '1')
  const isDryRun = wantsDryRun || !isPublish

  // G10: `args[args.indexOf('--tag') + 1]` resolved to args[0] whenever --tag was
  // absent, so `--publish` alone produced the dist-tag "--publish" (and
  // `--dry-run` produced "--dry-run"). Read the value only when the flag is
  // actually present, default to `latest`, and refuse a --tag that lost its value
  // instead of publishing under an arbitrary tag.
  const inlineTag = args.find((a) => a.startsWith('--tag='))?.slice(6)
  const tagIndex = args.indexOf('--tag')
  let tag: string
  if (inlineTag !== undefined) {
    if (inlineTag === '') throw new Error('--tag requires a non-empty dist-tag value')
    tag = inlineTag
  } else if (tagIndex !== -1) {
    const next = args[tagIndex + 1]
    if (next === undefined || next.startsWith('--')) {
      throw new Error(
        `--tag requires a dist-tag value (got ${next === undefined ? 'nothing' : JSON.stringify(next)})`
      )
    }
    tag = next
  } else {
    tag = 'latest'
  }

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
  if (idx === -1) return undefined
  // A --check-tag that lost its value used to read as "no tag gate requested" and
  // fall through to the publish path, skipping the release-tag verification.
  const next = args[idx + 1]
  if (next === undefined || next.startsWith('--')) {
    throw new Error(
      `--check-tag requires a release tag value (got ${next === undefined ? 'nothing' : JSON.stringify(next)})`
    )
  }
  return next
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

type NpmRunner = (args: string[], cwd: string) => { status: number | null; stdout: string; stderr: string }

const npmPackRunner: NpmRunner = (args, cwd) => {
  const res = spawnSync('npm', args, { cwd, encoding: 'utf8' })
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
}

/**
 * Normalize a path from an npm pack file listing (dry-run JSON `files[].path`,
 * or a `tar -tzf` line) into a package-root-relative tarball entry name. The
 * dry-run JSON already emits package-relative paths (measured on npm 11.12.1);
 * real `tar` listings carry a `package/` prefix, so both are accepted.
 */
function normalizePackedPath(raw: string): string {
  let p = raw.trim().replace(/\\/g, '/')
  if (p.startsWith('/')) p = p.slice(1)
  if (p.startsWith('package/')) p = p.slice('package/'.length)
  return p
}

/**
 * Extract the packed file set from an `npm pack --json` entry, FAILING CLOSED
 * whenever the listing is missing, empty, or unparseable. An empty file list
 * must never be treated as "nothing to check": `pack.files?.length ?? 0` silently
 * yielding 0 is the vacuous-pass pattern this gate exists to eliminate.
 */
export function extractPackedFilePaths(pack: unknown, pkgName: string): Set<string> {
  const raw = (pack as { files?: unknown } | null | undefined)?.files
  const emptyListError = () =>
    new Error(
      `npm pack --json returned no usable file list for ${pkgName} ` +
        '(missing, empty, or entries without a path). Refusing to qualify a package ' +
        'whose packed contents cannot be enumerated — a guard over an empty file list passes vacuously.'
    )
  if (!Array.isArray(raw) || raw.length === 0) throw emptyListError()
  const files = new Set<string>()
  for (const entry of raw) {
    const p = typeof entry === 'string' ? entry : (entry as { path?: unknown } | null)?.path
    if (typeof p !== 'string' || p.trim() === '') continue
    const norm = normalizePackedPath(p)
    // Directory entries (trailing slash) and normalization residue are not files.
    if (norm !== '' && !norm.endsWith('/')) files.add(norm)
  }
  if (files.size === 0) throw emptyListError()
  if (!files.has('package.json')) {
    throw new Error(
      `npm pack file list for ${pkgName} does not contain package.json — the listing is ` +
        'incomplete, so entry-point verification would be meaningless. Refusing to qualify.'
    )
  }
  return files
}

export type DeclaredEntryPoint = {
  /** Manifest location that declared the target, e.g. `exports["./react"]["import"]`, `main`, `bin["x"]`. */
  key: string
  /** Raw declared value (may start with `./`, may contain `*`). */
  target: string
  pattern: boolean
}

function normalizeEntryTarget(target: string): string {
  return target.startsWith('./') ? target.slice(2) : target
}

function entryTargetIsAssertable(target: string): boolean {
  if (target === '') return false
  // URLs (node:`imports` style or http) and absolute paths can never be tarball entries.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(target)) return false
  if (target.startsWith('/')) return false
  return true
}

/**
 * Static directory prefix of a pattern target — for `./*` -> `./dist/*.js` that
 * is `dist/`. A pattern cannot be asserted as a literal file, so the strongest
 * defensible check is "at least one packed file lives under this prefix"
 * (catches a wholly-excluded/never-built `dist/`). Patterns without any static
 * directory segment cannot be asserted at all and are SKIPPED, documented in
 * `entryPointPatterns`, rather than pretended over.
 */
function patternStaticPrefix(target: string): string {
  const before = normalizeEntryTarget(target.slice(0, target.indexOf('*')))
  const cut = before.lastIndexOf('/')
  return cut === -1 ? '' : before.slice(0, cut + 1)
}

const PLAIN_ENTRY_FIELDS = ['main', 'module', 'types', 'typings'] as const

/**
 * Flat entry-point targets outside `exports`: main/module/types/typings,
 * browser (string form, or relative-path values in the object form — `false`
 * is a deliberate exclusion and bare names are module remaps, neither is a
 * file), and bin (string or map).
 */
function plainEntryTargets(manifest: Record<string, any>): { key: string; target: string }[] {
  const targets: { key: string; target: string }[] = []
  for (const field of PLAIN_ENTRY_FIELDS) {
    const value = manifest[field]
    if (typeof value === 'string' && value !== '') targets.push({ key: field, target: value })
  }
  const browser = manifest.browser
  if (typeof browser === 'string' && browser !== '') {
    targets.push({ key: 'browser', target: browser })
  } else if (browser && typeof browser === 'object' && !Array.isArray(browser)) {
    for (const [name, value] of Object.entries(browser)) {
      if (typeof value === 'string' && value.startsWith('.')) {
        targets.push({ key: `browser["${name}"]`, target: value })
      }
    }
  }
  const bin = manifest.bin
  if (typeof bin === 'string' && bin !== '') {
    targets.push({ key: 'bin', target: bin })
  } else if (bin && typeof bin === 'object' && !Array.isArray(bin)) {
    for (const [name, value] of Object.entries(bin)) {
      if (typeof value === 'string' && value !== '') targets.push({ key: `bin["${name}"]`, target: value })
    }
  }
  return targets
}

function collectExportLeaves(node: unknown, key: string, out: DeclaredEntryPoint[]): void {
  if (typeof node === 'string') {
    out.push({ key, target: node, pattern: node.includes('*') })
    return
  }
  if (Array.isArray(node)) {
    node.forEach((item, i) => collectExportLeaves(item, `${key}[${i}]`, out))
    return
  }
  if (node && typeof node === 'object') {
    for (const [child, value] of Object.entries(node)) {
      collectExportLeaves(value, `${key}["${child}"]`, out)
    }
  }
}

/** Every entry-point target the manifest advertises to consumers, exports included. */
export function collectDeclaredEntryPoints(manifest: Record<string, any>): DeclaredEntryPoint[] {
  const out: DeclaredEntryPoint[] = plainEntryTargets(manifest).map((t) => ({
    key: t.key,
    target: t.target,
    pattern: t.target.includes('*'),
  }))
  if (manifest.exports !== undefined && manifest.exports !== null) {
    collectExportLeaves(manifest.exports, 'exports', out)
  }
  return out
}

export type MissingEntryPoint = {
  key: string
  target: string
  reason: string
}

/**
 * Structural check of one `exports` node against the packed file set:
 * - string: literal target must be in the set; `*` pattern targets are
 *   asserted via their static prefix (or skipped when unassertable, see
 *   patternStaticPrefix).
 * - array: Node resolves array exports with FIRST-EXISTING fallback semantics,
 *   so the node is satisfied when ANY variant resolves; it is reported missing
 *   only when every variant is absent.
 * - object: conditional/subpath map — every key (import/require/types/default,
 *   nested conditions, subpaths) is an independent resolution path, so ALL
 *   children must resolve.
 * `false` values (intentional "do not resolve here") are not strings and pass.
 */
function checkExportNode(
  node: unknown,
  key: string,
  packed: ReadonlySet<string>
): MissingEntryPoint[] {
  if (typeof node === 'string') {
    if (!entryTargetIsAssertable(node)) return []
    if (node.includes('*')) {
      const prefix = patternStaticPrefix(node)
      if (prefix === '') {
        // No static directory: nothing can be asserted; recorded as a pattern,
        // not silently treated as verified.
        return []
      }
      for (const file of packed) {
        if (file.startsWith(prefix)) return []
      }
      return [
        {
          key,
          target: node,
          reason: `pattern export ships no file under "${prefix}" (directory excluded from the tarball or never built)`,
        },
      ]
    }
    const rel = normalizeEntryTarget(node)
    return packed.has(rel)
      ? []
      : [{ key, target: node, reason: 'declared entry point is not present in the packed tarball file list' }]
  }
  if (Array.isArray(node)) {
    if (node.length === 0) return []
    const variantMisses = node.map((item, i) => checkExportNode(item, `${key}[${i}]`, packed))
    if (variantMisses.some((misses) => misses.length === 0)) return []
    return variantMisses.flat()
  }
  if (node && typeof node === 'object') {
    return Object.entries(node).flatMap(([child, value]) =>
      checkExportNode(value, `${key}["${child}"]`, packed)
    )
  }
  return []
}

/**
 * All advertised entry points that are NOT resolvable inside the packed file
 * set. An empty `packed` set (never reached from qualifyPackage, which fails
 * closed first, but callers may pass one) makes every concrete target missing:
 * the check degrades to FAIL, never to a vacuous pass.
 */
export function findMissingEntryPoints(
  manifest: Record<string, any>,
  packed: ReadonlySet<string>
): MissingEntryPoint[] {
  const missing: MissingEntryPoint[] = []
  for (const t of plainEntryTargets(manifest)) {
    missing.push(...checkExportNode(t.target, t.key, packed))
  }
  if (manifest.exports !== undefined && manifest.exports !== null) {
    missing.push(...checkExportNode(manifest.exports, 'exports', packed))
  }
  return missing
}

export function qualifyPackage(
  repoRoot: string,
  pkg: PackageInfo,
  runNpm: NpmRunner = npmPackRunner
): PackQualification {
  const pkgDir = join(repoRoot, pkg.dir)
  const result = runNpm(['pack', '--dry-run', '--json'], pkgDir)
  if (result.status !== 0) {
    throw new Error(`npm pack --dry-run failed for ${pkg.name}:\n${result.stderr || result.stdout}`)
  }
  const jsonIndex = result.stdout.indexOf('[')
  if (jsonIndex === -1) {
    throw new Error(`Invalid npm pack output for ${pkg.name}:\n${result.stdout}`)
  }
  const [pack] = JSON.parse(result.stdout.slice(jsonIndex))
  // Fail closed on an absent/empty/unparseable listing BEFORE any entry check, so
  // the aggregate counts below can never describe a package we did not inspect.
  const packedFiles = extractPackedFilePaths(pack, pkg.name)
  const manifest = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
  const missing = findMissingEntryPoints(manifest, packedFiles)
  if (missing.length > 0) {
    throw new Error(
      `Entry-point verification failed for ${pkg.name}: package.json advertises targets that are ` +
        `NOT inside the packed tarball, so a consumer import/resolve would fail. Missing: ` +
        missing.map((m) => `${m.key} -> ${m.target} (${m.reason})`).join('; ')
    )
  }
  const declared = collectDeclaredEntryPoints(manifest)
  return {
    name: pack.name ?? pkg.name,
    version: pack.version ?? '0.0.0',
    filename: pack.filename ?? `${pkg.name}.tgz`,
    fileCount: packedFiles.size,
    unpackedSize: pack.unpackedSize ?? 0,
    dryRunPassed: true,
    entryPointsChecked: declared.length,
    entryPointPatterns: declared
      .filter((d) => d.pattern)
      .map((d) => `${d.key}: ${d.target}`),
  }
}

function findTarball(dir: string): string {
  const tgz = readdirSync(dir).find((f) => f.endsWith('.tgz'))
  if (!tgz) throw new Error(`npm pack produced no tarball in ${dir}`)
  return join(dir, tgz)
}

/**
 * npm lifecycle scripts that execute in a CONSUMER's environment when the
 * published tarball is installed: registry installs run preinstall/install/
 * postinstall, and `prepare` additionally runs when consumers install a local
 * directory or git URL. A published manifest entry for any of these whose
 * command references a file the tarball does not ship (e.g. `postinstall:
 * node scripts/build.mjs` with `scripts/` excluded from `files`) makes every
 * consumer install fail with MODULE_NOT_FOUND, so staging removes it.
 * Pack-time scripts (prepack/postpack) never run on consumer machines and are
 * intentionally left alone.
 */
const CONSUMER_LIFECYCLE_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare'] as const

const SCRIPT_FILE_EXT_RE = /\.(?:m?js|cjs|mts|cts|tsx|sh|py)$/i

/**
 * Extract package-relative file-path operands from a shell command
 * (interpreters, flags, bare npm script names, URLs, absolute paths, and
 * `..`-escaping paths are ignored because they cannot name a tarball entry).
 */
export function referencedScriptPaths(command: string): string[] {
  const paths = new Set<string>()
  for (const raw of command.split(/&&|\|\||[;|\s]+/)) {
    const token = raw.replace(/^["'`]+|["'`]+$/g, '')
    if (!token || token.startsWith('-') || token.includes('..') || token.includes('://')) continue
    if (token.startsWith('/')) continue
    if (!/^[A-Za-z0-9_@./-]+$/.test(token)) continue
    const normalized = token.replace(/^\.\//, '')
    if (normalized.includes('/') || SCRIPT_FILE_EXT_RE.test(normalized)) paths.add(normalized)
  }
  return [...paths]
}

export type MissingLifecycleTarget = {
  script: string
  command: string
  missingPaths: string[]
}

/**
 * Dangling consumer-lifecycle scripts in `scripts`, computed against the ACTUAL
 * set of package-root-relative paths shipped in a tarball (`packedFiles`).
 * Returns one entry per lifecycle script that references at least one path
 * absent from the artifact — i.e. a script that would fail on `npm install`.
 */
export function findMissingLifecycleTargets(
  scripts: Record<string, unknown> | undefined,
  packedFiles: ReadonlySet<string>
): MissingLifecycleTarget[] {
  if (!scripts) return []
  const dangling: MissingLifecycleTarget[] = []
  for (const name of CONSUMER_LIFECYCLE_SCRIPTS) {
    const command = scripts[name]
    if (typeof command !== 'string' || command.trim() === '') continue
    const missingPaths = referencedScriptPaths(command).filter((p) => !packedFiles.has(p))
    if (missingPaths.length > 0) dangling.push({ script: name, command, missingPaths })
  }
  return dangling
}

function listPackedFiles(packageDir: string, prefix = ''): string[] {
  const files: string[] = []
  for (const entry of readdirSync(packageDir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) files.push(...listPackedFiles(join(packageDir, entry.name), rel))
    else if (entry.isFile()) files.push(rel)
  }
  return files
}

function readTarballManifest(tarball: string): { manifest: Record<string, any>; files: Set<string> } {
  const listing = spawnSync('tar', ['-tzf', tarball], { encoding: 'utf8' })
  if (listing.status !== 0) {
    throw new Error(`tar -tzf failed for ${tarball}:\n${listing.stderr}`)
  }
  const files = new Set(
    listing.stdout
      .split('\n')
      .map((line) => line.replace(/^\//, '').replace(/^package\//, ''))
      .filter((line) => line !== '' && !line.endsWith('/'))
  )
  const manifestOut = spawnSync('tar', ['-xzOf', tarball, 'package/package.json'], {
    encoding: 'utf8',
  })
  if (manifestOut.status !== 0) {
    throw new Error(`Failed to read package/package.json from ${tarball}:\n${manifestOut.stderr}`)
  }
  return { manifest: JSON.parse(manifestOut.stdout), files }
}

/**
 * Stage a publishable tarball in a temp directory WITHOUT mutating any tracked
 * file: pack the real package (lifecycle scripts run in the real workspace),
 * extract, fix the manifest in the extracted copy only, then re-pack with
 * --ignore-scripts. The manifest fix strips `private` and removes every
 * consumer-lifecycle script whose referenced target is absent from the actual
 * tarball contents (a build-time-only `postinstall` pointing at a non-shipped
 * `scripts/` dir would otherwise make `npm install <tarball>` fail for every
 * consumer). The published artifact is re-verified from its real contents
 * before being returned; the tracked package.json is never written.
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

  // Strip lifecycle scripts that npm runs in the consumer's environment but
  // whose target is absent from the artifact (computed from the extracted
  // tarball contents, not a hard-coded script-name list). Scripts whose
  // targets DO ship (e.g. a runtime hook under `files`) are preserved.
  const stagedFiles = new Set(listPackedFiles(join(stageDir, 'package')))
  const dangling = findMissingLifecycleTargets(stagedManifest.scripts, stagedFiles)
  for (const entry of dangling) {
    console.warn(
      `⚠ ${pkg.name}: removing published lifecycle script "${entry.script}" ` +
        `(${JSON.stringify(entry.command)}); target(s) absent from tarball: ` +
        `${entry.missingPaths.join(', ')}`
    )
    delete stagedManifest.scripts[entry.script]
  }
  writeFileSync(stagedManifestPath, JSON.stringify(stagedManifest, null, 2) + '\n', 'utf8')

  const repacked = runNpm(
    ['pack', '--ignore-scripts', '--pack-destination', finalDir],
    join(stageDir, 'package')
  )
  if (repacked.status !== 0) {
    throw new Error(`npm pack (staged) failed for ${pkg.name}:\n${repacked.stderr || repacked.stdout}`)
  }

  const finalTarball = findTarball(finalDir)
  // Final self-check against the REAL published artifact: an install-time
  // lifecycle script whose target is not in the tarball fails every consumer
  // `npm install`, so never return such an artifact.
  const { manifest: finalManifest, files: finalFiles } = readTarballManifest(finalTarball)
  const residual = findMissingLifecycleTargets(finalManifest.scripts, finalFiles)
  if (residual.length > 0) {
    throw new Error(
      `Staged artifact for ${pkg.name} still has consumer lifecycle scripts with missing targets: ` +
        residual.map((r) => `${r.script}=${JSON.stringify(r.command)} -> ${r.missingPaths.join(', ')}`).join('; ')
    )
  }
  if (finalManifest.private !== undefined) {
    throw new Error(`Staged artifact for ${pkg.name} still declares "private"`)
  }
  // The staged tarball is the artifact that actually gets uploaded, so the
  // advertised entry points are re-verified against ITS real contents, not just
  // against the source-directory dry run. An empty listing is impossible here
  // (readTarballManifest already failed to extract package/package.json), but
  // findMissingEntryPoints would still report every concrete target as missing.
  const missingEntries = findMissingEntryPoints(finalManifest, finalFiles)
  if (missingEntries.length > 0) {
    throw new Error(
      `Staged artifact for ${pkg.name} is missing declared entry points: ` +
        missingEntries.map((m) => `${m.key} -> ${m.target} (${m.reason})`).join('; ')
    )
  }
  return finalTarball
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
      `✓ Qualified ${qual.name}@${qual.version} (${qual.fileCount} files, ${qual.unpackedSize} bytes, ` +
        `${qual.entryPointsChecked} entry points verified inside the pack` +
        (qual.entryPointPatterns.length > 0
          ? `, pattern exports prefix-checked only: ${qual.entryPointPatterns.join(', ')}`
          : '') +
        ')'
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
  let checkTag: string | undefined
  let options: PublishOptions
  try {
    checkTag = parseCheckTagArg(args)
    options = parsePublishOptions(args)
  } catch (err) {
    // Malformed release-argument parsing must stop the release, never fall
    // through to a publish with a defaulted tag or a skipped tag gate.
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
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
  if (options.dryRun && args.includes('--dry-run') && process.env.NPM_PUBLISH === '1') {
    console.warn(
      'NPM_PUBLISH=1 is set but --dry-run was requested explicitly: staying in dry-run, nothing will be published.'
    )
  }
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