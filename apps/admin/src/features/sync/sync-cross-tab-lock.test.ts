import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { ACTIVE_TENANT_STORAGE_KEY } from '@/lib/tenant-storage'

/**
 * Cross-tab single flight for the shared command queue.
 *
 * The production code reads `navigator.locks` at call time. Bun has no Web Locks
 * implementation, so these tests install a minimal one on the fake `navigator`
 * and hand the *same* instance to two "tabs". That exercises the real acquire /
 * contend / release sequencing of `withQueueDrainLock`; it does **not** prove
 * browser behaviour (auto-release on document unload, real FIFO fairness) — see
 * the audit report for what remains unproven.
 */

const mockedSync = vi.fn()

vi.mock('./sync-engine', () => ({
  sync: (...args: unknown[]) => mockedSync(...args),
}))

vi.mock('./local-db', async () => {
  const actual = await import('./local-db?lockReal')
  return {
    ...actual,
    db: {
      syncState: { get: async () => ({ lastSyncAt: '2026-01-15T10:00:00.000Z' }) },
    },
  }
})

/**
 * Faithful-enough Web Locks stand-in: one owner per name, FIFO waiters,
 * auto-release when the callback settles, and the callback invoked in a *later*
 * task (the real API grants asynchronously, which is what makes an
 * acquire-then-act sequence need a re-check inside the callback).
 */
class FakeLockManager {
  requests = 0
  #held = new Set<string>()
  #waiters = new Map<string, Array<{ run: () => Promise<void> }>>()

  async request(
    name: string,
    options: unknown,
    callback?: (lock: unknown) => unknown
  ): Promise<unknown> {
    const opts = typeof options === 'function' ? {} : (options ?? {})
    const task = (typeof options === 'function' ? options : callback) as (
      lock: unknown
    ) => unknown
    this.requests += 1

    if (this.#held.has(name)) {
      if ((opts as { ifAvailable?: boolean }).ifAvailable === true) {
        // Contention: the callback runs with no lock handle, i.e. "you did not
        // get it". The platform never queues it.
        await tick()
        return await task(undefined)
      }
      return new Promise((resolve, reject) => {
        const queue = this.#waiters.get(name) ?? []
        queue.push({
          run: async () => {
            try {
              resolve(await task({ name }))
            } catch (error) {
              reject(error)
            }
          },
        })
        this.#waiters.set(name, queue)
      })
    }

    // Ownership is taken synchronously so two calls in the same tick cannot both
    // be granted; only the *callback* is deferred, like the real grant.
    this.#held.add(name)
    try {
      await tick()
      return await task({ name })
    } finally {
      this.#held.delete(name)
      const next = this.#waiters.get(name)?.shift()
      if (next) void next.run()
    }
  }

  isHeld(name: string): boolean {
    return this.#held.has(name)
  }
}

let locks: FakeLockManager
const originalNavigator = globalThis.navigator

const drain = vi.fn()

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/** A tab's own state: this is the per-tab guard the lock supplements. */
function makeTab(isDraining = false) {
  return { isDraining: () => isDraining, set: (value: boolean) => (isDraining = value) }
}

function released() {
  // Let the lock callback's promise settle and the manager release.
  return new Promise((resolve) => setTimeout(resolve, 0))
}

describe('withQueueDrainLock', () => {
  let withQueueDrainLock: typeof import('./sync-scheduler').withQueueDrainLock
  let QUEUE_LOCK_NAME: string

  beforeEach(async () => {
    vi.clearAllMocks()
    locks = new FakeLockManager()

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        onLine: true,
        locks,
      },
    })
    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'tenant-a')

    const mod = await import(`./sync-scheduler?lockBypass=${Date.now()}`)
    withQueueDrainLock = mod.withQueueDrainLock
    QUEUE_LOCK_NAME = mod.QUEUE_LOCK_NAME

    drain.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
      return 'drained'
    })
  })

  afterEach(() => {
    if (originalNavigator === undefined) {
      Reflect.deleteProperty(globalThis, 'navigator')
    } else {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: originalNavigator,
      })
    }
  })

  it('runs the drain in one tab and reports contention in the other', async () => {
    const tabA = makeTab()
    const tabB = makeTab()

    const [resultA, resultB] = await Promise.all([
      withQueueDrainLock(tabA, drain),
      withQueueDrainLock(tabB, drain),
    ])

    expect(drain).toHaveBeenCalledTimes(1)
    expect(resultA.ran).toBe(true)
    expect(resultB).toEqual({ ran: false, reason: 'other-tab-holds-queue' })
    expect(QUEUE_LOCK_NAME).toBeTruthy()
    expect(locks.requests).toBe(2)
  })

  it('does not let a losing tab read "I skipped" as "the queue drained"', async () => {
    const tabA = makeTab()
    const tabB = makeTab()
    let observed: string | null = null

    const [resultA, resultB] = await Promise.all([
      withQueueDrainLock(tabA, drain),
      withQueueDrainLock(
        tabB,
        async () => {
          // The loser must not be handed the drain at all, so nothing it does
          // while skipped can be attributed to a completed flush.
          observed = 'never'
          return 'unexpected'
        }
      ),
    ])

    expect(resultA.ran).toBe(true)
    expect(resultB.ran).toBe(false)
    if (!resultB.ran) expect(resultB.reason).toBe('other-tab-holds-queue')
    expect(observed).toBeNull()
  })

  it('releases the lock when the drain settles so the next cycle can run', async () => {
    const resultA = await withQueueDrainLock(makeTab(), drain)
    expect(resultA.ran).toBe(true)
    expect(locks.isHeld(QUEUE_LOCK_NAME)).toBe(false)

    const resultB = await withQueueDrainLock(makeTab(), drain)
    expect(resultB.ran).toBe(true)
    expect(drain).toHaveBeenCalledTimes(2)
  })

  it('releases the lock when the drain throws', async () => {
    drain.mockRejectedValueOnce(new Error('boom'))

    const result = await withQueueDrainLock(makeTab(), drain).catch((error: unknown) => error)

    // A throwing drain propagates (the caller owns its own error handling), but
    // the shared lock must not stay held by a dead holder.
    expect(result).toBeInstanceOf(Error)
    await released()
    expect(locks.isHeld(QUEUE_LOCK_NAME)).toBe(false)

    drain.mockResolvedValueOnce('again')
    await expect(withQueueDrainLock(makeTab(), drain)).resolves.toMatchObject({ ran: true })
  })

  it('short-circuits a tab that is already draining without touching the lock', async () => {
    const busyTab = makeTab(true)

    const result = await withQueueDrainLock(busyTab, drain)

    expect(result).toEqual({ ran: false, reason: 'tab-draining' })
    expect(locks.requests).toBe(0)
    expect(drain).not.toHaveBeenCalled()
  })

  it('waits out a tab that stops draining between the pre-check and the grant', async () => {
    const tab = makeTab(true)
    // Flip the flag before the await inside `withQueueDrainLock` resumes, so the
    // pre-check passes but the in-callback re-check is what rejects the drain.
    tab.set(false)
    void Promise.resolve().then(() => tab.set(true))

    const result = await withQueueDrainLock(tab, drain)

    expect(result.ran).toBe(false)
    expect(drain).not.toHaveBeenCalled()
  })

  it('falls back to the per-tab guard when navigator.locks is unavailable', async () => {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { onLine: true },
    })

    const results = await Promise.all([
      withQueueDrainLock({ isDraining: () => false }, drain),
      withQueueDrainLock({ isDraining: () => false }, drain),
    ])

    // No platform lock to coordinate through: behaviour stays exactly as before
    // the fix rather than half-working on a hand-rolled lease.
    expect(results.every((result) => result.ran)).toBe(true)
    expect(drain).toHaveBeenCalledTimes(2)
  })

  it('treats contention as normal: the losing tab resolves instead of rejecting', async () => {
    const holder = withQueueDrainLock(makeTab(), drain)
    await tick() // let the holder take ownership and enter its drain

    const loser = await withQueueDrainLock(makeTab(), drain)

    expect(loser).toEqual({ ran: false, reason: 'other-tab-holds-queue' })
    await expect(holder).resolves.toMatchObject({ ran: true, value: 'drained' })
  })
})
