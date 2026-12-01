import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

type PackedFile = {
  path: string
}

type PackResult = {
  files?: PackedFile[]
  name?: string
  version?: string
}

const packageDir = resolve(import.meta.dir, '..')
const repoRoot = resolve(packageDir, '..', '..')
const rootTemplateDir = resolve(repoRoot, 'templates', 'starter')
const packedTemplateDir = resolve(packageDir, 'dist', 'templates', 'starter')
const legacyTemplateDir = resolve(packageDir, 'templates', 'starter')

function git(args: string[]): string {
  const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' })
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed:\n${result.stderr || result.stdout}`)
  }
  return result.stdout
}

function collectFiles(dir: string, prefix = ''): Map<string, Buffer> {
  const files = new Map<string, Buffer>()
  if (!existsSync(dir)) return files

  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    const relativePath = prefix ? `${prefix}/${entry}` : entry

    if (statSync(path).isDirectory()) {
      for (const [nested, buffer] of collectFiles(path, relativePath)) {
        files.set(nested, buffer)
      }
      continue
    }

    files.set(relativePath, readFileSync(path))
  }

  return files
}

function assertTreesIdentical(left: string, right: string, label: string): void {
  const leftFiles = collectFiles(left)
  const rightFiles = collectFiles(right)
  const paths = new Set([...leftFiles.keys(), ...rightFiles.keys()])
  const problems: string[] = []

  for (const path of [...paths].sort()) {
    const leftBuffer = leftFiles.get(path)
    const rightBuffer = rightFiles.get(path)

    if (!leftBuffer || !rightBuffer) {
      problems.push(`${path} present in ${leftBuffer ? left : right} only`)
      continue
    }

    if (!leftBuffer.equals(rightBuffer)) {
      problems.push(`${path} differs`)
    }
  }

  if (problems.length) {
    throw new Error(`${label} drifted:\n${problems.map((problem) => `  ${problem}`).join('\n')}`)
  }
}

// The resolver reads the root tree in the workspace and dist/templates/starter in a tarball, so
// a second copy at the old location would be silently ignored and free to drift.
if (existsSync(legacyTemplateDir)) {
  const tracked = git(['ls-files', 'packages/create-app/templates']).split('\n').filter(Boolean)

  throw new Error(
    `A starter template copy exists at packages/create-app/templates but is not read by getTemplateDir().\n` +
      `Remove it; the packed copy is generated under dist/ at pack time.` +
      (tracked.length ? `\nTracked files to remove: ${tracked.length}` : ''),
  )
}

const result = spawnSync('npm', ['pack', '--dry-run', '--json'], {
  cwd: packageDir,
  encoding: 'utf8',
})

if (result.status !== 0) {
  throw new Error(`npm pack --dry-run failed:\n${result.stderr || result.stdout}`)
}

const [pack] = JSON.parse(result.stdout) as PackResult[]
const files = pack.files?.map((file) => file.path).sort() ?? []
const starterFiles = files.filter((file) => file.startsWith('dist/templates/starter/'))
const testFiles = files.filter((file) => file.includes('.test.'))

if (!starterFiles.length) {
  throw new Error('Package dry-run did not include dist/templates/starter/**')
}

if (testFiles.length) {
  throw new Error(`Package dry-run included test files: ${testFiles.join(', ')}`)
}

for (const requiredFile of [
  'LICENSE',
  'README.md',
  'src/index.ts',
  'src/index.mjs',
  'scripts/prepare-pack.ts',
  'dist/templates/starter/README.md',
  'dist/templates/starter/scripts/smoke.ts',
]) {
  if (!files.includes(requiredFile)) {
    throw new Error(`Package dry-run missing required file: ${requiredFile}`)
  }
}

// The published bin must run on a registry consumer's machine, where Bun is NOT
// guaranteed to exist. A shebang naming any runtime other than node kills
// `npm create edgecms-app` with "env: <runtime>: No such file or directory"
// (exit 127), so every bin target must carry a node shebang, be plain JavaScript
// (.mjs/.js — never a .ts source), ship inside the tarball, and actually execute
// with bun removed from PATH. This is the defect that previously made the package
// un-installable for npm-only consumers despite PUBLISHABLE_PACKAGES listing it.
function assertNodeRunnableBins(): void {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as {
    bin?: string | Record<string, string>
  }
  const entries: Array<[string, string]> =
    typeof manifest.bin === 'string'
      ? [['create-edgecms-app', manifest.bin]]
      : Object.entries(manifest.bin ?? {})

  if (entries.length === 0) {
    throw new Error('publish check: package declares no bin entry; nothing proves CLI installability.')
  }

  for (const [binName, target] of entries) {
    const rel = target.replace(/^\.\//, '')
    if (!/\.(?:m?js|cjs)$/.test(rel)) {
      throw new Error(
        `bin["${binName}"] -> ${target}: a published bin must be plain JavaScript runnable by node, ` +
          'not a TypeScript source that requires Bun/Deno at execution time.',
      )
    }
    if (!files.includes(rel)) {
      throw new Error(`bin["${binName}"] -> ${target} is not present in the packed tarball file list.`)
    }

    const firstLine = readFileSync(join(packageDir, rel), 'utf8').split('\n', 1)[0] ?? ''
    const shebang = /^#!(.*)$/.exec(firstLine)?.[1]?.trim()
    if (!shebang) {
      throw new Error(`bin["${binName}"] -> ${rel} has no shebang line; npm links it as an executable.`)
    }
    // Accept "#!/usr/bin/env node" (optionally with flags); reject env -S chains
    // and any interpreter whose presence a registry consumer is not guaranteed.
    if (!/^(\S*\/)?env\s+node(\s|$)/.test(shebang) && !/\/node(\s|$)/.test(shebang)) {
      throw new Error(
        `bin["${binName}"] -> ${rel} shebang "${firstLine}" requires a runtime npm consumers may not have. ` +
          'Published bins must use "#!/usr/bin/env node".',
      )
    }

    // Real execution proof: run the bin exactly like a stranger would — PATH
    // containing only node (no bun anywhere) — and demand the documented --help
    // output on stdout with exit code 0. Spawned via an absolute node path so the
    // check itself does not depend on node being resolvable on the stripped PATH;
    // the shebang-vs-interpreter mismatch it protects against is asserted above.
    const probe = spawnSync(
      process.execPath,
      [join(packageDir, rel), '--help'],
      {
        encoding: 'utf8',
        env: {
          PATH: dirname(process.execPath) + ':/usr/bin:/bin',
          HOME: tmpdir(),
        },
      },
    )
    if (probe.status !== 0 || !probe.stdout.includes('Usage:\n  create-edgecms-app <target-dir>')) {
      throw new Error(
        `bin["${binName}"] failed to execute under node without bun on PATH (exit=${probe.status}).\n` +
          `stdout: ${probe.stdout}\nstderr: ${probe.stderr}`,
      )
    }
  }
}

assertNodeRunnableBins()

// Drift canary for the starter's inline HTML sanitizer.
//
// The shipped template used to `import { sanitizeHtmlString } from '@edgecms/client'`. That made
// every app produced by `npm create edgecms-app` fail its own `bun run validate`, because all
// packages/* workspaces are still "private": true and absent from the registry: a generated
// project has nothing to resolve that specifier against. The template now carries a local copy at
// templates/starter/apps/admin/src/html-sanitize.ts, so the dependency is gone from the artifact.
//
// The canary's original purpose -- fail loudly if @edgecms/client is renamed or its entry points
// drift -- still belongs in this repository gate, where the package resolves fine. It reads the
// real manifest and follows the source re-export graph instead of asserting on the template, so
// it cannot pass vacuously: if the exported symbol disappears or moves, this script exits
// non-zero and the copy inside the starter must be reconciled by hand.
const CLIENT_PACKAGE_NAME = '@edgecms/client'
const CLIENT_SANITIZER_EXPORT = 'sanitizeHtmlString'

function collectReExportModules(entryFile: string): string[] {
  const seen = new Set<string>()
  const queue = [entryFile]

  while (queue.length) {
    const file = queue.shift()!
    if (seen.has(file)) continue
    seen.add(file)
    if (!existsSync(file)) continue

    const source = readFileSync(file, 'utf8')
    const specifiers = [
      // `export * from './x'` and `export { a, b } from './x'` are the only forms that make a
      // symbol reachable by a consumer of the package entry point.
      ...Array.from(source.matchAll(/export\s+\*\s+(?:as\s+\w+\s+)?from\s*['"]([^'"]+)['"]/g)),
      ...Array.from(source.matchAll(/export\s*\{[^}]*\}\s*from\s*['"]([^'"]+)['"]/g)),
    ].map((match) => match[1]!)

    for (const specifier of specifiers) {
      if (!specifier.startsWith('.')) continue
      const base = resolve(dirname(file), specifier)
      for (const candidate of [
        `${base}.ts`,
        `${base}.tsx`,
        `${base}.d.ts`,
        join(base, 'index.ts'),
        join(base, 'index.tsx'),
      ]) {
        if (existsSync(candidate)) queue.push(candidate)
      }
    }
  }

  return [...seen]
}

function declaresExportedSymbol(source: string, symbol: string): boolean {
  const escaped = symbol.replace(/[$]/g, '\\$')
  // Only a declaration of the symbol itself counts. A bare `export * from './x'` is deliberately
  // NOT accepted here: the traversal above already follows those edges to the module that declares
  // the symbol, so accepting them at the leaf is what would let this check pass vacuously.
  return [
    new RegExp(`export\\s+(?:default\\s+)?(?:declare\\s+)?(?:async\\s+)?function\\s+${escaped}\\b`),
    new RegExp(`export\\s+(?:declare\\s+)?(?:const|let|var|class|interface|type|enum)\\s+${escaped}\\b`),
    new RegExp(`export\\s*\\{[^}]*\\b${escaped}\\b[^}]*\\}`),
  ].some((pattern) => pattern.test(source))
}

function assertClientSanitizerCanary(): void {
  const clientDir = resolve(repoRoot, 'packages', 'client')
  const manifestPath = join(clientDir, 'package.json')
  const starterCopy = 'templates/starter/apps/admin/src/html-sanitize.ts'

  if (!existsSync(manifestPath)) {
    throw new Error(
      `publish check: ${CLIENT_PACKAGE_NAME} is missing (${manifestPath}).\n` +
        `The starter no longer imports it, but ${starterCopy} is a hand-maintained copy of its\n` +
        `sanitizeHtmlString rules. Either restore the package or delete the starter copy.`,
    )
  }

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    name?: string
    exports?: Record<string, unknown> | string
  }

  if (manifest.name !== CLIENT_PACKAGE_NAME) {
    throw new Error(
      `publish check: packages/client declares name "${manifest.name ?? '(none)'}", expected ` +
        `"${CLIENT_PACKAGE_NAME}". The package was renamed; reconcile ${starterCopy}.`,
    )
  }

  const rootExport = typeof manifest.exports === 'object' && manifest.exports !== null
    ? (manifest.exports as Record<string, unknown>)['.']
    : undefined
  if (!rootExport) {
    throw new Error(
      `publish check: ${CLIENT_PACKAGE_NAME} no longer exposes an "." export condition, so\n` +
        `sanitizeHtmlString is no longer reachable from the package entry point. Reconcile ${starterCopy}.`,
    )
  }

  const entrySource = join(clientDir, 'src', 'index.ts')
  if (!existsSync(entrySource)) {
    throw new Error(
      `publish check: ${CLIENT_PACKAGE_NAME} declares a "." export but src/index.ts is absent ` +
        `(${entrySource}); cannot verify the sanitizer surface. Reconcile ${starterCopy}.`,
    )
  }

  const reachable = collectReExportModules(entrySource)
  const declaring = reachable.filter((file) =>
    declaresExportedSymbol(readFileSync(file, 'utf8'), CLIENT_SANITIZER_EXPORT),
  )

  if (declaring.length === 0) {
    throw new Error(
      `publish check: ${CLIENT_PACKAGE_NAME} no longer exports "${CLIENT_SANITIZER_EXPORT}" from ` +
        `its "." entry point.\nChecked ${reachable.length} module(s) reachable from ${entrySource}:\n` +
        `${reachable.map((file) => `  ${file.replace(repoRoot + '/', '')}`).join('\n')}\n` +
        `The starter ships an independent copy at ${starterCopy}; rename it there too, or restore ` +
        `the package export, before this gate can pass.`,
    )
  }

  // When the package has been built, the published type surface must agree with the source
  // surface. dist/index.d.ts re-exports per-module .d.ts files rather than bundling them, so the
  // same reachability traversal is used -- a flat string match on the entry file would fail
  // against a correctly built package.
  const typesCondition =
    typeof rootExport === 'object'
      ? ((rootExport as Record<string, unknown>).types ?? (rootExport as Record<string, unknown>).import)
      : rootExport
  if (typeof typesCondition === 'string') {
    const typesPath = join(clientDir, typesCondition.replace(/^\.\//, ''))
    if (existsSync(typesPath)) {
      const builtModules = collectReExportModules(typesPath)
      const builtDeclarers = builtModules.filter((file) =>
        declaresExportedSymbol(readFileSync(file, 'utf8'), CLIENT_SANITIZER_EXPORT),
      )
      if (builtDeclarers.length === 0) {
        throw new Error(
          `publish check: ${CLIENT_PACKAGE_NAME} exports "${CLIENT_SANITIZER_EXPORT}" in source but not ` +
            `in its built declaration surface ${typesPath} (checked ${builtModules.length} declaration ` +
            `file(s)). Entry points have drifted; rebuild the package and reconcile ` +
            `${starterCopy} if the symbol was renamed.`,
        )
      }
    }
  }
}

assertClientSanitizerCanary()

// The tarball ships prepack output, so it has to match the root source byte for byte.
assertTreesIdentical(rootTemplateDir, packedTemplateDir, 'Packed starter template vs root source')

const leftovers = git([
  'ls-files',
  '--others',
  '--exclude-standard',
  '--',
  'packages/create-app/dist/templates',
])
  .split('\n')
  .filter(Boolean)

if (leftovers.length) {
  throw new Error(
    `Pack check left generated files that git does not ignore:\n${leftovers.map((file) => `  ${file}`).join('\n')}`,
  )
}

console.log(
  JSON.stringify(
    {
      package: `${pack.name}@${pack.version}`,
      totalFiles: files.length,
      starterFiles: starterFiles.length,
      testFiles: testFiles.length,
      packedTemplateMatchesRoot: true,
      [`${CLIENT_PACKAGE_NAME} exports ${CLIENT_SANITIZER_EXPORT}`]: true,
    },
    null,
    2,
  ),
)
