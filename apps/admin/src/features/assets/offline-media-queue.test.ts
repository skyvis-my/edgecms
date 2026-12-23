import { beforeEach, describe, expect, it, vi } from 'bun:test'

const mockAdd = vi.fn().mockResolvedValue(1)
const mockUpdate = vi.fn().mockResolvedValue(1)
const mockWhereEquals = vi.fn()
const mockToArray = vi.fn().mockResolvedValue([])

vi.mock('@/features/sync/local-db', () => ({
  db: {
    mediaQueue: {
      add: (...args: unknown[]) => mockAdd(...args),
      update: (...args: unknown[]) => mockUpdate(...args),
      where: vi.fn().mockImplementation(() => ({
        equals: (...args: unknown[]) => mockWhereEquals(...args),
        toArray: (...args: unknown[]) => mockToArray(...args),
      })),
      count: vi.fn().mockResolvedValue(0),
    },
  },
}))


// Mutable tenant scope for the v7 drain tests. Default '__unassigned__' keeps
// the pre-v7 fixtures (rows without tenantSlug) processing as before.
let mockScope = '__unassigned__'

vi.mock('@/features/sync/command-scope', () => ({
  currentCommandScope: () => mockScope,
  commandScopeForTenant: (slug?: string | null) =>
    typeof slug === 'string' && slug.trim().length > 0 ? slug.trim() : '__global__',
  commandScopeOf: (item: { tenantSlug?: string | null }) =>
    item.tenantSlug === undefined || item.tenantSlug === null || item.tenantSlug === ''
      ? '__unassigned__'
      : item.tenantSlug,
}))

const { enqueueMediaUpload, enqueueMediaMove, enqueueMediaDelete, processMediaQueue } =
  await import(`./offline-media-queue`)

describe('offline-media-queue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockScope = '__unassigned__'
    // Emulate the Dexie [tenantSlug+status] compound index over post-upgrade
    // rows: absent tenantSlug reads as __unassigned__ (the v7 upgrade stamps
    // it), absent status reads as pending for these legacy fixtures.
    mockWhereEquals.mockImplementation((key: unknown) => ({
      toArray: async () => {
        const rows = (await mockToArray()) as Array<Record<string, unknown>>
        if (Array.isArray(key)) {
          const [scope, status] = key as [string, string]
          return rows.filter(
            (row) =>
              (typeof row.tenantSlug === 'string' ? row.tenantSlug : '__unassigned__') ===
                scope && (typeof row.status === 'string' ? row.status : 'pending') === status
          )
        }
        return rows
      },
    }))
  })

  it('enqueues upload tasks as pending', async () => {
    await enqueueMediaUpload({
      filename: 'hero.jpg',
      mimeType: 'image/jpeg',
      contentBase64: 'abc',
      variants: [],
    })

    expect(mockAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'upload',
        status: 'pending',
      })
    )
  })

  it('enqueues move tasks as pending', async () => {
    await enqueueMediaMove({ assetId: 'a1', filename: 'campaign/hero.jpg' })
    expect(mockAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'move',
        status: 'pending',
      })
    )
  })

  it('replays pending tasks and marks them synced', async () => {
    mockToArray.mockResolvedValueOnce([
      { id: 1, type: 'upload', payload: { filename: 'x.jpg' } },
      { id: 2, type: 'move', payload: { assetId: 'a1', filename: 'folder/x.jpg' } },
      { id: 3, type: 'delete', payload: { ids: ['a1', 'a2'] } },
    ])

    await processMediaQueue({
      upload: vi.fn().mockResolvedValue(undefined),
      move: vi.fn().mockResolvedValue(undefined),
      deleteAssets: vi.fn().mockResolvedValue(undefined),
    })

    expect(mockUpdate).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'synced' }))
    expect(mockUpdate).toHaveBeenCalledWith(2, expect.objectContaining({ status: 'synced' }))
    expect(mockUpdate).toHaveBeenCalledWith(3, expect.objectContaining({ status: 'synced' }))
  })

  it('continues processing bulk queue tasks when one task fails', async () => {
    mockToArray.mockResolvedValueOnce([
      { id: 1, type: 'upload', payload: { filename: 'x.jpg' } },
      { id: 2, type: 'move', payload: { assetId: 'a1', filename: 'folder/x.jpg' } },
      { id: 3, type: 'delete', payload: { ids: ['a1', 'a2'] } },
    ])

    const upload = vi.fn().mockResolvedValue(undefined)
    const move = vi.fn().mockRejectedValue(new Error('move failed'))
    const deleteAssets = vi.fn().mockResolvedValue(undefined)

    await expect(processMediaQueue({ upload, move, deleteAssets })).rejects.toThrow('move failed')

    expect(upload).toHaveBeenCalledTimes(1)
    expect(move).toHaveBeenCalledTimes(1)
    expect(deleteAssets).toHaveBeenCalledTimes(1)

    expect(mockUpdate).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'synced' }))
    expect(mockUpdate).toHaveBeenCalledWith(
      2,
      expect.objectContaining({ status: 'pending', error: 'move failed' })
    )
    expect(mockUpdate).toHaveBeenCalledWith(3, expect.objectContaining({ status: 'synced' }))
  })

  it('does not upload duplicate queued payloads more than once during replay', async () => {
    const payload = {
      filename: 'ar-logo.png',
      mimeType: 'image/png',
      contentBase64: 'same-file',
      variants: [],
    }
    mockToArray.mockResolvedValueOnce([
      { id: 1, type: 'upload', payload },
      { id: 2, type: 'upload', payload },
      { id: 3, type: 'upload', payload },
    ])
    const upload = vi.fn().mockResolvedValue(undefined)

    await processMediaQueue({
      upload,
      move: vi.fn().mockResolvedValue(undefined),
      deleteAssets: vi.fn().mockResolvedValue(undefined),
    })

    expect(upload).toHaveBeenCalledTimes(1)
    expect(mockUpdate).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'synced' }))
    expect(mockUpdate).toHaveBeenCalledWith(2, expect.objectContaining({ status: 'synced' }))
    expect(mockUpdate).toHaveBeenCalledWith(3, expect.objectContaining({ status: 'synced' }))
  })

  it('marks permanent upload failures as failed so sync does not retry forever', async () => {
    mockToArray.mockResolvedValueOnce([
      { id: 1, type: 'upload', payload: { filename: 'x.jpg' } },
    ])
    // 4xx = permanent under the MAIN classifier (5xx/ASSET_STORAGE_FAILED
    // are transient and return to pending for the next drain).
    const uploadError = Object.assign(new Error('Asset upload failed'), {
      status: 422,
      code: 'ASSET_UPLOAD_FAILED',
    })

    await expect(
      processMediaQueue({
        upload: vi.fn().mockRejectedValue(uploadError),
        move: vi.fn().mockResolvedValue(undefined),
        deleteAssets: vi.fn().mockResolvedValue(undefined),
      })
    ).rejects.toThrow('Asset upload failed')

    expect(mockUpdate).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ status: 'failed', error: 'Asset upload failed' })
    )
  })

  it('enqueues delete tasks as pending', async () => {
    await enqueueMediaDelete({ ids: ['a1', 'a2'] })
    expect(mockAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'delete',
        status: 'pending',
      })
    )
  })

  it('stamps the current tenant scope at enqueue (v7)', async () => {
    mockScope = 'tenant-a'
    await enqueueMediaUpload({
      filename: 'hero.jpg',
      mimeType: 'image/jpeg',
      contentBase64: 'abc',
      variants: [],
    })

    expect(mockAdd).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'upload', status: 'pending', tenantSlug: 'tenant-a' })
    )
  })

  it('drains only the current tenant scope, leaving foreign and unassigned tasks pending (v7)', async () => {
    mockScope = 'tenant-a'
    const moved: string[] = []
    mockToArray.mockResolvedValue([
      { id: 1, type: 'move', payload: { assetId: 'a1', filename: 'x/1.png' }, status: 'pending', createdAt: '2026-01-01', tenantSlug: 'tenant-a' },
      { id: 2, type: 'move', payload: { assetId: 'a2', filename: 'x/2.png' }, status: 'pending', createdAt: '2026-01-01', tenantSlug: 'tenant-b' },
      { id: 3, type: 'move', payload: { assetId: 'a3', filename: 'x/3.png' }, status: 'pending', createdAt: '2026-01-01' },
    ])

    await processMediaQueue({
      upload: async () => {},
      move: async (payload) => {
        moved.push(payload.assetId)
      },
      deleteAssets: async () => {},
    })

    expect(moved).toEqual(['a1'])
  })

  it('stops the drain when the tenant switches mid-flight (v7)', async () => {
    mockScope = 'tenant-a'
    const moved: string[] = []
    mockToArray.mockResolvedValue([
      { id: 1, type: 'move', payload: { assetId: 'a1', filename: 'x/1.png' }, status: 'pending', createdAt: '2026-01-01', tenantSlug: 'tenant-a' },
      { id: 2, type: 'move', payload: { assetId: 'a2', filename: 'x/2.png' }, status: 'pending', createdAt: '2026-01-01', tenantSlug: 'tenant-a' },
    ])

    await processMediaQueue({
      upload: async () => {},
      move: async (payload) => {
        moved.push(payload.assetId)
        mockScope = 'tenant-b'
      },
      deleteAssets: async () => {},
    })

    expect(moved).toEqual(['a1'])
  })

})
