import { describe, expect, it, vi } from 'bun:test'

const enqueue = vi.fn(async () => undefined)
vi.mock('@/webhooks/outbox.repository', () => ({ outboxRepository: { enqueue } }))

const { createTenantEventPublisher } = await import('../../host/tenant-events')

const tenant = { id: 't1', slug: 'acme', name: 'Acme', status: 'active' }

describe('tenant event publisher durable intent', () => {
  it('enqueues an outbox intent before the live emit when db is supplied', async () => {
    const order: string[] = []
    enqueue.mockImplementation(async () => {
      order.push('enqueue')
    })
    const emit = vi.fn(async () => {
      order.push('emit')
    })
    const publisher = createTenantEventPublisher({}, { emit } as never)
    const db = { marker: 'db' } as never

    await publisher.publish('tenant.created', tenant, { actorId: 'u1', db })

    expect(order).toEqual(['enqueue', 'emit'])
    expect(enqueue).toHaveBeenCalledTimes(1)
    const [, entry] = enqueue.mock.calls[0] as unknown as [unknown, Record<string, unknown>]
    expect(entry.eventType).toBe('tenant.created')
    expect(entry.tenantScope).toBe('global')
    const payload = entry.payload as Record<string, unknown>
    const metadata = payload.metadata as Record<string, unknown>
    expect(typeof metadata.outboxEventId).toBe('string')
    expect(entry.eventId).toBe(metadata.outboxEventId)
    const emitData = (emit.mock.calls[0] as unknown as [string, { metadata: Record<string, unknown> }])[1]
    expect(emitData.metadata.outboxEventId).toBe(entry.eventId)
  })

  it('skips the outbox write without db (host callback/event paths unchanged)', async () => {
    enqueue.mockClear()
    const emit = vi.fn(async () => undefined)
    const publisher = createTenantEventPublisher({}, { emit } as never)

    await publisher.publish('tenant.deleted', tenant, { actorId: 'u1' })

    expect(enqueue).not.toHaveBeenCalled()
    expect(emit).toHaveBeenCalledTimes(1)
  })
})
