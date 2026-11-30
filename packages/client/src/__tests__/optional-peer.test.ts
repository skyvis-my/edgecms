import { describe, expect, it } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const srcDir = join(packageRoot, 'src')
const distDir = join(packageRoot, 'dist')

/**
 * `react` is declared an *optional* peer, so the root entry must resolve for a consumer
 * that never installed React. Any `import ... from "react"` reachable from `dist/index.js`
 * makes resolution a hard failure at module-load time, which tree-shaking cannot undo
 * because the specifier is resolved before the binding is dropped.
 */
const REACT_SPECIFIER = /from\s*["']react["']|require\(\s*["']react["']\s*\)|import\s*["']react["']/

function readIfExists(path: string): string | null {
  return existsSync(path) ? readFileSync(path, 'utf8') : null
}

describe('@edgecms/client optional React peer isolation', () => {
  it('root barrel source does not re-export the react module', () => {
    const source = readFileSync(join(srcDir, 'index.ts'), 'utf8')
    expect(source).not.toMatch(/export\s+[*{][^}]*from\s*["']\.\/react["']/)
    expect(source).not.toMatch(REACT_SPECIFIER)
  })

  it('non-React preview module does not import react', () => {
    const source = readFileSync(join(srcDir, 'preview.ts'), 'utf8')
    expect(source).not.toMatch(REACT_SPECIFIER)
  })

  it('root barrel bundle contains no react specifier and no react hook export', () => {
    const bundle = readIfExists(join(distDir, 'index.js'))
    expect(bundle).not.toBeNull()
    if (bundle === null) return
    expect(bundle).not.toMatch(REACT_SPECIFIER)
    expect(bundle).not.toMatch(/\buseDraftPreview\b/)
  })

  it('react subpath bundle is where the react surface lives', () => {
    const bundle = readIfExists(join(distDir, 'react.js'))
    expect(bundle).not.toBeNull()
    if (bundle === null) return
    expect(bundle).toMatch(REACT_SPECIFIER)
    expect(bundle).toMatch(/\buseDraftPreview\b/)
  })
})
