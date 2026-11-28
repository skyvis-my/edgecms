import { Type, createSchema } from '@/shared/schemas/typebox'
import { id } from '@/shared/schemas'

export const publishNowTool = {
  name: 'publishNow',
  description:
    'Publish an entry immediately, making it live and visible in the public API. Use this when the user wants to publish content right away (e.g., "publish this post", "make this live", "go live with the announcement").',
  parameters: createSchema(
    Type.Object({
      entryId: id,
    })
  ),
}
