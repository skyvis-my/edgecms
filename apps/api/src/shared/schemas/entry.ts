import { entryStatus } from '@edgecms/schemas/commands'
import { Type, createSchema } from './typebox'
import { id, slug, timestamp } from './common'


export const entryStatuses = ['draft', 'scheduled', 'published', 'archived'] as const

export const publicEntryStatuses = ['published', 'scheduled'] as const

export const commandLifecycleEntryStatuses = ['scheduled', 'published'] as const

export { entryStatus }
export type EntryStatus = typeof entryStatus.infer

export function isEntryStatus(status: string): status is EntryStatus {
  return (entryStatuses as readonly string[]).includes(status)
}

export function isCommandLifecycleStatus(status: string): status is
  (typeof commandLifecycleEntryStatuses)[number] {
  return (commandLifecycleEntryStatuses as readonly string[]).includes(status)
}

export const entry = createSchema(
  Type.Object({
    id,
    collectionId: id,
    slug,
    status: entryStatus,
    data: Type.Record(Type.String(), Type.Unknown()),
    version: Type.Integer({ minimum: 1 }),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
)

export type Entry = typeof entry.infer
