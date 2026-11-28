import { Type, createSchema } from '@/shared/schemas/typebox'
import { id } from '@/shared/schemas'

export const updateSingletonTool = {
  name: 'updateSingleton',
  description:
    'Update a singleton collection (a collection with exactly one entry). Use this for global settings or configuration (e.g., "update the site title", "change the footer text", "update SEO settings"). Singleton collections are used for content that exists only once, like site-wide configuration.',
  parameters: createSchema(
    Type.Object({
      collectionId: id,
      data: Type.Record(Type.String(), Type.Unknown()),
    })
  ),
}
