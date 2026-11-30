// Starter smoke entry point.
//
// Base URLs are read from the environment so a port collision with another local
// project does not require editing this file:
//   EDGE_CMS_URL        -> API base,   default http://localhost:8787
//   EDGE_CMS_ADMIN_URL  -> Admin base, default http://localhost:5173
// `bun run smoke` (this template's package.json) inherits the shell environment,
// so `EDGE_CMS_URL=http://localhost:9787 bun run smoke` retargets the suite. The
// defaults are not re-typed here: they come from `requiredEnv` below, which is
// also the value contract asserted against `.env.example`, so the two cannot drift.
import { existsSync, readFileSync } from 'node:fs'
import { spawn, type ChildProcess } from 'node:child_process'
import { resolve } from 'node:path'

const requiredFiles = [
  '.env.example',
  'apps/api/src/index.ts',
  'apps/admin/src/index.ts',
  'fixtures/smoke-seed.json',
  'fixtures/media/smoke-hero.txt',
  'scripts/seed.ts',
  '.edgecms/smoke-seed-applied.json',
]

for (const file of requiredFiles) {
  if (!existsSync(file)) {
    throw new Error(`Missing starter file: ${file}`)
  }
}

const envExample = readFileSync('.env.example', 'utf8')

const requiredEnv = {
  EDGE_CMS_URL: 'http://localhost:8787',
  EDGE_CMS_ADMIN_URL: 'http://localhost:5173',
  EDGE_CMS_TENANT: 'smoke',
  EDGE_CMS_COLLECTION: 'smoke-posts',
}

for (const [key, expectedValue] of Object.entries(requiredEnv)) {
  const match = envExample.match(new RegExp(`^${key}=(.*)$`, 'm'))
  if (!match) {
    throw new Error(`Missing env example key: ${key}`)
  }

  const value = match[1]?.trim()
  if (!value) {
    throw new Error(`Missing env example value for ${key}. Expected starter value: ${expectedValue}`)
  }

  if (value !== expectedValue) {
    throw new Error(`Unexpected ${key} starter value. Expected ${expectedValue}, received ${value}`)
  }
}

const seedFixture = JSON.parse(readFileSync('fixtures/smoke-seed.json', 'utf8')) as {
  tenant?: { slug?: string }
  collection?: { slug?: string }
  entry?: { title?: string; slug?: string; status?: string }
  media?: { filename?: string }
  trustedPluginStatus?: { pluginId?: string; status?: string }
  webhook?: { event?: string; destination?: string; dryRun?: boolean }
}
const appliedSeed = JSON.parse(readFileSync('.edgecms/smoke-seed-applied.json', 'utf8')) as {
  tenantSlug?: string
  collectionSlug?: string
  entrySlug?: string
  webhookEvent?: string
}

if (seedFixture.tenant?.slug !== 'smoke') {
  throw new Error('Smoke seed fixture must include tenant slug "smoke".')
}

if (seedFixture.collection?.slug !== 'smoke-posts') {
  throw new Error('Smoke seed fixture must include collection slug "smoke-posts".')
}

if (seedFixture.collection?.tenantSlug !== seedFixture.tenant?.slug) {
  throw new Error('Smoke seed collection must reference the smoke tenant.')
}

if (seedFixture.entry?.status !== 'published') {
  throw new Error('Smoke seed fixture must include a published entry.')
}

if (seedFixture.entry?.slug !== 'hello-edgecms') {
  throw new Error('Smoke seed fixture must include entry slug "hello-edgecms".')
}

if (seedFixture.entry?.collectionSlug !== seedFixture.collection?.slug) {
  throw new Error('Smoke seed entry must reference the smoke collection.')
}

if (seedFixture.media?.filename !== 'smoke-hero.txt') {
  throw new Error('Smoke seed fixture must reference smoke-hero.txt.')
}

if (seedFixture.trustedPluginStatus?.status !== 'loaded') {
  throw new Error('Smoke seed fixture must include a loaded trusted plugin status.')
}

if (
  seedFixture.webhook?.event !== 'entry.published' ||
  seedFixture.webhook.destination !== 'https://frontend.example.test/api/revalidate' ||
  seedFixture.webhook.dryRun !== true
) {
  throw new Error('Smoke seed fixture must include a dry-run revalidation webhook.')
}

if (
  appliedSeed.tenantSlug !== seedFixture.tenant.slug ||
  appliedSeed.collectionSlug !== seedFixture.collection.slug ||
  appliedSeed.entrySlug !== seedFixture.entry.slug ||
  appliedSeed.webhookEvent !== seedFixture.webhook.event
) {
  throw new Error('Applied smoke seed must match the smoke tenant, collection, entry, and webhook fixture.')
}

const publicReadPath = `/api/tenants/${requiredEnv.EDGE_CMS_TENANT}/api/public/${requiredEnv.EDGE_CMS_COLLECTION}/${seedFixture.entry.slug}`

// --- Generated-process smoke verification ---
async function waitForEndpoint(url: string, timeoutMs = 8000): Promise<boolean> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url)
      if (res.ok) return true
    } catch {
      // Retry until ready
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  return false
}

const childrenToCleanup: ChildProcess[] = []

// A response that is not JSON here means something else answered on this port:
// `waitForEndpoint`/`res.ok` only prove *a* server replied, and a stray workerd,
// wrangler or vite dev process from another repo happily answers 200 with HTML.
// Parsing that with `res.json()` surfaces as a bare syntax error (Bun:
// `Unrecognized token '<'`) that reads like a starter defect. Fail here instead,
// naming the port collision and everything needed to clear it.
async function readJsonResponse(res: Response, url: string): Promise<unknown> {
  const contentType = res.headers.get('content-type') ?? ''
  if (!contentType.toLowerCase().includes('json')) {
    const snippet = (await res.text()).replace(/\s+/g, ' ').trim().slice(0, 200)
    const port = new URL(url).port || '80'
    throw new Error(
      `PORT COLLISION: expected JSON from ${url} but received content-type "${contentType || '(none)'}". ` +
        `A server other than this starter's API/admin is answering on ${new URL(url).origin}. ` +
        `Body snippet: ${JSON.stringify(snippet)}. ` +
        `Find and stop it with 'lsof -nP -iTCP:${port} -sTCP:LISTEN', or point this suite at a free port ` +
        `with EDGE_CMS_URL / EDGE_CMS_ADMIN_URL.`,
    )
  }
  return res.json()
}

/** The starter API's own `/health` identity (templates/starter/apps/api/src/index.ts). */
const STARTER_API_HEALTH_NAME = 'edgecms-starter-api'

/**
 * Classify whatever is answering on a base URL. `foreign` — a JSON 200 that is
 * not this starter — is the dangerous case: `readJsonResponse` cannot see it, and
 * the suite would otherwise validate against another repo's seeded database and
 * report a green smoke for code the user never ran.
 */
async function probeStarterService(
  baseUrl: string,
  identity: Record<string, unknown>,
): Promise<'ours' | 'foreign' | 'down'> {
  let res: Response
  try {
    res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(2000) })
  } catch {
    return 'down'
  }
  if (!res.ok) return 'down'
  const contentType = res.headers.get('content-type') ?? ''
  if (!contentType.toLowerCase().includes('json')) return 'down'
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null
  if (!json) return 'down'
  const matches = Object.entries(identity).every(([key, value]) => json[key] === value)
  return matches ? 'ours' : 'foreign'
}

function wrongOwnerError(baseUrl: string, port: string): Error {
  return new Error(
    `PORT COLLISION: ${baseUrl}/health answered with JSON, but not as this starter's ` +
      `service (the health identity fields did not match). Another server owns port ${port}. ` +
      `Stop it with 'lsof -nP -iTCP:${port} -sTCP:LISTEN', or point this suite at a free port ` +
      `with EDGE_CMS_URL / EDGE_CMS_ADMIN_URL.`,
  )
}

async function cleanupChildren() {
  for (const child of childrenToCleanup) {
    if (child && !child.killed) {
      try {
        child.kill('SIGTERM')
      } catch {
        // Ignored
      }
    }
  }
}

try {
  const apiUrl = process.env.EDGE_CMS_URL || requiredEnv.EDGE_CMS_URL
  const adminUrl = process.env.EDGE_CMS_ADMIN_URL || requiredEnv.EDGE_CMS_ADMIN_URL
  const apiPort = new URL(apiUrl).port || '8787'
  const adminPort = new URL(adminUrl).port || '5173'

  // Probe if the starter API is already running; if not, spawn it. "Something
  // answered" is not adoption-worthy: another EdgeCMS checkout or a stale
  // `wrangler dev` on this port answers 200 with ITS seed data, and every
  // assertion below would then validate a database this script never seeded.
  const apiProbe = await probeStarterService(apiUrl, {
    status: 'ok',
    name: STARTER_API_HEALTH_NAME,
  })
  if (apiProbe === 'foreign') {
    throw wrongOwnerError(apiUrl, apiPort)
  }
  const apiRunning = apiProbe === 'ours'

  if (!apiRunning) {
    const apiProc = spawn(process.execPath, [resolve('apps/api/src/index.ts')], {
      env: { ...process.env, PORT: apiPort, EDGE_CMS_PORT: apiPort },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    childrenToCleanup.push(apiProc)
  }

  // Same rule for Admin: a foreign dev server would serve a different UI bundle
  // than the one generated here.
  const adminProbe = await probeStarterService(adminUrl, {
    status: 'ok',
    role: 'admin',
  })
  if (adminProbe === 'foreign') {
    throw wrongOwnerError(adminUrl, adminPort)
  }
  const adminRunning = adminProbe === 'ours'

  if (!adminRunning) {
    const adminProc = spawn(process.execPath, [resolve('apps/admin/src/index.ts')], {
      env: { ...process.env, PORT: adminPort, ADMIN_PORT: adminPort, EDGE_CMS_URL: apiUrl },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    childrenToCleanup.push(adminProc)
  }

  const apiReady = await waitForEndpoint(`${apiUrl}/health`, 8000)
  if (!apiReady) {
    throw new Error(`Starter API failed to become ready at ${apiUrl}/health within 8 seconds.`)
  }

  const adminReady = await waitForEndpoint(`${adminUrl}/health`, 8000)
  if (!adminReady) {
    throw new Error(`Starter Admin failed to become ready at ${adminUrl}/health within 8 seconds.`)
  }

  // 1. Verify API Health response
  const apiHealthRes = await fetch(`${apiUrl}/health`)
  if (!apiHealthRes.ok) {
    throw new Error(`Starter API health responded with HTTP ${apiHealthRes.status}`)
  }
  const apiHealthJson = (await readJsonResponse(
    apiHealthRes,
    `${apiUrl}/health`,
  )) as { status?: string; name?: string }
  if (apiHealthJson.status !== 'ok') {
    throw new Error(`Unexpected API health status: ${JSON.stringify(apiHealthJson)}`)
  }

  // 2. Verify API Public Read CMS JSON
  const publicRes = await fetch(`${apiUrl}${publicReadPath}`)
  if (!publicRes.ok) {
    throw new Error(`Starter API public read returned HTTP ${publicRes.status} for ${publicReadPath}`)
  }
  const publicJson = (await readJsonResponse(publicRes, `${apiUrl}${publicReadPath}`)) as {
    success?: boolean
    data?: { slug?: string; title?: string }
  }
  if (!publicJson.success || publicJson.data?.slug !== seedFixture.entry.slug) {
    throw new Error(
      `Unexpected public read CMS response: received ${JSON.stringify(publicJson)}, expected entry ${seedFixture.entry.slug}`,
    )
  }

  // 3. Verify Admin UI HTML
  const adminRes = await fetch(adminUrl)
  if (!adminRes.ok) {
    throw new Error(`Starter Admin root returned HTTP ${adminRes.status}`)
  }
  const adminHtml = await adminRes.text()
  if (!adminHtml.includes('EdgeCMS Starter Admin')) {
    throw new Error('Starter Admin UI did not render EdgeCMS Starter Admin title.')
  }

  console.log('Starter smoke passed.')
  console.log(`Public read proof path: ${apiUrl}${publicReadPath}`)
} finally {
  await cleanupChildren()
}
