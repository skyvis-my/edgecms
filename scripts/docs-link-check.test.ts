import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { findBrokenLocalLinks, listMarkdownFiles } from './docs-link-check'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'edgecms-docs-link-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function write(rel: string, content = ''): Promise<string> {
  const path = join(root, rel)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content)
  return path
}

describe('listMarkdownFiles', () => {
  it('returns markdown files joined onto the root as full paths', async () => {
    const index = await write('index.md', '# Index')
    expect(listMarkdownFiles(root)).toEqual([index])
  })

  it('skips files that are not markdown', async () => {
    await write('notes.txt')
    await write('data.json')
    await write('Dockerfile')
    expect(listMarkdownFiles(root)).toEqual([])
  })

  it('walks nested directories and returns every markdown file', async () => {
    const top = await write('top.md')
    const intro = await write('guide/intro.md')
    const detail = await write('guide/deep/detail.md')
    await write('guide/notes.txt')

    expect(listMarkdownFiles(root).sort()).toEqual([top, intro, detail].sort())
  })
})

describe('findBrokenLocalLinks', () => {
  it('flags a local link whose target is missing', async () => {
    const index = await write('index.md', '[Missing](missing.md)')
    expect(findBrokenLocalLinks(root)).toEqual([`${index} -> missing.md`])
  })

  it('accepts a link that resolves to an existing file', async () => {
    await write('target.md', '# Target')
    await write('index.md', '[Target](target.md)')
    expect(findBrokenLocalLinks(root)).toEqual([])
  })

  it('ignores http(s), mailto and in-page anchor links', async () => {
    await write(
      'index.md',
      [
        '[Docs](https://example.com/page)',
        '[Site](http://example.com)',
        '[Mail](mailto:hi@example.com)',
        '[Section](#intro)',
      ].join('\n')
    )
    expect(findBrokenLocalLinks(root)).toEqual([])
  })

  it('resolves the path portion of a link and ignores its #fragment', async () => {
    await write('guide/intro.md', '# Intro')
    await write('index.md', '[Intro](guide/intro.md#anchor)')
    expect(findBrokenLocalLinks(root)).toEqual([])
  })

  it('reports the original target, including the fragment, when the file is missing', async () => {
    const index = await write('index.md', '[Intro](guide/intro.md#anchor)')
    expect(findBrokenLocalLinks(root)).toEqual([`${index} -> guide/intro.md#anchor`])
  })

  it('accepts a link that resolves to an existing directory', async () => {
    await write('guide/intro.md')
    await write('index.md', '[Guide](guide)')
    expect(findBrokenLocalLinks(root)).toEqual([])
  })

  it('resolves relative links against the containing file, not the root', async () => {
    const page = await write('guide/page.md', '[Sibling](sibling.md)')
    await write('sibling.md', '# present at the root only')
    expect(findBrokenLocalLinks(root)).toEqual([`${page} -> sibling.md`])
  })

  it('supports parent-directory traversal', async () => {
    await write('top.md', '# top')
    await write('guide/page.md', '[Up](../top.md)')
    expect(findBrokenLocalLinks(root)).toEqual([])
  })

  it('flags broken parent-directory targets', async () => {
    const page = await write('guide/page.md', '[Up](../nope.md)')
    expect(findBrokenLocalLinks(root)).toEqual([`${page} -> ../nope.md`])
  })

  it('collects every broken link across all markdown files', async () => {
    const a = await write('a.md', '[One](one.md)\n[Two](two.md)')
    const b = await write('sub/b.md', '[Three](three.md)')
    expect(findBrokenLocalLinks(root).sort()).toEqual(
      [`${a} -> one.md`, `${a} -> two.md`, `${b} -> three.md`].sort()
    )
  })
})
