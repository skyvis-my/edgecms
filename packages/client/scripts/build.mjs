import { join } from 'node:path'
import { bundleWithBun, packageRoots, resetDist, runTsc } from '../../../scripts/build-package-lib.mjs'

const { packageRoot, repoRoot } = packageRoots(import.meta.url)
const distDir = join(packageRoot, 'dist')
const noEmit = process.argv.includes('--noEmit')

if (!noEmit) {
  resetDist(distDir)

  await bundleWithBun({
    packageRoot,
    entrypoints: [join(packageRoot, 'src', 'index.ts'), join(packageRoot, 'src', 'react.tsx')],
    outdir: distDir,
    target: 'browser',
    external: ['react', 'react-dom', 'react/*'],
    minify: true,
    failureMessage: 'Client bundle failed:',
  })
}

process.exit(
  runTsc({
    packageRoot,
    repoRoot,
    args: ['-p', 'tsconfig.json', ...(noEmit ? ['--noEmit'] : ['--emitDeclarationOnly'])],
  }),
)
