import { expect, type mock } from 'bun:test'

type ChangelogWriter = ReturnType<typeof mock>

export interface ChangelogEntryAssertion {
  db: unknown
  entityType: string
  entityId: string
  action: string
}

/**
 * Asserts a single changelog write for an entity, made outside an idempotency
 * command (`commandId`) and outside a tenant scope (`tenantScope`).
 */
export function expectChangelogEntryWritten(
  insertChangeLogEntries: ChangelogWriter,
  assertion: ChangelogEntryAssertion
): void {
  expect(insertChangeLogEntries).toHaveBeenCalledTimes(1)
  expect(insertChangeLogEntries).toHaveBeenCalledWith(
    expect.objectContaining({
      db: assertion.db,
      commandId: null,
      entries: [
        expect.objectContaining({
          entityType: assertion.entityType,
          entityId: assertion.entityId,
          action: assertion.action,
        }),
      ],
      tenantScope: null,
    })
  )
}
