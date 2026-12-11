import { afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { treaty } from '@elysia/eden'
import type { App } from '../../dist/index.d.ts'

const packageRoot = join(import.meta.dir, '..', '..')
const tempDirs: string[] = []

beforeAll(() => {
  const distDts = join(packageRoot, 'dist', 'index.d.ts')
  const distJs = join(packageRoot, 'dist', 'index.js')
  if (!existsSync(distDts) || !existsSync(distJs)) {
    spawnSync('bun', [join(packageRoot, 'scripts', 'build.mjs')], {
      cwd: packageRoot,
      stdio: 'inherit',
    })
  }
}, 180000)

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'edgecms-consumer-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('F08 — Packed consumer runtime qualification', () => {
  it('serves valid HTTP requests through packaged createApp entrypoint', async () => {
    // Import from built dist
    const runtime = await import('../../dist/index.js')
    expect(typeof runtime.createApp).toBe('function')
    expect(typeof runtime.bootstrapApp).toBe('function')

    const app = runtime.createApp()
    const response = await app.handle(new Request('http://localhost/api/health'))
    expect(response.status).toBe(200)

    const payload = (await response.json()) as { version?: string; status?: string }
    // Anonymous health is status-only; version disclosure is auth-gated.
    expect(payload.version).toBeUndefined()
    expect(typeof payload.status).toBe('string')
  })

  it('rejects invalid requests with canonical EdgeCMS error envelope', async () => {
    const runtime = await import('../../dist/index.js')
    const app = runtime.createApp()

    // Send unsupported content type to an API endpoint
    const response = await app.handle(
      new Request('http://localhost/api/health', {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'content-length': '15' },
        body: 'invalid-content',
      }),
    )

    expect(response.status).toBe(415)
    const errorBody = (await response.json()) as {
      success: boolean
      error: { code: string; message: string }
    }
    expect(errorBody.success).toBe(false)
    expect(errorBody.error.code).toBe('UNSUPPORTED_MEDIA_TYPE')
  })

  it('preserves Eden Treaty route type contract with compile-time checks', async () => {
    // Contract verification: treaty<App> can be initialized and has typed endpoints
    const client = treaty<App>('http://localhost:8787')
    expect(typeof client.api.health.get).toBe('function')
    expect(typeof client.api.admin.collections.get).toBe('function')
  })

  // Spawns a full tsc typecheck in a temp consumer project: slow CI runners
  // exceed bun's 5s default test timeout, so allow 60s explicitly.
  it('typechecks a consumer project importing from @edgecms/runtime outside the monorepo', () => {
    const consumerDir = makeTempDir()
    const installedPackage = join(consumerDir, 'node_modules', '@edgecms', 'runtime')

    // A real install layout: the package resolves through its own package.json exports and its
    // declared dependencies sit in node_modules. No tsconfig paths, no typeRoots, no mapping
    // back at apps/api -- that aliasing is exactly what used to make this test unfailable.
    mkdirSync(join(consumerDir, 'node_modules', '@edgecms'), { recursive: true })
    symlinkSync(packageRoot, installedPackage, 'dir')
    for (const entry of readdirSync(join(packageRoot, 'node_modules'))) {
      if (entry.startsWith('@edgecms')) continue
      const target = join(consumerDir, 'node_modules', entry)
      if (!existsSync(target)) symlinkSync(join(packageRoot, 'node_modules', entry), target, 'dir')
    }

    writeFileSync(
      join(consumerDir, 'package.json'),
      JSON.stringify({ name: 'external-consumer', type: 'module' }, null, 2),
    )

    writeFileSync(
      join(consumerDir, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            skipLibCheck: true,
            noEmit: true,
            types: ['@cloudflare/workers-types'],
          },
          include: ['consumer.ts'],
        },
        null,
        2,
      ),
    )

    // An unresolved specifier inside a .d.ts becomes an error type that silently accepts any
    // assignment, so IsAny-style probes pass on a broken artifact. The excess-property probes
    // below only compile if the declaration tree actually resolved: on a copied-source or
    // alias-bearing artifact every directive comes back unused (TS2578) and tsc fails.
    // Route-name probes are deliberately absent: App carries no route keys once it crosses a
    // declaration boundary, which is an apps/api-side defect, not a resolution one.
    writeFileSync(
      join(consumerDir, 'consumer.ts'),
      `
import { createApp, bootstrapApp } from '@edgecms/runtime'
import type {
  App,
  BootstrapResult,
  CreateAppOptions,
  Env,
  MetricSink,
  MetricsRegistry,
  PluginRegistry,
  PluginRuntime,
} from '@edgecms/runtime'
import { treaty } from '@elysia/eden'

// @ts-expect-error accepted only if CreateAppOptions resolved from the shipped declarations
const createAppOptionsResolved: CreateAppOptions = { notARealOption: 1 }
// @ts-expect-error accepted only if Env resolved from the shipped declarations
const envResolved: Env = { notARealBinding: 1 }
// @ts-expect-error accepted only if MetricSink resolved from the shipped declarations
const metricSinkResolved: MetricSink = { notASinkMember: 1 }
// @ts-expect-error accepted only if MetricsRegistry resolved from the shipped declarations
const metricsRegistryResolved: MetricsRegistry = { notARegistryMember: 1 }
// @ts-expect-error accepted only if PluginRuntime resolved from the shipped declarations
const pluginRuntimeResolved: PluginRuntime = { notARuntimeMember: 1 }
// @ts-expect-error accepted only if PluginRegistry resolved from the shipped declarations
const pluginRegistryResolved: PluginRegistry = { notARegistryMember: 1 }
// @ts-expect-error accepted only if BootstrapResult resolved from the shipped declarations
const bootstrapResultResolved: BootstrapResult = { notAResultMember: 1 }
// @ts-expect-error accepted only if App resolved to the real Elysia instance type
const appResolved: App = { notAnElysiaApp: 1 }

const client = treaty<App>('http://localhost:8787')

const app = createApp()

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    await bootstrapApp({ env })
    return app.handle(request)
  },
}

export {
  appResolved,
  bootstrapResultResolved,
  client,
  createAppOptionsResolved,
  envResolved,
  metricSinkResolved,
  metricsRegistryResolved,
  pluginRegistryResolved,
  pluginRuntimeResolved,
}
`,
    )

    const result = spawnSync('bunx', ['tsc', '-p', join(consumerDir, 'tsconfig.json')], {
      cwd: consumerDir,
      encoding: 'utf8',
      env: { ...process.env },
    })

    expect(result.status, `tsc failed:\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`).toBe(0)
  }, 60000)
})
