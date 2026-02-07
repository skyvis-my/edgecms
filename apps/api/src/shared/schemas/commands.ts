import { type } from 'arktype'
import { id, timestamp } from './common'
import { entryStatus } from './entry'
import { relationType } from './relation'

/**
 * Command schemas for EdgeCMS.
 *
 * Commands represent mutations in the CMS, providing a structured interface
 * for creating, updating, deleting entries and managing relations. Each command
 * is wrapped in a standardized envelope that tracks actor, version, and timing.
 *
 * Commands support:
 * - Optimistic concurrency via version numbers
 * - Dry-run mode for preview/validation
 * - Transaction grouping for correlated operations
 * - Actor tracking (user, AI, sync)
 */

// ============================================================================
// Command Type Discriminant
// ============================================================================

/**
 * Command type discriminant — identifies which operation to perform.
 */
export const commandType = type(
  "'createEntry' | 'updateEntry' | 'deleteEntry' | 'bulkUpdate' | 'updateSingleton' | 'linkRelation' | 'unlinkRelation' | 'publishNow' | 'unpublishNow' | 'schedulePublish' | 'scheduleUnpublish' | 'cancelSchedule' | 'transaction'"
)

export type CommandType = typeof commandType.infer

// ============================================================================
// Entry Command Payloads
// ============================================================================

/**
 * Payload for creating a new entry.
 *
 * - collectionId: target collection for the new entry
 * - slug: URL-friendly identifier (auto-generated if omitted)
 * - status: initial publication state (defaults to 'draft')
 * - data: field values keyed by field name
 */
export const createEntryPayload = type({
  collectionId: id,
  'slug?': 'string',
  'status?': entryStatus,
  data: 'Record<string, unknown>',
})

export type CreateEntryPayload = typeof createEntryPayload.infer

/**
 * Payload for updating an existing entry.
 *
 * - entryId: the entry to update
 * - slug: new slug value (optional)
 * - status: new status value (optional)
 * - data: partial field updates (merged with existing data)
 */
export const updateEntryPayload = type({
  entryId: id,
  'slug?': 'string',
  'status?': entryStatus,
  'data?': 'Record<string, unknown>',
})

export type UpdateEntryPayload = typeof updateEntryPayload.infer

/**
 * Payload for deleting an entry.
 *
 * - entryId: the entry to delete
 */
export const deleteEntryPayload = type({
  entryId: id,
})

export type DeleteEntryPayload = typeof deleteEntryPayload.infer

/**
 * Payload for bulk updating multiple entries.
 *
 * - entryIds: array of entry IDs to update
 * - updates: partial updates applied to all entries
 */
export const bulkUpdatePayload = type({
  entryIds: id.array(),
  updates: type({
    'status?': entryStatus,
    'data?': 'Record<string, unknown>',
  }),
})

export type BulkUpdatePayload = typeof bulkUpdatePayload.infer

/**
 * Payload for updating a singleton collection.
 *
 * Singleton collections have exactly one entry, so only collectionId is needed.
 *
 * - collectionId: the singleton collection to update
 * - data: field values to merge
 */
export const updateSingletonPayload = type({
  collectionId: id,
  data: 'Record<string, unknown>',
})

export type UpdateSingletonPayload = typeof updateSingletonPayload.infer

// ============================================================================
// Relation Command Payloads
// ============================================================================

/**
 * Payload for linking two entries via a relation.
 *
 * - sourceEntryId: the entry that owns the relation
 * - targetEntryId: the entry being referenced
 * - sourceCollectionId: collection of the source entry
 * - targetCollectionId: collection of the target entry
 * - relationType: cardinality constraint (one-to-one, one-to-many, many-to-many)
 * - fieldName: the field on the source entry that defines this relation
 * - sortOrder: ordering index for relation arrays (optional)
 */
export const linkRelationPayload = type({
  sourceEntryId: id,
  targetEntryId: id,
  sourceCollectionId: id,
  targetCollectionId: id,
  relationType,
  fieldName: 'string',
  'sortOrder?': 'number.integer >= 0',
})

export type LinkRelationPayload = typeof linkRelationPayload.infer

/**
 * Payload for unlinking two entries.
 *
 * - sourceEntryId: the entry that owns the relation
 * - targetEntryId: the entry being referenced
 * - fieldName: the field on the source entry
 */
export const unlinkRelationPayload = type({
  sourceEntryId: id,
  targetEntryId: id,
  fieldName: 'string',
})

export type UnlinkRelationPayload = typeof unlinkRelationPayload.infer

// ============================================================================
// Publishing Command Payloads
// ============================================================================

/**
 * Payload for immediately publishing an entry.
 *
 * - entryId: the entry to publish
 */
export const publishNowPayload = type({
  entryId: id,
})

export type PublishNowPayload = typeof publishNowPayload.infer

/**
 * Payload for immediately unpublishing an entry.
 *
 * - entryId: the entry to unpublish (moves to draft state)
 */
export const unpublishNowPayload = type({
  entryId: id,
})

export type UnpublishNowPayload = typeof unpublishNowPayload.infer

// ============================================================================
// Scheduling Command Payloads
// ============================================================================

/**
 * Payload for scheduling a future publish transition.
 */
export const schedulePublishPayload = type({
  entryId: id,
  publishAt: timestamp,
})

export type SchedulePublishPayload = typeof schedulePublishPayload.infer

/**
 * Payload for scheduling a future unpublish transition.
 */
export const scheduleUnpublishPayload = type({
  entryId: id,
  unpublishAt: timestamp,
})

export type ScheduleUnpublishPayload = typeof scheduleUnpublishPayload.infer

/**
 * Payload for canceling a scheduled transition.
 */
export const cancelSchedulePayload = type({
  entryId: id,
})

export type CancelSchedulePayload = typeof cancelSchedulePayload.infer

// ============================================================================
// Command Envelope
// ============================================================================

/**
 * Command envelope — wraps any command with metadata.
 *
 * - type: the command operation discriminant
 * - payload: command-specific data (validated per type at runtime)
 * - actor: who initiated this command (user, AI, sync)
 * - optimisticVersion: expected entry version for conflict detection (optional)
 * - transactionId: groups commands for atomic execution (optional)
 * - dryRun: if true, compute diff without executing (optional)
 * - timestamp: when the command was issued
 */
export const commandEnvelope = type({
  type: commandType,
  payload: 'Record<string, unknown>',
  actor: type({
    userId: id,
    source: "'admin' | 'ai' | 'sync' | 'scheduler'",
  }),
  'optimisticVersion?': 'number.integer >= 1',
  'transactionId?': id,
  'dryRun?': 'boolean',
  timestamp,
})

export type CommandEnvelope = typeof commandEnvelope.infer

// ============================================================================
// Transaction Command Payload
// ============================================================================

/**
 * Payload for executing multiple commands in sequence.
 *
 * - commands: array of command envelopes to execute in sequence
 *
 * Commands sharing a transactionId are correlated for tracing/intent grouping.
 * Execution is not guaranteed to be atomic; partial progress can occur before a failure.
 */
export const transactionPayload = type({
  commands: commandEnvelope.array(),
})

export type TransactionPayload = typeof transactionPayload.infer

// ============================================================================
// Diff Entry
// ============================================================================

/**
 * A single field-level diff entry.
 *
 * Describes the change to one field in a dry-run command's affected entity.
 *
 * - field: the field name being changed
 * - before: the current value (null if adding)
 * - after: the new value (null if removing)
 * - action: add, update, or remove
 */
export const diffEntry = type({
  field: 'string',
  before: 'unknown',
  after: 'unknown',
  action: "'add' | 'update' | 'remove'",
})

export type DiffEntry = typeof diffEntry.infer

// ============================================================================
// Command Result
// ============================================================================

/**
 * Command result — returned after command execution.
 *
 * - commandId: unique identifier for this execution
 * - type: the command that was executed
 * - status: success, failed, or dry_run
 * - data: result data (created/updated entity)
 * - error: error details if status is 'failed'
 * - diff: computed differences for dry-run results
 * - executedAt: when the command was executed
 */
export const commandResult = type({
  commandId: id,
  type: commandType,
  status: "'success' | 'failed' | 'dry_run'",
  'data?': 'Record<string, unknown>',
  'error?': type({
    code: 'string',
    message: 'string',
  }),
  'diff?': 'Record<string, unknown>[]',
  executedAt: timestamp,
})

export type CommandResult = typeof commandResult.infer
