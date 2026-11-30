import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const packageJson = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))

const requiredFiles = [
  'dist/index.js',
  'dist/index.d.ts',
  'README.md',
]
const missingFiles = requiredFiles.filter((file) => !existsSync(join(packageRoot, file)))

if (missingFiles.length > 0) {
  throw new Error(`Missing package files: ${missingFiles.join(', ')}`)
}

if (packageJson.private !== true) {
  throw new Error('Package must stay private until publish approval.')
}

if (packageJson.types !== './dist/index.d.ts') {
  throw new Error('Package types must point to ./dist/index.d.ts.')
}

const rootExport = packageJson.exports?.['.']
if (rootExport?.import !== './dist/index.js' || rootExport?.types !== './dist/index.d.ts') {
  throw new Error('Root export must point to dist JS and declaration files.')
}

// --- Declaration artifact must be a real build product, not a copy of the source ---
const srcEntry = readFileSync(join(packageRoot, 'src', 'index.ts'), 'utf8')
const indexDts = readFileSync(join(packageRoot, 'dist', 'index.d.ts'), 'utf8')
if (indexDts === srcEntry) {
  throw new Error(
    'dist/index.d.ts is byte-identical to src/index.ts: the declarations were copied, not emitted.',
  )
}

const declarationFiles = walk(join(packageRoot, 'dist'), '.d.ts')
if (declarationFiles.length === 0) {
  throw new Error('dist/ contains no declaration files.')
}

const declared = new Set([
  ...Object.keys(packageJson.dependencies ?? {}),
  ...Object.keys(packageJson.peerDependencies ?? {}),
])

const workspaceAliasViolations = []
const undeclared = new Map()
const brokenRelativeEdges = []

for (const file of declarationFiles) {
  const body = stripComments(readFileSync(file, 'utf8'))
  for (const specifier of specifiersIn(body)) {
    if (specifier.startsWith('.') || specifier.startsWith('/')) {
      if (!resolvesInsideDist(file, specifier, join(packageRoot, 'dist'))) {
        brokenRelativeEdges.push(`${relative(packageRoot, file)} -> ${specifier}`)
      }
      continue
    }
    // `edgecms-api` is a private workspace app and `@/` + `@edgecms/*` only resolve through
    // this repo's tsconfig, so any of them in the tarball is an unresolvable import.
    if (
      specifier === 'edgecms-api' ||
      specifier.startsWith('edgecms-api/') ||
      specifier.startsWith('@/') ||
      specifier.startsWith('@edgecms/')
    ) {
      workspaceAliasViolations.push(`${relative(packageRoot, file)} -> ${specifier}`)
      continue
    }
    const name = packageNameOf(specifier)
    if (!declared.has(name)) undeclared.set(name, (undeclared.get(name) ?? 0) + 1)
  }
}

if (workspaceAliasViolations.length > 0) {
  throw new Error(
    `dist declarations contain unresolvable workspace aliases:\n  ${workspaceAliasViolations.slice(0, 20).join('\n  ')}`,
  )
}

if (brokenRelativeEdges.length > 0) {
  throw new Error(
    `dist declarations reference missing files (stale build?):\n  ${brokenRelativeEdges.slice(0, 20).join('\n  ')}`,
  )
}

if (undeclared.size > 0) {
  const list = [...undeclared].map(([name, count]) => `${name} x${count}`).join(', ')
  throw new Error(
    `dist declarations import undeclared packages: ${list}. ` +
      'Add them to package.json dependencies, or fix the emitting source so declarations stop referencing unresolvable module specifiers.',
  )
}

// Entry must still expose the Eden-facing surface.
const entryTarget = resolveEntryTarget(indexDts)
if (!entryTarget || !existsSync(entryTarget)) {
  throw new Error(`dist/index.d.ts must re-export the emitted entry declaration (found: ${indexDts.trim().split('\n').pop()})`)
}
const entryBody = readFileSync(entryTarget, 'utf8')
for (const symbol of ['createApp', 'App', 'bootstrapApp', 'Env']) {
  if (!new RegExp(`\\b${symbol}\\b`).test(entryBody)) {
    throw new Error(`Entry declaration must export ${symbol} (Eden contract check).`)
  }
}

// Ensure the dist does not embed workspace alias paths that would break external consumers
const indexJs = readFileSync(join(packageRoot, 'dist', 'index.js'), 'utf8')
if (indexJs.includes('edgecms-api/src/') || indexJs.includes("from '@/")) {
  throw new Error('dist/index.js must not contain unresolved workspace alias paths.')
}

// Qualify package tarball manifest via npm pack --dry-run
const packResult = spawnSync('npm', ['pack', '--dry-run', '--json'], {
  cwd: packageRoot,
  encoding: 'utf8',
})

if (packResult.status !== 0) {
  throw new Error(`npm pack --dry-run failed:\n${packResult.stderr || packResult.stdout}`)
}

const jsonStartIndex = packResult.stdout.indexOf('[')
if (jsonStartIndex === -1) {
  throw new Error(`npm pack --dry-run did not output JSON array:\n${packResult.stdout}`)
}
const [pack] = JSON.parse(packResult.stdout.slice(jsonStartIndex))
const packedFiles = pack.files?.map((file) => file.path) ?? []
for (const required of requiredFiles) {
  if (!packedFiles.includes(required)) {
    throw new Error(`Tarball manifest missing required file: ${required}`)
  }
}

const testFiles = packedFiles.filter((file) => file.includes('.test.'))
if (testFiles.length > 0) {
  throw new Error(`Tarball manifest included test files: ${testFiles.join(', ')}`)
}

const srcFiles = packedFiles.filter((file) => file.startsWith('src/'))
if (srcFiles.length > 0) {
  throw new Error(`Tarball manifest included source files: ${srcFiles.join(', ')}`)
}

console.log(`runtime package checks passed (${declarationFiles.length} declaration files verified)`)

function walk(root, extension) {
  const out = []
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    const fullPath = join(entry.parentPath ?? root, entry.name)
    if (entry.isFile() && fullPath.endsWith(extension)) out.push(fullPath)
  }
  return out
}

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

function specifiersIn(text) {
  const found = []
  const patterns = [/\bfrom\s*(['"])([^'"]+)\1/g, /\bimport\(\s*(['"])([^'"]+)\1\s*\)/g]
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) found.push(match[2])
  }
  return found
}

function packageNameOf(specifier) {
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

function resolvesInsideDist(fromFile, specifier, distRoot) {
  const base = resolve(dirname(fromFile), specifier)
  const candidates = [
    `${base}.d.ts`,
    `${base}.ts`,
    `${base}.js`,
    join(base, 'index.d.ts'),
    `${base.replace(/\.js$/, '')}.d.ts`,
  ]
  if (!candidates.some((candidate) => existsSync(candidate))) return false
  return !base.startsWith(distRoot + sep) && base !== distRoot ? false : true
}

function resolveEntryTarget(entryText) {
  const match = /export \* from ['"]([^'"]+)['"]/.exec(entryText)
  if (!match) return null
  const base = resolve(join(packageRoot, 'dist'), match[1])
  return [`${base}.d.ts`, base].find((candidate) => existsSync(candidate)) ?? null
}
