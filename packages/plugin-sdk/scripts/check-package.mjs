import {
  loadPackage,
  requireDependencyFree,
  requireDistSurface,
  requireFiles,
  requirePublishable,
  requireSourceFreeOf,
  requireTarballManifest,
} from '../../../scripts/check-package-lib.mjs'

const { packageRoot, packageJson } = loadPackage(import.meta.url)

const requiredFiles = ['dist/index.js', 'dist/index.d.ts', 'README.md']

requireFiles(packageRoot, requiredFiles)
requirePublishable(packageJson)
requireDependencyFree(packageJson, 'Plugin SDK must remain dependency-free.')
requireDistSurface(packageJson)
requireSourceFreeOf(
  packageRoot,
  ['apps/api', '@/', '@edgecms/api'],
  'Plugin SDK must not import API runtime modules.',
)

requireTarballManifest(packageRoot, requiredFiles)

console.log('plugin-sdk package checks passed')
