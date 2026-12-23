import type { Database } from '@/database/db'
import { collectionsRepository } from '@/collections/collections.repository'
import { normalizeAllowedAssetMimeTypes } from '@/assets/file-policy'
import { logger } from '@/observability/logger'
import type { ServiceResult } from '@/shared/types/result'
import { isLocaleCode } from '@/shared/schemas/locale'
import { rbacService } from '@/auth/rbac.service'
import { rbacRepository } from '@/auth/rbac.repository'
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
  targetUrl?: string | null
  corsOrigin?: string | null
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
  targetUrl?: string | null
  corsOrigin?: string | null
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

// PE-234: editor/viewer are first-class builtins (authorization.ts,
// builtin-roles.ts, SAAS parity) — excluding them here made the
// service reject roles the gate understood.
const VALID_ROLES = ['owner', 'admin', 'editor', 'member', 'viewer'] as const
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

/**
 * R9 P1-07: custom roles are tenant `roles` rows addressed by name;
 * assignment accepts a builtin role or an existing custom role name.
 */
async function resolveAssignableRole(
  db: Database,
  tenantId: string,
  role: string
): Promise<boolean> {
  if (validateRole(role)) return true
  const custom = await rbacRepository.findRoleByTenantAndName(db, tenantId, role).catch(() => undefined)
  return custom !== undefined
}

function normalizeLocaleCatalog(locales?: string[]): string[] {
  if (!locales) return DEFAULT_TENANT_LOCALE_CATALOG
  return locales.map((locale) => locale.trim()).filter((locale) => locale.length > 0)
}

function validateLocaleCatalog(locales: string[]): string | null {
  if (locales.length === 0) return 'localeCatalog must be a non-empty array of locale codes'
  const invalid = locales.filter((code) => !isLocaleCode(code))
  if (invalid.length > 0) {
    return `localeCatalog contains invalid locale code(s): ${[...new Set(invalid)].join(', ')} (expected BCP 47 codes such as en, en-US, zh-Hans-CN)`
  }
  const unique = new Set(locales)
  if (unique.size !== locales.length) return 'localeCatalog must not contain duplicate locale codes'
  return null
}

function normalizeOptionalUrl(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null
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
  // R38 P3: server ceiling — the tenant setting can only lower the cap,
  // never raise it past the default (matches the clamped /config values).
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MEDIA_UPLOAD_MAX_DIMENSION
  return Math.min(value, DEFAULT_MEDIA_UPLOAD_MAX_DIMENSION)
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
  targetUrl?: string | null
  corsOrigin?: string | null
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
  input[field] = normalized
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
      await lifecycle.events?.publish('tenant.created', result.data, { actorId: actor.userId, db })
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
        db,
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
    // R8 P2: collections.tenantId carries no FK to tenants, so the row
    // delete below orphaned the tenant's collections (and their entries,
    // versions and relations). Delete the collections first — D1 enforces
    // entries.collectionId ON DELETE CASCADE — and fail closed (tenant row
    // kept, retryable) if a batch cannot be removed.
    if (existing) {
      try {
        for (let batch = 0; batch < 100; batch++) {
          const page = await collectionsRepository.findAll(db, id)
          if (page.length === 0) break
          for (const collection of page) {
            await collectionsRepository.deleteById(db, collection.id, id)
          }
          if (batch === 99) {
            throw new Error('tenant collection cascade exceeded the 100-batch bound')
          }
        }
      } catch (err) {
        logger.error('tenant_delete_collection_cascade_failed', {
          tenantId: id,
          error: err instanceof Error ? err.message : String(err),
        })
        return {
          success: false,
          error: {
            code: 'DELETE_FAILED',
            message: `Tenant '${id}' not deleted: could not remove its collections; retry`,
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
      await lifecycle.events?.publish('tenant.deleted', existing, { actorId: lifecycle.actorId, db })
    }
    return { success: true, data: { id } }
  },

  async findTenantBySlug(db: Database, slug: string) {
    return tenantsRepository.findBySlug(db, slug)
  },

  async findTenantMembership(db: Database, tenantId: string, userId: string) {
    return tenantsRepository.findTenantUser(db, tenantId, userId)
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
    input: AddUserToTenantInput,
    // R35 P1-2: HTTP controllers pass the grantor capability; internal
    // provisioning callers omit it (trusted bootstrap path).
    actor?: { canGrantOwner: boolean }
  ): Promise<ServiceResult<{ tenantId: string; userId: string; role: string }>> {
    const tenant = await tenantsRepository.findById(db, tenantId)
    if (!tenant) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Tenant '${tenantId}' not found` },
      }
    }

    if (!(await resolveAssignableRole(db, tenantId, input.role))) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `Role must be one of: ${VALID_ROLES.join(', ')}, or an existing custom role name for this tenant`,
        },
      }
    }

    // R35 P1-2: only a tenant owner or super-admin may grant the owner role.
    if (input.role === 'owner' && actor && !actor.canGrantOwner) {
      return {
        success: false,
        error: {
          code: 'FORBIDDEN' as const,
          message: 'Only a tenant owner or super-admin can grant the owner role',
        },
      }
    }

    // R7 P1 (MAIN parity): resolve id-or-email before any membership
    // test/write — the dialog sends the typed email as userId.
    const resolvedUserId = await tenantsRepository.findUserIdByIdOrEmail(db, input.userId)
    if (!resolvedUserId) {
      return {
        success: false,
        error: {
          code: 'NOT_FOUND',
          message: `User '${input.userId}' not found. An invite by email requires an existing account.`,
        },
      }
    }

    const existing = await tenantsRepository.findTenantUser(db, tenantId, resolvedUserId)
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
      userId: resolvedUserId,
      role: input.role,
      createdAt: now,
    })

    return { success: true, data: row }
  },

  async removeUserFromTenant(
    db: Database,
    tenantId: string,
    userId: string,
    actor?: { canGrantOwner: boolean }
  ): Promise<ServiceResult<{ tenantId: string; userId: string }>> {
    // R13 P1-4: a tenant must never lose its sole owner via member removal.
        const currentRole = await tenantsRepository.findMembershipRoleByTenantId(db, tenantId, userId)
    if (currentRole === 'owner' && (await tenantsRepository.countTenantOwners(db, tenantId)) <= 1) {
      return { success: false, error: { code: 'FORBIDDEN' as const, message: 'Cannot remove the last owner of a tenant' } }
    }
    // R35 P1-2: only a tenant owner or super-admin may remove an owner.
    if (actor && !actor.canGrantOwner) {
      const targetRole = await tenantsRepository.findMembershipRoleByTenantId(db, tenantId, userId)
      if (targetRole === 'owner') {
        return {
          success: false,
          error: {
            code: 'FORBIDDEN' as const,
            message: 'Only a tenant owner or super-admin can remove an owner',
          },
        }
      }
    }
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
    role: string,
    actor?: { canGrantOwner: boolean }
  ): Promise<ServiceResult<{ tenantId: string; userId: string; role: string }>> {
    if (!(await resolveAssignableRole(db, tenantId, role))) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `Role must be one of: ${VALID_ROLES.join(', ')}, or an existing custom role name for this tenant`,
        },
      }
    }

    const currentRole = await tenantsRepository.findMembershipRoleByTenantId(db, tenantId, userId)
    // R35 P1-2: only a tenant owner or super-admin may grant/revoke owner.
    if (actor && !actor.canGrantOwner && (role === 'owner' || currentRole === 'owner')) {
      return {
        success: false,
        error: { code: 'FORBIDDEN' as const, message: 'Only a tenant owner or super-admin can grant or revoke the owner role' },
      }
    }

    // R13 P1-4: a tenant must never lose its sole owner via demotion.
    if (role !== 'owner' && currentRole === 'owner' && (await tenantsRepository.countTenantOwners(db, tenantId)) <= 1) {
      return { success: false, error: { code: 'FORBIDDEN' as const, message: 'Cannot demote the last owner of a tenant' } }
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
