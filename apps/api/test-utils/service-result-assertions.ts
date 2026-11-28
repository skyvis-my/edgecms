import { expect } from 'bun:test'

/**
 * Structural shape of a failed `ServiceResult` from apps/api services
 * (`src/shared/types/result.ts`). Kept structural so every service's
 * discriminated-union result narrows cleanly through it.
 */
type ServiceFailure = { success: false; error: { code: string; message: string } }
type AnyServiceResult = { success: true } | ServiceFailure

/**
 * Asserts the exact tail repeated across service tests:
 *
 *   expect(result.success).toBe(false)
 *   if (!result.success) {
 *     expect(result.error.code).toBe(code)
 *     expect(result.error.message).toContain(messageContains) // only when passed
 *   }
 *
 * When `messageContains` is omitted the message is not asserted, mirroring
 * call sites that only check the error code.
 */
export function expectServiceFailure(result: AnyServiceResult, code: string, messageContains?: string): void {
  expect(result.success).toBe(false)
  if (!result.success) {
    expect(result.error.code).toBe(code)
    if (messageContains !== undefined) {
      expect(result.error.message).toContain(messageContains)
    }
  }
}

/** `expectServiceFailure(result, 'VALIDATION_ERROR', messageContains)` shorthand. */
export function expectValidationError(result: AnyServiceResult, messageContains: string): void {
  expectServiceFailure(result, 'VALIDATION_ERROR', messageContains)
}

/** `expectServiceFailure(result, 'NOT_FOUND')` shorthand. */
export function expectNotFound(result: AnyServiceResult): void {
  expectServiceFailure(result, 'NOT_FOUND')
}
