import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const CLAIM_PATTERNS = [
  /published\s+to\s+npm/i,
  /installable\s+outside\s+this\s+repo/i,
  /deployed\s+proof\s+complete/i,
  /cold[- ]start\s+proof/i,
  /production\s+cache\s+purge\s+proof/i,
  /remote\s+performance\s+proof\s+complete/i,
  /full\s+OpenAPI\s+generation/i,
  /GraphQL\s+parity\s+(is\s+)?(available|complete|shipped|supported)/i,
  /production\s+migration\s+proof\s+complete/i,
  /production\s+backup\s+proof\s+complete/i,
  /marketplace\s+(support|listing|plugin)\s+(is\s+)?(available|complete|shipped|supported)/i,
  /arbitrary\s+query\s+engine/i,
  /autonomous\s+AI\s+execution\s+(is\s+)?(available|complete|shipped|supported)/i,
  /unreviewed\s+(AI\s+)?mutation\s+(is\s+)?(available|complete|shipped|supported)/i,
  /(anonymous|public)\s+draft\s+(preview\s+)?route\s+(is\s+)?(available|complete|shipped|supported)/i,
  /production\s+security[- ]header\s+(rollout|proof)\s+(is\s+)?(available|complete|shipped|supported)/i,
  /full\s+autosave\s+(is\s+)?(available|complete|shipped|supported)/i,
  /destructive\s+import\s+apply\s+(is\s+)?(available|complete|shipped|supported)/i,
  /data[- ]portability\s+parity\s+(is\s+)?(available|complete|shipped|supported)/i,
]

const NEGATED_CLAIM_PATTERNS = [
  /not\s+published\s+to\s+npm/i,
  /not\s+published\s+or\s+installable\s+outside\s+this\s+repo/i,
  /not\s+installable\s+outside\s+this\s+repo/i,
  /no\s+production\s+cache\s+purge\s+proof/i,
  /no\s+remote\s+performance\s+proof/i,
  /no\s+full\s+OpenAPI\s+generation/i,
  /no\s+GraphQL\s+parity\s+claim/i,
  /no\s+production\s+migration\s+(run|proof|claim)/i,
  /no\s+production\s+backup\s+(run|proof|claim)/i,
  /no\s+marketplace\s+(support|listing|plugin)\s+claim/i,
  /no\s+arbitrary\s+query\s+engine/i,
  /no\s+autonomous\s+AI\s+execution\s+claim/i,
  /no\s+unreviewed\s+(AI\s+)?mutation\s+claim/i,
  /no\s+(anonymous|public)\s+draft\s+(preview\s+)?route\s+claim/i,
  /no\s+production\s+security[- ]header\s+(rollout|proof|claim)/i,
  /no\s+full\s+autosave\s+claim/i,
  /no\s+destructive\s+import\s+apply\s+claim/i,
  /no\s+data[- ]portability\s+parity\s+claim/i,
]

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
 * Gate invariant (G7): a documentation scan that reads zero markdown files has
 * proven nothing, yet it used to exit 0. Renaming or emptying the scan root
 * therefore un-gated `bun run check:docs` silently. Any caller that wants to
 * report a pass must assert this first.
 */
export function requireScannedFiles(files: readonly string[], root: string, label: string): void {
  if (files.length === 0) {
    throw new Error(
      `${label}: no markdown files found under ${root}. An empty scan is a broken gate, not a pass.`
    )
  }
}

/**
 * Numeric-claim guard: the operations guide rate table must match the
 * application limiter defaults. The guide previously documented
 * 20/100/60/30 against code defaults of 30/300/60/120 with no gate
 * noticing. Policies are parsed from rate-limit.middleware.ts so a
 * deliberate policy change fails here until the guide is updated.
 */
export function parseRateLimitPolicies(middlewareText: string): Map<string, number> {
  const policies = new Map<string, number>()
  for (const match of middlewareText.matchAll(/const\s+(\w+_POLICY)[^=]*=\s*\{([^}]*)\}/g)) {
    const limit = /limit:\s*(\d+)/.exec(match[2] ?? '')?.[1]
    if (limit) policies.set(match[1]!, Number(limit))
  }
  return policies
}

const RATE_LIMIT_ROLES: ReadonlyArray<{ policy: string; fragments: readonly string[] }> = [
  { policy: 'AUTH_POLICY', fragments: ['/api/auth/'] },
  { policy: 'PUBLIC_READ_POLICY', fragments: ['public/*', 'public reads'] },
  { policy: 'ADMIN_MUTATION_POLICY', fragments: ['admin/*', 'admin mutations'] },
  { policy: 'DEFAULT_POLICY', fragments: ['All other routes', '(default)'] },
]

export function scanRateLimitClaims(opsGuideText: string, middlewareText: string): string[] {
  const findings: string[] = []
  const policies = parseRateLimitPolicies(middlewareText)
  const lines = opsGuideText.split('\n')
  for (const role of RATE_LIMIT_ROLES) {
    const expected = policies.get(role.policy)
    if (expected === undefined) {
      findings.push(`rate-limit policy ${role.policy} not found in rate-limit.middleware.ts`)
      continue
    }
    const rowIndex = lines.findIndex(
      (line) =>
        role.fragments.some((fragment) => line.includes(fragment)) && line.includes('requests')
    )
    if (rowIndex === -1) {
      findings.push(`${role.policy}: no operations-guide rate row found (expected limit ${expected})`)
      continue
    }
    const documented = /\|\s*(\d+)\s+requests\s*\|/.exec(lines[rowIndex] ?? '')?.[1]
    if (documented === undefined || Number(documented) !== expected) {
      findings.push(
        `${role.policy}: operations-guide line ${rowIndex + 1} documents ${documented ?? 'no numeric'} requests, code default is ${expected}`
      )
    }
  }
  return findings
}

export function scanClaims(root: string, files: readonly string[] = listMarkdownFiles(root)): string[] {
  const findings: string[] = []
  for (const file of files) {
    const lines = readFileSync(file, 'utf8').split('\n')
    for (const [index, line] of lines.entries()) {
      if (NEGATED_CLAIM_PATTERNS.some((pattern) => pattern.test(line))) continue
      for (const pattern of CLAIM_PATTERNS) {
        if (pattern.test(line)) findings.push(`${file}:${index + 1}: ${pattern.source}`)
      }
    }
  }
  return findings
}

if (import.meta.main) {
  const root = process.argv[2] ?? 'docs/public'
  let files: string[]
  try {
    files = listMarkdownFiles(root)
    requireScannedFiles(files, root, 'Docs claim scan')
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
  const findings = scanClaims(root, files)
  findings.push(
    ...scanRateLimitClaims(
      readFileSync('docs/operations-guide.md', 'utf8'),
      readFileSync('apps/api/src/auth/rate-limit.middleware.ts', 'utf8')
    )
  )
  if (findings.length > 0) {
    console.error(findings.join('\n'))
    process.exit(1)
  }
  console.log(`Docs claim scan passed: ${root} (${files.length} markdown files scanned)`)
}
