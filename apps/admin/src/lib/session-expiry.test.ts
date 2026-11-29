import { describe, expect, it, vi } from 'bun:test'
import { createSessionExpiryHandler } from './session-expiry'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

/** Flush the full microtask chain (catch -> then -> finally). */
const flush = () => new Promise((r) => setTimeout(r, 0))

describe('createSessionExpiryHandler', () => {
  it('fires one toast + one signOut for a burst of concurrent 401s', async () => {
    const gate = deferred()
    const signOut = vi.fn(() => gate.promise)
    const notify = vi.fn()
    const onSignedOut = vi.fn()
    const handler = createSessionExpiryHandler({ signOut, notify, onSignedOut })

    handler()
    handler()
    handler()
    handler()
    handler()

    expect(notify).toHaveBeenCalledTimes(1)
    expect(signOut).toHaveBeenCalledTimes(1)
    expect(onSignedOut).not.toHaveBeenCalled()

    gate.resolve()
    await flush()

    expect(onSignedOut).toHaveBeenCalledTimes(1)
  })

  it('re-arms after the burst completes so a later expiry is handled', async () => {
    const signOut = vi.fn(async () => undefined)
    const notify = vi.fn()
    const onSignedOut = vi.fn()
    const handler = createSessionExpiryHandler({ signOut, notify, onSignedOut })

    handler()
    await flush()
    handler()
    await flush()

    expect(signOut).toHaveBeenCalledTimes(2)
    expect(notify).toHaveBeenCalledTimes(2)
    expect(onSignedOut).toHaveBeenCalledTimes(2)
  })

  it('still redirects when signOut rejects', async () => {
    const signOut = vi.fn(async () => {
      throw new Error('network down')
    })
    const notify = vi.fn()
    const onSignedOut = vi.fn()
    const handler = createSessionExpiryHandler({ signOut, notify, onSignedOut })

    handler()
    await flush()

    expect(onSignedOut).toHaveBeenCalledTimes(1)
  })
})