/**
 * Barrel export for all shared EdgeCMS schemas.
 *
 * Usage:
 *   import { commandEnvelope, entryStatus, id, relationType, timestamp, type CommandType } from "@/shared/schemas";
 */

export type { CommandType } from './commands'
// Commands
export { commandEnvelope } from './commands'
// Common primitives
export { id, timestamp } from './common'
// Content entries
export { entryStatus } from './entry'
// Relations
export { relationType } from './relation'
