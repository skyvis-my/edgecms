import { type } from 'arktype'
import { entryStatus, id } from '@/shared/schemas'

/**
 * AI tool for bulk updating multiple entries.
 *
 * This tool allows the AI to apply the same updates to multiple entries at once.
 * Useful for batch operations like "publish all draft posts" or "archive old content".
 */
export const bulkUpdateTool = {
  name: 'bulkUpdate',
  description:
    'Update multiple entries at once with the same changes. Use this when the user wants to perform batch operations (e.g., "publish all draft blog posts", "archive all posts from last year", "update the category for these products"). The updates parameter specifies which fields to change — these will be applied to all specified entries.',
  parameters: type({
    entryIds: id.array(),
    updates: type({
      'status?': entryStatus,
      'data?': 'Record<string, unknown>',
    }),
  }),
}

export type BulkUpdateToolParams = typeof bulkUpdateTool.parameters.infer
