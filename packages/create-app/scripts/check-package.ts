import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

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
  'README.md',
  'src/index.ts',
  'scripts/prepare-pack.ts',
  'dist/templates/starter/README.md',
  'dist/templates/starter/scripts/smoke.ts',
]) {
  if (!files.includes(requiredFile)) {
    throw new Error(`Package dry-run missing required file: ${requiredFile}`)
  }
}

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
    },
    null,
    2,
  ),
)
