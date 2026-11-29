/**
 * Regression tests: schedule-intent claims must be tenant-scoped.
 *
 * claimPending without a tenant predicate let any caller re-notify/cancel
 * other tenants' intents. These tests pin the tenant predicate into the
 * claim query and the sweep -> claim wiring.
 */

import { describe, expect, it, vi } from 'bun:test'
import { Column, Param, SQL, StringChunk } from 'drizzle-orm'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import {
  scheduleIntentsRepository,
  sweepScheduleIntents,
} from './schedule-intents.repository'

/** Collect column names and bound param values from a drizzle condition tree. */
function inspectCondition(condition: unknown): { columns: string[]; params: unknown[] } {
  const columns: string[] = []
  const params: unknown[] = []
  const visit = (node: unknown): void => {
    if (node instanceof SQL) {
      for (const chunk of node.queryChunks) visit(chunk)
      return
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
      return
    }
    if (node instanceof Column) {
      columns.push(node.name)
      return
    }
    if (node instanceof Param) {
      params.push(node.value)
      return
    }
    if (node instanceof StringChunk) {
      return
    }
    if (node && typeof node === 'object') {
      for (const value of Object.values(node as Record<string, unknown>)) visit(value)
    }
  }
  visit(condition)
  return { columns, params }
}

function capturingDb() {
  const whereArgs: unknown[] = []
  const chain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn((condition: unknown) => {
      whereArgs.push(condition)
      return chain
    }),
    orderBy: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    all: vi.fn().mockResolvedValue([]),
  }
  const db = { select: vi.fn().mockReturnValue(chain) } as unknown as Database
  return { db, whereArgs }
}

describe('claimPending tenant scoping', () => {
  it('adds a tenant_scope predicate when tenantScope is provided', async () => {
    const { db, whereArgs } = capturingDb()

    await scheduleIntentsRepository.claimPending(db, 20, 'tenant-acme')

    expect(whereArgs).toHaveLength(1)
    const { columns, params } = inspectCondition(whereArgs[0])
    expect(columns).toContain('tenant_scope')
    expect(params).toContain('tenant-acme')
  })

  it('omits the tenant predicate only for unscoped (system-wide) claims', async () => {
    const { db, whereArgs } = capturingDb()

    await scheduleIntentsRepository.claimPending(db, 20)

    const { columns } = inspectCondition(whereArgs[0])
    expect(columns).not.toContain('tenant_scope')
  })
})

describe('sweepScheduleIntents tenant wiring', () => {
  it('passes tenantScope through to claimPending', async () => {
    const { db } = capturingDb()
    const claimSpy = vi
      .spyOn(scheduleIntentsRepository, 'claimPending')
      .mockResolvedValue([])
    const env = { PUBLISH_SCHEDULER: {} } as unknown as Env

    await sweepScheduleIntents(db, env, { tenantScope: 'tenant-acme', limit: 10 })

    expect(claimSpy).toHaveBeenCalledWith(db, 10, 'tenant-acme')
    claimSpy.mockRestore()
  })
})