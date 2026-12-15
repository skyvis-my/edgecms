import { expect, it, mock } from 'bun:test'

const user = { id: 'admin' }
mock.module('@/lib/auth-client', () => ({
  getSessionIfNeeded: async () => ({ data: { user, session: {} } }),
}))
mock.module('@/lib/access-token', () => ({
  ensureAccessToken: () => new Promise(() => {}),
}))

it('renders authenticated Home without waiting for a stalled token prefetch', async () => {
  const { Route } = await import('./route')
  const result = await Promise.race([
    Route.options.beforeLoad!({ location: { pathname: '/' } } as never),
    new Promise((resolve) => setTimeout(() => resolve(null), 100)),
  ])
  expect(result).toEqual({ user, session: {} })
})
