import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { bundleWithBun, packageRoots, resetDist, runTsc } from '../../../scripts/build-package-lib.mjs'

const { packageRoot, repoRoot } = packageRoots(import.meta.url)
const distDir = join(packageRoot, 'dist')

resetDist(distDir, { mkdir: true })

await bundleWithBun({
  packageRoot,
  entrypoints: [join(packageRoot, 'src', 'index.ts')],
  outdir: distDir,
  target: 'node',
})

const outFile = join(distDir, 'index.js')
let code = readFileSync(outFile, 'utf8')
if (!code.startsWith('#!/usr/bin/env node')) {
  if (code.startsWith('#!')) {
    code = code.replace(/^#![^\n]+/, '#!/usr/bin/env node')
  } else {
    code = `#!/usr/bin/env node\n${code}`
  }
  writeFileSync(outFile, code, 'utf8')
}
chmodSync(outFile, 0o755)

const tsconfigBuildPath = join(packageRoot, 'tsconfig.build.json')
writeFileSync(
  tsconfigBuildPath,
  JSON.stringify(
    {
      extends: './tsconfig.json',
      compilerOptions: {
        noEmit: false,
        declaration: true,
        emitDeclarationOnly: true,
        outDir: 'dist',
      },
      include: ['src/index.ts'],
    },
    null,
    2,
  ),
)

let declarationStatus = 1
try {
  declarationStatus = runTsc({ packageRoot, repoRoot, args: ['-p', tsconfigBuildPath], retry: true })
} finally {
  rmSync(tsconfigBuildPath, { force: true })
}

if (declarationStatus !== 0) {
  console.error('Declaration emit failed with tsc')
  process.exit(1)
}

const dtsFile = join(distDir, 'index.d.ts')
if (existsSync(dtsFile)) {
  let dtsContent = readFileSync(dtsFile, 'utf8')
  if (dtsContent.startsWith('#!')) {
    dtsContent = dtsContent.replace(/^#![^\n]*\n?/, '')
    writeFileSync(dtsFile, dtsContent, 'utf8')
  }
}

const repoTemplateDir = join(repoRoot, 'templates', 'starter')
const bundledTemplateDir = join(packageRoot, 'templates', 'starter')
if (existsSync(repoTemplateDir) && !existsSync(bundledTemplateDir)) {
  const prepScript = join(packageRoot, 'scripts', 'prepare-pack.ts')
  if (existsSync(prepScript)) {
    spawnSync('bun', [prepScript], { cwd: packageRoot, stdio: 'inherit' })
  }
}

console.log('Build complete: dist/index.js and dist/index.d.ts')
