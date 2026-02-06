/**
 * Barrel export for all shared EdgeCMS schemas.
 *
 * Usage:
 *   import { entry, type Entry, successResponse } from "@/shared/schemas";
 */

// Common primitives
export { id, slug, timestamp } from "./common";
export type { Id, Slug, Timestamp } from "./common";

// Field types
export { fieldType, FIELD_TYPES } from "./field-types";
export type { FieldType } from "./field-types";

// Pagination
export {
  cursorPaginationParams,
  offsetPaginationParams,
  paginationMeta,
} from "./pagination";
export type {
  CursorPaginationParams,
  OffsetPaginationParams,
  PaginationMeta,
} from "./pagination";

// API response envelope
export {
  apiError,
  apiResponse,
  errorResponse,
  responseMeta,
  successResponse,
} from "./api-response";
export type {
  ApiError,
  ApiResponse,
  ErrorResponse,
  ResponseMeta,
  SuccessResponse,
} from "./api-response";

// Collection definitions
export { collectionDefinition, fieldDefinition } from "./collection-definition";
export type {
  CollectionDefinition,
  FieldDefinition,
} from "./collection-definition";

// Content entries
export { entry, entryStatus } from "./entry";
export type { Entry, EntryStatus } from "./entry";
