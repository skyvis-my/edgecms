
import { drizzle } from 'drizzle-orm/d1'
import { executeCommand } from '@/commands/engine'
import type { Env } from '@/env'
import { kvService } from '@/cache/kv.service'
import { logger } from '@/observability/logger'

export type PendingTransition = {
  entryId: string
  transitionType: 'publish' | 'unpublish'
  scheduledAt: string // ISO 8601 timestamp
  collectionSlug?: string
  locales?: string[]
  tenantScope?: string
}

const QUEUE_STORAGE_KEY = 'pending_transitions'

export class PublishScheduler {
  constructor(
    private state: DurableObjectState,
    private env: Env
  ) {}

  private async getQueue(): Promise<PendingTransition[]> {
    const queue = await this.state.storage.get<PendingTransition[]>(QUEUE_STORAGE_KEY)
    return queue || []
  }

  private async saveQueue(queue: PendingTransition[]): Promise<void> {
    await this.state.storage.put(QUEUE_STORAGE_KEY, queue)
  }

  private sortQueue(queue: PendingTransition[]): PendingTransition[] {
    return queue.sort((a, b) => {
      const timeA = new Date(a.scheduledAt).getTime()
      const timeB = new Date(b.scheduledAt).getTime()
      return timeA - timeB
    })
  }

  private async scheduleNextAlarm(queue: PendingTransition[]): Promise<void> {
    if (queue.length === 0) {
      await this.state.storage.deleteAlarm()
      return
    }

    const earliest = queue[0]
    if (!earliest) {
      return
    }

    const scheduledTime = new Date(earliest.scheduledAt).getTime()

    await this.state.storage.setAlarm(scheduledTime)
  }

  async addPendingTransition(
    entryId: string,
    transitionType: 'publish' | 'unpublish',
    scheduledAt: string,
    metadata?: { collectionSlug?: string; locales?: string[]; tenantScope?: string }
  ): Promise<void> {
    const queue = await this.getQueue()

    const filteredQueue = queue.filter(
      (t) => !(t.entryId === entryId && t.transitionType === transitionType)
    )

    filteredQueue.push({
      entryId,
      transitionType,
      scheduledAt,
      collectionSlug: metadata?.collectionSlug,
      locales: metadata?.locales,
      tenantScope: metadata?.tenantScope,
    })

    const sortedQueue = this.sortQueue(filteredQueue)

    await this.saveQueue(sortedQueue)

    await this.scheduleNextAlarm(sortedQueue)
  }

  async removePendingTransition(
    entryId: string,
    transitionType: 'publish' | 'unpublish'
  ): Promise<void> {
    const queue = await this.getQueue()

    const filteredQueue = queue.filter(
      (t) => !(t.entryId === entryId && t.transitionType === transitionType)
    )

    await this.saveQueue(filteredQueue)

    await this.scheduleNextAlarm(filteredQueue)
  }

  async alarm(): Promise<void> {
    const now = new Date()
    const queue = await this.getQueue()

    const dueTransitions: PendingTransition[] = []
    const remainingTransitions: PendingTransition[] = []

    for (const transition of queue) {
      const scheduledTime = new Date(transition.scheduledAt)
      if (scheduledTime <= now) {
        dueTransitions.push(transition)
      } else {
        remainingTransitions.push(transition)
      }
    }

    for (const transition of dueTransitions) {
      try {
        await this.executeTransition(transition)
      } catch (err) {
        logger.error('scheduler_transition_failed', {
          transitionType: transition.transitionType,
          entryId: transition.entryId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    await this.saveQueue(remainingTransitions)

    await this.scheduleNextAlarm(remainingTransitions)
  }

  private async executeTransition(transition: PendingTransition): Promise<void> {
    const db = drizzle(this.env.DB)

    const commandType = transition.transitionType === 'publish' ? 'publishNow' : 'unpublishNow'

    await executeCommand(
      {
        db,
        actor: {
          userId: 'system',
          source: 'scheduler' as const,
        },
        kv: this.env.CACHE,
        env: this.env,
        tenantScope: transition.tenantScope,
        syncChannel: transition.tenantScope ?? 'global',
      },
      {
        type: commandType,
        payload: {
          entryId: transition.entryId,
        },
        actor: {
          userId: 'system',
          source: 'scheduler',
        },
        timestamp: new Date().toISOString(),
        idempotencyKey: `sched_${transition.entryId}_${transition.scheduledAt}_${transition.transitionType}`,
      }
    )

    if (transition.collectionSlug) {
      const locales = transition.locales && transition.locales.length > 0 ? transition.locales : ['en']
      await Promise.all(
        locales.map((locale) =>
          kvService.incrementVersion(
            this.env.CACHE,
            transition.collectionSlug as string,
            locale,
            transition.tenantScope
          )
        )
      )
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (url.pathname === '/add' && request.method === 'POST') {
      const body = (await request.json()) as {
        entryId: string
        transitionType: 'publish' | 'unpublish'
        scheduledAt: string
        collectionSlug?: string
        locales?: string[]
        tenantScope?: string
      }

      await this.addPendingTransition(body.entryId, body.transitionType, body.scheduledAt, {
        collectionSlug: body.collectionSlug,
        locales: body.locales,
        tenantScope: body.tenantScope,
      })

      return new Response(JSON.stringify({ success: true }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }

    if (url.pathname === '/remove' && request.method === 'POST') {
      const body = (await request.json()) as {
        entryId: string
        transitionType: 'publish' | 'unpublish'
      }

      await this.removePendingTransition(body.entryId, body.transitionType)

      return new Response(JSON.stringify({ success: true }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }

    if (url.pathname === '/queue' && request.method === 'GET') {
      const queue = await this.getQueue()

      return new Response(JSON.stringify({ queue }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }

    return new Response('Not Found', { status: 404 })
  }
}
