// fallow-ignore-file unused-file
import { Type, createSchema } from './typebox'
import { id, timestamp } from './common'



export const webhookEventType = createSchema(
  Type.Union([
    Type.Literal('entry.created'),
    Type.Literal('entry.updated'),
    Type.Literal('entry.deleted'),
    Type.Literal('entry.published'),
    Type.Literal('entry.unpublished'),
    Type.Literal('entry.scheduled'),
    Type.Literal('entry.bulk_updated'),
    Type.Literal('relation.linked'),
    Type.Literal('relation.unlinked'),
    Type.Literal('collection.created'),
    Type.Literal('collection.updated'),
    Type.Literal('collection.deleted'),
    Type.Literal('tenant.created'),
    Type.Literal('tenant.activated'),
    Type.Literal('tenant.suspended'),
    Type.Literal('tenant.deleted'),
    Type.Literal('tenant.limit_reached'),
  ])
)

export type WebhookEventType = typeof webhookEventType.infer


export const retryBackoff = createSchema(
  Type.Union([
    Type.Literal('exponential'),
    Type.Literal('linear'),
  ])
)

export type RetryBackoff = typeof retryBackoff.infer

export const retryConfig = createSchema(
  Type.Object({
    maxRetries: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
    backoff: Type.Optional(retryBackoff),
    timeout: Type.Optional(Type.Integer({ minimum: 5, maximum: 120 })),
  })
)

export type RetryConfig = typeof retryConfig.infer


export const webhookEventPayload = createSchema(
  Type.Object({
    id,
    event: webhookEventType,
    timestamp,
    data: Type.Object({
      before: Type.Optional(Type.Unknown()),
      after: Type.Optional(Type.Unknown()),
      metadata: Type.Optional(Type.Unknown()),
    }),
  })
)

export type WebhookEventPayload = typeof webhookEventPayload.infer


export const createWebhookPayload = createSchema(
  Type.Object({
    url: Type.RegExp(/^https?:\/\/.+/),
    events: Type.Array(webhookEventType),
    secret: Type.String({ minLength: 16 }),
    headers: Type.Optional(Type.Record(Type.String(), Type.String())),
    enabled: Type.Optional(Type.Boolean()),
    maxRetries: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
    backoff: Type.Optional(retryBackoff),
    timeout: Type.Optional(Type.Integer({ minimum: 5, maximum: 120 })),
  })
)

export type CreateWebhookPayload = typeof createWebhookPayload.infer

export const updateWebhookPayload = createSchema(
  Type.Object({
    url: Type.Optional(Type.RegExp(/^https?:\/\/.+/)),
    events: Type.Optional(Type.Array(webhookEventType)),
    secret: Type.Optional(Type.String({ minLength: 16 })),
    headers: Type.Optional(Type.Record(Type.String(), Type.String())),
    enabled: Type.Optional(Type.Boolean()),
    maxRetries: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
    backoff: Type.Optional(retryBackoff),
    timeout: Type.Optional(Type.Integer({ minimum: 5, maximum: 120 })),
  })
)

export type UpdateWebhookPayload = typeof updateWebhookPayload.infer


export const deliveryStatus = createSchema(
  Type.Union([
    Type.Literal('pending'),
    Type.Literal('delivered'),
    Type.Literal('failed'),
  ])
)

export type DeliveryStatus = typeof deliveryStatus.infer

export const webhookDelivery = createSchema(
  Type.Object({
    id,
    webhookId: id,
    eventId: id,
    eventType: webhookEventType,
    payload: Type.Record(Type.String(), Type.Unknown()),
    status: deliveryStatus,
    attempts: Type.Integer({ minimum: 0 }),
    lastAttemptAt: Type.Optional(timestamp),
    nextRetryAt: Type.Optional(timestamp),
    responseStatus: Type.Optional(Type.Integer()),
    responseBody: Type.Optional(Type.String()),
    createdAt: timestamp,
  })
)

export type WebhookDelivery = typeof webhookDelivery.infer
