import { Type, createSchema } from '@/shared/schemas/typebox'
import { id } from '@/shared/schemas'

export const unpublishNowTool = {
  name: 'unpublishNow',
  description:
    'Unpublish an entry immediately, removing it from the public API and reverting it to draft status. Use this when the user wants to take content offline (e.g., "unpublish this post", "take this down", "revert to draft").',
  parameters: createSchema(
    Type.Object({
      entryId: id,
    })
  ),
}
