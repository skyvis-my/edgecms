import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { renderHook, waitFor } from '@testing-library/react'
import {
  createQueryWrapper,
  mockEdenClient,
  mockOfflineSync,
  mockTenantStorage,
  stubNavigatorOnline,
} from '../../../test-utils/api-test-helpers'

const { edenGet, edenPost, edenPut, edenDelete } = mockEdenClient()
const { commandQueueAdd } = mockOfflineSync()
mockTenantStorage()

describe('webhooks api hooks', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    stubNavigatorOnline(true)
  })

  it('fetches webhooks, detail, and deliveries', async () => {
    const { useWebhooks, useWebhook, useWebhookDeliveries } = await import('./api')

    edenGet
      .mockResolvedValueOnce([{ id: 'w1' }])
      .mockResolvedValueOnce({ id: 'w1', url: 'https://example.com' })
      .mockResolvedValueOnce([{ id: 'd1', webhookId: 'w1' }])

    const { wrapper } = createQueryWrapper()

    const list = renderHook(() => useWebhooks(), { wrapper })
    await waitFor(() => expect(list.result.current.isSuccess).toBe(true))
    expect(edenGet).toHaveBeenCalledWith('/admin/webhooks')

    const detail = renderHook(() => useWebhook('w1'), { wrapper })
    await waitFor(() => expect(detail.result.current.isSuccess).toBe(true))
    expect(edenGet).toHaveBeenCalledWith('/admin/webhooks/w1')

    const deliveries = renderHook(() => useWebhookDeliveries('w1'), { wrapper })
    await waitFor(() => expect(deliveries.result.current.isSuccess).toBe(true))
    expect(edenGet).toHaveBeenCalledWith('/admin/webhooks/w1/deliveries')
  })

  it('create/update/delete/test mutations call API and invalidate keys', async () => {
    const { webhooksKeys, useCreateWebhook, useUpdateWebhook, useDeleteWebhook, useTestWebhook } =
      await import('./api')

    edenPost
      .mockResolvedValueOnce({ id: 'w1', url: 'https://example.com' })
      .mockResolvedValueOnce({ statusCode: 200, body: 'ok', success: true })
    edenPut.mockResolvedValueOnce({ id: 'w1', url: 'https://example.com/2' })
    edenDelete.mockResolvedValueOnce(undefined)

    const { wrapper, invalidateSpy } = createQueryWrapper()

    const createHook = renderHook(() => useCreateWebhook(), { wrapper })
    await createHook.result.current.mutateAsync({
      url: 'https://example.com',
      events: ['entry.created'],
    })
    expect(edenPost).toHaveBeenCalledWith('/admin/webhooks', {
      url: 'https://example.com',
      events: ['entry.created'],
    })

    const updateHook = renderHook(() => useUpdateWebhook(), { wrapper })
    await updateHook.result.current.mutateAsync({ id: 'w1', input: { status: 'disabled' } })
    expect(edenPut).toHaveBeenCalledWith('/admin/webhooks/w1', { status: 'disabled' })

    const deleteHook = renderHook(() => useDeleteWebhook(), { wrapper })
    await deleteHook.result.current.mutateAsync('w1')
    expect(edenDelete).toHaveBeenCalledWith('/admin/webhooks/w1')

    const testHook = renderHook(() => useTestWebhook(), { wrapper })
    await testHook.result.current.mutateAsync('w1')
    expect(edenPost).toHaveBeenCalledWith('/admin/webhooks/w1/test', {})

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: webhooksKeys.all })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: webhooksKeys.detail('w1') })
  })

  it('queues update mutation offline for sync replay', async () => {
    const { useUpdateWebhook } = await import('./api')
    const { wrapper } = createQueryWrapper()
    const { result } = renderHook(() => useUpdateWebhook(), { wrapper })

    const restoreOnline = stubNavigatorOnline(false)

    await result.current.mutateAsync({ id: 'w1', input: { status: 'disabled' } })

    expect(edenPut).not.toHaveBeenCalled()
    expect(commandQueueAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        envelope: expect.objectContaining({
          type: 'httpMutation',
          payload: {
            method: 'PUT',
            path: '/admin/webhooks/w1',
            body: { status: 'disabled' },
          },
        }),
        status: 'pending',
      })
    )

    restoreOnline()
  })
})
