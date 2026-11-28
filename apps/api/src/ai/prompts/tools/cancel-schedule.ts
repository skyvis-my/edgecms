import { Type, createSchema } from '@/shared/schemas/typebox'
import { id } from '@/shared/schemas'

export const cancelScheduleTool = {
  name: 'cancelSchedule',
  description:
    'Cancel any scheduled publish or unpublish transition for an entry. Use this when the user wants to cancel a scheduled action (e.g., "cancel the scheduled publish", "don\'t publish that post tomorrow", "remove the scheduled unpublish").',
  parameters: createSchema(
    Type.Object({
      entryId: id,
    })
  ),
}
