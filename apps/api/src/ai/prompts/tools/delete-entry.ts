import { Type, createSchema } from '@/shared/schemas/typebox'
import { id } from '@/shared/schemas'

export const deleteEntryTool = {
  name: 'deleteEntry',
  description:
    'Delete an entry permanently. Use this when the user explicitly requests deletion (e.g., "delete this post", "remove the product"). This operation is irreversible — use only when clearly intended.',
  parameters: createSchema(
    Type.Object({
      entryId: id,
    })
  ),
}
