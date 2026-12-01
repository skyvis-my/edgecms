import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'

const LINK_PATTERN = /\[[^\]]+\]\(([^)]+)\)/g

export function listMarkdownFiles(root: string): string[] {
  if (!existsSync(root)) throw new Error(`Docs scan root does not exist: ${root}`)
  const files: string[] = []
  for (const entry of readdirSync(root)) {
    const path = join(root, entry)
    const stat = statSync(path)
    if (stat.isDirectory()) files.push(...listMarkdownFiles(path))
    if (stat.isFile() && path.endsWith('.md')) files.push(path)
  }
  return files
}

/**
 * Gate invariant (G7): scanning zero markdown files proves nothing about the
 * links, so it must fail the gate instead of exiting 0. Without this, renaming
 * or emptying the scan root silently un-gated `bun run check:docs`.
 */
export function requireScannedFiles(files: readonly string[], root: string, label: string): void {
  if (files.length === 0) {
    throw new Error(
      `${label}: no markdown files found under ${root}. An empty scan is a broken gate, not a pass.`
    )
  }
}

export function findBrokenLocalLinks(
  root: string,
  files: readonly string[] = listMarkdownFiles(root)
): string[] {
  const broken: string[] = []
  for (const file of files) {
    const content = readFileSync(file, 'utf8')
    for (const match of content.matchAll(LINK_PATTERN)) {
      const target = match[1] ?? ''
      if (!target || target.startsWith('http') || target.startsWith('#') || target.startsWith('mailto:')) {
        continue
      }
      const cleanTarget = target.split('#')[0] ?? target
      const resolved = normalize(join(dirname(file), cleanTarget))
      if (!existsSync(resolved)) broken.push(`${file} -> ${target}`)
    }
  }
  return broken
}

if (import.meta.main) {
  const root = process.argv[2] ?? 'docs/public'
  let files: string[]
  try {
    files = listMarkdownFiles(root)
    requireScannedFiles(files, root, 'Docs link check')
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
  const broken = findBrokenLocalLinks(root, files)
  if (broken.length > 0) {
    console.error(broken.join('\n'))
    process.exit(1)
  }
  console.log(`Docs link check passed: ${root} (${files.length} markdown files scanned)`)
}
