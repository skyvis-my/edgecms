import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DIST_TYPES = './dist/index.d.ts'
const DIST_JS = './dist/index.js'

export function loadPackage(scriptUrl) {
  const packageRoot = dirname(dirname(fileURLToPath(scriptUrl)))
  return {
    packageRoot,
    packageJson: JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')),
  }
}

export function readPackageFile(packageRoot, relativePath) {
  return readFileSync(join(packageRoot, relativePath), 'utf8')
}

export function requireFiles(packageRoot, requiredFiles) {
  const missingFiles = requiredFiles.filter((file) => !existsSync(join(packageRoot, file)))
  if (missingFiles.length > 0) {
    throw new Error(`Missing package files: ${missingFiles.join(', ')}`)
  }
}

export function requirePublishable(packageJson) {
  if (packageJson.private === true) {
    throw new Error('Publishable package must not set private: true.')
  }

  if (packageJson.publishConfig?.access !== 'public') {
    throw new Error('publishConfig.access must be public.')
  }
}

export function requireDependencyFree(packageJson, failureMessage) {
  if (packageJson.dependencies && Object.keys(packageJson.dependencies).length > 0) {
    throw new Error(failureMessage)
  }
}

export function requireDistSurface(packageJson) {
  if (packageJson.types !== DIST_TYPES) {
    throw new Error('Package types must point to ./dist/index.d.ts.')
  }

  const rootExport = packageJson.exports?.['.']
  if (rootExport?.import !== DIST_JS || rootExport?.types !== DIST_TYPES) {
    throw new Error('Root export must point to dist JS and declaration files.')
  }
}

export function requireExactExports(packageJson, expectedExports) {
  for (const [name, target] of Object.entries(expectedExports)) {
    const label = name === '.' ? 'Root' : name
    if (packageJson.exports?.[name] !== target) {
      throw new Error(`${label} export must point to ${target}.`)
    }
  }
}

export function requireSourceFreeOf(packageRoot, forbiddenSpecifiers, failureMessage) {
  const source = readPackageFile(packageRoot, 'src/index.ts')
  if (forbiddenSpecifiers.some((specifier) => source.includes(specifier))) {
    throw new Error(failureMessage)
  }
}

// Qualify package tarball manifest via npm pack --dry-run
export function requireTarballManifest(packageRoot, requiredFiles, options = {}) {
  const { testMatchers = ['.test.'], allowSourceFiles = false } = options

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

  const testFiles = packedFiles.filter((file) => testMatchers.some((matcher) => file.includes(matcher)))
  if (testFiles.length > 0) {
    throw new Error(`Tarball manifest included test files: ${testFiles.join(', ')}`)
  }

  if (!allowSourceFiles) {
    const srcFiles = packedFiles.filter((file) => file.startsWith('src/'))
    if (srcFiles.length > 0) {
      throw new Error(`Tarball manifest included source files: ${srcFiles.join(', ')}`)
    }
  }
}
