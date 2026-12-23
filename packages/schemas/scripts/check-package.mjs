import {
  loadPackage,
  requireExactExports,
  requireFiles,
  requirePublishable,
  requireTarballManifest,
} from '../../../scripts/check-package-lib.mjs'

const { packageRoot, packageJson } = loadPackage(import.meta.url)

const requiredFiles = ['src/index.ts', 'src/commands.ts', 'src/editor.ts', 'src/editor-fields.ts', 'README.md']

requireFiles(packageRoot, requiredFiles)
requirePublishable(packageJson)
requireExactExports(packageJson, {
  '.': './src/index.ts',
  './commands': './src/commands.ts',
  './editor': './src/editor.ts',
})

// Schemas ship raw TypeScript, so the tarball keeps src/ and only excludes suites.
requireTarballManifest(packageRoot, requiredFiles, {
  testMatchers: ['__tests__/', '.test.'],
  allowSourceFiles: true,
})

console.log('schemas package checks passed')
