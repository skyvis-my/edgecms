import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'

type SmokeSeed = {
  tenant: { name: string; slug: string }
  collection: { name: string; slug: string; tenantSlug: string }
  entry: { title: string; slug: string; status: 'published'; collectionSlug: string }
  media: { filename: string; contentType: string; alt: string }
  trustedPluginStatus: { pluginId: string; status: 'loaded'; source: 'trusted-sample' }
}

const seedPath = 'fixtures/smoke-seed.json'
const seed = JSON.parse(readFileSync(seedPath, 'utf8')) as SmokeSeed

if (seed.tenant.slug !== 'smoke') {
  throw new Error('Smoke seed tenant slug must be "smoke".')
}

if (seed.collection.tenantSlug !== seed.tenant.slug) {
  throw new Error('Smoke seed collection must reference the smoke tenant.')
}

if (seed.entry.collectionSlug !== seed.collection.slug) {
  throw new Error('Smoke seed entry must reference the smoke collection.')
}

if (!existsSync(`fixtures/media/${seed.media.filename}`)) {
  throw new Error(`Smoke seed media fixture is missing: ${seed.media.filename}`)
}

if (seed.trustedPluginStatus.status !== 'loaded') {
  throw new Error('Smoke seed trusted plugin must be loaded.')
}

mkdirSync('.edgecms', { recursive: true })
writeFileSync(
  '.edgecms/smoke-seed-applied.json',
  `${JSON.stringify(
    {
      applied: true,
      tenantSlug: seed.tenant.slug,
      collectionSlug: seed.collection.slug,
      entrySlug: seed.entry.slug,
      mediaFilename: seed.media.filename,
      trustedPluginId: seed.trustedPluginStatus.pluginId,
    },
    null,
    2,
  )}\n`,
)

console.log('Smoke seed applied.')
