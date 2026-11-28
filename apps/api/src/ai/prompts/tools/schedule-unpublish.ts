import { Type, createSchema } from '@/shared/schemas/typebox'
import { id, timestamp } from '@/shared/schemas'

export const scheduleUnpublishTool = {
  name: 'scheduleUnpublish',
  description:
    'Schedule an entry to be unpublished at a specific future date and time. Use this when the user wants to take content offline later (e.g., "unpublish this post tomorrow", "take this down on Friday", "hide this promotion after the sale ends").',
  parameters: createSchema(
    Type.Object({
      entryId: id,
      unpublishAt: timestamp,
    })
  ),
}
