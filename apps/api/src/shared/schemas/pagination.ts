// fallow-ignore-file unused-file
// fallow-ignore-file unused-export
// fallow-ignore-file unused-type
import { Type, createSchema } from './typebox'


export const cursorPaginationParams = createSchema(
  Type.Object({
    cursor: Type.Optional(Type.String()),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  })
)

export type CursorPaginationParams = typeof cursorPaginationParams.infer

export const offsetPaginationParams = createSchema(
  Type.Object({
    page: Type.Optional(Type.Integer({ minimum: 1 })),
    perPage: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  })
)

export type OffsetPaginationParams = typeof offsetPaginationParams.infer

export const paginationMeta = createSchema(
  Type.Object({
    total: Type.Integer({ minimum: 0 }),
    page: Type.Optional(Type.Integer({ minimum: 1 })),
    perPage: Type.Optional(Type.Integer({ minimum: 1 })),
    cursor: Type.Optional(Type.String()),
    hasMore: Type.Boolean(),
  })
)

export type PaginationMeta = typeof paginationMeta.infer
