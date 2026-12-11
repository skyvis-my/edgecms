/**
 * R7 defect 4 (MEDIUM): a scopeless cancel migrates the armed partition.
 *
 * `cancelArmedSchedule` overwrote the stored intent tenant_scope with the
 * CALLER's scope (`tenantScope ?? 'global'`) and sent both /remove calls to
 * the caller's DO partition. When the cancel arrives with no tenantScope
 * (REST/system boundary, relay sweep), the arm actually lives in the
 * tenant's partition (`tenant-acme`), so:
 *   - the /remove hits the 'global' DO (no-op there),
 *   - the intent row is rewritten to 'global' and marked done,
 *   - the tenant DO keeps the arm and the sweeper no longer claims it.
 * Fix: tenant_scope records the partition the ARM lives in; a scopeless
 * write must preserve it (COALESCE semantics), and the cancel must target
 * the stored partition, falling back to caller scope, then 'global'.
 *
 * DB: real D1 harness (createRealD1). DO transport: recording fake env —
 * the /remove doName IS the measurement here.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import type { Env } from '@/env'
import { createRealD1, type RealD1Harness } from '../../test-utils/real-d1'

vi.mock('@/observability/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

import { scheduleIntentsRepository } from './schedule-intents.repository'
import { cancelArmedSchedule, cancelDurableSchedule } from '@/commands/handlers/scheduling-handlers'

type DOCall = { doName: string; path: string; body: Record<string, unknown> }

function fakeSchedulerEnv(calls: DOCall[]): Env {
  return {
    PUBLISH_SCHEDULER: {
      idFromName: (name: string) => name,
      get: (id: string) => ({
        fetch: async (url: string | URL | Request, init?: RequestInit) => {
          const href =
            typeof url === 'string' ? url : url instanceof URL ? url.href : url.url
          calls.push({
            doName: id,
            path: new URL(href).pathname,
            body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
          })
          return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
        },
      }),
    },
  } as unknown as Env
}

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  vi.clearAllMocks()
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => {
  harness?.close()
})

async function seedArm(
  entryId: string,
  transitionType: 'publish' | 'unpublish',
  tenantScope: string
): Promise<void> {
  await scheduleIntentsRepository.upsertIntent(db, {
    entryId,
    transitionType,
    scheduledAt: '2026-12-01T00:00:00.000Z',
    tenantScope,
    status: 'pending',
  })
}

async function readRow(entryId: string, transitionType: string): Promise<{ tenant_scope: string; status: string }> {
  const res = await harness.execute(
    'SELECT tenant_scope, status FROM schedule_intents WHERE entry_id = ?1 AND transition_type = ?2',
    [entryId, transitionType]
  )
  const row = res.rows[0]
  if (!row) throw new Error(`no intent row for ${entryId}:${transitionType}`)
  return { tenant_scope: String(row[0]), status: String(row[1]) }
}

describe('cancelArmedSchedule partition resolution (real D1 + recording DO env)', () => {
  it('a scopeless cancel targets the ARMED tenant partition, not global', async () => {
    await seedArm('entry-arm', 'publish', 'tenant-acme')
    await seedArm('entry-arm', 'unpublish', 'tenant-acme')
    const calls: DOCall[] = []

    const schedulerSyncRequired = await cancelArmedSchedule(db, fakeSchedulerEnv(calls), undefined, 'entry-arm')

    expect(schedulerSyncRequired).toBe(false)
    const removes = calls.filter((c) => c.path === '/remove')
    expect(removes).toHaveLength(2)
    expect(removes.map((c) => c.body.transitionType).sort()).toEqual(['publish', 'unpublish'])
    // The measurement: /remove must reach the partition holding the arm.
    expect(removes.every((c) => c.doName === 'tenant-acme')).toBe(true)
    // And the rows must keep recording that partition (not be migrated to global).
    expect(await readRow('entry-arm', 'publish')).toEqual({ tenant_scope: 'tenant-acme', status: 'done' })
    expect(await readRow('entry-arm', 'unpublish')).toEqual({ tenant_scope: 'tenant-acme', status: 'done' })
  })

  it('upsertIntent with no tenantScope preserves the stored partition (UPDATE path)', async () => {
    await seedArm('entry-coalesce', 'publish', 'tenant-acme')

    await scheduleIntentsRepository.upsertIntent(db, {
      entryId: 'entry-coalesce',
      transitionType: 'publish',
      scheduledAt: null,
      status: 'cancelled',
    })

    expect(await readRow('entry-coalesce', 'publish')).toEqual({
      tenant_scope: 'tenant-acme',
      status: 'cancelled',
    })
  })

  it('upsertIntent with no tenantScope still defaults a brand-new row to global (INSERT path)', async () => {
    await scheduleIntentsRepository.upsertIntent(db, {
      entryId: 'entry-fresh',
      transitionType: 'publish',
      scheduledAt: null,
      status: 'cancelled',
    })

    expect(await readRow('entry-fresh', 'publish')).toEqual({
      tenant_scope: 'global',
      status: 'cancelled',
    })
  })

  it('falls back to the caller scope when no intent row exists (positive control)', async () => {
    const calls: DOCall[] = []

    const schedulerSyncRequired = await cancelArmedSchedule(
      db,
      fakeSchedulerEnv(calls),
      'tenant-beta',
      'entry-never-armed'
    )

    expect(schedulerSyncRequired).toBe(false)
    const removes = calls.filter((c) => c.path === '/remove')
    expect(removes).toHaveLength(2)
    expect(removes.every((c) => c.doName === 'tenant-beta')).toBe(true)
    expect(await readRow('entry-never-armed', 'publish')).toEqual({
      tenant_scope: 'tenant-beta',
      status: 'done',
    })
  })

  it('an explicit caller scope does not override a different stored partition', async () => {
    // The row records where the arm lives; the caller's scope is only the
    // fallback. Cancelling a tenant-acme arm through a beta-scoped context
    // must still reach tenant-acme.
    await seedArm('entry-mismatch', 'publish', 'tenant-acme')
    const calls: DOCall[] = []

    await cancelArmedSchedule(db, fakeSchedulerEnv(calls), 'tenant-beta', 'entry-mismatch')

    const publishRemove = calls.find(
      (c) => c.path === '/remove' && c.body.transitionType === 'publish'
    )
    expect(publishRemove?.doName).toBe('tenant-acme')
  })

  it('scheduler-fired cancels settle intents without a DO /remove self-fetch (W5-08 P1)', async () => {
    await seedArm('entry-fired', 'publish', 'tenant-acme')
    await seedArm('entry-fired', 'unpublish', 'tenant-acme')
    const calls: DOCall[] = []

    const schedulerSyncRequired = await cancelDurableSchedule(
      {
        db,
        env: fakeSchedulerEnv(calls),
        tenantScope: 'tenant-acme',
        actor: { userId: 'system', source: 'scheduler' },
      } as Parameters<typeof cancelDurableSchedule>[0],
      'entry-fired'
    )

    expect(schedulerSyncRequired).toBe(false)
    expect(calls.filter((c) => c.path === '/remove')).toHaveLength(0)
    expect(await readRow('entry-fired', 'publish')).toEqual({ tenant_scope: 'tenant-acme', status: 'done' })
    expect(await readRow('entry-fired', 'unpublish')).toEqual({ tenant_scope: 'tenant-acme', status: 'done' })
  })

  it('non-scheduler cancels still fetch /remove through the wrapper (positive control)', async () => {
    await seedArm('entry-admin', 'publish', 'tenant-acme')
    const calls: DOCall[] = []

    await cancelDurableSchedule(
      {
        db,
        env: fakeSchedulerEnv(calls),
        tenantScope: 'tenant-acme',
        actor: { userId: 'user-1', source: 'admin' },
      } as Parameters<typeof cancelDurableSchedule>[0],
      'entry-admin'
    )

    expect(calls.filter((c) => c.path === '/remove')).toHaveLength(2)
  })
})
