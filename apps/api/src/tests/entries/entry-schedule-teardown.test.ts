/**
 * r6-ITEM-J — schedule teardown on entry delete and on REST un-scheduling.
 *
 * Two production consequences of the same omission (entries never talked to the
 * scheduler):
 *   (a) delete a `scheduled` entry -> the DO keeps the arm and retries
 *       `publishNow` against a dead row until TRANSITION_MAX_RETRIES, burning
 *       10 command executions + 10 processed_commands rows per deleted entry.
 *   (b) REST PUT `status:'draft'` on a scheduled entry -> entries.service.update
 *       keeps `publishAt` on the row and nothing de-arms the DO, so the alarm
 *       fires, `validateTransition(draft -> published)` passes and the entry
 *       publishes EARLIER than its own publishAt.
 *
 * What is REAL here, and what is faked (deliberately, and it matters):
 *   REAL   - PublishScheduler (apps/api/src/scheduling/publish-scheduler.do.ts):
 *            the queue, the alarm bookkeeping and the due-transition selection
 *            that drives assertion (2) and the positive control (3). A fake DO
 *            would make "no publishNow fired" trivially true, so the DO object
 *            itself is never stubbed; only its storage/transport edges are.
 *   REAL   - scheduler.service.ts (cancelSchedule/notifySchedule), including the
 *            response.ok checks, routed to the real DO over a stub binding.
 *   REAL   - lifecycle.service.ts validateTransition.
 *   FAKE   - entries.service (row shapes are the unit under test's input, not
 *            its contract here) and scheduleIntents.repository (the sweeper half
 *            is owned by another lane; only the cancelled/done state transitions
 *            that `cancelDurableSchedule` drives are observed).
 *   FAKE   - commands/engine.executeCommand: it is the DO's exit port, so
 *            counting its calls IS the measurement for (2)/(3).
 */
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import type { CommandContext } from '../../commands/engine'
import { createMockEnv } from '../../../test-utils/mock-env'
import {
  type PendingTransition,
  PublishScheduler,
} from '../../scheduling/publish-scheduler.do'

vi.mock('@/commands/engine', () => ({ executeCommand: vi.fn() }))
vi.mock('@/observability/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))
vi.mock('@/cache/kv.service', () => ({
  kvService: { incrementVersion: vi.fn().mockResolvedValue(2) },
}))

// In-memory stand-in for the intents ledger. `status` is a real column
// ('pending' | 'cancelled' | 'done'), so the fake models the state machine
// cancelDurableSchedule relies on rather than just recording calls.
const intentRows = new Map<string, { status: string; scheduledAt: string | null }>()
vi.mock('@/scheduling/schedule-intents.repository', () => ({
  scheduleIntentsRepository: {
    upsertIntent: vi.fn(
      async (_db: unknown, input: { entryId: string; transitionType: string; scheduledAt: string | null; status: string }) => {
        intentRows.set(`${input.entryId}:${input.transitionType}`, {
          status: input.status,
          scheduledAt: input.scheduledAt,
        })
      }
    ),
    markDone: vi.fn(async (_db: unknown, entryId: string, transitionType: string) => {
      const row = intentRows.get(`${entryId}:${transitionType}`)
      if (row) row.status = 'done'
    }),
    markFailed: vi.fn(),
    claimPending: vi.fn().mockResolvedValue([]),
  },
}))

vi.mock('@/entries/entries.service', () => ({
  entriesService: {
    update: vi.fn(),
    deleteById: vi.fn(),
    findById: vi.fn(),
    create: vi.fn(),
    findAll: vi.fn(),
  },
}))

// Controller boundary stubs (mirrors entries.controller.cas.test.ts).
// `envHolder` is read lazily inside derive so each request sees the DO env
// built for the current test.
const envHolder: { current?: Env } = {}
vi.mock('@/tenants/with-tenant-bindings', () => ({
  withTenantBindings: new Elysia({ name: 'with-tenant-bindings' }).derive(
    'plugin',
    () => ({
      workerEnv: envHolder.current,
      tenantCtx: { tenant: { id: TENANT } },
      db: {} as unknown as Database,
      kv: {},
      r2: {},
    })
  ),
}))
vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia().macro({
    auth: { derive: () => ({ user: { id: 'u1' } }) },
  }),
}))

const { entriesService } = await import('@/entries/entries.service')
const mockService = entriesService as unknown as {
  update: ReturnType<typeof vi.fn>
  deleteById: ReturnType<typeof vi.fn>
}

const { handleDeleteEntry } = await import(
  `../../commands/handlers/entry-handlers?bypass=${Date.now()}`
)
const { entriesController } = await import(
  `../../entries/entries.controller?bypass=${Date.now()}`
)
const { executeCommand } = await import('@/commands/engine')
const intents = await import('@/scheduling/schedule-intents.repository')

const mockExecute = executeCommand as unknown as ReturnType<typeof vi.fn>
const mockIntents = intents.scheduleIntentsRepository as unknown as {
  upsertIntent: ReturnType<typeof vi.fn>
  markDone: ReturnType<typeof vi.fn>
}

/** Minimal DurableObjectState: storage + alarm, the two edges the DO touches. */
class FakeDOState {
  store = new Map<string, unknown>()
  private alarmTime: number | null = null
  id = { toString: () => 'sched-id', equals: () => false } as unknown as DurableObjectId
  blockConcurrencyWhile = async (cb: () => Promise<void>) => {
    await cb()
  }
  waitUntil = () => {}
  storage = {
    get: async (k: string) => this.store.get(k),
    put: async (k: string, v: unknown) => void this.store.set(k, v),
    delete: async (k: string) => void this.store.delete(k),
    setAlarm: async (t: number) => void (this.alarmTime = t),
    deleteAlarm: async () => void (this.alarmTime = null),
    getAlarm: async () => this.alarmTime,
    list: async () => new Map(),
    transaction: async (fn: (s: unknown) => Promise<void>) => fn(this.storage),
    deleteAll: async () => this.store.clear(),
  } as unknown as DurableObjectState['storage']
  getQueue(): PendingTransition[] {
    return (this.store.get('pending_transitions') as PendingTransition[]) ?? []
  }
  getAlarmTime(): number | null {
    return this.alarmTime
  }
}

const ENTRY = 'e-scheduled'
const TENANT = 't1'
const FIRE_AT = new Date(Date.now() + 3_600_000).toISOString()

let state: FakeDOState
let scheduler: PublishScheduler
let env: Env

/**
 * The DO is real; only the Worker->DO binding is a transport shim that forwards
 * scheduler.service's stub.fetch() straight into the DO instance's fetch().
 * createMockEnv supplies DB/CACHE: the DO's alarm path calls
 * drizzle(this.env.DB) before it dispatches, so a missing binding would abort
 * the dispatch for the wrong reason and quietly make (2) pass.
 */
function makeEnv(): Env {
  return createMockEnv({
    PUBLISH_SCHEDULER: {
      idFromName: () => 'sched-id',
      get: () => ({
        fetch: (input: string | Request, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input.url
          const req = new Request(url, init)
          return scheduler.fetch(req) as unknown as Promise<Response>
        },
      }),
    },
  } as unknown as Partial<Env>) as Env
}

async function armPublish(): Promise<void> {
  const res = await scheduler.fetch(
    new Request('http://internal/add', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        entryId: ENTRY,
        transitionType: 'publish',
        scheduledAt: FIRE_AT,
        tenantScope: TENANT,
      }),
    })
  )
  expect(res.status).toBe(200)
  expect(state.getQueue()).toHaveLength(1)
}

function makeCtx(): CommandContext {
  return {
    db: {} as unknown as Database,
    env,
    actor: { userId: 'u1', source: 'admin' },
    tenantScope: TENANT,
  } as unknown as CommandContext
}

function restApp() {
  return new Elysia().use(entriesController)
}

async function put(body: Record<string, unknown>): Promise<Response> {
  return restApp().handle(
    new Request(`http://localhost/api/admin/entries/${ENTRY}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  )
}

describe('entry schedule teardown (r6 item J)', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    intentRows.clear()
    state = new FakeDOState()
    scheduler = new PublishScheduler(state as unknown as DurableObjectState, makeEnv())
    env = makeEnv()
    envHolder.current = env
    mockExecute.mockResolvedValue({ commandId: 'c1', status: 'success' })
  })

  // (1) Must fail today: handleDeleteEntry never touches the scheduler.
  describe('delete de-arms the schedule', () => {
    it('command deleteEntry cancels the armed publish and marks the intent cancelled', async () => {
      await armPublish()
      mockService.deleteById.mockResolvedValue({
        success: true,
        data: { id: ENTRY, hadArmedSchedule: true },
      })

      const result = await handleDeleteEntry(makeCtx(), { entryId: ENTRY })

      expect(result.success).toBe(true)
      // The arm is genuinely gone from the DO queue, not just "we called a mock".
      expect(state.getQueue()).toHaveLength(0)
      expect(state.getAlarmTime()).toBeNull()
      // Durable ledger: cancelled BEFORE the DO round-trip, done after it confirms.
      expect(intentRows.get(`${ENTRY}:publish`)?.status).toBe('done')
      expect(intentRows.get(`${ENTRY}:unpublish`)?.status).toBe('done')
      const cancelled = mockIntents.upsertIntent.mock.calls
        .map((c) => c[1] as { transitionType: string; status: string; scheduledAt: unknown })
        .filter((i) => i.status === 'cancelled')
      expect(cancelled.map((i) => i.transitionType).sort()).toEqual(['publish', 'unpublish'])
      expect(cancelled.every((i) => i.scheduledAt === null)).toBe(true)
    })

    it('REST DELETE cancels too and keeps the row deleted when the DO is unreachable', async () => {
      await armPublish()
      mockService.deleteById.mockResolvedValue({
        success: true,
        data: { id: ENTRY, hadArmedSchedule: true },
      })
      // Break the DO transport: the failure must be visible, not read as success.
      const broken = {
        PUBLISH_SCHEDULER: {
          idFromName: () => 'sched-id',
          get: () => ({
            fetch: async () => new Response('boom', { status: 503 }),
          }),
        },
      } as unknown as Env
      envHolder.current = broken

      const response = await restApp().handle(
        new Request(`http://localhost/api/admin/entries/${ENTRY}`, { method: 'DELETE' })
      )

      // Delete already committed -> still 200, but the loss is surfaced.
      expect(response.status).toBe(200)
      const body = (await response.json()) as { data?: Record<string, unknown> }
      expect(body.data).toMatchObject({ schedulerSyncRequired: true })
      // Intents stay open so the sweeper replays the cancel.
      expect(intentRows.get(`${ENTRY}:publish`)?.status).toBe('cancelled')
      expect(mockIntents.markDone).not.toHaveBeenCalled()
    })

    it('never spends DO round-trips deleting an entry with no schedule', async () => {
      mockService.deleteById.mockResolvedValue({
        success: true,
        data: { id: ENTRY, hadArmedSchedule: false },
      })

      await handleDeleteEntry(makeCtx(), { entryId: ENTRY })

      expect(mockIntents.upsertIntent).not.toHaveBeenCalled()
    })
  })

  // (2) The early-publish case. Must fail today.
  //
  // Split deliberately from the service half: `entries.service.update` decides
  // WHETHER an arm was superseded (it is the only layer holding both the existing
  // row and the incoming input) and nulls the columns; this boundary then removes
  // the DO arm, because `db` alone cannot reach the DO. The service half is
  // pinned in apps/api/src/tests/entries/entries.service.test.ts against the real
  // service. Here the mock returns exactly what the real service now returns.
  describe('REST PUT off `scheduled` de-arms before the alarm can fire', () => {
    it('a scheduled entry reverted to draft does NOT publish when the alarm fires', async () => {
      await armPublish()
      // entries.service.update is the DB half of the fix: reverting off
      // `scheduled` must null the timestamps and report the supersession.
      mockService.update.mockResolvedValue({
        success: true,
        data: {
          id: ENTRY,
          status: 'draft',
          publishAt: null,
          unpublishAt: null,
          scheduleSuperseded: true,
        },
      })

      const response = await put({ status: 'draft' })
      expect(response.status).toBe(200)

      expect(state.getQueue()).toHaveLength(0)
      // Fast-forward: fire the alarm exactly as the runtime would.
      await scheduler.alarm()

      expect(mockExecute).not.toHaveBeenCalled()
    })

    it('a plain data edit does not cancel the arm', async () => {
      await armPublish()
      mockService.update.mockResolvedValue({
        success: true,
        data: { id: ENTRY, status: 'scheduled', publishAt: FIRE_AT },
      })

      await put({ data: { title: 'typo fix' } })

      expect(state.getQueue()).toHaveLength(1)
      expect(intentRows.size).toBe(0)
    })
  })

  // (3) Positive control: a fix that cancels everything is a regression.
  describe('positive control — an untouched scheduled entry still fires on time', () => {
    it('fires publishNow at its scheduled time when only the body was edited', async () => {
      await armPublish()
      mockService.update.mockResolvedValue({
        success: true,
        data: { id: ENTRY, status: 'scheduled', publishAt: FIRE_AT },
      })

      const response = await put({ data: { title: 'typo fix' } })
      expect(response.status).toBe(200)

      expect(state.getQueue()).toHaveLength(1)
      // Not due yet: the alarm must not jump the schedule.
      await scheduler.alarm()
      expect(mockExecute).not.toHaveBeenCalled()

      // Move the DO's stored transition into the past and fire.
      state.store.set('pending_transitions', [
        { ...state.getQueue()[0]!, scheduledAt: new Date(Date.now() - 1000).toISOString() },
      ])
      await scheduler.alarm()

      expect(mockExecute).toHaveBeenCalledTimes(1)
      const call = mockExecute.mock.calls[0] as unknown as Array<Record<string, unknown>>
      expect(call[1]).toMatchObject({ type: 'publishNow' })
      expect((call[1] as { payload: Record<string, unknown> }).payload.entryId).toBe(ENTRY)
    })
  })
})
