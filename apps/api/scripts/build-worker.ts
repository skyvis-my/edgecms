import { mock } from 'bun:test'
mock.module('cloudflare:workers', () => ({ env: {} }))
import { aot } from 'elysia/plugin/aot/bun'

/**
 * Hard bundle-size gate for the deployed worker.
 * Cloudflare Workers limits: 10 MiB compressed on paid, 5 MiB on free. We gate
 * on RAW size with a 5 MiB ceiling (safe for both plans) and warn at 3 MiB so
 * growth is caught well before the deploy-time limit. Size is always printed.
 */
export const BUNDLE_WARN_BYTES = 3 * 1024 * 1024
export const BUNDLE_MAX_BYTES = 5 * 1024 * 1024

export type BundleSizeStatus = 'ok' | 'warn' | 'fail'

export function evaluateBundleSize(bytes: number): BundleSizeStatus {
  if (!Number.isFinite(bytes) || bytes < 0) return 'fail'
  if (bytes > BUNDLE_MAX_BYTES) return 'fail'
  if (bytes >= BUNDLE_WARN_BYTES) return 'warn'
  return 'ok'
}

export function formatBundleSize(bytes: number): string {
  return `${bytes} bytes (${(bytes / (1024 * 1024)).toFixed(2)} MiB)`
}

// The browser target alone selects the JS password fallback. Better Auth
// provides the same scrypt parameters and hash format for workerd. Preserve
// that import for nodejs_compat instead of Bun's browser crypto shim.
// node:async_hooks needs the same treatment: relations.resolver instantiates
// AsyncLocalStorage at module scope, and Bun's browser target otherwise
// stubs the module to an empty object (deploy validation then fails with
// "AsyncLocalStorage is not a constructor" before the worker can boot).
export const workerRuntimeOptions = {
  conditions: ['workerd'],
  plugins: [{
    name: 'workerd-native-crypto',
    setup(build) {
      build.onResolve({ filter: /^node:(crypto|async_hooks)$/ }, (args) => ({
        path: args.path,
        external: true,
      }))
    },
  } satisfies Bun.BunPlugin],
}

async function buildWorker(): Promise<void> {
  console.log('Building API Worker with Elysia AOT for Cloudflare Workers (workerd)...')

  const result = await Bun.build({
    entrypoints: ['./src/main.ts'],
    outdir: './dist',
    naming: 'worker.js',
    target: 'browser',
    format: 'esm',
    minify: true,
    external: ['cloudflare:workers'],
    conditions: workerRuntimeOptions.conditions,
    plugins: [...workerRuntimeOptions.plugins, aot('./src/main.ts', { target: 'workerd' })],
  })

  if (!result.success) {
    for (const log of result.logs) {
      console.error(log)
    }
    process.exit(1)
  }

  const output = result.outputs.find((o) => o.path.endsWith('worker.js')) ?? result.outputs[0]
  if (!output) {
    console.error('✗ Build produced no worker.js output')
    process.exit(1)
  }

  const bytes = output.size
  const status = evaluateBundleSize(bytes)
  console.log(`✓ API Worker build complete: ${output.path} — ${formatBundleSize(bytes)}`)

  if (status === 'fail') {
    console.error(
      `✗ Bundle size gate FAILED: ${formatBundleSize(bytes)} exceeds the ` +
        `${formatBundleSize(BUNDLE_MAX_BYTES)} raw ceiling (Cloudflare Workers limit: ` +
        '5 MiB free / 10 MiB paid, compressed). Reduce the bundle before deploying.'
    )
    process.exit(1)
  }
  if (status === 'warn') {
    console.warn(
      `⚠ Bundle size warning: ${formatBundleSize(bytes)} is at/above the ` +
        `${formatBundleSize(BUNDLE_WARN_BYTES)} warning threshold. Investigate bundle growth.`
    )
  }
}

// Only run the build when executed as a script (wrangler [build] / bun run
// build:worker); importing this module (e.g. from tests) must not build.
if (import.meta.main) {
  await buildWorker()
}