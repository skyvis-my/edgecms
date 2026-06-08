import { existsSync, readFileSync } from 'node:fs'

const requiredFiles = [
  '.env.example',
  'apps/api/src/index.ts',
  'apps/admin/src/index.ts',
  'fixtures/smoke-seed.json',
  'fixtures/media/smoke-hero.txt',
  'scripts/seed.ts',
]

for (const file of requiredFiles) {
  if (!existsSync(file)) {
    throw new Error(`Missing starter file: ${file}`)
  }
}

const envExample = readFileSync('.env.example', 'utf8')

for (const key of ['EDGE_CMS_URL', 'EDGE_CMS_ADMIN_URL', 'EDGE_CMS_TENANT', 'EDGE_CMS_COLLECTION']) {
  if (!envExample.includes(`${key}=`)) {
    throw new Error(`Missing env example key: ${key}`)
  }
}

const seedFixture = JSON.parse(readFileSync('fixtures/smoke-seed.json', 'utf8')) as {
  tenant?: { slug?: string }
  collection?: { slug?: string }
  entry?: { slug?: string; status?: string }
  media?: { filename?: string }
  trustedPluginStatus?: { pluginId?: string; status?: string }
}

if (seedFixture.tenant?.slug !== 'smoke') {
  throw new Error('Smoke seed fixture must include tenant slug "smoke".')
}

if (seedFixture.collection?.slug !== 'smoke-posts') {
  throw new Error('Smoke seed fixture must include collection slug "smoke-posts".')
}

if (seedFixture.entry?.status !== 'published') {
  throw new Error('Smoke seed fixture must include a published entry.')
}

if (seedFixture.media?.filename !== 'smoke-hero.txt') {
  throw new Error('Smoke seed fixture must reference smoke-hero.txt.')
}

if (seedFixture.trustedPluginStatus?.status !== 'loaded') {
  throw new Error('Smoke seed fixture must include a loaded trusted plugin status.')
}

console.log('Starter smoke passed.')
