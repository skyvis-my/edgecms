import { beforeEach, describe, expect, it, vi } from 'bun:test'
import '../../../test-utils/setup'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { ConflictResolver } from './components/conflict-resolver'
import { GLOBAL_TENANT_SCOPE } from './local-db'
import * as queueModule from './queue-command'
import * as schedulerModule from './sync-scheduler'
import * as storeModule from './sync-store'

describe('ConflictResolver', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(queueModule, 'queueCommand').mockResolvedValue(undefined)
    vi.spyOn(schedulerModule, 'triggerSync').mockResolvedValue(undefined)
    vi.spyOn(storeModule, 'useSyncStore').mockReturnValue({
      status: 'idle',
      lastSyncAt: null,
      conflictCount: 0,
      pendingCount: 0,
      schemaSnapshotCount: 0,
      unassignedCount: 0,
      countsForScope: GLOBAL_TENANT_SCOPE,
      error: null,
      setStatus: vi.fn(),
      setLastSyncAt: vi.fn(),
      setConflictCount: vi.fn(),
      setPendingCount: vi.fn(),
      setError: vi.fn(),
      refreshCounts: vi.fn().mockResolvedValue(undefined),
    })
    vi.spyOn(toast, 'success').mockImplementation(() => '')
    vi.spyOn(toast, 'error').mockImplementation(() => '')
  })

  it('merges from serverState.entry.data when keeping all server fields', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()

    render(
      <ConflictResolver
        open
        onClose={onClose}
        conflict={{
          status: 'conflicted',
          // Ticket 7: stamped global-view row (writers always stamp scope).
          tenantSlug: GLOBAL_TENANT_SCOPE,
          createdAt: new Date().toISOString(),
          envelope: {
            type: 'updateEntry',
            payload: { data: { title: 'Local title', body: 'Local body' } },
          },
          serverState: {
            entry: { data: { title: 'Server title', body: 'Server body' } },
          },
        }}
      />
    )

    expect(screen.getAllByText('Server title').length).toBeGreaterThan(0)

    await user.click(screen.getByRole('button', { name: 'Keep All Server' }))
    await user.click(screen.getByRole('button', { name: 'Apply Merge' }))

    await waitFor(() => {
      // Restated assertion (contract change, lane l2-admin-sync-tenancy): a merged
      // conflict is re-queued under the conflicted record's own tenant scope, so
      // `queueCommand` now takes the scope as its second argument. The conflict in
      // this fixture has no recorded tenant, i.e. the unscoped/global queue.
      expect(queueModule.queueCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({
            data: { title: 'Server title', body: 'Server body' },
          }),
        }),
        GLOBAL_TENANT_SCOPE
      )
    })

    expect(schedulerModule.triggerSync).toHaveBeenCalledTimes(1)
    expect(toast.success).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
