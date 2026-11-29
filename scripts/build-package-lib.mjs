import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

function homeBunBin() {
  return join(process.env.HOME ?? '', '.bun', 'bin')
}

export function packageRoots(scriptUrl) {
  const packageRoot = dirname(dirname(fileURLToPath(scriptUrl)))
  return { packageRoot, repoRoot: dirname(dirname(packageRoot)) }
}

export function resetDist(distDir, { mkdir = false } = {}) {
  rmSync(distDir, { force: true, recursive: true })
  if (mkdir) {
    mkdirSync(distDir, { recursive: true })
  }
}

export async function bundleWithBun(spec) {
  const {
    packageRoot,
    entrypoints,
    outdir,
    target,
    format = 'esm',
    minify = false,
    external = [],
    splitting = false,
    sourcemap = 'none',
    failureMessage = 'Bundle failed:',
  } = spec

  if (typeof globalThis.Bun !== 'undefined') {
    const bundleResult = await Bun.build({
      entrypoints,
      outdir,
      target,
      format,
      splitting,
      minify,
      sourcemap,
      ...(external.length > 0 ? { external } : {}),
    })

    if (!bundleResult.success) {
      console.error(failureMessage)
      for (const log of bundleResult.logs) console.error(log)
      process.exit(1)
    }
    return
  }

  const cliArgs = [
    'build',
    ...entrypoints,
    '--outdir',
    outdir,
    '--target',
    target,
    '--format',
    format,
    `--sourcemap=${sourcemap}`,
  ]
  if (minify) cliArgs.push('--minify')
  for (const dependency of external) cliArgs.push('--external', dependency)

  for (const command of ['bun', join(homeBunBin(), 'bun')]) {
    const result = spawnSync(command, cliArgs, { cwd: packageRoot, stdio: 'inherit' })
    if (result.status === 0) return
  }

  console.error('Failed to bundle with bun')
  process.exit(1)
}

// retry=false stops at the first executable candidate, so its exit status wins.
export function runTsc({ packageRoot, repoRoot, args, retry = false }) {
  const localTsc = [
    join(packageRoot, 'node_modules', '.bin', 'tsc'),
    join(repoRoot, 'node_modules', '.bin', 'tsc'),
  ].find((candidate) => existsSync(candidate))

  const candidates = localTsc
    ? [{ command: localTsc, args }]
    : [
        { command: 'bunx', args: ['tsc', ...args] },
        { command: join(homeBunBin(), 'bunx'), args: ['tsc', ...args] },
      ]

  const env = {
    ...process.env,
    PATH: [homeBunBin(), process.env.PATH ?? ''].join(delimiter),
  }

  let ran = false
  let status = 1
  for (const candidate of candidates) {
    const result = spawnSync(candidate.command, candidate.args, {
      cwd: packageRoot,
      env,
      stdio: 'inherit',
    })

    if (result.error?.code === 'ENOENT') {
      continue
    }

    ran = true
    status = result.status ?? 1
    if (status === 0 || !retry) {
      return status
    }
  }

  if (!ran) {
    throw new Error('Unable to find tsc. Install dependencies or make bunx available.')
  }
  return status
}
