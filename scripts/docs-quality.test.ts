import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'bun:test'
import { scanClaims } from './docs-claim-scan'
import { findBrokenLocalLinks } from './docs-link-check'

describe('docs quality scripts', () => {
  it('flags unsupported public claims', () => {
    const root = mkdtempSync(join(tmpdir(), 'edgecms-docs-claim-'))
    writeFileSync(join(root, 'claim.md'), 'This package is published to npm.')

    expect(scanClaims(root)).toHaveLength(1)
  })

  it('flags unsupported delivery and performance claims', () => {
    const root = mkdtempSync(join(tmpdir(), 'edgecms-docs-claim-expanded-'))
    writeFileSync(
      join(root, 'claim.md'),
      [
        'Production cache purge proof is ready.',
        'Remote performance proof complete.',
        'Full OpenAPI generation is shipped.',
        'Arbitrary query engine is supported.',
      ].join('\n')
    )

    expect(scanClaims(root)).toHaveLength(4)
  })

  it('detects broken local markdown links', () => {
    const root = mkdtempSync(join(tmpdir(), 'edgecms-docs-link-'))
    writeFileSync(join(root, 'index.md'), '[Missing](missing.md)')

    expect(findBrokenLocalLinks(root)).toEqual([`${join(root, 'index.md')} -> missing.md`])
  })

  it('accepts existing local markdown links', () => {
    const root = mkdtempSync(join(tmpdir(), 'edgecms-docs-link-pass-'))
    writeFileSync(join(root, 'target.md'), '# Target')
    writeFileSync(join(root, 'index.md'), '[Target](target.md)')

    expect(findBrokenLocalLinks(root)).toEqual([])
  })
})
