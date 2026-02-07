export function getOrCreateRequestId(request: Request): string {
  return request.headers.get('x-request-id') ?? crypto.randomUUID()
}

export function setRequestIdHeader(set: { headers?: unknown }, requestId: string): void {
  if (!set.headers) {
    set.headers = { 'x-request-id': requestId }
    return
  }
  if (set.headers instanceof Headers || hasHeadersSetMethod(set.headers)) {
    set.headers.set('x-request-id', requestId)
    return
  }
  if (typeof set.headers === 'object' && set.headers !== null) {
    ;(set.headers as Record<string, string>)['x-request-id'] = requestId
  }
}

function hasHeadersSetMethod(
  value: unknown
): value is { set: (key: string, value: string) => void } {
  return (
    typeof value === 'object' && value !== null && 'set' in value && typeof value.set === 'function'
  )
}
