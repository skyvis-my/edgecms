// fallow-ignore-file unused-file
import { Type, createSchema } from './typebox'
import { paginationMeta } from './pagination'


export const responseMeta = createSchema(
  Type.Object({
    pagination: Type.Optional(paginationMeta),
  })
)

export type ResponseMeta = typeof responseMeta.infer

export const successResponse = createSchema(
  Type.Object({
    success: Type.Literal(true),
    data: Type.Unknown(),
    meta: Type.Optional(responseMeta),
  })
)

export type SuccessResponse = typeof successResponse.infer

export const apiError = createSchema(
  Type.Object({
    code: Type.String(),
    message: Type.String(),
    details: Type.Optional(Type.Unknown()),
  })
)

export type ApiError = typeof apiError.infer

export const errorResponse = createSchema(
  Type.Object({
    success: Type.Literal(false),
    error: apiError,
  })
)

export type ErrorResponse = typeof errorResponse.infer

export const apiResponse = createSchema(
  Type.Union([successResponse, errorResponse])
)

export type ApiResponse = typeof apiResponse.infer
