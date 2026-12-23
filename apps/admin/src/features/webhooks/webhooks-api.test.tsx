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
      .mockResolvedValueOnce({ deliveries: [{ id: 'd1', webhookId: 'w1' }], total: 1 })

    const { wrapper } = createQueryWrapper()

    const list = renderHook(() => useWebhooks(), { wrapper })
    await waitFor(() => expect(list.result.current.isSuccess).toBe(true))
    expect(edenGet).toHaveBeenCalledWith('/admin/webhooks', expect.objectContaining({ signal: expect.any(AbortSignal) }))

    const detail = renderHook(() => useWebhook('w1'), { wrapper })
    await waitFor(() => expect(detail.result.current.isSuccess).toBe(true))
    expect(edenGet).toHaveBeenCalledWith('/admin/webhooks/w1', expect.objectContaining({ signal: expect.any(AbortSignal) }))

    const deliveries = renderHook(() => useWebhookDeliveries('w1'), { wrapper })
    await waitFor(() => expect(deliveries.result.current.isSuccess).toBe(true))
    expect(edenGet).toHaveBeenCalledWith('/admin/webhooks/w1/deliveries', expect.objectContaining({ signal: expect.any(AbortSignal) }))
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
    expect(edenPut).toHaveBeenCalledWith('/admin/webhooks/w1', { enabled: false })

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
            idempotencyKey: expect.any(String),
            body: { enabled: false },
          },
        }),
        status: 'pending',
      })
    )

    restoreOnline()
  })
})

describe('webhook wire mapping (server fields vs admin fields)', () => {
  it('maps admin input to the server body shape, clamping retry bounds', async () => {
    const { toServerWebhookInput } = await import('./api')

    expect(
      toServerWebhookInput({
        url: 'https://example.com/hook',
        events: ['entry.published'],
        customHeaders: { 'X-Api-Key': 'k' },
        status: 'disabled',
        retryConfig: { maxRetries: 10, timeout: 1500 },
      })
    ).toEqual({
      url: 'https://example.com/hook',
      events: ['entry.published'],
      headers: { 'X-Api-Key': 'k' },
      enabled: false,
      retryMaxRetries: 5,
      retryTimeout: 5,
    })
  })

  it('omits undefined fields so partial updates cannot clear server values', async () => {
    const { toServerWebhookInput } = await import('./api')

    expect(toServerWebhookInput({ status: 'disabled' })).toEqual({ enabled: false })
    expect(toServerWebhookInput({ url: 'https://example.com' })).toEqual({
      url: 'https://example.com',
    })
    expect(toServerWebhookInput({ retryConfig: { maxRetries: 2, timeout: 30_000 } })).toEqual({
      retryMaxRetries: 2,
      retryTimeout: 30,
    })
  })

  it('maps server rows to the admin definition, converting timeout to ms', async () => {
    const { toWebhookDefinition } = await import('./api')

    expect(
      toWebhookDefinition({
        id: 'w1',
        url: 'https://example.com/hook',
        events: ['entry.created'],
        headers: { 'X-A': '1' },
        enabled: false,
        retryMaxRetries: 4,
        retryTimeout: 45,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      })
    ).toEqual({
      id: 'w1',
      url: 'https://example.com/hook',
      events: ['entry.created'],
      customHeaders: { 'X-A': '1' },
      secret: '',
      retryConfig: { maxRetries: 4, timeout: 45_000 },
      status: 'disabled',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    })
  })

  it('defaults null headers and redacted secret on list rows', async () => {
    const { toWebhookDefinition } = await import('./api')

    const definition = toWebhookDefinition({
      id: 'w2',
      url: 'https://example.com',
      headers: null,
      enabled: true,
    })

    expect(definition.customHeaders).toEqual({})
    expect(definition.secret).toBe('')
    expect(definition.status).toBe('enabled')
    expect(definition.retryConfig).toEqual({ maxRetries: 3, timeout: 30_000 })
    expect(definition.events).toEqual([])
  })

  it('maps delivery rows, folding in_flight into pending', async () => {
    const { toWebhookDelivery } = await import('./api')

    expect(
      toWebhookDelivery({
        id: 'd1',
        webhookId: 'w1',
        eventType: 'entry.created',
        status: 'in_flight',
        attempts: 2,
        responseStatus: null,
        responseBody: null,
        lastAttemptAt: '2026-01-01T00:00:00.000Z',
        createdAt: '2026-01-01T00:00:00.000Z',
      })
    ).toMatchObject({
      status: 'pending',
      retryCount: 2,
      responseStatusCode: undefined,
      deliveredAt: undefined,
    })

    expect(
      toWebhookDelivery({
        id: 'd2',
        webhookId: 'w1',
        eventType: 'entry.published',
        status: 'delivered',
        attempts: 1,
        responseStatus: 200,
        responseBody: 'ok',
        lastAttemptAt: '2026-01-01T01:00:00.000Z',
        createdAt: '2026-01-01T00:00:00.000Z',
      })
    ).toMatchObject({
      status: 'delivered',
      responseStatusCode: 200,
      deliveredAt: '2026-01-01T01:00:00.000Z',
    })
  })
})
