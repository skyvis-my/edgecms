import { ragService } from '@/ai/rag.service'
import { cdnPurgeService } from '@/cache/cdn-purge.service'
import { invalidateByTags } from '@/cache/invalidation.service'
import { collectionsRepository } from '@/collections/collections.repository'
import { commandsRepository } from '@/commands/commands.repository'
import { scheduleDeferredWork } from '@/commands/deferred-work'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import { ftsService } from '@/search/fts.service'
import { eventBus, type EventType } from '@/webhooks/event-bus'
import { outboxRepository } from '@/webhooks/outbox.repository'
import { publishSyncEvent } from '@/sync/sync-events'
import type { EntryRow } from './entries.repository'

/**
 * Shared REST publishing side-effect orchestration.
 *
 * Mirrors the command engine's post-execution sequence
 * (commands/engine.ts handlePostExecution) for direct REST mutations:
 *   1. change-log recording (sync/audit)
 *   2. KV snapshot invalidation + deferred CDN cache-tag purge
 *   3. webhook event emission (+ deferred frontend revalidation)
 *   4. RAG indexing on publish / vector removal on unpublish+delete
 *   5. FTS lexical sync on create/update (any status) / removal on delete
 *
 * Every step is best-effort: failures are logged and never block or fail
 * the committed write, matching engine behavior.
 *
 * IMPORTANT: effects are opt-in. The command handlers call entriesService
 * without an effects context because the engine already runs these side
 * effects after handler success; passing a context there would double-fire
 * webhooks/invalidation/audit. Only the REST controller supplies one.
 */

/** Caller-supplied bindings/context enabling REST side effects. */
export interface PublishingEffectsOptions {
  env?: Env
  kv?: KVNamespace
  /** Request/handler context used to resolve `waitUntil` for deferred work. */
  deferredSource?: unknown
  userId?: string
}

export interface PublishingEffectsInput {
  db: Database
  effects: PublishingEffectsOptions | undefined
  action: 'create' | 'update' | 'delete'
  entryId: string
  collectionId: string
  collectionSlug?: string
  before?: EntryRow | null
  after?: EntryRow | null
  tenantId?: string
}

/** Map a REST mutation to the same webhook event types the engine emits. */
function resolveEventType(input: PublishingEffectsInput): EventType {
  // Create-as-published emits BOTH events at the emit site below; this
  // primary type stays 'entry.created' (the revalidate payload names one).
  if (input.action === 'create') return 'entry.created'
  if (input.action === 'delete') return 'entry.deleted'
  const from = input.before?.status
  const to = input.after?.status
  if (to === 'published' && from !== 'published') return 'entry.published'
  if (from === 'published' && to !== 'published') return 'entry.unpublished'
  if (to === 'scheduled' && from !== 'scheduled') return 'entry.scheduled'
  // Mirror the command path (engine COMMAND_WEBHOOK_EVENT cancelSchedule):
  // leaving 'scheduled' for anything else cancels the pending schedule.
  if (from === 'scheduled' && to !== 'scheduled') return 'entry.schedule_cancelled'
  return 'entry.updated'
}

/**
 * Best-effort Vectorize teardown. `ragService.removeEntryVectors` is being
 * added concurrently by another agent; resolve it defensively via dynamic
 * import and skip with a log when it is not available yet.
 */
async function removeEntryVectorsBestEffort(
  db: Database,
  env: Env | undefined,
  entryId: string,
  tenantId?: string
): Promise<void> {
  try {
    const mod = await import('@/ai/rag.service')
    // Forks expose removePublishedEntry(env, entryId, tenantScope?)
    // instead of MAIN's removeEntryVectors(db, env, ...); prefer either.
    const rag = mod.ragService as unknown as {
      removeEntryVectors?: (
        db: Database,
        env: Env | undefined,
        entryId: string,
        tenantId?: string
      ) => Promise<unknown>
      removePublishedEntry?: (env: unknown, entryId: string, tenantId?: string) => Promise<unknown>
    }
    if (typeof rag.removeEntryVectors === 'function') {
      await rag.removeEntryVectors(db, env, entryId, tenantId)
      return
    }
    if (typeof rag.removePublishedEntry === 'function') {
      await rag.removePublishedEntry(env, entryId, tenantId)
      return
    }
    logger.info('rag_vector_removal_unavailable', { entryId })
  } catch (err) {
    logger.warn('rag_vector_removal_failed', {
      entryId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/**
 * Resolve the collection slug used to build revalidation paths.
 *
 * `collectionsRepository.findById` is fail-closed: it THROWS when the tenant
 * scope is missing rather than defaulting to 'global'. Callers reach this
 * function without a tenant whenever a mutation ran without tenant scope, so
 * the two failure modes have to be told apart instead of being swallowed
 * together:
 *   - no tenant scope  -> never attempt the lookup (an explicit 'global'
 *     widening could resolve a same-id collection belonging to another tenant);
 *   - collection row absent for this tenant -> a genuine data problem.
 *
 * Either way this stays best-effort: slug resolution never fails the committed
 * write, and the normal tenant-scoped path behaves exactly as before.
 */
async function resolveCollectionSlug(
  db: Database,
  collectionId: string,
  tenantId: string | undefined,
  entryId: string
): Promise<string | undefined> {
  const tenantScope = tenantId?.trim()
  if (!tenantScope) {
    logger.warn('rest_revalidation_scope_missing', {
      entryId,
      collectionId,
      reason: 'no tenant scope on this mutation; skipping collection lookup instead of defaulting to global',
    })
    return undefined
  }
  try {
    const collection = await collectionsRepository.findById(db, collectionId, tenantScope)
    if (!collection) {
      logger.warn('rest_revalidation_collection_missing', {
        entryId,
        collectionId,
        tenantId: tenantScope,
        reason: 'collection row not found for this tenant',
      })
      return undefined
    }
    return collection.slug || undefined
  } catch (err) {
    logger.warn('rest_revalidation_collection_lookup_failed', {
      entryId,
      collectionId,
      tenantId: tenantScope,
      error: err instanceof Error ? err.message : String(err),
    })
    return undefined
  }
}

/**
 * Run publishing side effects for a successful REST mutation.
 * Never throws; returns immediately when no effects context was supplied
 * (command path — the engine owns side effects there).
 */

/**
 * R6 P1 (MAIN parity): asset ids referenced by entry data — media objects
 * carry `assetId`; media URL strings embed `/assets/<uuid>` (or /media/).
 */
export function collectAssetIdsFromEntryData(data: unknown): string[] {
  const ids = new Set<string>()
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      const match = value.match(/\/(?:assets|media)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i)
      if (match?.[1]) ids.add(match[1])
      return
    }
    if (!value || typeof value !== 'object') return
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    const rec = value as Record<string, unknown>
    if (typeof rec.assetId === 'string' && rec.assetId.trim().length > 0) ids.add(rec.assetId)
    for (const child of Object.values(rec)) visit(child)
  }
  visit(data)
  return [...ids]
}

export async function runPublishingEffects(input: PublishingEffectsInput): Promise<void> {
  const { db, effects, action, entryId, collectionId, before, after, tenantId } = input
  if (!effects) return

  // Resolved up front for the revalidation metadata in step 3. This is a scoped
  // read that never throws, so it cannot affect the write that already committed.
  const collectionSlug =
    input.collectionSlug || (await resolveCollectionSlug(db, collectionId, tenantId, entryId))

  try {
    // 1. Record change log for sync/audit (full row for upsert semantics,
    // mirroring commands/handlers/entry-handlers.ts audit entries).
    try {
      const changes =
        action === 'delete' ? undefined : ((after ?? undefined) as unknown as Record<string, unknown> | undefined)
      await commandsRepository.insertChangeLogEntries({
        db,
        commandId: null,
        entries: [
          {
            entityType: 'entry',
            entityId: entryId,
            action,
            ...(changes ? { changes } : {}),
          },
        ],
        tenantScope: tenantId ?? null,
        timestamp: new Date().toISOString(),
      })
      // PE-267: announce to sync subscribers like the engine finalize leg.
      publishSyncEvent(
        { type: 'change', timestamp: new Date().toISOString() },
        tenantId?.trim() || 'global'
      )
    } catch (err) {
      logger.error('rest_changelog_recording_failed', {
        entryId,
        error: err instanceof Error ? err.message : String(err),
      })
    }

    // 2. Invalidate affected cache snapshots (KV) and edge caches (CDN).
    const cacheTags = [`collection:${collectionId}`, `entry:${entryId}`]
    if (effects.kv) {
      try {
        // Fork invalidateByTags has no tenantScope/truncated variants (MAIN parity gap noted).
        const result = await invalidateByTags(db, effects.kv, cacheTags)
        const failedKeys = result.failedKeys ?? []
        if (result.invalidatedKeys.length > 0) {
          logger.info('rest_cache_invalidation_completed', {
            invalidatedKeys: result.invalidatedKeys.length,
            tags: cacheTags.join(', '),
          })
        }
        // A capped purge-index read or a failed KV bump means stale snapshots are
        // still served. Logging only the successes made an incomplete purge
        // indistinguishable from a complete one.
        if (failedKeys.length > 0) {
          logger.error('rest_cache_invalidation_incomplete', {
            entryId,
            tags: cacheTags.join(', '),
            failedKeys: failedKeys.length,
            detail: 'stale snapshots remain reachable until TTL; CDN purge below is unaffected',
          })
        }
      } catch (err) {
        logger.error('rest_cache_invalidation_failed', {
          entryId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    scheduleDeferredWork(
      effects.deferredSource,
      cdnPurgeService.purgeCloudflareCacheTags(effects.env, cacheTags),
      'cdn_cache_purge'
    )

    // 3. Emit webhook event (non-blocking) with revalidation metadata.
    try {
      const row = after ?? before
      const entrySlug = typeof row?.slug === 'string' ? row.slug : undefined
      const paths: string[] = []
      if (collectionSlug && entrySlug) {
        paths.push(`/${collectionSlug}/${entrySlug}`)
        paths.push(`/${collectionSlug}`)
      } else if (entrySlug) {
        paths.push(`/${entrySlug}`)
      }
      const revalidate =
        paths.length > 0
          ? {
              paths,
              tags: cacheTags,
              entryId,
              ...(collectionSlug ? { collectionSlug } : {}),
            }
          : undefined

      const eventType = resolveEventType(input)
      const baseMetadata: Record<string, unknown> = {
        actor: { userId: effects.userId ?? null, source: 'rest' },
        syncChannel: tenantId?.trim() || 'global',
        ...(revalidate ? { revalidate } : {}),
      }
      // Durable intent first, mirroring the engine's H1 outbox: enqueue a
      // pending row BEFORE the live emit, linked via metadata.outboxEventId
      // so the relay replay dedups against the live delivery. A producer
      // failure or eviction after enqueue no longer loses the webhook.
      // (The mutation already committed before this step, so enqueue here
      // narrows — but cannot fully close — the commit-to-enqueue window;
      // enqueue failure is logged loudly and live emit is still attempted.)
      const emitDurable = async (type: EventType) => {
        const outboxEventId = crypto.randomUUID()
        const metadata: Record<string, unknown> = { ...baseMetadata, outboxEventId }
        try {
          await outboxRepository.enqueue(db, {
            eventId: outboxEventId,
            eventType: type,
            payload: {
              event: type,
              metadata,
              after: after ?? null,
              before: before ?? null,
            },
            tenantScope: tenantId?.trim() || 'global',
            commandId: null,
          })
        } catch (err) {
          logger.error('rest_webhook_outbox_enqueue_failed', {
            entryId,
            eventType: type,
            error: err instanceof Error ? err.message : String(err),
          })
        }
        await eventBus.emit(type, { before: before ?? null, after: after ?? null, metadata })
      }
      await emitDurable(eventType)
      // REST create-as-published (slice-14 P3-10): subscribers keyed on
      // entry.published never fired for rows born published. Emit it too
      // (created first, published second) instead of choosing one audience.
      if (input.action === 'create' && after?.status === 'published') {
        await emitDurable('entry.published')
      }

      if (effects.env?.FRONTEND_REVALIDATE_URL && revalidate) {
        scheduleDeferredWork(
          effects.deferredSource,
          cdnPurgeService.dispatchFrontendRevalidation(
            effects.env.FRONTEND_REVALIDATE_URL,
            {
              event: eventType,
              tags: revalidate.tags,
              paths: revalidate.paths,
              entryId: revalidate.entryId,
              collectionSlug: revalidate.collectionSlug,
            },
            effects.env.FRONTEND_REVALIDATE_SECRET
          ),
          'frontend_revalidation'
        )
      }
    } catch (err) {
      logger.error('rest_webhook_event_emission_failed', {
        entryId,
        error: err instanceof Error ? err.message : String(err),
      })
    }

    // 4. RAG: index published content; tear down vectors on unpublish/delete.
    if (after?.status === 'published') {
      scheduleDeferredWork(
        effects.deferredSource,
        ragService.indexPublishedEntry(db, effects.env, entryId, tenantId),
        'rag_indexing'
      )
    }
    const leftPublished = before?.status === 'published' && after?.status !== 'published'
    if (action === 'delete' || leftPublished) {
      await removeEntryVectorsBestEffort(db, effects.env, entryId, tenantId)
    }
    // R6 P1 (MAIN parity): retracting a published entry must purge the
    // immutable asset edge copies (`t:<scope>:a:<assetId>` tags,
    // max-age=31536000 immutable) of media it referenced — origin now
    // 404s draft-only media via the published-reference gate, but the CDN
    // copy would keep serving for a year.
    if (action === 'delete' || leftPublished) {
      const assetTags = collectAssetIdsFromEntryData(before?.data).map(
        (assetId) => `t:${tenantId?.trim() || 'global'}:a:${assetId}`
      )
      // R21 P2-07: purge EVERY referenced asset in 100-tag chunks.
      // R28 P2 (A14, MAIN parity): awaited inline — deferred void-detached
      // purges were losable, leaving immutable edge copies serving.
      for (let i = 0; i < assetTags.length; i += 100) {
        await cdnPurgeService.purgeCloudflareCacheTags(
          effects.env,
          assetTags.slice(i, i + 100)
        )
      }
    } else if (before?.status === 'published' && after?.status === 'published') {
      // R22 P2-01: published -> published edit un-referencing an asset
      // purges the removed asset's immutable copies (MAIN parity).
      const stillReferenced = new Set(collectAssetIdsFromEntryData(after.data))
      const removedTags = collectAssetIdsFromEntryData(before.data)
        .filter((assetId) => !stillReferenced.has(assetId))
        .map((assetId) => `t:${tenantId?.trim() || 'global'}:a:${assetId}`)
      for (let i = 0; i < removedTags.length; i += 100) {
        await cdnPurgeService.purgeCloudflareCacheTags(
          effects.env,
          removedTags.slice(i, i + 100)
        )
      }
    }


    // 5. FTS lexical index. Forks sync published entries only (their
    // pre-existing behavior); deletion removes the index row either way.
    if (action === 'delete') {
      await ftsService.removeEntry(db, entryId, tenantId)
    } else if (after?.status === 'published') {
      scheduleDeferredWork(
        effects.deferredSource,
        // R5 P2 #50: syncPublishedEntry's 3rd parameter is `locale`, not the
        // tenant — passing tenantId there stored it as the row locale and
        // derived tenant scope from `after.tenantId` alone (falling back to
        // 'global'). Carry the effects tenant scope on the entry instead,
        // matching entries.service scheduleFtsSync.
        ftsService.syncPublishedEntry(db, { ...after, tenantId }),
        'fts_indexing'
      )
    } else if (after && after.status !== 'published') {
      // R31 P2 (EntF3/A21): retract non-published rows from FTS (SAAS parity)
      // — a draft/archived update otherwise leaves a live index row.
      await ftsService.removeEntry(db, entryId, tenantId)
    }
  } catch (err) {
    // Final safety net: side effects must never fail the committed write.
    logger.error('rest_publishing_effects_failed', {
      entryId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}