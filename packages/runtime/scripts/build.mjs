/**
 * Build script for @edgecms/runtime
 *
 * Step 1: Bundle JS via Bun.build — externalises cloudflare:workers and node:*
 * Step 2: Emit real declarations with tsc from a generated tsconfig in a temp dir
 * Step 3: Rewrite the workspace alias specifiers (edgecms-api/*, @/*, @edgecms/*) that
 *         tsc copies verbatim from source into relative ones, so dist resolves for a
 *         consumer that has none of this monorepo.
 *
 * External markers (not bundled; provided by Worker runtime):
 *   - cloudflare:workers   → Worker runtime
 *   - node:*               → nodejs_compat compatibility flag
 */
import { existsSync, rmSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, cpSync, symlinkSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const repoRoot = dirname(dirname(packageRoot))
const apiSrc = join(repoRoot, 'apps', 'api', 'src')
const distDir = join(packageRoot, 'dist')
const typesDir = join(distDir, 'types')
const noEmit = process.argv.includes('--noEmit')

// No pin allow-list: every tsc diagnostic fails the build, so a new type defect can
// never be absorbed silently the way the old TS6059 filter (or the TS2742 pins) did.
// The owning defects were fixed in apps/api/src/ai/providers/{gemini,qwen}.ts and
// apps/api/src/tenants/with-tenant-bindings.ts.

function cleanupStrayDeclarations() {
  for (const dir of [
    apiSrc,
    join(repoRoot, 'packages', 'schemas', 'src'),
    join(repoRoot, 'packages', 'plugin-sdk', 'src'),
  ]) {
    if (!existsSync(dir)) continue
    const files = readdirSync(dir, { recursive: true })
    for (const file of files) {
      if (typeof file === 'string' && file.endsWith('.d.ts')) {
        rmSync(join(dir, file), { force: true })
      }
    }
  }
}

// --- Step 1: Bundle JS (Bun-only step, skip for --noEmit / typecheck) ---
if (!noEmit) {
  if (typeof Bun === 'undefined') {
    console.error('Bun is required to bundle the runtime entry. Run this script with `bun`.')
    process.exit(1)
  }
  if (existsSync(distDir)) rmSync(distDir, { force: true, recursive: true })
  mkdirSync(distDir, { recursive: true })

  const result = await Bun.build({
    entrypoints: [join(apiSrc, 'app.ts')],
    target: 'browser',
    format: 'esm',
    splitting: false,
    minify: true,
    naming: 'app.js',
    outdir: distDir,
    external: [
      'cloudflare:workers',
      'cloudflare:sockets',
      'node:*',
      '__STATIC_CONTENT_MANIFEST',
    ],
    plugins: [
      {
        name: 'cf-workers-shim',
        setup(build) {
          build.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
            path: 'cloudflare:workers',
            namespace: 'cf-workers-shim',
          }))
          build.onLoad({ filter: /.*/, namespace: 'cf-workers-shim' }, () => ({
            contents: `
              export const env = globalThis?.process?.env ?? {}
              export default { env }
            `,
            loader: 'js',
          }))
        },
      },
      {
        name: 'workspace-package-resolver',
        setup(build) {
          // Resolve @edgecms/schemas to packages/schemas/src
          build.onResolve({ filter: /^@edgecms\/schemas/ }, (args) => {
            const schemasDir = join(repoRoot, 'packages', 'schemas', 'src')
            const suffix = args.path.replace('@edgecms/schemas', '')
            const resolved = suffix
              ? join(schemasDir, suffix.replace(/^\//, '') + '.ts')
              : join(schemasDir, 'index.ts')
            return { path: resolved }
          })
          // Resolve @edgecms/plugin-sdk to packages/plugin-sdk/src
          build.onResolve({ filter: /^@edgecms\/plugin-sdk/ }, (args) => {
            const pluginSdkDir = join(repoRoot, 'packages', 'plugin-sdk', 'src')
            const suffix = args.path.replace('@edgecms/plugin-sdk', '')
            const resolved = suffix
              ? join(pluginSdkDir, suffix.replace(/^\//, '') + '.ts')
              : join(pluginSdkDir, 'index.ts')
            return { path: resolved }
          })
        },
      },
    ],
  })

  if (!result.success) {
    console.error('JS bundle failed:')
    for (const log of result.logs) console.error(log)
    process.exit(1)
  }

  // Write bootstrap.js re-export entry sharing the app.js bundle to eliminate duplication
  writeFileSync(
    join(distDir, 'bootstrap.js'),
    `// @edgecms/runtime - bootstrap re-export entry
export {
  bootstrapApp,
  parsePluginHookTimeoutMs,
  ensureWorkerBootstrapped,
  resetWorkerBootstrapStateForTests,
} from './app.js'
`,
  )

  // Write the index.js re-export entry
  writeFileSync(
    join(distDir, 'index.js'),
    `// @edgecms/runtime - bundled entry point
export * from './app.js'
`,
  )
}

// --- Step 2: Emit type declarations ---
const packageTsconfig = JSON.parse(readFileSync(join(packageRoot, 'tsconfig.json'), 'utf8'))
const aliasMap = buildAliasMap(packageTsconfig.compilerOptions.paths ?? {}, packageRoot)

const tempRoot = mkdtempSync(join(tmpdir(), 'edgecms-runtime-build-'))
try {
  // tsc resolves `types` entries relative to the config file, so the temp config needs
  // this package's own install tree next to it.
  symlinkNodeModules()

  const generatedTsconfig = {
    extends: join(packageRoot, 'tsconfig.json'),
    compilerOptions: {
      // rootDir spans the repo because the public surface re-exports apps/api and
      // packages/* sources; a package-local rootDir is what produced TS6059 before.
      rootDir: repoRoot,
      outDir: noEmit ? join(tempRoot, 'out-unused') : join(tempRoot, 'out'),
      baseUrl: packageRoot,
      noEmit,
      noEmitOnError: false,
    },
    include: [join(packageRoot, 'src', 'index.ts')],
    exclude: [],
  }

  const generatedTsconfigPath = join(tempRoot, 'tsconfig.json')
  writeFileSync(generatedTsconfigPath, JSON.stringify(generatedTsconfig, null, 2))

  cleanupStrayDeclarations()

  const localTsc = [
    join(packageRoot, 'node_modules', '.bin', 'tsc'),
    join(repoRoot, 'node_modules', '.bin', 'tsc'),
  ].find((f) => existsSync(f))

  const tscArgs = ['-p', generatedTsconfigPath]
  const candidates = localTsc
    ? [{ command: localTsc, args: tscArgs }]
    : [
        { command: 'bunx', args: ['tsc', ...tscArgs] },
        { command: join(process.env.HOME ?? '', '.bun', 'bin', 'bunx'), args: ['tsc', ...tscArgs] },
      ]

  let ran = false
  for (const candidate of candidates) {
    const result = spawnSync(candidate.command, candidate.args, {
      cwd: tempRoot,
      encoding: 'utf8',
      env: { ...process.env },
    })
    if (result.error?.code === 'ENOENT') continue
    ran = true
    const verdict = classifyTscOutput(result.stdout || '', result.stderr || '', result.status ?? 1)
    if (!verdict.ok) {
      process.exitCode = verdict.exitCode
      break
    }
    break
  }
  if (!ran) {
    console.error('Unable to find tsc. Install dependencies or ensure bunx is available.')
    process.exitCode = 1
  }

  if (process.exitCode) {
    // fall through to finally for temp cleanup, then exit with tsc's code
  } else if (noEmit) {
    console.log('runtime declarations typechecked (no files written)')
  } else {
    process.exitCode = shipDeclarations()
  }
} finally {
  rmSync(tempRoot, { force: true, recursive: true })
  cleanupStrayDeclarations()
}

/** Moves the emitted tree into dist/types and rewrites workspace alias specifiers. */
function shipDeclarations() {
  const emittedRoot = join(tempRoot, 'out')
  if (!existsSync(emittedRoot)) {
    console.error('tsc reported no errors but emitted no declarations')
    return 1
  }
  if (existsSync(typesDir)) rmSync(typesDir, { force: true, recursive: true })
  mkdirSync(typesDir, { recursive: true })
  cpSync(emittedRoot, typesDir, { recursive: true })

  const entryModule = moduleToShippedPath(join(packageRoot, 'src', 'index.ts'))
  if (!entryModule) {
    console.error('build failed: entry declaration missing from emitted tree (src/index.ts)')
    return 1
  }

  const shippedFiles = collectFiles(typesDir, '.d.ts')
  let rewritten = 0
  const missed = []
  const external = new Set()
  for (const file of shippedFiles) {
    const outcome = rewriteFile(file, typesDir)
    rewritten += outcome.rewritten
    missed.push(...outcome.missed)
    for (const name of outcome.external) external.add(name)
  }

  if (missed.length > 0) {
    console.error(`build failed: ${missed.length} workspace alias specifier(s) could not be rewritten`)
    for (const item of missed.slice(0, 20)) {
      console.error(`  ${item.file}: ${item.specifier}`)
    }
    return 1
  }

  const entryRelative = relative(typesDir, entryModule).split(sep).join('/').replace(/\.d\.ts$/, '')
  writeFileSync(
    join(distDir, 'index.d.ts'),
    `// Generated by scripts/build.mjs - entry point into the shipped declaration tree.\nexport * from './types/${entryRelative}'\n`,
  )

  console.log(
    `Built: ${relative(repoRoot, distDir)}/ (index.js, app.js, bootstrap.js, index.d.ts, types/ ` +
      `${shippedFiles.length} declaration files, ${rewritten} alias specifiers rewritten)`,
  )
  console.log(`typeDependencies=${[...external].sort().join(' ') || 'none'}`)
  return 0
}

function symlinkNodeModules() {
  const installed = join(packageRoot, 'node_modules')
  if (!existsSync(installed)) return
  const link = join(tempRoot, 'node_modules')
  if (existsSync(link)) return
  try {
    symlinkSync(installed, link, 'dir')
  } catch {
    console.warn(`WARN node_modules_link_failed path=${link}`)
  }
}

function buildAliasMap(paths, baseDir) {
  const exact = new Map()
  const wildcard = []
  for (const [pattern, targets] of Object.entries(paths)) {
    if (!Array.isArray(targets) || targets.length === 0) continue
    if (pattern.endsWith('*')) {
      wildcard.push({
        prefix: pattern.slice(0, -1),
        root: resolve(baseDir, targets[0].endsWith('*') ? targets[0].slice(0, -1) : targets[0]),
      })
    } else {
      exact.set(pattern, resolve(baseDir, targets[0]))
    }
  }
  wildcard.sort((a, b) => b.prefix.length - a.prefix.length)
  return { exact, wildcard }
}

function resolveAlias(specifier) {
  const exactHit = aliasMap.exact.get(specifier)
  if (exactHit) return exactHit
  for (const entry of aliasMap.wildcard) {
    if (specifier.startsWith(entry.prefix)) {
      return join(entry.root, specifier.slice(entry.prefix.length))
    }
  }
  return null
}

function sourceFileFor(modulePath) {
  const candidates = [
    modulePath,
    `${modulePath}.ts`,
    `${modulePath}.tsx`,
    `${modulePath}.d.ts`,
    join(modulePath, 'index.ts'),
  ]
  return candidates.find((candidate) => existsSync(candidate) && !candidate.endsWith(sep)) ?? null
}

/** Maps a source module path to its location inside dist/types (null when not emitted). */
function moduleToShippedPath(modulePath) {
  const sourceFile = sourceFileFor(modulePath)
  if (!sourceFile) return null
  const repoRelative = relative(repoRoot, sourceFile).split(sep).join('/')
  const declName = repoRelative.endsWith('.d.ts') ? repoRelative : repoRelative.replace(/\.tsx?$/, '.d.ts')
  const shipped = join(typesDir, declName)
  return existsSync(shipped) ? shipped : null
}

function collectFiles(root, extension) {
  const out = []
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    const fullPath = join(entry.parentPath ?? root, entry.name)
    if (entry.isFile() && fullPath.endsWith(extension)) out.push(fullPath)
  }
  return out
}

function rewriteFile(file, shippedRoot) {
  const fromRe = /(\bfrom\s*)(['"])([^'"]+)\2/g
  const importCallRe = /(\bimport\(\s*)(['"])([^'"]+)\2(\s*\))/g
  const text = readFileSync(file, 'utf8')
  const missed = []
  const external = new Set()
  let rewritten = 0
  const replace = (...args) => {
    const [match, head, quote, specifier] = args
    const tail = typeof args[4] === 'string' ? args[4] : ''
    const offset = args[args.length - 2]
    // A specifier inside a doc comment is prose (the entry header carries a usage example),
    // not an import a consumer has to resolve.
    const lineStart = text.lastIndexOf('\n', offset - 1) + 1
    if (/^\s*(\*|\/\/)/.test(text.slice(lineStart, offset))) return match
    if (specifier.startsWith('.') || specifier.startsWith('/')) return match
    const aliasTarget = resolveAlias(specifier)
    if (aliasTarget) {
      const shipped = moduleToShippedPath(aliasTarget)
      if (shipped) {
        rewritten += 1
        const rel = relative(dirname(file), shipped).split(sep).join('/').replace(/\.d\.ts$/, '')
        const spec = rel.startsWith('.') ? rel : `./${rel}`
        return `${head}${quote}${spec}${quote}${tail}`
      }
      missed.push({ specifier, file: relative(shippedRoot, file) })
      return match
    }
    if (isWorkspaceSpecifier(specifier)) {
      missed.push({ specifier, file: relative(shippedRoot, file) })
      return match
    }
    external.add(packageNameOf(specifier))
    return match
  }
  const next = text.replace(fromRe, replace).replace(importCallRe, replace)
  if (next !== text) writeFileSync(file, next)
  return { rewritten, missed, external: [...external] }
}

function packageNameOf(specifier) {
  const segments = specifier.split('/')
  return specifier.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0]
}

// `edgecms-api/*` is a private workspace app and `@/`, `@edgecms/*` resolve only through
// this repo's tsconfig; none of them can exist in a customer's install.
function isWorkspaceSpecifier(specifier) {
  return (
    specifier === 'edgecms-api' ||
    specifier.startsWith('edgecms-api/') ||
    specifier.startsWith('@/') ||
    specifier.startsWith('@edgecms/')
  )
}

function classifyTscOutput(stdout, stderr, failExit) {
  const output = `${stdout}${stderr}`
  const errors = []
  for (const line of output.split('\n')) {
    const match = /^(.+?)\((\d+),(\d+)\):\s+error\s+(TS\d+):/.exec(line)
    if (match) errors.push({ file: match[1], code: match[4] })
  }
  if (errors.length === 0) {
    if (output.trim()) {
      process.stderr.write(output)
      return { ok: failExit === 0, exitCode: failExit || 1 }
    }
    return { ok: true, exitCode: 0 }
  }
  // Every diagnostic is unpinned now: any tsc error fails the build, loudly.
  process.stderr.write(output)
  const codes = [...new Set(errors.map((error) => error.code))].join(', ')
  console.error(`tsc failed with ${errors.length} unpinned error(s): ${codes}`)
  console.error('no PINNED_ERRORS list exists; fix the cited source file instead of re-adding one')
  return { ok: false, exitCode: failExit || 1 }
}
