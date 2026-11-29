import type { Database } from '@/database/db'
import { logger } from '@/observability/logger'
import { tenantsRepository } from './tenants.repository'

const CF_API_BASE = 'https://api.cloudflare.com/client/v4'

function isNotFoundError(data: CloudflareApiResponse, httpStatus: number): boolean {
  if (httpStatus === 404) return true
  return (data.errors ?? []).some(
    (e) => e.code === 10006 || e.code === 404 || /not found|no such|does not exist/i.test(e.message ?? '')
  )
}

interface CloudflareApiResponse<T = unknown> {
  success: boolean
  errors: Array<{ code: number; message: string }>
  messages: string[]
  result: T
}

export interface TenantResources {
  d1DatabaseId: string
  kvNamespaceId: string
  r2BucketName: string
}

function createHeaders(apiToken: string): HeadersInit {
  return {
    Authorization: `Bearer ${apiToken}`,
    'Content-Type': 'application/json',
  }
}

export async function provisionD1(
  accountId: string,
  tenantSlug: string,
  apiToken: string
): Promise<string> {
  const url = `${CF_API_BASE}/accounts/${accountId}/d1/database`
  const response = await fetch(url, {
    method: 'POST',
    headers: createHeaders(apiToken),
    body: JSON.stringify({ name: `edgecms-${tenantSlug}` }),
  })

  const data = (await response.json()) as CloudflareApiResponse<{ uuid: string }>

  if (!data.success || !data.result?.uuid) {
    const errorMsg = data.errors?.[0]?.message || 'Unknown error'
    throw new Error(`Failed to provision D1 database: ${errorMsg}`)
  }

  return data.result.uuid
}

export async function provisionKV(
  accountId: string,
  tenantSlug: string,
  apiToken: string
): Promise<string> {
  const url = `${CF_API_BASE}/accounts/${accountId}/storage/kv/namespaces`
  const response = await fetch(url, {
    method: 'POST',
    headers: createHeaders(apiToken),
    body: JSON.stringify({ title: `edgecms-${tenantSlug}` }),
  })

  const data = (await response.json()) as CloudflareApiResponse<{ id: string }>

  if (!data.success || !data.result?.id) {
    const errorMsg = data.errors?.[0]?.message || 'Unknown error'
    throw new Error(`Failed to provision KV namespace: ${errorMsg}`)
  }

  return data.result.id
}

export async function provisionR2(
  accountId: string,
  tenantSlug: string,
  apiToken: string
): Promise<string> {
  const bucketName = `edgecms-${tenantSlug}`
  const url = `${CF_API_BASE}/accounts/${accountId}/r2/buckets`
  const response = await fetch(url, {
    method: 'POST',
    headers: createHeaders(apiToken),
    body: JSON.stringify({ name: bucketName }),
  })

  const data = (await response.json()) as CloudflareApiResponse<{ name: string }>

  if (!data.success || !data.result?.name) {
    const errorMsg = data.errors?.[0]?.message || 'Unknown error'
    throw new Error(`Failed to provision R2 bucket: ${errorMsg}`)
  }

  return data.result.name
}

export async function runTenantMigrations(
  accountId: string,
  databaseId: string,
  apiToken: string,
  migrations: Array<{ name: string; sql: string }> = []
): Promise<void> {
  const queryUrl = `${CF_API_BASE}/accounts/${accountId}/d1/database/${databaseId}/query`

  const trackingDDL =
    'CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)'
  const trackingResponse = await fetch(queryUrl, {
    method: 'POST',
    headers: createHeaders(apiToken),
    body: JSON.stringify({ sql: trackingDDL }),
  })
  const trackingData = (await trackingResponse.json()) as CloudflareApiResponse
  if (!trackingData.success) {
    const errorMsg = trackingData.errors?.[0]?.message || 'Unknown error'
    throw new Error(`Failed to create migrations tracking table: ${errorMsg}`)
  }

  for (const migration of migrations) {
    const checkResponse = await fetch(queryUrl, {
      method: 'POST',
      headers: createHeaders(apiToken),
      body: JSON.stringify({
        sql: 'SELECT name FROM _migrations WHERE name = ?',
        params: [migration.name],
      }),
    })
    const checkData = (await checkResponse.json()) as CloudflareApiResponse<
      Array<{ results: Array<{ name: string }> }>
    >
    if (checkData.success && checkData.result?.[0]?.results?.length) {
      continue // Already applied
    }

    const response = await fetch(queryUrl, {
      method: 'POST',
      headers: createHeaders(apiToken),
      body: JSON.stringify({ sql: migration.sql }),
    })
    const data = (await response.json()) as CloudflareApiResponse
    if (!data.success) {
      const errorMsg = data.errors?.[0]?.message || 'Unknown error'
      throw new Error(`Failed to execute migration ${migration.name}: ${errorMsg}`)
    }

    const recordResponse = await fetch(queryUrl, {
      method: 'POST',
      headers: createHeaders(apiToken),
      body: JSON.stringify({
        sql: 'INSERT INTO _migrations (name, applied_at) VALUES (?, ?)',
        params: [migration.name, new Date().toISOString()],
      }),
    })
    const recordData = (await recordResponse.json()) as CloudflareApiResponse
    if (!recordData.success) {
      const errorMsg = recordData.errors?.[0]?.message || 'Unknown error'
      throw new Error(`Failed to record migration ${migration.name}: ${errorMsg}`)
    }
  }
}

function normalizeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function createTenantResources(
  created: Partial<TenantResources>,
  accountId: string,
  tenantSlug: string,
  apiToken: string
): Promise<TenantResources> {
  const d1DatabaseId = await provisionD1(accountId, tenantSlug, apiToken)
  created.d1DatabaseId = d1DatabaseId

  const kvNamespaceId = await provisionKV(accountId, tenantSlug, apiToken)
  created.kvNamespaceId = kvNamespaceId

  const r2BucketName = await provisionR2(accountId, tenantSlug, apiToken)
  created.r2BucketName = r2BucketName

  return { d1DatabaseId, kvNamespaceId, r2BucketName }
}

async function tryCleanup(logKey: string, cleanup: () => Promise<void>): Promise<void> {
  try {
    await cleanup()
  } catch (cleanupError) {
    logger.error(logKey, { error: normalizeErrorMessage(cleanupError) })
  }
}

async function rollbackProvisionedResources(
  accountId: string,
  created: Partial<TenantResources>,
  apiToken: string
): Promise<void> {
  const { d1DatabaseId, kvNamespaceId, r2BucketName } = created

  if (d1DatabaseId) {
    await tryCleanup('provisioning_cleanup_d1_failed', () =>
      deprovisionD1(accountId, d1DatabaseId, apiToken)
    )
  }

  if (kvNamespaceId) {
    await tryCleanup('provisioning_cleanup_kv_failed', () =>
      deprovisionKV(accountId, kvNamespaceId, apiToken)
    )
  }

  if (r2BucketName) {
    await tryCleanup('provisioning_cleanup_r2_failed', () =>
      deprovisionR2(accountId, r2BucketName, apiToken)
    )
  }
}

export async function provisionTenant(
  db: Database,
  accountId: string,
  tenantSlug: string,
  tenantId: string,
  apiToken: string,
  migrations: Array<{ name: string; sql: string }> = []
): Promise<TenantResources> {
  const created: Partial<TenantResources> = {}

  try {
    const resources = await createTenantResources(created, accountId, tenantSlug, apiToken)

    await runTenantMigrations(accountId, resources.d1DatabaseId, apiToken, migrations)

    await tenantsRepository.setResources(db, tenantId, {
      ...resources,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    return resources
  } catch (error) {
    logger.error('provisioning_failed_attempting_cleanup', { error: normalizeErrorMessage(error) })

    await rollbackProvisionedResources(accountId, created, apiToken)

    throw error
  }
}

export async function deprovisionD1(
  accountId: string,
  databaseId: string,
  apiToken: string
): Promise<void> {
  const url = `${CF_API_BASE}/accounts/${accountId}/d1/database/${databaseId}`
  const response = await fetch(url, {
    method: 'DELETE',
    headers: createHeaders(apiToken),
  })

  const data = (await response.json()) as CloudflareApiResponse

  if (!data.success) {
    const errorMsg = data.errors?.[0]?.message || 'Unknown error'
    if (isNotFoundError(data, response.status)) return
    throw new Error(`Failed to deprovision D1 database: ${errorMsg}`)
  }
}

export async function deprovisionKV(
  accountId: string,
  namespaceId: string,
  apiToken: string
): Promise<void> {
  const url = `${CF_API_BASE}/accounts/${accountId}/storage/kv/namespaces/${namespaceId}`
  const response = await fetch(url, {
    method: 'DELETE',
    headers: createHeaders(apiToken),
  })

  const data = (await response.json()) as CloudflareApiResponse

  if (!data.success) {
    const errorMsg = data.errors?.[0]?.message || 'Unknown error'
    if (isNotFoundError(data, response.status)) return
    throw new Error(`Failed to deprovision KV namespace: ${errorMsg}`)
  }
}

export async function deprovisionR2(
  accountId: string,
  bucketName: string,
  apiToken: string
): Promise<void> {
  const url = `${CF_API_BASE}/accounts/${accountId}/r2/buckets/${bucketName}`
  const response = await fetch(url, {
    method: 'DELETE',
    headers: createHeaders(apiToken),
  })

  const data = (await response.json()) as CloudflareApiResponse

  if (!data.success) {
    const errorMsg = data.errors?.[0]?.message || 'Unknown error'
    if (isNotFoundError(data, response.status)) return
    throw new Error(`Failed to deprovision R2 bucket: ${errorMsg}`)
  }
}

export async function deprovisionTenant(
  db: Database,
  accountId: string,
  tenantSlug: string,
  tenantId: string,
  apiToken: string
): Promise<void> {
  const resources = await tenantsRepository.getResources(db, tenantId)

  if (!resources) {
    throw new Error(`No resources found for tenant ${tenantSlug}`)
  }

  const errors: Error[] = []

  if (resources.d1DatabaseId) {
    try {
      await deprovisionD1(accountId, resources.d1DatabaseId, apiToken)
    } catch (error) {
      errors.push(error as Error)
    }
  }

  if (resources.kvNamespaceId) {
    try {
      await deprovisionKV(accountId, resources.kvNamespaceId, apiToken)
    } catch (error) {
      errors.push(error as Error)
    }
  }

  if (resources.r2BucketName) {
    try {
      await deprovisionR2(accountId, resources.r2BucketName, apiToken)
    } catch (error) {
      errors.push(error as Error)
    }
  }

  if (errors.length > 0) {
    throw new Error(
      `Failed to deprovision some resources: ${errors.map((e) => e.message).join('; ')}`
    )
  }

  await tenantsRepository.deleteResources(db, tenantId)
}
