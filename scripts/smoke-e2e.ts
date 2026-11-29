import { getArg } from './cli-args'

export type SmokeMode = 'local' | 'local-live' | 'remote'

export type SmokeOptions = {
  mode: SmokeMode
  full: boolean
  livePersisted: boolean
  baseURL?: string
}

type CommandResult = {
  name: string
  command: string
  status: 'passed' | 'failed'
  exitCode: number
  durationMs: number
}

type HealthStatus = {
  url: string
  ok: boolean
  statusCode?: number
  status?: string
  error?: string
}

type CommandEnv = Record<string, string | undefined>

type SmokeSession = {
  commands: CommandResult[]
  failedSpecNames: string[]
  healthStatus?: HealthStatus
  apiServer?: ReturnType<typeof startServer>
  adminServer?: ReturnType<typeof startServer>
}

const repoRoot = new URL('..', import.meta.url).pathname
// Reason: filesystem path used to spawn the admin build, not a module specifier.
// fallow-ignore-next-line unresolved-import
const adminDir = new URL('../apps/admin', import.meta.url).pathname
const apiDir = new URL('../apps/api', import.meta.url).pathname
const localAdminUrl = 'http://127.0.0.1:4173'
const localApiHealthUrl = 'http://127.0.0.1:8787/api/health'
const defaultSmokeAdminEmail = 'smoke.admin@example.com'
const artifactPaths = ['apps/admin/.playwright/test-results']
const persistedEnvKeys = [
  'E2E_ADMIN_EMAIL',
  'E2E_ADMIN_PASSWORD',
  'E2E_TENANT_SLUG',
  'E2E_COLLECTION_SLUG',
]
const persistedEnvDefaults: Record<string, string> = {
  E2E_ADMIN_EMAIL: defaultSmokeAdminEmail,
  E2E_ADMIN_PASSWORD: 'SmokePassw0rd!',
  E2E_TENANT_SLUG: 'smoke',
  E2E_COLLECTION_SLUG: 'smoke-posts',
}

export function parseSmokeOptions(
  args: string[],
  env: Record<string, string | undefined> = process.env
): SmokeOptions {
  const mode = (getArg(args, '--mode') ?? 'local') as SmokeMode
  const full = args.includes('--full')
  const livePersisted = args.includes('--live-persisted') || env.E2E_LIVE_PERSISTED === '1'
  const baseURL = getArg(args, '--base-url') ?? env.BASE_URL

  if (!['local', 'local-live', 'remote'].includes(mode)) {
    throw new Error(`Unsupported smoke mode: ${mode}`)
  }

  if (mode === 'remote' && !baseURL) {
    throw new Error('Remote smoke requires --base-url or BASE_URL')
  }

  return { mode, full, livePersisted, baseURL }
}

export function commandText(cmd: string[]) {
  return cmd.map((part) => (part.includes(' ') ? JSON.stringify(part) : part)).join(' ')
}

export function isHealthyStatus(status: unknown) {
  return status === 'ok' || status === 'degraded'
}

async function runCommand(
  commands: CommandResult[],
  name: string,
  cmd: string[],
  commandOptions: { cwd?: string; env?: CommandEnv } = {}
) {
  const startedAt = Date.now()
  const proc = Bun.spawn(cmd, {
    cwd: commandOptions.cwd ?? repoRoot,
    env: {
      ...process.env,
      ...commandOptions.env,
    },
    stdout: 'inherit',
    stderr: 'inherit',
  })

  const exitCode = await proc.exited
  const result: CommandResult = {
    name,
    command: commandText(cmd),
    status: exitCode === 0 ? 'passed' : 'failed',
    exitCode,
    durationMs: Date.now() - startedAt,
  }
  commands.push(result)

  if (exitCode !== 0) {
    throw new Error(`${name} failed with exit code ${exitCode}`)
  }
}

async function runStaticPreflight(commands: CommandResult[]) {
  await runCommand(commands, 'check merge markers', ['bun', 'run', 'check:merge-markers'])
  await runCommand(commands, 'api public route tests', [
    'bun',
    'run',
    '--filter',
    'edgecms-api',
    'test',
    'src/tests/public',
  ])
  await runCommand(commands, 'admin typecheck', ['bun', 'run', '--filter', 'edgecms-admin', 'typecheck'])
  await runCommand(commands, 'admin build', ['bun', 'run', '--filter', 'edgecms-admin', 'build'])
}

async function ensureChromium(commands: CommandResult[]) {
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  if (executablePath) {
    if (!(await Bun.file(executablePath).exists())) {
      throw new Error(`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH does not exist: ${executablePath}`)
    }
    return
  }

  await runCommand(commands, 'ensure playwright chromium', [
    'bun',
    'run',
    '--filter',
    'edgecms-admin',
    'playwright',
    'install',
    ...(process.env.CI ? ['--with-deps'] : []),
    'chromium',
  ])
}

async function fetchHealth(url: string): Promise<HealthStatus> {
  try {
    const response = await fetch(url)
    const body = (await response.json().catch(() => ({}))) as { status?: string }
    const health = {
      url,
      ok: response.ok,
      statusCode: response.status,
      status: body.status,
    }

    if (!response.ok) return health
    if (!isHealthyStatus(body.status)) {
      return { ...health, ok: false }
    }
    return health
  } catch (error) {
    return {
      url,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

async function waitForHealth(url: string) {
  const deadline = Date.now() + 120_000
  let lastHealth: HealthStatus = { url, ok: false, error: 'not checked' }

  while (Date.now() < deadline) {
    lastHealth = await fetchHealth(url)
    if (lastHealth.ok) return lastHealth
    await Bun.sleep(1_000)
  }

  return lastHealth
}

async function waitForPage(url: string) {
  const deadline = Date.now() + 120_000
  let lastError = 'not checked'

  while (Date.now() < deadline) {
    try {
      const response = await fetch(url)
      if (response.ok) return
      lastError = `HTTP ${response.status}`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await Bun.sleep(1_000)
  }

  throw new Error(`Timed out waiting for ${url}: ${lastError}`)
}

function startServer(
  commands: CommandResult[],
  name: string,
  cmd: string[],
  commandOptions: { cwd: string; env?: CommandEnv }
) {
  const proc = Bun.spawn(cmd, {
    cwd: commandOptions.cwd,
    env: {
      ...process.env,
      ...commandOptions.env,
    },
    stdout: 'inherit',
    stderr: 'inherit',
  })

  commands.push({
    name,
    command: commandText(cmd),
    status: 'passed',
    exitCode: 0,
    durationMs: 0,
  })

  return proc
}

async function stopServer(proc: Bun.Subprocess<'inherit', 'inherit', 'pipe'>) {
  proc.kill()
  await Promise.race([proc.exited, Bun.sleep(5_000)])
}

async function runPlaywrightSpec(
  session: SmokeSession,
  name: string,
  specArgs: string[],
  env: CommandEnv
) {
  try {
    await runCommand(session.commands, name, ['bunx', 'playwright', 'test', ...specArgs], {
      cwd: adminDir,
      env,
    })
  } catch (error) {
    session.failedSpecNames.push(...specArgs)
    throw error
  }
}

function buildPrdSpecArgs(full: boolean) {
  const specArgs = ['e2e/prd-smoke.spec.ts']
  if (full) specArgs.push('e2e/comprehensive-e2e.spec.ts')
  return specArgs
}

function resolvePersistedEnv(mode: SmokeMode) {
  const effectiveEnv: Record<string, string> = {}
  for (const key of persistedEnvKeys) {
    const val = process.env[key] ?? (mode === 'local-live' ? persistedEnvDefaults[key] : undefined)
    if (val) {
      effectiveEnv[key] = val
    }
  }

  const missingEnv = persistedEnvKeys.filter((key) => !effectiveEnv[key])
  if (missingEnv.length > 0) {
    throw new Error(`Live persisted smoke requires seed env: ${missingEnv.join(', ')}`)
  }

  return effectiveEnv
}

async function runLivePersistedSmoke(session: SmokeSession, mode: SmokeMode, baseURL: string) {
  const effectiveEnv = resolvePersistedEnv(mode)
  await runPlaywrightSpec(session, 'playwright live persisted smoke', ['e2e/live-persisted.spec.ts'], {
    BASE_URL: baseURL,
    E2E_LIVE_PERSISTED: '1',
    ...effectiveEnv,
  })
}

async function runRemoteSmoke(session: SmokeSession, options: SmokeOptions) {
  session.healthStatus = await fetchHealth(new URL('/api/health', options.baseURL).toString())
  if (!session.healthStatus.ok) {
    throw new Error(`Health check failed: ${JSON.stringify(session.healthStatus)}`)
  }

  await runPlaywrightSpec(session, 'playwright prd smoke', buildPrdSpecArgs(options.full), {
    BASE_URL: options.baseURL,
  })
  if (options.livePersisted) {
    await runLivePersistedSmoke(session, options.mode, options.baseURL)
  }
}

function localApiDevArgs() {
  return [
    'bun',
    'run',
    'dev',
    '--port',
    '8787',
    '--var',
    'BETTER_AUTH_SECRET:test-secret-at-least-32-characters',
    '--var',
    `SUPER_ADMIN_EMAILS:${process.env.E2E_ADMIN_EMAIL ?? defaultSmokeAdminEmail}`,
  ]
}

async function runLocalLiveSmoke(session: SmokeSession, options: SmokeOptions) {
  if (options.livePersisted) {
    await runCommand(session.commands, 'seed local d1 smoke db', ['bun', 'run', 'scripts/seed-smoke-db.ts'])
  }

  session.apiServer = startServer(session.commands, 'start local api', localApiDevArgs(), {
    cwd: apiDir,
  })
  session.healthStatus = await waitForHealth(localApiHealthUrl)
  if (!session.healthStatus.ok) {
    throw new Error(`Local health check failed: ${JSON.stringify(session.healthStatus)}`)
  }

  session.adminServer = startServer(
    session.commands,
    'start local admin',
    ['bun', 'run', 'dev', '--host', '127.0.0.1', '--port', '4173'],
    { cwd: adminDir }
  )
  await waitForPage(localAdminUrl)
  await runPlaywrightSpec(session, 'playwright live api smoke', ['e2e/live-api.integration.spec.ts'], {
    BASE_URL: localAdminUrl,
    E2E_LIVE_API: '1',
  })
  if (options.livePersisted) {
    await runLivePersistedSmoke(session, options.mode, localAdminUrl)
  }
}

async function runSmokePhases(session: SmokeSession, options: SmokeOptions) {
  await runStaticPreflight(session.commands)
  if (options.mode === 'local-live') {
    await runCommand(session.commands, 'api typecheck', ['bun', 'run', '--filter', 'edgecms-api', 'typecheck'])
  }

  await ensureChromium(session.commands)

  if (options.mode === 'remote') {
    await runRemoteSmoke(session, options)
  }

  if (options.mode === 'local') {
    await runPlaywrightSpec(session, 'playwright prd smoke', buildPrdSpecArgs(options.full), {})
  }

  if (options.mode === 'local-live') {
    await runLocalLiveSmoke(session, options)
  }
}

function summaryBaseURL(options: SmokeOptions) {
  if (options.mode === 'remote') return options.baseURL
  if (options.mode === 'local-live') return localAdminUrl
  return undefined
}

const runSmoke = async (options: SmokeOptions) => {
  const session: SmokeSession = { commands: [], failedSpecNames: [] }
  let failed = false
  let failureMessage: string | undefined

  try {
    await runSmokePhases(session, options)
  } catch (error) {
    failed = true
    failureMessage = error instanceof Error ? error.message : String(error)
  } finally {
    if (session.adminServer) await stopServer(session.adminServer)
    if (session.apiServer) await stopServer(session.apiServer)
  }

  return {
    mode: options.mode,
    baseURL: summaryBaseURL(options),
    commands: session.commands,
    pass: !failed,
    failedSpecNames: session.failedSpecNames,
    healthStatus: session.healthStatus,
    artifactPaths: failed ? artifactPaths : [],
    error: failureMessage,
  }
}

export async function main(args = Bun.argv.slice(2)) {
  const summary = await runSmoke(parseSmokeOptions(args))
  console.log(JSON.stringify(summary, null, 2))
  if (!summary.pass) process.exit(1)
}

if (import.meta.main) {
  await main()
}
