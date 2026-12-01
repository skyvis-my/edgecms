import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'

/**
 * Item 3 (lane tau): with `defaultPreload: 'intent'` in main.tsx, TanStack
 * runs route beforeLoads on hover. A 403 surfaced by a query with NO mounted
 * observer is a background probe failure (hover preload, cache invalidation
 * refetch, focus refetch) and must not `router.navigate('/403')` the user out
 * of in-progress work. Only errors from queries actively rendered in the tree
 * may hijack navigation; the toast stays as scoped feedback.
 *
 * main.tsx cannot be imported in a unit test (module-scope render + CSS), so
 * this pins the shipped source, following the established precedent in
 * `routes/(auth)/sign-in-redirect.test.ts`.
 */
describe('main.tsx global 403 handling is scoped to mounted queries', () => {
  const mainEntry = readFileSync(new URL('../main.tsx', import.meta.url), 'utf8')

  it('QueryCache onError receives the query and gates the /403 navigation on mounted observers', () => {
    expect(mainEntry).toMatch(/onError:\s*\(error,\s*query\)/)

    const gateIdx = mainEntry.indexOf('isApiStatusError(error, 403)')
    expect(gateIdx).toBeGreaterThan(-1)
    const block = mainEntry.slice(gateIdx, gateIdx + 800)

    // The navigate must sit INSIDE the observer guard, not beside it.
    const guardIdx = block.indexOf('query.observers.length > 0')
    const navigateIdx = block.indexOf("router.navigate({ to: '/403' })")
    expect(guardIdx).toBeGreaterThan(-1)
    expect(navigateIdx).toBeGreaterThan(-1)
    expect(navigateIdx).toBeGreaterThan(guardIdx)
  })

  it('keeps lane mu 401 gate untouched', () => {
    expect(mainEntry).toContain('isApiStatusError(error, 401) && !isAccessTokenClassError(error)')
  })
})
