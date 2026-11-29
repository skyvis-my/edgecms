import {
  loadPackage,
  readPackageFile,
  requireDistSurface,
  requireFiles,
  requirePublishable,
  requireTarballManifest,
} from '../../../scripts/check-package-lib.mjs'

const { packageRoot, packageJson } = loadPackage(import.meta.url)

const requiredFiles = ['dist/index.js', 'dist/index.d.ts', 'README.md']

requireFiles(packageRoot, requiredFiles)
requirePublishable(packageJson)
requireDistSurface(packageJson)

// Ensure the index.d.ts re-exports the App type (Eden contract preserved)
const indexDts = readPackageFile(packageRoot, 'dist/index.d.ts')
if (!indexDts.includes('App') && !indexDts.includes('createApp')) {
  throw new Error('dist/index.d.ts must export App type and createApp (Eden contract check).')
}

// Ensure the dist does not embed workspace alias paths that would break external consumers
const indexJs = readPackageFile(packageRoot, 'dist/index.js')
if (indexJs.includes('edgecms-api/src/') || indexJs.includes("from '@/")) {
  throw new Error('dist/index.js must not contain unresolved workspace alias paths.')
}

requireTarballManifest(packageRoot, requiredFiles)

console.log('runtime package checks passed')
