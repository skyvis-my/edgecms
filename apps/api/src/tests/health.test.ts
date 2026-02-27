import { afterAll, describe, expect, it, mock } from 'bun:test'

const mockWorkerEnv: Record<string, unknown> = {
  DB: {},
  CACHE: {},
  MEDIA: {},
  ASSETS: {},
  PUBLISH_SCHEDULER: {},
  WEBHOOK_QUEUE: {},
}

mock.module('cloudflare:workers', () => ({
  env: mockWorkerEnv,
}))

const { buildHealthStatus } = await import(`../health?bypass=${Date.now()}`)

afterAll(() => {
  mock.restore()
})

describe('buildHealthStatus', () => {
  describe('when all bindings are present', () => {
    it('returns status ok', () => {
      mockWorkerEnv.DB = {}
      mockWorkerEnv.CACHE = {}
      mockWorkerEnv.MEDIA = {}
      mockWorkerEnv.ASSETS = {}
      mockWorkerEnv.PUBLISH_SCHEDULER = {}
      mockWorkerEnv.WEBHOOK_QUEUE = {}

      const health = buildHealthStatus()
      expect(health.status).toBe('ok')
    })

    it('reports all subsystems as ok', () => {
      mockWorkerEnv.DB = {}
      mockWorkerEnv.CACHE = {}
      mockWorkerEnv.MEDIA = {}
      mockWorkerEnv.ASSETS = {}
      mockWorkerEnv.PUBLISH_SCHEDULER = {}
      mockWorkerEnv.WEBHOOK_QUEUE = {}

      const health = buildHealthStatus()
      expect(health.subsystems).toEqual({
        database: 'ok',
        cache: 'ok',
        media: 'ok',
        assets: 'ok',
        scheduler: 'ok',
        webhooks: 'ok',
      })
    })

    it('includes a valid ISO 8601 timestamp', () => {
      const health = buildHealthStatus()
      expect(health.timestamp).toBeDefined()
      expect(typeof health.timestamp).toBe('string')
      const parsed = Date.parse(health.timestamp)
      expect(Number.isNaN(parsed)).toBe(false)
    })

    it('returns a timestamp close to current time', () => {
      const before = Date.now()
      const health = buildHealthStatus()
      const after = Date.now()
      const ts = Date.parse(health.timestamp)
      expect(ts).toBeGreaterThanOrEqual(before)
      expect(ts).toBeLessThanOrEqual(after)
    })
  })

  describe('when some bindings are missing', () => {
    it('returns status degraded when DB is missing', () => {
      mockWorkerEnv.DB = undefined
      mockWorkerEnv.CACHE = {}
      mockWorkerEnv.MEDIA = {}
      mockWorkerEnv.ASSETS = {}
      mockWorkerEnv.PUBLISH_SCHEDULER = {}
      mockWorkerEnv.WEBHOOK_QUEUE = {}

      const health = buildHealthStatus()
      expect(health.status).toBe('degraded')
      expect(health.subsystems.database).toBe('missing')
    })

    it('returns status degraded when CACHE is missing', () => {
      mockWorkerEnv.DB = {}
      mockWorkerEnv.CACHE = undefined
      mockWorkerEnv.MEDIA = {}
      mockWorkerEnv.ASSETS = {}
      mockWorkerEnv.PUBLISH_SCHEDULER = {}
      mockWorkerEnv.WEBHOOK_QUEUE = {}

      const health = buildHealthStatus()
      expect(health.status).toBe('degraded')
      expect(health.subsystems.cache).toBe('missing')
    })

    it('returns status degraded when MEDIA is missing', () => {
      mockWorkerEnv.DB = {}
      mockWorkerEnv.CACHE = {}
      mockWorkerEnv.MEDIA = undefined
      mockWorkerEnv.ASSETS = {}
      mockWorkerEnv.PUBLISH_SCHEDULER = {}
      mockWorkerEnv.WEBHOOK_QUEUE = {}

      const health = buildHealthStatus()
      expect(health.status).toBe('degraded')
      expect(health.subsystems.media).toBe('missing')
    })

    it('returns status degraded when ASSETS is missing', () => {
      mockWorkerEnv.DB = {}
      mockWorkerEnv.CACHE = {}
      mockWorkerEnv.MEDIA = {}
      mockWorkerEnv.ASSETS = undefined
      mockWorkerEnv.PUBLISH_SCHEDULER = {}
      mockWorkerEnv.WEBHOOK_QUEUE = {}

      const health = buildHealthStatus()
      expect(health.status).toBe('degraded')
      expect(health.subsystems.assets).toBe('missing')
    })

    it('returns status degraded when PUBLISH_SCHEDULER is missing', () => {
      mockWorkerEnv.DB = {}
      mockWorkerEnv.CACHE = {}
      mockWorkerEnv.MEDIA = {}
      mockWorkerEnv.ASSETS = {}
      mockWorkerEnv.PUBLISH_SCHEDULER = undefined
      mockWorkerEnv.WEBHOOK_QUEUE = {}

      const health = buildHealthStatus()
      expect(health.status).toBe('degraded')
      expect(health.subsystems.scheduler).toBe('missing')
    })

    it('returns status degraded when WEBHOOK_QUEUE is missing', () => {
      mockWorkerEnv.DB = {}
      mockWorkerEnv.CACHE = {}
      mockWorkerEnv.MEDIA = {}
      mockWorkerEnv.ASSETS = {}
      mockWorkerEnv.PUBLISH_SCHEDULER = {}
      mockWorkerEnv.WEBHOOK_QUEUE = undefined

      const health = buildHealthStatus()
      expect(health.status).toBe('degraded')
      expect(health.subsystems.webhooks).toBe('missing')
    })

    it('reports degraded when multiple bindings are missing', () => {
      mockWorkerEnv.DB = undefined
      mockWorkerEnv.CACHE = undefined
      mockWorkerEnv.MEDIA = undefined
      mockWorkerEnv.ASSETS = {}
      mockWorkerEnv.PUBLISH_SCHEDULER = {}
      mockWorkerEnv.WEBHOOK_QUEUE = {}

      const health = buildHealthStatus()
      expect(health.status).toBe('degraded')
      expect(health.subsystems.database).toBe('missing')
      expect(health.subsystems.cache).toBe('missing')
      expect(health.subsystems.media).toBe('missing')
      expect(health.subsystems.assets).toBe('ok')
    })

    it('reports degraded when all bindings are missing', () => {
      mockWorkerEnv.DB = undefined
      mockWorkerEnv.CACHE = undefined
      mockWorkerEnv.MEDIA = undefined
      mockWorkerEnv.ASSETS = undefined
      mockWorkerEnv.PUBLISH_SCHEDULER = undefined
      mockWorkerEnv.WEBHOOK_QUEUE = undefined

      const health = buildHealthStatus()
      expect(health.status).toBe('degraded')
      expect(health.subsystems).toEqual({
        database: 'missing',
        cache: 'missing',
        media: 'missing',
        assets: 'missing',
        scheduler: 'missing',
        webhooks: 'missing',
      })
    })
  })

  describe('binding status detection', () => {
    it('treats null as missing', () => {
      mockWorkerEnv.DB = null
      mockWorkerEnv.CACHE = {}
      mockWorkerEnv.MEDIA = {}
      mockWorkerEnv.ASSETS = {}
      mockWorkerEnv.PUBLISH_SCHEDULER = {}
      mockWorkerEnv.WEBHOOK_QUEUE = {}

      const health = buildHealthStatus()
      expect(health.subsystems.database).toBe('missing')
    })

    it('treats false as missing', () => {
      mockWorkerEnv.DB = false
      mockWorkerEnv.CACHE = {}
      mockWorkerEnv.MEDIA = {}
      mockWorkerEnv.ASSETS = {}
      mockWorkerEnv.PUBLISH_SCHEDULER = {}
      mockWorkerEnv.WEBHOOK_QUEUE = {}

      const health = buildHealthStatus()
      expect(health.subsystems.database).toBe('missing')
    })

    it('treats empty string as missing', () => {
      mockWorkerEnv.DB = ''
      mockWorkerEnv.CACHE = {}
      mockWorkerEnv.MEDIA = {}
      mockWorkerEnv.ASSETS = {}
      mockWorkerEnv.PUBLISH_SCHEDULER = {}
      mockWorkerEnv.WEBHOOK_QUEUE = {}

      const health = buildHealthStatus()
      expect(health.subsystems.database).toBe('missing')
    })

    it('treats zero as missing', () => {
      mockWorkerEnv.DB = 0
      mockWorkerEnv.CACHE = {}
      mockWorkerEnv.MEDIA = {}
      mockWorkerEnv.ASSETS = {}
      mockWorkerEnv.PUBLISH_SCHEDULER = {}
      mockWorkerEnv.WEBHOOK_QUEUE = {}

      const health = buildHealthStatus()
      expect(health.subsystems.database).toBe('missing')
    })

    it('treats a truthy object as ok', () => {
      mockWorkerEnv.DB = { prepare: () => {} }
      mockWorkerEnv.CACHE = { get: () => {} }
      mockWorkerEnv.MEDIA = { put: () => {} }
      mockWorkerEnv.ASSETS = { fetch: () => {} }
      mockWorkerEnv.PUBLISH_SCHEDULER = { idFromName: () => {} }
      mockWorkerEnv.WEBHOOK_QUEUE = { send: () => {} }

      const health = buildHealthStatus()
      expect(health.status).toBe('ok')
      expect(Object.values(health.subsystems).every((s) => s === 'ok')).toBe(true)
    })
  })

  describe('response structure', () => {
    it('has exactly three top-level keys: status, timestamp, subsystems', () => {
      mockWorkerEnv.DB = {}
      mockWorkerEnv.CACHE = {}
      mockWorkerEnv.MEDIA = {}
      mockWorkerEnv.ASSETS = {}
      mockWorkerEnv.PUBLISH_SCHEDULER = {}
      mockWorkerEnv.WEBHOOK_QUEUE = {}

      const health = buildHealthStatus()
      const keys = Object.keys(health).sort()
      expect(keys).toEqual(['status', 'subsystems', 'timestamp'])
    })

    it('has exactly six subsystem keys', () => {
      mockWorkerEnv.DB = {}
      mockWorkerEnv.CACHE = {}
      mockWorkerEnv.MEDIA = {}
      mockWorkerEnv.ASSETS = {}
      mockWorkerEnv.PUBLISH_SCHEDULER = {}
      mockWorkerEnv.WEBHOOK_QUEUE = {}

      const health = buildHealthStatus()
      const subsystemKeys = Object.keys(health.subsystems).sort()
      expect(subsystemKeys).toEqual([
        'assets',
        'cache',
        'database',
        'media',
        'scheduler',
        'webhooks',
      ])
    })

    it('status is always either ok or degraded', () => {
      // All present
      mockWorkerEnv.DB = {}
      mockWorkerEnv.CACHE = {}
      mockWorkerEnv.MEDIA = {}
      mockWorkerEnv.ASSETS = {}
      mockWorkerEnv.PUBLISH_SCHEDULER = {}
      mockWorkerEnv.WEBHOOK_QUEUE = {}
      expect(['ok', 'degraded']).toContain(buildHealthStatus().status)

      // One missing
      mockWorkerEnv.DB = undefined
      expect(['ok', 'degraded']).toContain(buildHealthStatus().status)
    })

    it('each subsystem value is either ok or missing', () => {
      mockWorkerEnv.DB = {}
      mockWorkerEnv.CACHE = undefined
      mockWorkerEnv.MEDIA = {}
      mockWorkerEnv.ASSETS = undefined
      mockWorkerEnv.PUBLISH_SCHEDULER = {}
      mockWorkerEnv.WEBHOOK_QUEUE = {}

      const health = buildHealthStatus()
      for (const value of Object.values(health.subsystems)) {
        expect(value === 'ok' || value === 'missing').toBe(true)
      }
    })

    it('timestamp is in ISO 8601 format', () => {
      mockWorkerEnv.DB = {}
      mockWorkerEnv.CACHE = {}
      mockWorkerEnv.MEDIA = {}
      mockWorkerEnv.ASSETS = {}
      mockWorkerEnv.PUBLISH_SCHEDULER = {}
      mockWorkerEnv.WEBHOOK_QUEUE = {}

      const health = buildHealthStatus()
      // ISO 8601 pattern: YYYY-MM-DDTHH:MM:SS.sssZ
      expect(health.timestamp).toMatch(
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.\d{3}Z$/
      )
    })
  })
})
