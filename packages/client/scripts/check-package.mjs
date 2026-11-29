import { join } from 'node:path'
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

const requiredFiles = ['dist/index.js', 'dist/index.d.ts', 'dist/react.js', 'dist/react.d.ts', 'README.md']

requireFiles(packageRoot, requiredFiles)
requirePublishable(packageJson)
requireDependencyFree(packageJson, 'EdgeCMS Client must remain zero-dependency (dependencies must be empty).')
requireDistSurface(packageJson)
requireSourceFreeOf(
  packageRoot,
  ['apps/api', '@/', '@edgecms/api', '@edgecms/runtime'],
  'Client package must not import API runtime or backend modules.',
)

// Verify that dist/index.js can be imported cleanly
await import(join(packageRoot, 'dist/index.js'))
await import(join(packageRoot, 'dist/react.js'))

requireTarballManifest(packageRoot, requiredFiles)

console.log('client package checks passed')
