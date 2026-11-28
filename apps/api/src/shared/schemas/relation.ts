// fallow-ignore-file unused-export
// fallow-ignore-file unused-type
import { relationType } from '@edgecms/schemas/commands'
import { Type, createSchema } from './typebox'
import { id, timestamp } from './common'


export { relationType }
export type RelationType = typeof relationType.infer

export const relation = createSchema(
  Type.Object({
    id,
    sourceEntryId: id,
    targetEntryId: id,
    sourceCollectionId: id,
    targetCollectionId: id,
    relationType,
    fieldName: Type.String(),
    sortOrder: Type.Integer({ minimum: 0 }),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
)

export type Relation = typeof relation.infer

export const linkRelationInput = createSchema(
  Type.Object({
    sourceEntryId: id,
    targetEntryId: id,
    sourceCollectionId: id,
    targetCollectionId: id,
    relationType,
    fieldName: Type.String(),
    sortOrder: Type.Optional(Type.Integer({ minimum: 0 })),
  })
)

export type LinkRelationInput = typeof linkRelationInput.infer

export const unlinkRelationInput = createSchema(
  Type.Object({
    sourceEntryId: id,
    targetEntryId: id,
    fieldName: Type.String(),
  })
)

export type UnlinkRelationInput = typeof unlinkRelationInput.infer
