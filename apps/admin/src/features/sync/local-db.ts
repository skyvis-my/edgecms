import Dexie, { type Table } from 'dexie'
import { logger } from '@/lib/logger'
import {
  GLOBAL_TENANT_SCOPE,
  UNASSIGNED_TENANT_SCOPE,
  currentCommandScope,
  syncStateKey,
} from './command-scope'
import { getCurrentTenantSlug } from '@/lib/tenant-storage'
import { readCachedSession } from '@/lib/session-fetch'

interface FieldDefinition {
  name: string
  type: string
  required: boolean
  localizable: boolean
  options?: Record<string, unknown>
}

interface LocalCollection {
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

interface LocalEntry {
  id: string
  collectionId: string
  slug: string
  status: string
  data: Record<string, unknown>
  version: number
  createdAt: string
  updatedAt: string
}

interface LocalAsset {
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

interface LocalSchemaSnapshot {
  id: string
  tenantId: string
  schemaVersion: number
  payload: Record<string, unknown>
  createdAt: string
}

interface LocalRelation {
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

export /**
 * `tenantSlug` is the storage scope the command was queued under: the active
 * tenant slug, or the GLOBAL / UNASSIGNED sentinels from ./command-scope.
 */
interface CommandQueueItem {
  id?: number // Auto-incremented by Dexie
  envelope: Record<string, unknown> // Command envelope
  tenantSlug?: string | null
  /**
   * R34 P2-5: session user who enqueued the row. Unindexed (no Dexie bump,
   * claimedAt precedent); absent on legacy rows written before stamping.
   * The drain skips stamped rows owned by a different user.
   */
  ownerUserId?: string
  status: 'pending' | 'syncing' | 'synced' | 'conflicted'
  createdAt: string
  syncedAt?: string
  error?: string
  serverState?: Record<string, unknown> // For conflict resolution
  /**
   * Ticket 7: ISO timestamp written when the engine claims the row
   * (pending -> syncing). Plain unindexed property — Dexie stores it without
   * a schema version bump. The reclaim sweep uses it to return claims
   * abandoned by a dead cycle to `pending`.
   */
  claimedAt?: string
  /**
   * Ticket 40 (MAIN E5): consecutive `CONCURRENT_REQUEST` answers for this
   * row. Plain unindexed property, like `claimedAt`; reset on success.
   */
  concurrentRetries?: number
  /** R9 P1-17: bounded replay attempts for httpMutation rows. */
  httpMutationRetries?: number
}

interface SyncState {
  id: string // 'global' or collection-specific key
  cursor: number
  lastSyncAt: string
  status: 'idle' | 'syncing' | 'error'
  errorMessage?: string
}

interface MediaQueueItem {
  id?: number
  type: 'upload' | 'move' | 'delete'
  payload: Record<string, unknown>
  status: 'pending' | 'syncing' | 'synced' | 'failed'
  createdAt: string
  syncedAt?: string
  claimedAt?: string
  error?: string
  /** R35 P2-15: enqueueing user (owner-scoped drain). */
  ownerUserId?: string
  /**
   * Tenant scope stamped at enqueue (v7). Absent on pre-v7 rows: the v7
   * upgrade stamps them UNASSIGNED, and commandScopeOf maps any other absent
   * value the same way — never auto-replayed under the ambient tenant.
   */
  tenantSlug?: string
}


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
  // R35 P2-13: the conflict inbox is owner-scoped like the drain —
  // stamped rows owned by another user stay invisible (legacy unstamped
  // rows remain listed), so a shared profile cannot discard/merge a
  // colleague's queued conflicts under this session.
  const ownerIdRaw = readCachedSession()?.user?.id
  const currentOwnerId =
    typeof ownerIdRaw === 'string' && ownerIdRaw.length > 0 ? ownerIdRaw : undefined
  return [...scoped, ...unassigned]
    .filter(
      (item) =>
        !item.ownerUserId ||
        (currentOwnerId !== undefined && item.ownerUserId === currentOwnerId)
    )
    .sort(byQueueOrder)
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
    // scope and all queue reads go through [tenantSlug+status]. Records with
    // no proven tenant become UNASSIGNED — visible from the unscoped view,
    // never auto-replayed under whatever tenant is active. Mirrors MAIN.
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

const db = new EdgeCMSDatabase()

async function initializeDatabase(): Promise<void> {
  const stateKey = syncStateKey(getCurrentTenantSlug())
  const state = await db.syncState.get(stateKey)

  if (!state) {
    await db.syncState.put({
      id: stateKey,
      cursor: 0,
      lastSyncAt: '',
      status: 'idle',
    })
  }
}

initializeDatabase().catch((err) => {
  logger.error('Failed to initialize EdgeCMS database:', err)
})

export { db }
