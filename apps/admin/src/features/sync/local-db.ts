import {
  GLOBAL_TENANT_SCOPE,
  UNASSIGNED_TENANT_SCOPE,
  currentCommandScope,
  syncStateKey,
} from './command-scope'
import Dexie, { type Table } from 'dexie'
import { getCurrentTenantSlug } from '@/lib/tenant-storage'
import { logger } from '@/lib/logger'

/**
 * Field definition structure matching the API collections schema
 */
export interface FieldDefinition {
  name: string
  type: string
  required: boolean
  localizable: boolean
  options?: Record<string, unknown>
}

/**
 * Local collection structure mirroring the server schema
 */
export interface LocalCollection {
  id: string
  name: string
  slug: string
  singleton: boolean
  fields: FieldDefinition[]
  defaultLocale: string
  supportedLocales: string[]
  createdAt: string
  updatedAt: string
}

/**
 * Local entry structure mirroring the server schema
 */
export interface LocalEntry {
  id: string
  collectionId: string
  slug: string
  status: string
  data: Record<string, unknown>
  version: number
  createdAt: string
  updatedAt: string
}

export interface LocalAsset {
  id: string
  filename: string
  mimeType: string
  size: number
  width?: number | null
  height?: number | null
  blurhash?: string | null
  createdAt: string
  updatedAt: string
}

export interface LocalSchemaSnapshot {
  id: string
  tenantId: string
  schemaVersion: number
  payload: Record<string, unknown>
  createdAt: string
}

/**
 * Local relation structure mirroring the server schema
 */
export interface LocalRelation {
  id: string
  sourceEntryId: string
  targetEntryId: string
  sourceCollectionId: string
  targetCollectionId: string
  relationType: string
  fieldName: string
  sortOrder: number
  createdAt: string
  updatedAt: string
}

/**
 * Command queue item for offline command storage and sync
 *
 * `tenantSlug` is the storage scope the command was queued under and is always a
 * non-empty string for records written from now on: the active tenant slug, or
 * one of the `GLOBAL_TENANT_SCOPE` / `UNASSIGNED_TENANT_SCOPE` sentinels.
 */
export interface CommandQueueItem {
  id?: number // Auto-incremented by Dexie
  envelope: Record<string, unknown> // Command envelope
  tenantSlug?: string | null
  status: 'pending' | 'syncing' | 'synced' | 'conflicted'
  createdAt: string
  syncedAt?: string
  error?: string
  serverState?: Record<string, unknown> // For conflict resolution
  /**
   * ISO timestamp written by the engine when the row moves pending -> syncing
   * (E1). The reclaim sweeper uses it to distinguish "another tab is live on
   * this row" from "a dead tab left this row behind". Deliberately NOT in any
   * Dexie schema index list: unindexed properties need no version bump, and the
   * sweeper finds candidates through the existing `[tenantSlug+status]` index.
   * Absent means "claimed by a build predating this field" — age unknowable.
   */
  claimedAt?: string
  /**
   * Consecutive `CONCURRENT_REQUEST` re-queues (E5 retry budget). Unindexed,
   * same as `claimedAt`; cleared on any terminal marking.
   */
  concurrentRetries?: number
}

/**
 * Sync state tracking for collections and global sync cursor
 */
export interface SyncState {
  id: string // 'global' or collection-specific key
  cursor: number
  lastSyncAt: string
  status: 'idle' | 'syncing' | 'error'
  errorMessage?: string
}

export interface MediaQueueItem {
  id?: number
  type: 'upload' | 'move' | 'delete'
  payload: Record<string, unknown>
  status: 'pending' | 'syncing' | 'synced' | 'failed'
  createdAt: string
  syncedAt?: string
  error?: string
  /**
   * Ticket 49 (W6-08 P6, v7 reverse-port from forks): storage scope the task
   * was queued under (active tenant slug or the GLOBAL/UNASSIGNED sentinels).
   * The drain only touches the current scope's rows — ops are ambient-tenant,
   * so replaying another tenant's queued upload/move/delete under the active
   * tenant would act on the wrong tenant's assets.
   */
  tenantSlug?: string
}

/**
 * The scope vocabulary lives in `./command-scope` so that writers which only
 * need to stamp a scope (for example `use-offline-mutation`) never import the
 * Dexie singleton. Queue readers get it from this module, next to the records
 * it describes.
 */
export { GLOBAL_TENANT_SCOPE, UNASSIGNED_TENANT_SCOPE, currentCommandScope, syncStateKey }

function byQueueOrder(a: CommandQueueItem, b: CommandQueueItem): number {
  return (a.id ?? 0) - (b.id ?? 0)
}

/**
 * Conflicted commands visible in the active tenant scope.
 *
 * Unassigned (unknown provenance) conflicts are only listed from the unscoped
 * view, so switching tenants cannot expose another tenant's payload.
 */
export async function listConflictsForCurrentTenant(): Promise<CommandQueueItem[]> {
  const scope = currentCommandScope()
  const [scoped, unassigned] = await Promise.all([
    db.commandQueue.where('[tenantSlug+status]').equals([scope, 'conflicted']).toArray(),
    scope === GLOBAL_TENANT_SCOPE
      ? db.commandQueue
          .where('[tenantSlug+status]')
          .equals([UNASSIGNED_TENANT_SCOPE, 'conflicted'])
          .toArray()
      : Promise.resolve<CommandQueueItem[]>([]),
  ])
  return [...scoped, ...unassigned].sort(byQueueOrder)
}

export async function countCommandsForCurrentTenant(
  status: CommandQueueItem['status']
): Promise<number> {
  const scope = currentCommandScope()
  return db.commandQueue.where('[tenantSlug+status]').equals([scope, status]).count()
}

/** Queued commands whose tenant cannot be proven (pending or conflicted). */
export async function countUnassignedCommands(): Promise<number> {
  const [pending, conflicted] = await Promise.all([
    db.commandQueue
      .where('[tenantSlug+status]')
      .equals([UNASSIGNED_TENANT_SCOPE, 'pending'])
      .count(),
    db.commandQueue
      .where('[tenantSlug+status]')
      .equals([UNASSIGNED_TENANT_SCOPE, 'conflicted'])
      .count(),
  ])
  return pending + conflicted
}

/**
 * EdgeCMS IndexedDB database for offline-first data storage
 *
 * Stores collections, entries, relations, command queue, and sync state.
 * Enables offline editing with eventual consistency sync.
 */
class EdgeCMSDatabase extends Dexie {
  collections!: Table<LocalCollection, string>
  entries!: Table<LocalEntry, string>
  assets!: Table<LocalAsset, string>
  schemaSnapshots!: Table<LocalSchemaSnapshot, string>
  relations!: Table<LocalRelation, string>
  commandQueue!: Table<CommandQueueItem, number>
  syncState!: Table<SyncState, string>
  mediaQueue!: Table<MediaQueueItem, number>

  constructor() {
    super('edgecms')

    // Version 1 schema with indexes for efficient querying
    this.version(1).stores({
      collections: 'id, slug',
      entries: 'id, collectionId, slug, status, [collectionId+status]',
      relations: 'id, sourceEntryId, targetEntryId, [sourceEntryId+fieldName]',
      commandQueue: '++id, status, createdAt',
      syncState: 'id',
    })

    this.version(2).stores({
      collections: 'id, slug',
      entries: 'id, collectionId, slug, status, [collectionId+status]',
      relations: 'id, sourceEntryId, targetEntryId, [sourceEntryId+fieldName]',
      commandQueue: '++id, status, createdAt',
      syncState: 'id',
      mediaQueue: '++id, status, createdAt, type',
    })

    this.version(3).stores({
      collections: 'id, slug',
      entries: 'id, collectionId, slug, status, [collectionId+status]',
      relations: 'id, sourceEntryId, targetEntryId, [sourceEntryId+fieldName]',
      commandQueue: '++id, status, createdAt',
      syncState: 'id',
      mediaQueue: '++id, status, createdAt, type',
      httpMutationQueue: '++id, status, createdAt, method',
    })

    this.version(4)
      .stores({
        httpMutationQueue: null, // Remove deprecated table
      })
      .upgrade(async (trans) => {
        const oldQueue = trans.table('httpMutationQueue')
        const pendingItems = await oldQueue.where('status').equals('pending').toArray()

        const commandQueue = trans.table('commandQueue')
        for (const item of pendingItems) {
          await commandQueue.add({
            envelope: {
              type: 'httpMutation',
              payload: {
                method: item.method,
                path: item.path,
                body: item.body,
              },
              actor: { userId: 'local', source: 'admin' },
              timestamp: item.createdAt,
            },
            // The legacy HTTP queue never recorded a tenant, so the converted
            // command cannot be attributed to one.
            tenantSlug: UNASSIGNED_TENANT_SCOPE,
            status: 'pending',
            createdAt: item.createdAt,
          })
        }
      })

    this.version(5).stores({
      collections: 'id, slug',
      entries: 'id, collectionId, slug, status, [collectionId+status]',
      assets: 'id, filename, mimeType, createdAt',
      schemaSnapshots: 'id, tenantId, schemaVersion, createdAt',
      relations: 'id, sourceEntryId, targetEntryId, [sourceEntryId+fieldName]',
      commandQueue: '++id, status, createdAt',
      syncState: 'id',
      mediaQueue: '++id, status, createdAt, type',
    })

    // Version 6 namespaces the command queue by tenant: every record carries a
    // scope and all queue reads go through [tenantSlug+status].
    this.version(6)
      .stores({
        collections: 'id, slug',
        entries: 'id, collectionId, slug, status, [collectionId+status]',
        assets: 'id, filename, mimeType, createdAt',
        schemaSnapshots: 'id, tenantId, schemaVersion, createdAt',
        relations: 'id, sourceEntryId, targetEntryId, [sourceEntryId+fieldName]',
        commandQueue: '++id, status, createdAt, tenantSlug, [tenantSlug+status]',
        syncState: 'id',
        mediaQueue: '++id, status, createdAt, type',
      })
      .upgrade(async (trans) => {
        const commandQueue = trans.table('commandQueue')
        // IndexedDB omits records whose indexed property is missing, so the
        // unscoped rows are invisible to an index read and must be walked.
        const records = (await commandQueue.toArray()) as CommandQueueItem[]
        for (const record of records) {
          if (record.id === undefined) continue
          const tenantSlug = record.tenantSlug
          const scope =
            tenantSlug === undefined || tenantSlug === null || tenantSlug === ''
              ? UNASSIGNED_TENANT_SCOPE
              : tenantSlug
          if (scope === tenantSlug) continue
          await commandQueue.update(record.id, { tenantSlug: scope })
        }
      })
    // Version 7 namespaces the media queue by tenant, mirroring v6: tasks
    // queued under tenant A must never replay under whichever tenant is
    // active when the queue drains. Pre-v7 rows have no proven tenant and
    // become UNASSIGNED (visible, never auto-replayed). Normalization matches
    // the writers: non-string or trim-empty -> UNASSIGNED, else trimmed.
    this.version(7)
      .stores({
        collections: 'id, slug',
        entries: 'id, collectionId, slug, status, [collectionId+status]',
        assets: 'id, filename, mimeType, createdAt',
        schemaSnapshots: 'id, tenantId, schemaVersion, createdAt',
        relations: 'id, sourceEntryId, targetEntryId, [sourceEntryId+fieldName]',
        commandQueue: '++id, status, createdAt, tenantSlug, [tenantSlug+status]',
        syncState: 'id',
        mediaQueue: '++id, status, createdAt, type, tenantSlug, [tenantSlug+status]',
      })
      .upgrade(async (trans) => {
        const mediaQueue = trans.table('mediaQueue')
        const records = (await mediaQueue.toArray()) as MediaQueueItem[]
        for (const record of records) {
          if (record.id === undefined) continue
          const raw = record.tenantSlug
          const scope =
            typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : UNASSIGNED_TENANT_SCOPE
          if (scope === raw) continue
          await mediaQueue.update(record.id, { tenantSlug: scope })
        }
      })
  }
}

// Singleton database instance
const db = new EdgeCMSDatabase()

/**
 * Initialize the database with default sync state if needed
 */
async function initializeDatabase(): Promise<void> {
  const stateKey = syncStateKey(getCurrentTenantSlug())
  const state = await db.syncState.get(stateKey)

  if (!state) {
    // Create initial sync state
    await db.syncState.put({
      id: stateKey,
      cursor: 0,
      lastSyncAt: '',
      status: 'idle',
    })
  }
}

// Initialize database on module load
initializeDatabase().catch((err) => {
  logger.error('Failed to initialize EdgeCMS database:', err)
})

// Export the singleton instance and types
export { db }
export type { EdgeCMSDatabase }
export default db
