import { describe, expect, it, vi } from 'bun:test'
import { logger } from './logger'

function captureConsole(method: 'log' | 'error' | 'warn' | 'debug') {
  return vi.spyOn(console, method).mockImplementation(() => {})
}

function parseSingleLineJson(spy: ReturnType<typeof captureConsole>): Record<string, unknown> {
  expect(spy).toHaveBeenCalledTimes(1)
  const args = spy.mock.calls[0] ?? []
  // Exactly one argument: a single-line JSON string (Logpush-parseable).
  expect(args).toHaveLength(1)
  expect(typeof args[0]).toBe('string')
  expect(args[0]).not.toContain('\n')
  return JSON.parse(args[0] as string) as Record<string, unknown>
}

describe('logger structured JSON output', () => {
  it('info emits single-line JSON with level/timestamp/message/fields', () => {
    const spy = captureConsole('log')
    logger.info('request_completed', { method: 'GET', path: '/api/health', status: '200' })
    const entry = parseSingleLineJson(spy)
    spy.mockRestore()

    expect(entry.level).toBe('info')
    expect(entry.message).toBe('request_completed')
    expect(typeof entry.timestamp).toBe('string')
    expect(Number.isNaN(Date.parse(entry.timestamp as string))).toBe(false)
    expect(entry.method).toBe('GET')
    expect(entry.path).toBe('/api/health')
    expect(entry.status).toBe('200')
  })

  it('error emits single-line JSON on console.error', () => {
    const spy = captureConsole('error')
    logger.error('request_failed', { code: 'UNKNOWN' })
    const entry = parseSingleLineJson(spy)
    spy.mockRestore()
    expect(entry.level).toBe('error')
    expect(entry.message).toBe('request_failed')
    expect(entry.code).toBe('UNKNOWN')
  })

  it('warn emits single-line JSON on console.warn', () => {
    const spy = captureConsole('warn')
    logger.warn('public_cache_warming_failed', { detail: 'x' })
    const entry = parseSingleLineJson(spy)
    spy.mockRestore()
    expect(entry.level).toBe('warn')
  })

  it('serializes Error instances structurally (message + stack preserved)', () => {
    const spy = captureConsole('error')
    const err = new Error('boom')
    logger.error('request_failed', { error: err })
    const entry = parseSingleLineJson(spy)
    spy.mockRestore()
    const errorField = entry.error as { message: string; stack?: string }
    expect(errorField.message).toBe('boom')
    expect(typeof errorField.stack).toBe('string')
  })
})

describe('logger redaction denylist', () => {
  it('redacts authorization, cookie, password, secret, token, webhookSecret, apiKey keys', () => {
    const spy = captureConsole('log')
    logger.info('sensitive_test', {
      authorization: 'Bearer abc',
      cookie: 'session=abc',
      password: 'hunter2',
      secret: 's3cr3t',
      token: 'jwt-token',
      webhookSecret: 'whsec',
      apiKey: 'key-123',
      safeField: 'visible',
    })
    const entry = parseSingleLineJson(spy)
    spy.mockRestore()

    for (const key of [
      'authorization',
      'cookie',
      'password',
      'secret',
      'token',
      'webhookSecret',
      'apiKey',
    ]) {
      expect(entry[key]).toBe('[REDACTED]')
    }
    expect(entry.safeField).toBe('visible')
  })

  it('redacts case/format variants and nested objects/arrays', () => {
    const spy = captureConsole('log')
    logger.info('nested_test', {
      'Set-Cookie': 'a=b',
      'X-API-Key': 'k',
      headers: { Authorization: 'Bearer z', accept: 'application/json' },
      items: [{ refreshToken: 'r1' }, { name: 'ok' }],
    })
    const entry = parseSingleLineJson(spy)
    spy.mockRestore()

    expect(entry['Set-Cookie']).toBe('[REDACTED]')
    expect(entry['X-API-Key']).toBe('[REDACTED]')
    const headers = entry.headers as Record<string, unknown>
    expect(headers.Authorization).toBe('[REDACTED]')
    expect(headers.accept).toBe('application/json')
    const items = entry.items as Array<Record<string, unknown>>
    expect(items[0]?.refreshToken).toBe('[REDACTED]')
    expect(items[1]?.name).toBe('ok')
  })

  it('survives circular contexts without throwing', () => {
    const spy = captureConsole('log')
    const circular: Record<string, unknown> = { a: 1 }
    circular.self = circular
    expect(() => logger.info('circular_test', circular)).not.toThrow()
    const entry = parseSingleLineJson(spy)
    spy.mockRestore()
    expect(entry.a).toBe(1)
    expect(entry.self).toBe('[Circular]')
  })
})

describe('logger message/string redaction', () => {
  it('redacts bearer tokens and credential assignments in the message field', () => {
    const spy = captureConsole('error')
    logger.error('upstream failed: Authorization: Bearer abc123.def456 token=supersecret api_key=k-999')
    const entry = parseSingleLineJson(spy)
    spy.mockRestore()
    const message = entry.message as string
    expect(message).not.toContain('abc123.def456')
    expect(message).not.toContain('supersecret')
    expect(message).not.toContain('k-999')
    expect(message).toContain('[REDACTED]')
  })

  it('redacts JWT-shaped strings in messages', () => {
    const spy = captureConsole('log')
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'
    logger.info(`token leak ${jwt}`)
    const entry = parseSingleLineJson(spy)
    spy.mockRestore()
    expect(entry.message as string).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(entry.message as string).toContain('[REDACTED]')
  })

  it('leaves clean strings with separators untouched (ticket 44 precheck)', () => {
    const spy = captureConsole('log')
    logger.info('time: 12:00 path=/api/health status=200 method=GET')
    const entry = parseSingleLineJson(spy)
    spy.mockRestore()
    expect(entry.message as string).toBe('time: 12:00 path=/api/health status=200 method=GET')
  })

  it('still redacts credential assignments after the precheck (ticket 44)', () => {
    const spy = captureConsole('log')
    logger.info('deploy note: token=abc123 rotated')
    const entry = parseSingleLineJson(spy)
    spy.mockRestore()
    const message = entry.message as string
    expect(message).not.toContain('abc123')
    expect(message).toContain('[REDACTED]')
  })

  it('redacts sensitive patterns inside string field values and Error messages', () => {
    const spy = captureConsole('error')
    logger.error('request_failed', {
      detail: 'failed with secret=s3cr3t-value',
      error: new Error('bad password=hunter2'),
    })
    const entry = parseSingleLineJson(spy)
    spy.mockRestore()
    expect(entry.detail).toBe('failed with secret=[REDACTED]')
    const errorField = entry.error as { message: string }
    expect(errorField.message).toBe('bad password=[REDACTED]')
    expect(JSON.stringify(entry)).not.toContain('s3cr3t-value')
    expect(JSON.stringify(entry)).not.toContain('hunter2')
  })

  it('leaves non-sensitive messages and fields untouched', () => {
    const spy = captureConsole('log')
    logger.info('request_completed', { path: '/api/health', status: '200' })
    const entry = parseSingleLineJson(spy)
    spy.mockRestore()
    expect(entry.message).toBe('request_completed')
    expect(entry.path).toBe('/api/health')
    expect(entry.status).toBe('200')
  })
})