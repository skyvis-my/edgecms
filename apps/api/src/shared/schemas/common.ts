// fallow-ignore-file unused-type
import { id as sharedId } from '@edgecms/schemas/commands'
import { Type, createSchema } from './typebox'


export const id = sharedId

export type Id = typeof id.infer

export const timestamp = createSchema(
  Type.RegExp(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/)
)

export type Timestamp = typeof timestamp.infer

export const slug = createSchema(Type.RegExp(/^[a-z0-9]+(?:-[a-z0-9]+)*$/))

export type Slug = typeof slug.infer
