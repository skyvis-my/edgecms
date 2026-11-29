import { join } from 'node:path'
import { packageRoots, resetDist, runTsc } from '../../../scripts/build-package-lib.mjs'

const { packageRoot, repoRoot } = packageRoots(import.meta.url)
const noEmit = process.argv.includes('--noEmit')

if (!noEmit) {
  resetDist(join(packageRoot, 'dist'))
}

process.exit(
  runTsc({
    packageRoot,
    repoRoot,
    args: ['-p', 'tsconfig.json', ...(noEmit ? ['--noEmit'] : [])],
  }),
)
