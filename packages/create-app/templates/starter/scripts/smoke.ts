import { existsSync, readFileSync } from 'node:fs'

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
  entry?: { slug?: string; status?: string }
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

console.log('Starter smoke passed.')
console.log(`Public read proof path: ${requiredEnv.EDGE_CMS_URL}${publicReadPath}`)
