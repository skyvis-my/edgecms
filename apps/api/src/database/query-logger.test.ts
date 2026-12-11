import { afterEach, describe, expect, it, vi } from 'bun:test'
import {
  createD1QueryLogger,
  fingerprintQuery,
  isD1QueryLoggingEnabled,
  setD1QueryLoggingEnabled,
} from './query-logger'

describe('fingerprintQuery', () => {
  it('collapses whitespace and literal values to placeholders', () => {
    expect(fingerprintQuery("select *\n  from entries where id = 'abc-123' and version = 42")).toBe(
      'select * from entries where id = ? and version = ?'
    )
  })

  it('collapses IN lists to a single placeholder', () => {
    expect(fingerprintQuery('select * from entries where id in (?, ?, ?, ?)')).toBe(
      'select * from entries where id in (?)'
    )
  })

  it('does not mangle identifiers containing digits', () => {
    expect(fingerprintQuery('select * from t2 where c3 = ?')).toBe('select * from t2 where c3 = ?')
  })

  it('bounds fingerprint length', () => {
    const long = `select ${'column_name, '.repeat(60)}from entries`
    expect(fingerprintQuery(long).length).toBeLessThanOrEqual(241)
  })
})

describe('createD1QueryLogger', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('logs fingerprint + param count only, never param values', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const logger = createD1QueryLogger()
    logger.logQuery("select * from users where email = ? and token = ?", [
      'victim@example.com',
      'super-secret-token-value',
    ])
    const lines = spy.mock.calls.map((c) => String(c[0]))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('"message":"d1_query"')
    expect(lines[0]).toContain('"paramCount":2')
    expect(lines[0]).not.toContain('victim@example.com')
    expect(lines[0]).not.toContain('super-secret-token-value')
  })
})

describe('query logging opt-in flag', () => {
  afterEach(() => {
    setD1QueryLoggingEnabled(false)
  })

  it('defaults off and toggles explicitly', () => {
    expect(isD1QueryLoggingEnabled()).toBe(false)
    setD1QueryLoggingEnabled(true)
    expect(isD1QueryLoggingEnabled()).toBe(true)
  })
})
