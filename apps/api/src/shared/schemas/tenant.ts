// fallow-ignore-file unused-file
import { Type, createSchema } from './typebox'
import { id, slug, timestamp } from './common'


export const tenantStatus = createSchema(
  Type.Union([
    Type.Literal('pending'),
    Type.Literal('active'),
    Type.Literal('suspended'),
    Type.Literal('disabled'),
    Type.Literal('inactive'),
  ])
)

export type TenantStatus = typeof tenantStatus.infer

export const tenantRole = createSchema(
  Type.Union([
    Type.Literal('owner'),
    Type.Literal('admin'),
    Type.Literal('member'),
  ])
)

export type TenantRole = typeof tenantRole.infer

export const tenant = createSchema(
  Type.Object({
    id,
    slug,
    name: Type.String(),
    status: tenantStatus,
    localeCatalog: Type.Array(Type.String()),
    targetUrl: Type.Optional(Type.String()),
    corsOrigin: Type.Optional(Type.String()),
    mediaUploadMaxBytes: Type.Number(),
    mediaUploadMaxDimension: Type.Number(),
    mediaAllowedMimeTypes: Type.Array(Type.String()),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
)

export type Tenant = typeof tenant.infer

export const createTenantInput = createSchema(
  Type.Object({
    name: Type.String(),
    slug,
    localeCatalog: Type.Optional(Type.Array(Type.String())),
    targetUrl: Type.Optional(Type.String()),
    corsOrigin: Type.Optional(Type.String()),
    mediaUploadMaxBytes: Type.Optional(Type.Number()),
    mediaUploadMaxDimension: Type.Optional(Type.Number()),
    mediaAllowedMimeTypes: Type.Optional(Type.Array(Type.String())),
  })
)

export type CreateTenantInput = typeof createTenantInput.infer

export const updateTenantInput = createSchema(
  Type.Object({
    name: Type.Optional(Type.String()),
    slug: Type.Optional(slug),
    status: Type.Optional(tenantStatus),
    localeCatalog: Type.Optional(Type.Array(Type.String())),
    targetUrl: Type.Optional(Type.String()),
    corsOrigin: Type.Optional(Type.String()),
    mediaUploadMaxBytes: Type.Optional(Type.Number()),
    mediaUploadMaxDimension: Type.Optional(Type.Number()),
    mediaAllowedMimeTypes: Type.Optional(Type.Array(Type.String())),
  })
)

export type UpdateTenantInput = typeof updateTenantInput.infer

export const tenantUser = createSchema(
  Type.Object({
    tenantId: id,
    userId: id,
    role: tenantRole,
    createdAt: timestamp,
  })
)

export type TenantUser = typeof tenantUser.infer

export const addUserToTenantInput = createSchema(
  Type.Object({
    userId: id,
    role: tenantRole,
  })
)

export type AddUserToTenantInput = typeof addUserToTenantInput.infer

export const tenantResources = createSchema(
  Type.Object({
    tenantId: id,
    d1DatabaseId: Type.Optional(Type.String()),
    kvNamespaceId: Type.Optional(Type.String()),
    r2BucketName: Type.Optional(Type.String()),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
)

export type TenantResources = typeof tenantResources.infer
