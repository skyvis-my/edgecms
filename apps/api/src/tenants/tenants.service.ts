import type { Database } from '@/database/db'
import { normalizeAllowedAssetMimeTypes } from '@/assets/file-policy'
import { logger } from '@/observability/logger'
import type { ServiceResult } from '@/shared/types/result'
import { rbacService } from '@/auth/rbac.service'
import { buildBuiltInSeedRows } from '@/auth/builtin-roles'
import { permissions, roles, tenants } from '@/database/schema'
import {
  deprovisionTenant as deprovisionTenantResources,
  provisionTenant as provisionTenantResources,
  type TenantResources,
} from './provisioning.service'
import {
  type TenantRow,
  type TenantUserDetail,
  type TenantWithUserCount,
  tenantsRepository,
} from './tenants.repository'
import { invalidateCorsCache } from './cors-cache'
import { clearTenantIsolateCache } from './tenant-cache'
import type {
  InitialTenantStatus,
  ResolvedHostPolicies,
  TenantCreationActor,
} from '@/host/host-policies'
import { type TenantEventPublisher, tenantStatusTransitionEvent } from '@/host/tenant-events'
import type { LimitEnforcer } from '@/host/limits'

interface CreateTenantInput {
  name: string
  slug: string
  localeCatalog?: string[]
  targetUrl?: string
  corsOrigin?: string
  mediaUploadMaxBytes?: number
  mediaUploadMaxDimension?: number
  mediaAllowedMimeTypes?: string[]
}

interface CreateTenantOptions {
  ownerUserId?: string
  initialStatus?: 'active' | 'pending'
}

interface TenantLifecycleContext {
  events?: TenantEventPublisher
  actorId?: string
  limits?: LimitEnforcer
}

const TENANT_STATUSES = ['pending', 'active', 'suspended', 'disabled', 'inactive'] as const

interface UpdateTenantInput {
  name?: string
  slug?: string
  status?: string
  localeCatalog?: string[]
  targetUrl?: string
  corsOrigin?: string
  mediaUploadMaxBytes?: number
  mediaUploadMaxDimension?: number
  mediaAllowedMimeTypes?: string[]
  requireMfa?: boolean
}

interface ProvisionTenantInput {
  accountId: string
  apiToken: string
}

interface AddUserToTenantInput {
  userId: string
  role: string
}

const VALID_ROLES = ['owner', 'admin', 'member'] as const
type TenantRole = (typeof VALID_ROLES)[number]
const DEFAULT_TENANT_LOCALE_CATALOG = ['en']
const DEFAULT_MEDIA_UPLOAD_MAX_BYTES = 5 * 1024 * 1024
const DEFAULT_MEDIA_UPLOAD_MAX_DIMENSION = 2048

function validateSlug(slug: string): boolean {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)
}

function validateRole(role: string): role is TenantRole {
  return VALID_ROLES.includes(role as TenantRole)
}

function normalizeLocaleCatalog(locales?: string[]): string[] {
  if (!locales) return DEFAULT_TENANT_LOCALE_CATALOG
  return locales.map((locale) => locale.trim()).filter((locale) => locale.length > 0)
}

function validateLocaleCatalog(locales: string[]): string | null {
  if (locales.length === 0) return 'localeCatalog must be a non-empty array of locale codes'
  const unique = new Set(locales)
  if (unique.size !== locales.length) return 'localeCatalog must not contain duplicate locale codes'
  return null
}

function normalizeOptionalUrl(value: string | undefined): string | null {
  if (value === undefined) return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function validateHttpUrl(value: string, field: 'targetUrl' | 'corsOrigin'): string | null {
  try {
    const urls = field === 'corsOrigin' ? value.split(',').map((u) => u.trim()).filter(Boolean) : [value]
    if (urls.length === 0) return `${field} must not be empty`
    for (const url of urls) {
      const parsed = new URL(url)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return `${field} must use http or https`
      }
    }
    return null
  } catch {
    return `${field} must be a valid URL`
  }
}

function normalizeMediaUploadMaxBytes(value: number | undefined): number {
  return value ?? DEFAULT_MEDIA_UPLOAD_MAX_BYTES
}

function normalizeMediaUploadMaxDimension(value: number | undefined): number {
  return value ?? DEFAULT_MEDIA_UPLOAD_MAX_DIMENSION
}

function validateAllowedMimeTypes(value: string[]): string | null {
  if (value.length === 0) return 'mediaAllowedMimeTypes must include at least one safe MIME type'
  return null
}

function validatePositiveInteger(value: number, field: string): string | null {
  if (!Number.isInteger(value) || value < 1) {
    return `${field} must be a positive integer`
  }
  return null
}

type TenantValidationFailure = { code: string; message: string }

async function validateTenantCreateInput(
  db: Database,
  input: CreateTenantInput
): Promise<{ error: TenantValidationFailure } | { normalized: NormalizedTenantFields }> {
  if (!validateSlug(input.slug)) {
    return {
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Slug must be lowercase alphanumeric with hyphens, no leading/trailing hyphens',
      },
    }
  }
  const existing = await tenantsRepository.findBySlug(db, input.slug)
  if (existing) {
    return { error: { code: 'CONFLICT', message: `Tenant with slug '${input.slug}' already exists` } }
  }
  const normalized = normalizeTenantFields(input)
  const checks = [
    () => validateLocaleCatalog(normalized.localeCatalog),
    () => validatePositiveInteger(normalized.mediaUploadMaxBytes, 'mediaUploadMaxBytes'),
    () => validatePositiveInteger(normalized.mediaUploadMaxDimension, 'mediaUploadMaxDimension'),
    () => validateAllowedMimeTypes(normalized.mediaAllowedMimeTypes),
  ] as const
  for (const check of checks) {
    const message = check()
    if (message) return { error: { code: 'VALIDATION_ERROR', message } }
  }
  if (normalized.targetUrl) {
    const urlError = validateHttpUrl(normalized.targetUrl, 'targetUrl')
    if (urlError) return { error: { code: 'VALIDATION_ERROR', message: urlError } }
  }
  if (normalized.corsOrigin) {
    const urlError = validateHttpUrl(normalized.corsOrigin, 'corsOrigin')
    if (urlError) return { error: { code: 'VALIDATION_ERROR', message: urlError } }
  }
  return { normalized }
}

interface NormalizedTenantFields {
  localeCatalog: string[]
  targetUrl: string | null
  corsOrigin: string | null
  mediaUploadMaxBytes: number
  mediaUploadMaxDimension: number
  mediaAllowedMimeTypes: string[]
}

function normalizeTenantFields(input: {
  localeCatalog?: string[]
  targetUrl?: string
  corsOrigin?: string
  mediaUploadMaxBytes?: number
  mediaUploadMaxDimension?: number
  mediaAllowedMimeTypes?: string[]
}): NormalizedTenantFields {
  return {
    localeCatalog: normalizeLocaleCatalog(input.localeCatalog),
    targetUrl: normalizeOptionalUrl(input.targetUrl),
    corsOrigin: normalizeOptionalUrl(input.corsOrigin),
    mediaUploadMaxBytes: normalizeMediaUploadMaxBytes(input.mediaUploadMaxBytes),
    mediaUploadMaxDimension: normalizeMediaUploadMaxDimension(input.mediaUploadMaxDimension),
    mediaAllowedMimeTypes: normalizeAllowedAssetMimeTypes(input.mediaAllowedMimeTypes),
  }
}

async function validateTenantUpdateInput(
  db: Database,
  id: string,
  input: UpdateTenantInput
): Promise<TenantValidationFailure | null> {
  if (input.slug !== undefined) {
    const slugError = await validateUpdateSlug(db, id, input.slug)
    if (slugError) return slugError
  }
  if (
    input.status !== undefined &&
    !(TENANT_STATUSES as readonly string[]).includes(input.status)
  ) {
    return { code: 'VALIDATION_ERROR', message: `Status must be one of: ${TENANT_STATUSES.join(', ')}` }
  }
  const checks = [
    input.localeCatalog !== undefined && (() => validateLocalePatch(input)),
    input.targetUrl !== undefined && (() => validateUrlPatch(input, 'targetUrl')),
    input.corsOrigin !== undefined && (() => validateUrlPatch(input, 'corsOrigin')),
    input.mediaUploadMaxBytes !== undefined &&
      (() => validatePositiveIntPatch(input.mediaUploadMaxBytes!, 'mediaUploadMaxBytes')),
    input.mediaUploadMaxDimension !== undefined &&
      (() => validatePositiveIntPatch(input.mediaUploadMaxDimension!, 'mediaUploadMaxDimension')),
    input.mediaAllowedMimeTypes !== undefined && (() => validateMimeTypesPatch(input)),
  ].filter((check): check is () => TenantValidationFailure | null => check !== false)
  for (const check of checks) {
    const failure = check()
    if (failure) return failure
  }
  return null
}

async function validateUpdateSlug(
  db: Database,
  id: string,
  slug: string
): Promise<TenantValidationFailure | null> {
  if (!validateSlug(slug)) {
    return {
      code: 'VALIDATION_ERROR',
      message: 'Slug must be lowercase alphanumeric with hyphens, no leading/trailing hyphens',
    }
  }
  const conflict = await tenantsRepository.findBySlug(db, slug)
  if (conflict && conflict.id !== id) {
    return { code: 'CONFLICT', message: `Tenant with slug '${slug}' already exists` }
  }
  return null
}

function validateLocalePatch(input: UpdateTenantInput): TenantValidationFailure | null {
  const normalized = normalizeLocaleCatalog(input.localeCatalog)
  const error = validateLocaleCatalog(normalized)
  if (error) return { code: 'VALIDATION_ERROR', message: error }
  input.localeCatalog = normalized
  return null
}

function validateUrlPatch(
  input: UpdateTenantInput,
  field: 'targetUrl' | 'corsOrigin'
): TenantValidationFailure | null {
  const normalized = normalizeOptionalUrl(input[field])
  if (normalized) {
    const urlError = validateHttpUrl(normalized, field)
    if (urlError) return { code: 'VALIDATION_ERROR', message: urlError }
  }
  input[field] = normalized ?? undefined
  return null
}

function validatePositiveIntPatch(
  value: number,
  field: 'mediaUploadMaxBytes' | 'mediaUploadMaxDimension'
): TenantValidationFailure | null {
  const error = validatePositiveInteger(value, field)
  if (error) return { code: 'VALIDATION_ERROR', message: error }
  return null
}

function validateMimeTypesPatch(input: UpdateTenantInput): TenantValidationFailure | null {
  const normalized = normalizeAllowedAssetMimeTypes(input.mediaAllowedMimeTypes)
  const error = validateAllowedMimeTypes(normalized)
  if (error) return { code: 'VALIDATION_ERROR', message: error }
  input.mediaAllowedMimeTypes = normalized
  return null
}

async function createTenantBatched(
  db: Database,
  input: CreateTenantInput,
  options: CreateTenantOptions,
  tenantValues: Parameters<typeof tenantsRepository.create>[1],
  id: string,
  now: string
): Promise<ServiceResult<TenantRow> | null> {
  const batched = db as unknown as {
    batch?: (queries: Parameters<Database['batch']>[0]) => ReturnType<Database['batch']>
  }
  if (typeof batched.batch !== 'function') return null

  const { roleRows, permRows } = buildBuiltInSeedRows(id, now)
  const ownerRow = options.ownerUserId
    ? [
        tenantsRepository.addUserToTenantQuery(db, {
          tenantId: id,
          userId: options.ownerUserId,
          role: 'owner',
          createdAt: now,
        }),
      ]
    : []
  try {
    await batched.batch([
      db.insert(tenants).values(tenantValues),
      db.insert(roles).values(roleRows),
      db.insert(permissions).values(permRows),
      ...ownerRow,
    ])
  } catch (err) {
    const conflict = uniqueRaceConflict(err, input.slug)
    if (conflict) return { success: false, error: conflict }
    throw err
  }
  const created = await tenantsRepository.findBySlug(db, input.slug)
  if (!created) {
    throw new Error('Failed to create tenant: batch committed but row not found')
  }
  clearTenantIsolateCache(input.slug)
  return { success: true, data: created }
}

function uniqueRaceConflict(err: unknown, slug: string): TenantValidationFailure | null {
  if (err instanceof Error && /unique/i.test(err.message)) {
    return { code: 'CONFLICT', message: `Tenant with slug '${slug}' already exists` }
  }
  return null
}

async function deprovisionBeforeRowDelete(
  db: Database,
  id: string,
  existing: TenantRow,
  deprovision?: { accountId: string; apiToken: string }
): Promise<boolean> {
  try {
    const resources = await tenantsRepository.getResources(db, id)
    const hasResources =
      resources && (resources.d1DatabaseId || resources.kvNamespaceId || resources.r2BucketName)
    if (hasResources) {
      if (deprovision?.accountId && deprovision?.apiToken) {
        await deprovisionTenantResources(
          db,
          deprovision.accountId,
          existing.slug,
          id,
          deprovision.apiToken
        )
      } else {
        logger.warn('tenant_delete_without_deprovision', {
          tenantId: id,
          slug: existing.slug,
        })
      }
    }
    return false
  } catch (err) {
    logger.error('tenant_deprovision_before_delete_failed', {
      tenantId: id,
      error: err instanceof Error ? err.message : String(err),
    })
    return true
  }
}

export const tenantsService = {
  async findAll(db: Database): Promise<ServiceResult<TenantWithUserCount[]>> {
    const data = await tenantsRepository.findAllWithUserCount(db)
    return { success: true, data }
  },

  async findByIdOrSlug(db: Database, idOrSlug: string): Promise<ServiceResult<TenantRow>> {
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    if (UUID_RE.test(idOrSlug)) {
      const byId = await tenantsRepository.findById(db, idOrSlug)
      if (byId) return { success: true, data: byId }
      const bySlug = await tenantsRepository.findBySlug(db, idOrSlug)
      if (bySlug) return { success: true, data: bySlug }
    } else {
      const bySlug = await tenantsRepository.findBySlug(db, idOrSlug)
      if (bySlug) return { success: true, data: bySlug }
      const byId = await tenantsRepository.findById(db, idOrSlug)
      if (byId) return { success: true, data: byId }
    }

    return {
      success: false,
      error: { code: 'NOT_FOUND', message: `Tenant '${idOrSlug}' not found` },
    }
  },

  async findByIdOrSlugWithUsers(
    db: Database,
    idOrSlug: string
  ): Promise<ServiceResult<TenantRow & { users: TenantUserDetail[] }>> {
    const tenantResult = await this.findByIdOrSlug(db, idOrSlug)
    if (!tenantResult.success) return tenantResult

    const users = await tenantsRepository.findTenantUsersWithDetails(db, tenantResult.data.id)
    return { success: true, data: { ...tenantResult.data, users } }
  },

  async findTenantUsersWithDetails(
    db: Database,
    tenantId: string
  ): Promise<ServiceResult<TenantUserDetail[]>> {
    const tenant = await tenantsRepository.findById(db, tenantId)
    if (!tenant) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Tenant '${tenantId}' not found` },
      }
    }

    const data = await tenantsRepository.findTenantUsersWithDetails(db, tenantId)
    return { success: true, data }
  },

  async create(
    db: Database,
    input: CreateTenantInput,
    options: CreateTenantOptions = {}
  ): Promise<ServiceResult<TenantRow>> {
    const validated = await validateTenantCreateInput(db, input)
    if ('error' in validated) {
      return { success: false, error: validated.error }
    }
    const {
      localeCatalog,
      targetUrl,
      corsOrigin,
      mediaUploadMaxBytes,
      mediaUploadMaxDimension,
      mediaAllowedMimeTypes,
    } = validated.normalized

    const now = new Date().toISOString()
    const id = crypto.randomUUID()
    const tenantValues = {
      id,
      name: input.name,
      slug: input.slug,
      status: options.initialStatus ?? 'active',
      localeCatalog,
      targetUrl,
      corsOrigin,
      mediaUploadMaxBytes,
      mediaUploadMaxDimension,
      mediaAllowedMimeTypes,
      createdAt: now,
      updatedAt: now,
    }

    const batchedResult = await createTenantBatched(db, input, options, tenantValues, id, now)
    if (batchedResult) {
      return batchedResult
    }

    let row: TenantRow
    try {
      row = await tenantsRepository.create(db, tenantValues)
    } catch (err) {
      const conflict = uniqueRaceConflict(err, input.slug)
      if (conflict) return { success: false, error: conflict }
      throw err
    }

    try {
      await rbacService.seedBuiltInRoles(db, id)
      if (options.ownerUserId) {
        await tenantsRepository.addUserToTenant(db, {
          tenantId: id,
          userId: options.ownerUserId,
          role: 'owner',
          createdAt: now,
        })
      }
    } catch (err) {
      await tenantsRepository.deleteById(db, id).catch(() => false)
      throw err
    }

    clearTenantIsolateCache(input.slug)
    return { success: true, data: row }
  },

  async authorizeCreation(
    actor: TenantCreationActor,
    host: Pick<ResolvedHostPolicies, 'canCreateTenant'>,
    limits?: LimitEnforcer
  ): Promise<ServiceResult<{ initialStatus: InitialTenantStatus }>> {
    const decision = await host.canCreateTenant(actor)
    if (!decision.allowed) {
      return {
        success: false,
        error: {
          code: 'FORBIDDEN',
          message: decision.reason ?? 'Tenant creation is not allowed for this account',
        },
      }
    }
    const exceeded = await limits?.check(undefined, {
      dimension: 'tenants',
      amount: 1,
      actor: { userId: actor.userId, email: actor.email },
    })
    if (exceeded) {
      const error = { code: exceeded.code, message: exceeded.message, details: exceeded.details }
      return { success: false, error }
    }
    return { success: true, data: { initialStatus: decision.initialStatus } }
  },

  async createAuthorized(
    db: Database,
    input: CreateTenantInput,
    actor: TenantCreationActor,
    initialStatus: InitialTenantStatus,
    lifecycle: TenantLifecycleContext = {}
  ): Promise<ServiceResult<TenantRow>> {
    const becomesOwner = actor.source === 'onboarding' || !actor.isSuperAdmin
    const result = await tenantsService.create(db, input, {
      ownerUserId: becomesOwner ? actor.userId : undefined,
      initialStatus,
    })
    if (result.success) {
      await lifecycle.events?.publish('tenant.created', result.data, { actorId: actor.userId })
    }
    return result
  },

  async createForActor(
    db: Database,
    input: CreateTenantInput,
    actor: TenantCreationActor,
    host: Pick<ResolvedHostPolicies, 'canCreateTenant'>,
    lifecycle: TenantLifecycleContext = {}
  ): Promise<ServiceResult<TenantRow>> {
    const authorized = await tenantsService.authorizeCreation(actor, host, lifecycle.limits)
    if (!authorized.success) return authorized
    return tenantsService.createAuthorized(db, input, actor, authorized.data.initialStatus, lifecycle)
  },

  async update(
    db: Database,
    id: string,
    input: UpdateTenantInput,
    lifecycle: TenantLifecycleContext = {}
  ): Promise<ServiceResult<TenantRow>> {
    const existing = await tenantsRepository.findById(db, id)
    if (!existing) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Tenant '${id}' not found` },
      }
    }

    const updateValidationError = await validateTenantUpdateInput(db, id, input)
    if (updateValidationError) {
      return { success: false, error: updateValidationError }
    }

    const now = new Date().toISOString()
    const updated = await tenantsRepository.update(db, id, {
      ...input,
      updatedAt: now,
    })

    if (!updated) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Tenant '${id}' not found` },
      }
    }

    invalidateCorsCache(updated.slug)
    clearTenantIsolateCache(updated.slug)
    if (existing.slug !== updated.slug) {
      invalidateCorsCache(existing.slug)
      clearTenantIsolateCache(existing.slug)
    }

    const transition = tenantStatusTransitionEvent(existing.status, updated.status)
    if (transition) {
      await lifecycle.events?.publish(transition, updated, {
        previousStatus: existing.status,
        actorId: lifecycle.actorId,
      })
    }

    return { success: true, data: updated }
  },

  async deleteById(
    db: Database,
    id: string,
    deprovision?: { accountId: string; apiToken: string },
    lifecycle: TenantLifecycleContext = {}
  ): Promise<ServiceResult<{ id: string }>> {
    const existing = await tenantsRepository.findById(db, id)
    if (existing) {
      const deprovisionFailed = await deprovisionBeforeRowDelete(db, id, existing, deprovision)
      if (deprovisionFailed) {
        return {
          success: false,
          error: {
            code: 'DEPROVISIONING_ERROR',
            message: `Tenant '${id}' not deleted: deprovision failed, retry with credentials`,
          },
        }
      }
    }
    const deleted = await tenantsRepository.deleteById(db, id)
    if (!deleted) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Tenant '${id}' not found` },
      }
    }
    if (existing?.slug) {
      invalidateCorsCache(existing.slug)
      clearTenantIsolateCache(existing.slug)
    }
    if (existing) {
      await lifecycle.events?.publish('tenant.deleted', existing, { actorId: lifecycle.actorId })
    }
    return { success: true, data: { id } }
  },

  async findUserTenants(db: Database, userId: string): Promise<ServiceResult<TenantRow[]>> {
    const data = await tenantsRepository.findUserTenants(db, userId)
    return { success: true, data }
  },

  async findTenantUsers(
    db: Database,
    tenantId: string
  ): Promise<
    ServiceResult<Array<{ tenantId: string; userId: string; role: string; createdAt: string }>>
  > {
    const tenant = await tenantsRepository.findById(db, tenantId)
    if (!tenant) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Tenant '${tenantId}' not found` },
      }
    }

    const data = await tenantsRepository.findTenantUsers(db, tenantId)
    return { success: true, data }
  },

  async addUserToTenant(
    db: Database,
    tenantId: string,
    input: AddUserToTenantInput
  ): Promise<ServiceResult<{ tenantId: string; userId: string; role: string }>> {
    const tenant = await tenantsRepository.findById(db, tenantId)
    if (!tenant) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Tenant '${tenantId}' not found` },
      }
    }

    if (!validateRole(input.role)) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `Role must be one of: ${VALID_ROLES.join(', ')}`,
        },
      }
    }

    const existing = await tenantsRepository.findTenantUser(db, tenantId, input.userId)
    if (existing) {
      return {
        success: false,
        error: {
          code: 'CONFLICT',
          message: `User '${input.userId}' is already a member of tenant '${tenantId}'`,
        },
      }
    }

    const now = new Date().toISOString()
    const row = await tenantsRepository.addUserToTenant(db, {
      tenantId,
      userId: input.userId,
      role: input.role,
      createdAt: now,
    })

    return { success: true, data: row }
  },

  async removeUserFromTenant(
    db: Database,
    tenantId: string,
    userId: string
  ): Promise<ServiceResult<{ tenantId: string; userId: string }>> {
    const deleted = await tenantsRepository.removeUserFromTenant(db, tenantId, userId)
    if (!deleted) {
      return {
        success: false,
        error: {
          code: 'NOT_FOUND',
          message: `User '${userId}' is not a member of tenant '${tenantId}'`,
        },
      }
    }
    return { success: true, data: { tenantId, userId } }
  },

  async updateUserRole(
    db: Database,
    tenantId: string,
    userId: string,
    role: string
  ): Promise<ServiceResult<{ tenantId: string; userId: string; role: string }>> {
    if (!validateRole(role)) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `Role must be one of: ${VALID_ROLES.join(', ')}`,
        },
      }
    }

    const updated = await tenantsRepository.updateUserRole(db, tenantId, userId, role)
    if (!updated) {
      return {
        success: false,
        error: {
          code: 'NOT_FOUND',
          message: `User '${userId}' is not a member of tenant '${tenantId}'`,
        },
      }
    }

    return { success: true, data: updated }
  },

  async provision(
    db: Database,
    tenantId: string,
    input: ProvisionTenantInput
  ): Promise<ServiceResult<TenantResources>> {
    const tenant = await tenantsRepository.findById(db, tenantId)
    if (!tenant) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Tenant '${tenantId}' not found` },
      }
    }

    const existing = await tenantsRepository.getResources(db, tenantId)
    if (existing?.d1DatabaseId || existing?.kvNamespaceId || existing?.r2BucketName) {
      return {
        success: false,
        error: {
          code: 'CONFLICT',
          message: `Tenant '${tenantId}' already has provisioned resources`,
        },
      }
    }

    try {
      const resources = await provisionTenantResources(
        db,
        input.accountId,
        tenant.slug,
        tenantId,
        input.apiToken
      )
      return { success: true, data: resources }
    } catch (error) {
      return {
        success: false,
        error: {
          code: 'PROVISIONING_ERROR',
          message: error instanceof Error ? error.message : 'Unknown provisioning error',
        },
      }
    }
  },

  async deprovision(
    db: Database,
    tenantId: string,
    input: ProvisionTenantInput
  ): Promise<ServiceResult<{ id: string }>> {
    const tenant = await tenantsRepository.findById(db, tenantId)
    if (!tenant) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Tenant '${tenantId}' not found` },
      }
    }

    try {
      await deprovisionTenantResources(db, input.accountId, tenant.slug, tenantId, input.apiToken)
      return { success: true, data: { id: tenantId } }
    } catch (error) {
      return {
        success: false,
        error: {
          code: 'DEPROVISIONING_ERROR',
          message: error instanceof Error ? error.message : 'Unknown deprovisioning error',
        },
      }
    }
  },
}
