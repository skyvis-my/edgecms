import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

export type SeedOptions = {
  env?: 'local' | 'staging' | 'production'
  remote: boolean
  allowProduction: boolean
  skipMigrations?: boolean
  persistTo?: string
  withEditor?: boolean
  email: string
  password: string
  tenantSlug: string
  tenantName: string
  collectionSlug: string
  collectionName: string
}

const apiDir = new URL('../apps/api', import.meta.url).pathname
export const localSmokeEditor = {
  email: 'smoke.editor@example.com',
  password: 'SmokeEditorPassw0rd!',
}
const betterAuthCryptoUrl = new URL(
  '../apps/api/node_modules/better-auth/dist/crypto/index.mjs',
  import.meta.url
).href

function getArg(args: string[], name: string) {
  const inline = args.find((arg) => arg.startsWith(`${name}=`))
  if (inline) return inline.slice(name.length + 1)

  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

export function parseSeedOptions(
  args: string[],
  env: Record<string, string | undefined> = process.env
): SeedOptions {
  const targetEnv = (getArg(args, '--env') ?? env.SEED_ENV ?? 'local') as SeedOptions['env']
  if (!['local', 'staging', 'production'].includes(targetEnv)) {
    throw new Error(`Unsupported seed env: ${targetEnv}`)
  }

  const skipMigrations = args.includes('--skip-migrations') || args.includes('--no-migrate')
  const persistTo = getArg(args, '--persist-to')
  const remote = args.includes('--remote') || targetEnv !== 'local'
  if (persistTo && remote) throw new Error('--persist-to requires a local seed')
  const withEditor = args.includes('--with-editor')
  if (withEditor && !persistTo) throw new Error('--with-editor requires an isolated local seed')

  return {
    env: targetEnv,
    remote,
    allowProduction: args.includes('--allow-production'),
    ...(skipMigrations ? { skipMigrations: true } : {}),
    ...(persistTo ? { persistTo } : {}),
    ...(withEditor ? { withEditor: true } : {}),
    email: getArg(args, '--email') ?? env.E2E_ADMIN_EMAIL ?? 'smoke.admin@example.com',
    password: getArg(args, '--password') ?? env.E2E_ADMIN_PASSWORD ?? 'SmokePassw0rd!',
    tenantSlug: getArg(args, '--tenant-slug') ?? env.E2E_TENANT_SLUG ?? 'smoke',
    tenantName: getArg(args, '--tenant-name') ?? env.E2E_TENANT_NAME ?? 'Smoke Tenant',
    collectionSlug: getArg(args, '--collection-slug') ?? env.E2E_COLLECTION_SLUG ?? 'smoke-posts',
    collectionName: getArg(args, '--collection-name') ?? env.E2E_COLLECTION_NAME ?? 'Smoke Posts',
  }
}

function sqlString(value: string) {
  return `'${value.replaceAll("'", "''")}'`
}

function sqlJson(value: unknown) {
  return sqlString(JSON.stringify(value))
}

function buildAuthSeedSql(user: {
  id: string
  accountId: string
  name: string
  email: string
  role: 'admin' | 'editor'
  passwordHash: string
}, nowSeconds: number) {
  return `
INSERT INTO "user" ("id", "name", "email", "role", "emailVerified", "image", "createdAt", "updatedAt")
VALUES (${sqlString(user.id)}, ${sqlString(user.name)}, ${sqlString(user.email)}, ${sqlString(user.role)}, 1, NULL, ${nowSeconds}, ${nowSeconds})
ON CONFLICT("id") DO UPDATE SET
  "name" = excluded."name",
  "email" = excluded."email",
  "role" = excluded."role",
  "emailVerified" = excluded."emailVerified",
  "updatedAt" = excluded."updatedAt";

INSERT INTO "account" ("id", "accountId", "providerId", "userId", "accessToken", "refreshToken", "idToken", "accessTokenExpiresAt", "refreshTokenExpiresAt", "scope", "password", "createdAt", "updatedAt")
VALUES (${sqlString(user.accountId)}, ${sqlString(user.id)}, 'credential', ${sqlString(user.id)}, NULL, NULL, NULL, NULL, NULL, NULL, ${sqlString(user.passwordHash)}, ${nowSeconds}, ${nowSeconds})
ON CONFLICT("id") DO UPDATE SET
  "password" = excluded."password",
  "updatedAt" = excluded."updatedAt";
`.trim()
}

export function buildSeedSql(options: SeedOptions, passwordHash: string, now = new Date(), editorHash?: string) {
  const nowIso = now.toISOString()
  const nowSeconds = Math.floor(now.getTime() / 1000)
  const userId = 'smoke-user'
  const editorId = 'smoke-user-editor'
  const tenantId = 'smoke-tenant'
  const collectionId = 'smoke-collection-posts'
  const mediaAllowedMimeTypes = ['image/*', 'text/plain', 'application/pdf']
  const collectionFields = [
    {
      name: 'title',
      type: 'text',
      required: true,
      localizable: false,
    },
  ]

  const adminSql = buildAuthSeedSql({
    id: userId,
    accountId: 'smoke-account-credential',
    name: 'Smoke Admin',
    email: options.email,
    role: 'admin',
    passwordHash,
  }, nowSeconds)
  const editorSql = editorHash ? buildAuthSeedSql({
    id: editorId,
    accountId: 'smoke-editor-account-credential',
    name: 'Smoke Editor',
    email: localSmokeEditor.email,
    role: 'editor',
    passwordHash: editorHash,
  }, nowSeconds) : ''
  const roles = [[userId, 'owner']]
  if (editorHash) roles.push([editorId, 'editor'])
  const memberships = roles.map(([id, role]) =>
    `(${sqlString(tenantId)}, ${sqlString(id)}, ${sqlString(role)}, ${sqlString(nowIso)})`
  ).join(',\n')

  return `
${adminSql}
${editorSql}

INSERT INTO "tenants" ("id", "slug", "name", "status", "localeCatalog", "targetUrl", "corsOrigin", "mediaUploadMaxBytes", "mediaUploadMaxDimension", "mediaAllowedMimeTypes", "createdAt", "updatedAt")
VALUES (${sqlString(tenantId)}, ${sqlString(options.tenantSlug)}, ${sqlString(options.tenantName)}, 'active', ${sqlJson(['en'])}, NULL, NULL, 5242880, 2048, ${sqlJson(mediaAllowedMimeTypes)}, ${sqlString(nowIso)}, ${sqlString(nowIso)})
ON CONFLICT("slug") DO UPDATE SET
  "name" = excluded."name",
  "status" = excluded."status",
  "localeCatalog" = excluded."localeCatalog",
  "mediaUploadMaxBytes" = excluded."mediaUploadMaxBytes",
  "mediaUploadMaxDimension" = excluded."mediaUploadMaxDimension",
  "mediaAllowedMimeTypes" = excluded."mediaAllowedMimeTypes",
  "updatedAt" = excluded."updatedAt";

INSERT INTO "tenant_users" ("tenantId", "userId", "role", "createdAt")
VALUES ${memberships}
ON CONFLICT("tenantId", "userId") DO UPDATE SET
  "role" = excluded."role";

INSERT INTO "collections" ("id", "tenantId", "name", "slug", "singleton", "fields", "defaultLocale", "supportedLocales", "createdAt", "updatedAt", "displayName", "description", "icon", "color", "listFields", "searchFields", "defaultSort", "defaultSortOrder")
VALUES (${sqlString(collectionId)}, ${sqlString(tenantId)}, ${sqlString(options.collectionName)}, ${sqlString(options.collectionSlug)}, 0, ${sqlJson(collectionFields)}, 'en', ${sqlJson(['en'])}, ${sqlString(nowIso)}, ${sqlString(nowIso)}, ${sqlString(options.collectionName)}, 'Seeded collection for live smoke verification', 'file-text', '#2563eb', ${sqlJson(['title'])}, ${sqlJson(['title'])}, 'updatedAt', 'desc')
ON CONFLICT("tenantId", "slug") DO UPDATE SET
  "name" = excluded."name",
  "fields" = excluded."fields",
  "updatedAt" = excluded."updatedAt",
  "displayName" = excluded."displayName",
  "description" = excluded."description",
  "listFields" = excluded."listFields",
  "searchFields" = excluded."searchFields";
`.trim()
}

export async function applyLocalMigrations(runner?: () => Promise<number>, cwd = apiDir, persistTo?: string) {
  if (runner) {
    const exitCode = await runner()
    if (exitCode !== 0) throw new Error(`Local D1 migrations failed with exit code ${exitCode}`)
    return
  }
  const cmd = ['bun', 'run', 'db:migrate:local']
  if (persistTo) cmd.push('--persist-to', persistTo)
  const proc = Bun.spawn(cmd, {
    cwd,
    stdout: 'inherit',
    stderr: 'inherit',
  })
  const exitCode = await proc.exited
  if (exitCode !== 0) throw new Error(`Local D1 migrations failed with exit code ${exitCode}`)
}

async function runWranglerSeed(options: SeedOptions, sql: string) {
  if (options.env === 'production' && !options.allowProduction) {
    throw new Error('Production smoke seed requires --allow-production')
  }

  if (options.env === 'local' && !options.remote && !options.skipMigrations) {
    await applyLocalMigrations(undefined, apiDir, options.persistTo)
  }

  const dir = await Bun.$`mktemp -d`.text()
  const tempDir = dir.trim()
  const file = join(tempDir, 'edgecms-smoke-seed.sql')

  try {
    await mkdir(tempDir, { recursive: true })
    await Bun.write(file, sql)

    if (options.remote) {
      const databaseId =
        options.env === 'production'
          ? '6f838a8d-0446-4fbc-b45c-cdfdc9cfed4a'
          : '0c56034e-97bf-4695-9244-16ab9bb6c5bd'
      const accountId =
        options.env === 'production'
          ? '4d2ebaa1400c22bbc9d6ac132a982ace'
          : 'ce90920ba9d910fcad13943cf0c062fb'

      const proc = Bun.spawn(
        ['node', 'scripts/cf.mjs', 'd1', 'query', databaseId, '--sql', sql],
        {
          cwd: apiDir,
          env: {
            ...process.env,
            CLOUDFLARE_ACCOUNT_ID: accountId,
          },
          stdout: 'inherit',
          stderr: 'inherit',
        }
      )
      const exitCode = await proc.exited
      if (exitCode !== 0) throw new Error(`cf d1 query failed with exit code ${exitCode}`)
    } else {
      const cmd = [
        'bunx',
        'wrangler',
        'd1',
        'execute',
        'DB',
        '--local',
        '--file',
        file,
      ]
      if (options.persistTo) cmd.push('--persist-to', options.persistTo)

      const proc = Bun.spawn(cmd, {
        cwd: apiDir,
        stdout: 'inherit',
        stderr: 'inherit',
      })
      const exitCode = await proc.exited
      if (exitCode !== 0) throw new Error(`d1 execute failed with exit code ${exitCode}`)
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}

async function hashSeedPassword(password: string) {
  const cryptoModule = (await import(betterAuthCryptoUrl)) as {
    hashPassword: (value: string) => Promise<string>
  }
  return cryptoModule.hashPassword(password)
}

export async function main(args = Bun.argv.slice(2)) {
  const options = parseSeedOptions(args)
  const passwordHash = await hashSeedPassword(options.password)
  const editorHash = options.withEditor ? await hashSeedPassword(localSmokeEditor.password) : undefined
  const sql = buildSeedSql(options, passwordHash, new Date(), editorHash)

  await runWranglerSeed(options, sql)

  console.log('Smoke seed applied.')
  console.log(`E2E_ADMIN_EMAIL=${options.email}`)
  console.log('E2E_ADMIN_PASSWORD=<seed password>')
  console.log(`E2E_TENANT_SLUG=${options.tenantSlug}`)
  console.log(`E2E_COLLECTION_SLUG=${options.collectionSlug}`)
  const smokeTarget = !options.remote ? 'local-live' : options.env === 'production' ? 'production' : 'staging'
  console.log(
    `Run: E2E_ADMIN_EMAIL=${options.email} E2E_ADMIN_PASSWORD=<seed password> E2E_TENANT_SLUG=${options.tenantSlug} E2E_COLLECTION_SLUG=${options.collectionSlug} bun run smoke:e2e:${smokeTarget} -- --live-persisted`
  )
}

if (import.meta.main) {
  await main()
}
