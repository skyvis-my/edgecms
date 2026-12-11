/**
 * Admin initial-bundle budget gate.
 *
 * Parses apps/admin/dist/index.html, sums the gzip size of every JS asset the
 * entry page preloads, and fails when the total (or any single preloaded
 * chunk) exceeds budget. Run after `bun run build:admin`:
 *
 *   bun scripts/check-bundle-budget.ts [--budget-kb 290] [--max-chunk-kb 85]
 *
 * Budgets can be overridden with BUNDLE_BUDGET_GZ_KB / BUNDLE_MAX_CHUNK_GZ_KB.
 * Current baseline (Dec 2026): 259-266 KB gz total across ~23 preloads
 * (per repo), largest chunk ~67 KB gz. Defaults (290/85) sit ~10% above the
 * measured baseline so creep trips the gate early while catching regressions
 * to the pre-lazy-load ~340 KB/entry-chunk shape (slice-08 finding 1).
 */

import { existsSync, readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export type BundleBudgetOptions = {
  budgetKb: number
  maxChunkKb: number
  distDir: string
}

export type BundleBudgetResult = {
  ok: boolean
  totalGzKb: number
  budgetKb: number
  maxChunkKb: number
  files: Array<{ asset: string; gzKb: number }>
  violations: string[]
}

const DEFAULT_BUDGET_KB = 290
const DEFAULT_MAX_CHUNK_KB = 85

export function parsePreloadAssets(indexHtml: string): string[] {
  const assets = new Set<string>()
  const pattern = /(?:src|href)="\/assets\/([^"]+\.m?js)"/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(indexHtml)) !== null) {
    assets.add(match[1])
  }
  return [...assets]
}

export function evaluateBundleBudget(
  files: Array<{ asset: string; gzBytes: number }>,
  options: { budgetKb: number; maxChunkKb: number }
): BundleBudgetResult {
  const sized = files
    .map((file) => ({ asset: file.asset, gzKb: Math.round(file.gzBytes / 1024) }))
    .sort((a, b) => b.gzKb - a.gzKb)
  const totalGzKb = Math.round(files.reduce((sum, file) => sum + file.gzBytes, 0) / 1024)
  const violations: string[] = []
  if (files.length === 0) {
    violations.push(
      'no preloaded JS assets found — the bundle gate must not pass vacuously (dist/index.html shape changed?)'
    )
  }
  if (totalGzKb > options.budgetKb) {
    violations.push(
      `initial preload JS ${totalGzKb}KB gz exceeds budget ${options.budgetKb}KB gz`
    )
  }
  for (const file of sized) {
    if (file.gzKb > options.maxChunkKb) {
      violations.push(
        `preloaded chunk ${file.asset} is ${file.gzKb}KB gz (max ${options.maxChunkKb}KB gz)`
      )
    }
  }
  return {
    ok: violations.length === 0,
    totalGzKb,
    budgetKb: options.budgetKb,
    maxChunkKb: options.maxChunkKb,
    files: sized,
    violations,
  }
}

function argValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}

function parseBudgetValue(
  name: string,
  raw: string | undefined,
  fallback: number
): number {
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(
      `Invalid ${name} value ${JSON.stringify(raw)}: expected a positive number (fail-closed; unset uses the ${fallback}KB default)`
    )
  }
  return value
}

export function parseBundleBudgetOptions(
  args: string[],
  env: Record<string, string | undefined>,
  distDir: string
): BundleBudgetOptions {
  return {
    budgetKb: parseBudgetValue(
      'BUNDLE_BUDGET_GZ_KB',
      argValue(args, '--budget-kb') ?? env.BUNDLE_BUDGET_GZ_KB,
      DEFAULT_BUDGET_KB
    ),
    maxChunkKb: parseBudgetValue(
      'BUNDLE_MAX_CHUNK_GZ_KB',
      argValue(args, '--max-chunk-kb') ?? env.BUNDLE_MAX_CHUNK_GZ_KB,
      DEFAULT_MAX_CHUNK_KB
    ),
    distDir,
  }
}

export function runBundleBudgetCheck(options: BundleBudgetOptions): BundleBudgetResult {
  const indexPath = join(options.distDir, 'index.html')
  if (!existsSync(indexPath)) {
    return {
      ok: false,
      totalGzKb: 0,
      budgetKb: options.budgetKb,
      maxChunkKb: options.maxChunkKb,
      files: [],
      violations: [
        `missing ${indexPath} — run bun run build:admin before check:bundle`,
      ],
    }
  }
  const assets = parsePreloadAssets(readFileSync(indexPath, 'utf8'))
  const missing: string[] = []
  const files = assets.map((asset) => {
    const assetPath = join(options.distDir, 'assets', asset)
    if (!existsSync(assetPath)) {
      missing.push(asset)
      return { asset, gzBytes: 0 }
    }
    return { asset, gzBytes: gzipSync(readFileSync(assetPath)).length }
  })
  const result = evaluateBundleBudget(files, options)
  if (missing.length > 0) {
    result.violations.push(
      `${missing.length} preloaded asset(s) missing from dist/assets: ${missing.join(', ')} (stale or partial build output)`
    )
    result.ok = false
  }
  return result
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  let options: BundleBudgetOptions
  try {
    options = parseBundleBudgetOptions(
      process.argv.slice(2),
      process.env,
      join(repoRoot, 'apps/admin/dist')
    )
  } catch (error) {
    console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
  const result = runBundleBudgetCheck(options)
  for (const file of result.files.slice(0, 8)) {
    console.log(`${file.gzKb}KB gz  ${file.asset}`)
  }
  console.log(
    `initial preload JS: ${result.totalGzKb}KB gz ` +
      `(budget ${result.budgetKb}KB gz, max chunk ${result.maxChunkKb}KB gz, ${result.files.length} files)`
  )
  if (!result.ok) {
    for (const violation of result.violations) console.error(`FAIL: ${violation}`)
    process.exit(1)
  }
  console.log('bundle budget OK')
}
