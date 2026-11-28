import { expect } from 'bun:test'

type ServiceFailure = { success: false; error: { code: string; message: string } }
type AnyServiceResult = { success: true } | ServiceFailure

export function expectServiceFailure(result: AnyServiceResult, code: string, messageContains?: string): void {
  expect(result.success).toBe(false)
  if (!result.success) {
    expect(result.error.code).toBe(code)
    if (messageContains !== undefined) {
      expect(result.error.message).toContain(messageContains)
    }
  }
}

export function expectValidationError(result: AnyServiceResult, messageContains: string): void {
  expectServiceFailure(result, 'VALIDATION_ERROR', messageContains)
}

export function expectNotFound(result: AnyServiceResult): void {
  expectServiceFailure(result, 'NOT_FOUND')
}
