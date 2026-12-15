/**
 * Rollback-runbook executability guard (round 8, lane ν).
 *
 * WHY: `docs/deployment-runbook.md` told an incident operator to run
 * `bun run db:generate` as the database-rollback mechanism. `db:generate` is
 * `node drizzle/check-migration-journal.mjs && drizzle-kit generate`, and for a
 * long stretch that guard exited non-zero on this repo (snapshot reconciliation
 * outstanding), so the documented rollback path was a guaranteed hard error at
 * the worst possible moment. The chain was reconciled on 2026-12-11 (bridge
 * `0038_snapshot.json` + frozen duplicate-prefix sets) and the guard now exits
 * 0. A runbook is only as good as the day someone follows it under pressure,
 * so "the command exists somewhere" is not enough: this gate asks the repo, live,
 * whether each command the rollback section recommends can actually be executed.
 *
 * Design notes (why this is not a vacuous grep):
 *  - Availability comes from PROBES, not from a hardcoded banlist. `db:generate`
 *    availability is whatever `node drizzle/check-migration-journal.mjs` does
 *    *right now*. While it failed, an unannotated `db:generate` rollback step
 *    was a finding and the runbook had to explain why; now that it passes, the
 *    reverse holds — stale "blocked/owner-gated" prose is itself a finding.
 *    Both directions are covered by the evaluator fixtures below.
 *  - `wrangler` command paths are resolved by the installed wrangler itself
 *    (`wrangler <path> --help`), so an invented `wrangler d1 migrations rollback`
 *    fails even though it looks plausible.
 *  - The whole evaluator is a pure function over an injected `Availability`
 *    oracle, and the negative-control fixtures below assert it flags a bad doc and
 *    clears a good one. Without those the live assertion could pass vacuously.
 *  - The section's factual claims about the repo (0033 idempotency, tenant-scope
 *    call sites, the CI bookmark step) are re-derived from the files, so the
 *    runbook cannot rot into fiction while its commands still run.
 *
 * Run: bun test --isolate scripts/rollback-doc-executability.test.ts
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'bun:test'

const REPO = join(import.meta.dir, '..')
const API = join(REPO, 'apps', 'api')
const RUNBOOK = join(REPO, 'docs', 'deployment-runbook.md')
const OPS_GUIDE = join(REPO, 'docs', 'operations-guide.md')
const MIGRATIONS = join(API, 'drizzle', 'migrations')

const COMMAND_VERBS = ['bun', 'bunx', 'npx', 'wrangler', 'npm', 'node', 'pnpm', 'yarn']
/** Fence languages treated as executable operator instructions. */
const SHELL_FENCES = new Set(['bash', 'sh', 'shell', 'console', 'zsh'])

type CommandRef = {
  /** Shell text of a single command (pipes / `&&` / `;` already split out). */
  text: string
  /** 1-based line number in the source document. */
  line: number
  /** 0-based offset into the extracted section's line array. */
  indexInSection: number
  /** True when it came from a fenced block, false for an inline code span. */
  fenced: boolean
}

type Availability = {
  dbGenerate: { available: boolean; reason: string }
  wrangler: (path: string[]) => { available: boolean; detail: string }
  fileExists: (rel: string) => boolean
  npmScript: (name: string) => boolean
}

type Classified =
  | { kind: 'npm-script'; script: string }
  | { kind: 'wrangler'; path: string[] }
  | { kind: 'file'; files: string[] }
  | null

// ---------------------------------------------------------------------------
// Extraction (pure)
// ---------------------------------------------------------------------------

/**
 * Pull one markdown section out of a document: the heading whose text matches
 * `title` plus everything up to the next heading at the same or shallower level.
 * Line-number based so a doc edit above the section cannot shift the guard off it.
 */
export function extractSection(
  markdown: string,
  title: string
): { lines: string[]; startLine: number; level: number } | null {
  const lines = markdown.split('\n')
  const want = title.trim().toLowerCase()
  let level = 0
  let start = -1
  let inFence = false
  for (const [i, line] of lines.entries()) {
    if (line.trimStart().startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (!heading) continue
    if (start === -1) {
      if (heading[2]!.trim().toLowerCase() === want) {
        start = i
        level = heading[1]!.length
      }
    } else if (heading[1]!.length <= level) {
      return { lines: lines.slice(start, i), startLine: start + 1, level }
    }
  }
  if (start === -1) return null
  return { lines: lines.slice(start), startLine: start + 1, level }
}

/** Split one shell line into individual commands on `|`, `&&`, `||` and `;`. */
function splitCommands(line: string): string[] {
  return line
    .split(/\s(?:\|\||&&|\||;)\s/)
    .map((part) => part.trim())
    .filter(Boolean)
}

function stripCommandNoise(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/^\s*\$\s+/, '') // `$ wrangler ...` in console fences
    .trim()
}

/**
 * Collect every command the section *instructs*: non-comment lines inside shell
 * fences, plus inline code spans that start with a package-manager / wrangler verb.
 * Fences in `json`/`text` and comment-only lines are excluded, because an operator
 * never runs those.
 */
export function extractCommands(lines: string[], startLine: number): CommandRef[] {
  const refs: CommandRef[] = []
  let inFence = false
  let fenceLang = ''
  let pending: { text: string; index: number } | null = null

  const push = (text: string, index: number, fenced: boolean) => {
    for (const cmd of splitCommands(text)) {
      refs.push({ text: cmd, line: startLine + index, indexInSection: index, fenced })
    }
  }

  const flush = () => {
    if (!pending) return
    push(pending.text, pending.index, true)
    pending = null
  }

  for (const [i, physical] of lines.entries()) {
    const line = physical.trimEnd()
    const fenceMatch = /^\s*```(.*)$/.exec(line)
    if (fenceMatch) {
      if (inFence) flush()
      inFence = !inFence
      fenceLang = (fenceMatch[1] ?? '').trim().toLowerCase()
      continue
    }

    if (inFence) {
      if (!SHELL_FENCES.has(fenceLang)) continue
      const body = stripCommandNoise(line)
      if (!body || body.startsWith('#')) {
        flush()
        continue
      }
      if (body.endsWith('\\')) {
        const stripped = body.slice(0, -1).trim()
        pending = pending
          ? { text: `${pending.text} ${stripped}`.trim(), index: pending.index }
          : { text: stripped, index: i }
        continue
      }
      if (pending) {
        push(`${pending.text} ${body}`.trim(), pending.index, true)
        pending = null
      } else {
        push(body, i, true)
      }
      continue
    }

    for (const span of line.matchAll(/`([^`\n]+)`/g)) {
      const body = stripCommandNoise(span[1] ?? '')
      if (!body) continue
      if (!COMMAND_VERBS.includes(body.split(/\s+/)[0]?.toLowerCase() ?? '')) continue
      push(body, i, false)
    }
  }

  return refs
}

/** Resolve a shell command line into something this repo can check. */
export function classifyCommand(text: string): Classified {
  const tokens = text.split(/\s+/).filter(Boolean)
  const head = tokens[0]?.toLowerCase() ?? ''
  const rest = tokens.slice(1)

  if (head === 'wrangler' || head === 'bunx' || head === 'npx') {
    let tail = rest
    if (head !== 'wrangler') {
      if (tail[0]?.toLowerCase() !== 'wrangler') return null
      tail = tail.slice(1)
    }
    const path: string[] = []
    for (const token of tail) {
      if (token.startsWith('-')) break
      // Wrangler's command tree is lowercase words; `DB`, `<env>`,
      // `edgecms-db-<env>` etc. are positionals that end the command path.
      if (!/^[a-z][a-z0-9-]*$/.test(token)) break
      path.push(token)
    }
    return path.length ? { kind: 'wrangler', path } : null
  }

  if (head === 'node') {
    const file = rest.find((t) => !t.startsWith('-'))
    return file ? { kind: 'file', files: [file] } : null
  }

  if (head !== 'bun' && head !== 'npm' && head !== 'pnpm' && head !== 'yarn') return null

  if (head !== 'bun') {
    const idx = rest.indexOf('run')
    return idx === -1 ? null : classifyRun(rest.slice(idx + 1))
  }

  const runIdx = rest.findIndex((t) => t === 'run')
  if (runIdx !== -1) return classifyRun(rest.slice(runIdx + 1))

  // `bun <file>.ts`, `bun test --isolate <file>`, `bun run --filter <pkg> <script>`
  const positional = rest.filter((t) => !t.startsWith('-') && !t.startsWith('<'))
  const fileArg = positional.find((t) => /\.(m?js|ts|tsx|mjs)$/.test(t))
  if (fileArg) return { kind: 'file', files: [fileArg] }
  const filterIdx = rest.indexOf('--filter')
  if (filterIdx !== -1) return classifyRun(rest.slice(filterIdx + 2))
  if (positional.length) return { kind: 'file', files: positional.filter((t) => t.includes('/') || /\.(m?js|ts)$/.test(t)) }
  return null

  function classifyRun(args: string[]): Classified {
    const filtered = args.filter((t) => !t.startsWith('-'))
    if (args.includes('--filter')) {
      const after = args.slice(args.indexOf('--filter') + 1)
      const script = after.slice(1).find((t) => !t.startsWith('-') && t.includes(':'))
      return script ? { kind: 'npm-script', script } : null
    }
    const script = filtered[0]
    return script ? { kind: 'npm-script', script } : null
  }
}

// ---------------------------------------------------------------------------
// Evaluation (pure)
// ---------------------------------------------------------------------------

const BLOCKED_MARKERS = /blocked|unavailable|cannot\s+(be\s+)?run|fails\s+(today|on\s+this)|stale\s+snapshot|currently\s+no[nt]\b|owner[- ]gated|OG-I/i
/** Prose that forbids a command is not the same as a command being recommended. */
const PROHIBITIONS = /\b(do\s+not|don't|don’t|never|avoid|must\s+not|cannot|can't|no\s+longer)\b/i
const GUARD_REASON_MARKERS = [/check-migration-journal/i, /snapshot/i, /(blocked|owner[- ]gated|OG-I)/i]

/**
 * The core gate. `sectionLines` is needed because a blocked-command annotation only
 * counts when it sits within 12 lines above / 5 lines below the command — an
 * operator reading the fence in isolation is the failure mode being prevented.
 */
export function evaluateRollbackSection(
  refs: CommandRef[],
  sectionLines: string[],
  availability: Availability
): string[] {
  const findings: string[] = []
  const sectionText = plainText(sectionLines.join('\n'))
  const dbGenerateBlocked = !availability.dbGenerate.available

  for (const ref of refs) {
    const classified = classifyCommand(ref.text)
    if (!classified) continue

    if (classified.kind === 'npm-script') {
      if (!availability.npmScript(classified.script)) {
        findings.push(
          `line ${ref.line}: \`bun run ${classified.script}\` is not a script in ` +
            `apps/api/package.json or the root package.json — the runbook recommends a script that does not exist.`
        )
        continue
      }
      if (classified.script === 'db:generate' && dbGenerateBlocked) {
        if (!isAnnotatedAsBlocked(ref, sectionLines)) {
          findings.push(
            `line ${ref.line}: the rollback section recommends \`bun run db:generate\` as an executable ` +
              `step, but \`node drizzle/check-migration-journal.mjs\` exits non-zero right now ` +
              `(${availability.dbGenerate.reason}). Nothing within 12 lines marks it as blocked, so an ` +
              `operator reading this in an incident hits a hard error. Use the EMERGENCY HOTFIX PATH instead.`
          )
        }
      }
      continue
    }

    if (classified.kind === 'wrangler') {
      const probe = availability.wrangler(classified.path)
      if (!probe.available) {
        findings.push(
          `line ${ref.line}: \`wrangler ${classified.path.join(' ')}\` is not a command the installed ` +
            `wrangler resolves (${probe.detail}).`
        )
      }
      continue
    }

    for (const file of classified.files) {
      if (!availability.fileExists(file)) {
        findings.push(
          `line ${ref.line}: referenced file \`${file}\` does not exist relative to the repo root ` +
            `or apps/api — the runbook points at a path that is not there.`
        )
      }
    }
  }

  // Bidirectional db:generate claim check. Deliberately not a bare grep: the
  // required content is derived from what the live probe reports.
  const mentionsDbGenerate = /db:generate/.test(sectionText)
  if (dbGenerateBlocked) {
    if (mentionsDbGenerate) {
      const explained = GUARD_REASON_MARKERS.every((pattern) => pattern.test(sectionText))
      if (!explained) {
        findings.push(
          'the rollback section mentions `db:generate` while `node drizzle/check-migration-journal.mjs` ' +
            `exits non-zero (${availability.dbGenerate.reason}), but never states WHY it is blocked ` +
            '(the guard script name and the snapshot reconciliation). An operator cannot tell a `db:generate` ' +
            'recommendation from a documented dead end.'
        )
      }
    }
  } else if (mentionsDbGenerate && BLOCKED_MARKERS.test(sectionText)) {
    findings.push(
      'the rollback section still describes `db:generate` as blocked/owner-gated, but ' +
        '`node drizzle/check-migration-journal.mjs` now exits 0. The claim is stale — an owner appears to have ' +
        'reconciled the snapshot chain; update this section (and the guard in this test) to match.'
    )
  }

  return findings
}

function isAnnotatedAsBlocked(ref: CommandRef, sectionLines: string[]): boolean {
  const from = Math.max(0, ref.indexInSection - 12)
  const window = plainText(sectionLines.slice(from, ref.indexInSection + 5).join('\n'))
  if (BLOCKED_MARKERS.test(window)) return true
  // The line carrying the command forbids it, so this is a warning rather than a
  // rollback instruction. Markdown emphasis is stripped first so "Do **not** reach"
  // matches the same way plain "Do not reach" does.
  return PROHIBITIONS.test(plainText(sectionLines[ref.indexInSection] ?? '')) || PROHIBITIONS.test(ref.text)
}

/** Strip inline markdown decoration before prose-level pattern matching. */
function plainText(value: string): string {
  return value.replace(/[*_`>]/g, '')
}

// ---------------------------------------------------------------------------
// Live probes
// ---------------------------------------------------------------------------

function probeDbGenerate(): { available: boolean; reason: string } {
  const run = spawnSync(process.execPath, ['drizzle/check-migration-journal.mjs'], {
    cwd: API,
    encoding: 'utf8',
  })
  if (run.error) {
    return { available: false, reason: `could not execute the guard: ${run.error.message}` }
  }
  if (run.status === 0) return { available: true, reason: 'guard exits 0' }
  const output = `${run.stdout ?? ''}\n${run.stderr ?? ''}`
  const firstCause = output
    .split('\n')
    .map((line) => line.trim().replace(/^-\s*/, ''))
    .find((line) => /SNAPSHOT|duplicate migration prefix|drift/i.test(line))
  return {
    available: false,
    reason: `exit ${run.status}: ${firstCause ? firstCause.slice(0, 220) : 'no diagnostic line emitted'}`,
  }
}

const wranglerBin = [
  join(API, 'node_modules', '.bin', 'wrangler'),
  join(REPO, 'node_modules', '.bin', 'wrangler'),
].find((candidate) => existsSync(candidate))

const wranglerCache = new Map<string, { available: boolean; detail: string }>()

function probeWrangler(path: string[]): { available: boolean; detail: string } {
  const key = path.join(' ')
  const cached = wranglerCache.get(key)
  if (cached) return cached

  if (!wranglerBin) {
    const result = { available: false, detail: 'wrangler binary not found; run `bun install`' }
    wranglerCache.set(key, result)
    return result
  }

  const run = spawnSync(wranglerBin, [...path, '--help'], {
    cwd: API,
    encoding: 'utf8',
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
  })
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`
  // Colour codes are suppressed by the env above, and they would only ever prefix
  // an ERROR line, which never starts with `wrangler`.
  const usage = output.split('\n').find((line) => line.trim().startsWith('wrangler'))?.trim() ?? ''
  // Wrangler prints `wrangler <resolved path>` for a real command and falls back to
  // the parent's usage line when a leaf does not exist.
  const expected = `wrangler ${key}`
  const result: { available: boolean; detail: string } = usage.toLowerCase().startsWith(expected)
    ? { available: true, detail: usage }
    : { available: false, detail: `wrangler resolved it to "${usage || '<no usage line>'}"` }
  wranglerCache.set(key, result)
  return result
}

const packageScripts = (() => {
  const read = (path: string): string[] => {
    try {
      return Object.keys(JSON.parse(readFileSync(path, 'utf8')).scripts ?? {})
    } catch {
      return []
    }
  }
  return { api: read(join(API, 'package.json')), root: read(join(REPO, 'package.json')) }
})()

const liveAvailability: Availability = {
  dbGenerate: { available: true, reason: 'unprobed' },
  wrangler: probeWrangler,
  fileExists: (rel) => {
    if (rel.startsWith('http') || rel.includes('<') || rel.includes('$')) return true
    return existsSync(join(REPO, rel)) || existsSync(join(API, rel))
  },
  npmScript: (name) => packageScripts.api.includes(name) || packageScripts.root.includes(name),
}
liveAvailability.dbGenerate = probeDbGenerate()

const tmpDirs: string[] = []
function availabilityStub(overrides: Partial<Availability>): Availability {
  return {
    dbGenerate: { available: false, reason: 'exit 1: SNAPSHOT RECONCILIATION OUTSTANDING' },
    wrangler: () => ({ available: true, detail: 'stub' }),
    fileExists: () => true,
    npmScript: (name) => name === 'db:generate' || name === 'db:migrate:remote',
    ...overrides,
  }
}

function evaluateFixture(markdown: string, availability: Availability): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'edgecms-rollback-fixture-'))
  tmpDirs.push(dir)
  const file = join(dir, 'runbook.md')
  writeFileSync(file, markdown)
  const section = extractSection(readFileSync(file, 'utf8'), 'Rollback Procedures')
  if (!section) throw new Error('fixture has no "Rollback Procedures" section')
  return evaluateRollbackSection(extractCommands(section.lines, section.startLine), section.lines, availability)
}

afterAll(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// Negative controls: prove the evaluator is not vacuous, in BOTH directions
// ---------------------------------------------------------------------------

describe('rollback doc guard: evaluator detects dead commands', () => {
  test('flags an unannotated db:generate rollback step while the journal guard fails', () => {
    const findings = evaluateFixture(
      [
        '## Rollback Procedures',
        '',
        '1. Roll back the Worker.',
        '2. Write and apply a reverse migration manually:',
        '   ```bash',
        '   cd apps/api',
        '   # Edit the schema to revert changes, then generate a new migration',
        '   bun run db:generate',
        '   bun run db:migrate:remote --env <env>',
        '   ```',
      ].join('\n'),
      availabilityStub({})
    )
    // Two independent findings fire: the unannotated command itself, and the
    // missing explanation of *why* db:generate is a dead end.
    expect(findings).toHaveLength(2)
    expect(findings[0]).toContain('db:generate')
    expect(findings[0]).toContain('SNAPSHOT RECONCILIATION')
    expect(findings.join('\n')).toContain('never states WHY')
  })

  test('does NOT flag db:generate once the journal guard passes (owner reconciled the snapshot)', () => {
    const findings = evaluateFixture(
      [
        '## Rollback Procedures',
        '',
        '```bash',
        'cd apps/api',
        'bun run db:generate',
        '```',
      ].join('\n'),
      availabilityStub({ dbGenerate: { available: true, reason: 'guard exits 0' } })
    )
    expect(findings).toEqual([])
  })

  test('accepts db:generate when the surrounding text marks it blocked and says why', () => {
    const findings = evaluateFixture(
      [
        '## Rollback Procedures',
        '',
        '> **`db:generate` is currently blocked**: `check-migration-journal.mjs` fails because the',
        '> snapshot chain stops short. Do not expect it to work.',
        '',
        '```bash',
        'bun run db:generate   # blocked, owner-gated: snapshot reconciliation outstanding',
        '```',
      ].join('\n'),
      availabilityStub({})
    )
    expect(findings).toEqual([])
  })

  test('treats a prohibition as a warning, not as a recommended rollback step', () => {
    const findings = evaluateFixture(
      [
        '## Rollback Procedures',
        '',
        'Do **not** reach for `bun run db:generate` here.',
        'check-migration-journal.mjs is blocked until the snapshot chain is reconciled.',
      ].join('\n'),
      availabilityStub({})
    )
    expect(findings).toEqual([])
  })

  test('still flags db:generate quoted in an executable fence with no nearby caveat', () => {
    const findings = evaluateFixture(
      [
        '## Rollback Procedures',
        '',
        '```bash',
        'cd apps/api',
        'bun run db:generate',
        'bun run db:migrate:remote --env <env>',
        '```',
        '',
        ...Array.from({ length: 8 }, (_, i) => `Filler paragraph line ${i + 1} about something else.`),
        '',
        'check-migration-journal.mjs reports a blocked snapshot chain.',
      ].join('\n'),
      availabilityStub({})
    )
    // The explanation exists in the section, but it is 12+ lines below the fence,
    // so an operator reading the command in isolation still hits a dead end.
    expect(findings.filter((f) => f.includes('recommends'))).toHaveLength(1)
  })

  test('fails the STALE direction: db:generate described as blocked while the guard now passes', () => {
    const findings = evaluateFixture(
      [
        '## Rollback Procedures',
        '',
        '`db:generate` is intentionally blocked by check-migration-journal.mjs until an owner',
        'reconciles the snapshot chain.',
      ].join('\n'),
      availabilityStub({ dbGenerate: { available: true, reason: 'guard exits 0' } })
    )
    expect(findings).toHaveLength(1)
    expect(findings[0]).toContain('stale')
  })

  test('flags a wrangler command the installed CLI does not resolve', () => {
    const findings = evaluateFixture(
      ['## Rollback Procedures', '', '```bash', 'wrangler d1 migrations rollback DB --env production', '```'].join('\n'),
      availabilityStub({
        wrangler: (path) =>
          path.join(' ') === 'd1 migrations rollback'
            ? { available: false, detail: 'wrangler resolved it to "wrangler d1 migrations"' }
            : { available: true, detail: 'ok' },
      })
    )
    expect(findings).toHaveLength(1)
    expect(findings[0]).toContain('d1 migrations rollback')
  })

  test('flags a nonexistent npm script and a nonexistent file path', () => {
    const findings = evaluateFixture(
      [
        '## Rollback Procedures',
        '',
        '```bash',
        'bun run db:rollback:please --env <env>',
        'bun ../../scripts/no-such-script.ts',
        '```',
      ].join('\n'),
      availabilityStub({ fileExists: () => false })
    )
    expect(findings).toHaveLength(2)
    expect(findings.join('\n')).toContain('db:rollback:please')
    expect(findings.join('\n')).toContain('no-such-script.ts')
  })

  test('reads commands out of shell fences and command verbs, not json fences or comments', () => {
    const markdown = [
      '## Rollback Procedures',
      '```json',
      '{ "db:generate": "node drizzle/check-migration-journal.mjs" }',
      '```',
      '```bash',
      '# bun run db:generate is a comment',
      'bunx wrangler d1 time-travel info DB --env production --json \\',
      '  | tee bookmark.json',
      '```',
      'Run `wrangler rollback --env <env>` or `date -u`.',
    ].join('\n')
    const refs = extractCommands(markdown.split('\n'), 1)
    expect(refs.map((r) => r.text)).toEqual([
      'bunx wrangler d1 time-travel info DB --env production --json',
      'tee bookmark.json',
      'wrangler rollback --env <env>',
    ])
  })
})

// ---------------------------------------------------------------------------
// The real repository
// ---------------------------------------------------------------------------

describe('deployment runbook rollback section is executable today', () => {
  const markdown = readFileSync(RUNBOOK, 'utf8')
  const section = extractSection(markdown, 'Rollback Procedures')

  test('the rollback section exists and is substantial enough to gate', () => {
    // A missing or emptied section would make every assertion below vacuous.
    expect(section).not.toBeNull()
    expect(section!.lines.length).toBeGreaterThan(60)
    expect(extractCommands(section!.lines, section!.startLine).length).toBeGreaterThan(5)
  })

  test('no command it recommends is currently unavailable', () => {
    const findings = evaluateRollbackSection(
      extractCommands(section!.lines, section!.startLine),
      section!.lines,
      liveAvailability
    )
    expect(findings).toEqual([])
  })

  test('the journal guard really does pass right now (premise is live, not inherited)', () => {
    // Flipped 2026-12-11: the snapshot chain was reconciled (bridge 0038
    // snapshot + frozen duplicate-prefix sets), so the probe must report
    // db:generate available. If this fails, the guard regressed — and the
    // runbook must gain the blocked explanation again, not this test a waiver.
    expect(liveAvailability.dbGenerate.available).toBe(true)
    expect(liveAvailability.dbGenerate.reason).toMatch(/exits 0/)
    // The runbook mirrors this; if the probe's shape changes, revisit both.
    expect(markdown).toMatch(/check-migration-journal\.mjs/)
  })

  test('wrangler subcommands named in the section resolve against the installed CLI', () => {
    const paths = extractCommands(section!.lines, section!.startLine)
      .map((ref) => classifyCommand(ref.text))
      .filter((c): c is { kind: 'wrangler'; path: string[] } => c?.kind === 'wrangler')
      .map((c) => c.path.join(' '))
    for (const required of ['d1 time-travel info', 'd1 time-travel restore', 'd1 execute', 'd1 migrations apply']) {
      expect(paths).toContain(required)
      expect(probeWrangler(required.split(' ')).available).toBe(true)
    }
  })

  test('--env reaches wrangler: `bun run <script> --env x` appends the flag to the script command', () => {
    // `db:migrate:remote` is `wrangler d1 migrations apply DB --remote`; the runbook
    // adds `--env <env>`. Bun appends extra args, so the flag lands on wrangler —
    // and wrangler's own env list is what makes any other value a hard error.
    const dir = mkdtempSync(join(tmpdir(), 'edgecms-env-fwd-'))
    tmpDirs.push(dir)
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'fwd', private: true, scripts: { probe: 'node probe-printer.js' } })
    )
    writeFileSync(join(dir, 'probe-printer.js'), 'console.log(process.argv.slice(2).join(" "))\n')
    const run = spawnSync('bun', ['run', 'probe', '--env', 'production'], { cwd: dir, encoding: 'utf8' })
    expect(run.status).toBe(0)
    expect(run.stdout.trim()).toBe('--env production')

    // And the documented envs are the only ones wrangler will accept.
    const declared = readFileSync(join(API, 'wrangler.toml'), 'utf8')
    for (const env of ['staging', 'production']) expect(declared).toContain(`[env.${env}]`)
    expect(packageScripts.api).toContain('db:migrate:remote')
    expect(JSON.parse(readFileSync(join(API, 'package.json'), 'utf8')).scripts['db:migrate:remote']).toContain(
      'wrangler d1 migrations apply DB --remote'
    )
  })
})

describe('runbook rollback content matches the documented deliverables', () => {
  const body = extractSection(readFileSync(RUNBOOK, 'utf8'), 'Rollback Procedures')!.lines.join('\n')

  test('states migrations are forward-only', () => {
    expect(body).toMatch(/forward-only/i)
  })

  test('names Time Travel as the primary restore and captures the point BEFORE applying', () => {
    expect(body).toMatch(/Time Travel[^.]{0,80}\*\*primary\*\*|\*\*primary\*\*[^.]{0,80}Time Travel/i)
    const capture = body.indexOf('Pre-Deploy: Capture the D1 Restore Point')
    const apply = body.indexOf('bun run db:migrate:remote')
    expect(capture).toBeGreaterThan(-1)
    expect(apply).toBeGreaterThan(capture)
    expect(body).toMatch(/wrangler d1 time-travel info DB --env <env> --json/)
  })

  test('points at the EMERGENCY HOTFIX PATH with the journal-entry contract', () => {
    expect(body).toMatch(/EMERGENCY HOTFIX PATH/)
    expect(body).toMatch(/breakpoints:\s*true/)
    expect(body).toMatch(/migration-journal-parity\.test\.ts/)
  })

  test('documents the 0033-class NULL tenant_id gap and its non-ledger recovery', () => {
    expect(body).toMatch(/0033_tenant_columns_backfill\.sql/)
    expect(body).toMatch(/tenant_id IS NULL/)
    expect(body).toMatch(/d1 execute DB --env <env> --remote --file=/)
  })
})

describe('0033 rollback claims are true of the repo right now', () => {
  const sql = readFileSync(join(MIGRATIONS, '0033_tenant_columns_backfill.sql'), 'utf8')
  const statements = sql
    .split('\n')
    .filter((line) => line.trim() && !line.trim().startsWith('--'))
    .flatMap((line) => line.split(';').map((s) => s.trim()).filter(Boolean))

  test('every statement is re-runnable outside the migration ledger', () => {
    expect(statements.length).toBeGreaterThan(60)
    for (const statement of statements) {
      const upper = statement.toUpperCase()
      if (upper.startsWith('UPDATE')) {
        expect(statement).toMatch(/WHERE "tenant_id" IS NULL/)
        continue
      }
      expect(statement).toMatch(/^CREATE INDEX IF NOT EXISTS/)
    }
  })

  test('contains no ADD COLUMN (those were split into 0033_01..0033_03)', () => {
    // The header comment mentions `ADD COLUMN` as a prohibition; only the
    // executable statements matter for re-runnability.
    for (const statement of statements) expect(statement).not.toMatch(/ADD COLUMN/i)
    for (const f of ['0033_01_tenant_column_entries.sql', '0033_02_tenant_column_entry_versions.sql', '0033_03_tenant_column_cache_tags.sql']) {
      expect(existsSync(join(MIGRATIONS, f))).toBe(true)
    }
  })

  test('tenant_id stays nullable on entries/entry_versions/cache_tags, so a rolled-back worker can write NULL', () => {
    const entries = readFileSync(join(API, 'src', 'database', 'schema', 'entries.schema.ts'), 'utf8')
    const cache = readFileSync(join(API, 'src', 'database', 'schema', 'cache.schema.ts'), 'utf8')
    expect(entries).toMatch(/tenantId:\s*text\('tenant_id'\),/)
    expect(cache).toMatch(/tenantId:\s*text\('tenant_id'\),/)
    // collections.tenantId is the authoritative scope and is NOT NULL.
    const collections = readFileSync(join(API, 'src', 'database', 'schema', 'collections.schema.ts'), 'utf8')
    expect(collections).toMatch(/tenantId:\s*text\('tenantId'\)\.notNull\(\)/)
  })

  test('the scoping call sites the runbook cites still exist', () => {
    const repo = readFileSync(join(API, 'src', 'entries', 'entries.repository.ts'), 'utf8')
    expect(repo).toMatch(/function resolveTenantScope/)
    expect(repo).toMatch(/eq\(collections\.tenantId, tenantScope\)/)

    const versioning = readFileSync(join(API, 'src', 'versioning', 'versioning.service.ts'), 'utf8')
    expect(versioning).toMatch(/export function snapshotTenantId\(/)
    // Precedence is pinned, not the old one-liner spelling: request scope
    // wins, then the denormalized row tenant, then the loud 'global' label.
    expect(versioning).toMatch(/if \(scope\) return scope/)
    expect(versioning).toMatch(/if \(row\?\.tenantId\) return row\.tenantId/)
    expect(versioning).toMatch(/return 'global'/)
  })

  test('the one cache_tags.tenant_id predicate stays INCLUSIVE of NULL rows', () => {
    // Round 10 threaded a tenant scope into `invalidateByTags`, so the earlier
    // "no non-test predicate filters on cache_tags.tenant_id yet" state is gone.
    // What still has to be true — and what this section of the runbook depends on —
    // is that the predicate never becomes a strict equality: a strict filter would
    // drop exactly the NULL rows a 0033 rollback leaves behind, converting a
    // cross-tenant over-purge into a same-tenant UNDER-purge (stale published
    // content served after an unpublish).
    const grep = spawnSync('grep', ['-rln', 'cacheTags.tenantId', 'src', '--include=*.ts'], {
      cwd: API,
      encoding: 'utf8',
    })
    const hits = (grep.stdout ?? '')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.includes('.test.'))
    expect(hits).toEqual(['src/cache/snapshot.service.ts'])

    const source = readFileSync(join(API, 'src/cache/snapshot.service.ts'), 'utf8')
    const predicate = source.slice(
      source.indexOf('function purgeTenantPredicate'),
      source.indexOf('function purgeTenantPredicate') + 600
    )
    expect(predicate).toContain('isNull(cacheTags.tenantId)')
    expect(predicate).not.toMatch(/return\s+eq\(cacheTags\.tenantId/)
  })
})

describe('the two docs agree about database rollback', () => {
  const runbook = readFileSync(RUNBOOK, 'utf8')
  const ops = readFileSync(OPS_GUIDE, 'utf8')

  test('operations guide no longer addresses Time Travel by literal database name', () => {
    // `edgecms-db-<env>` cannot be combined with `--env <env>` in the way the old
    // text implied, and it diverges from the DB binding every workflow uses.
    const invocations = ops
      .split('\n')
      .filter((line) => /wrangler d1 time-travel/.test(line) && !line.trim().startsWith('//'))
    expect(invocations.length).toBeGreaterThan(2)
    for (const line of invocations) {
      expect(line).not.toMatch(/time-travel\s+(info|restore)\s+edgecms-db-/)
      expect(line).toMatch(/time-travel\s+(info|restore)\s+DB\b/)
    }
  })

  test('both docs state forward-only apply and cross-reference each other', () => {
    expect(ops).toMatch(/forward-only/i)
    expect(runbook).toMatch(/forward-only/i)
    expect(ops).toMatch(/\]\(\.\/deployment-runbook\.md#database-rollback\)/)
    expect(ops).toMatch(/\]\(\.\/deployment-runbook\.md#rolled-back-worker-vs-new-schema-the-0033-class\)/)
    expect(runbook).toMatch(/\]\(\.\/operations-guide\.md\)/)
  })

  test('both keep the 30-day Time Travel window consistent', () => {
    expect(ops).toMatch(/up to 30 days/i)
    expect(runbook).toMatch(/30 days on Workers Paid/i)
    expect(ops).not.toMatch(/Time Travel[^.]{0,40}\b(7|14) days\b/i)
  })

  test('every in-page anchor used by the rollback section resolves to a real heading', () => {
    const headings = new Set(
      readFileSync(RUNBOOK, 'utf8')
        .split('\n')
        .filter((line) => /^#{1,6}\s+/.test(line))
        .map((line) =>
          line
            .replace(/^#{1,6}\s+/, '')
            .toLowerCase()
            .replace(/[^\w\s-]/g, '')
            .trim()
            .replace(/\s+/g, '-')
        )
    )
    const section = extractSection(readFileSync(RUNBOOK, 'utf8'), 'Rollback Procedures')!
    for (const match of section.lines.join('\n').matchAll(/\]\(#([^)]+)\)/g)) {
      expect(headings).toContain(match[1]!)
    }
    for (const match of ops.matchAll(/\]\(\.\/deployment-runbook\.md#([^)]+)\)/g)) {
      const runbookHeadings = new Set(
        readFileSync(RUNBOOK, 'utf8')
          .split('\n')
          .filter((line) => /^#{1,6}\s+/.test(line))
          .map((line) =>
            line
              .replace(/^#{1,6}\s+/, '')
              .toLowerCase()
              .replace(/[^\w\s-]/g, '')
              .trim()
              .replace(/\s+/g, '-')
          )
      )
      expect(runbookHeadings).toContain(match[1]!)
    }
  })
})

describe('deploy workflows back the runbook ordering claims', () => {
  const workflow = readFileSync(join(REPO, '.github', 'workflows', 'deploy-production.yml'), 'utf8')

  test('a bookmark is captured in a job that `migrate` depends on', () => {
    expect(workflow).toContain('wrangler d1 time-travel info DB --env production --json')
    expect(workflow).toMatch(/needs:\s*\[ci, backup\]/)
    expect(workflow).toMatch(/needs:\s*\[ci, migrate\]/)
  })

  test('the runbook hotfix path names the same journal fields the parity test enforces', () => {
    const parity = readFileSync(join(REPO, 'scripts', 'migration-journal-parity.test.ts'), 'utf8')
    expect(parity).toMatch(/breakpoints/)
    const journal = JSON.parse(readFileSync(join(MIGRATIONS, 'meta', '_journal.json'), 'utf8')) as {
      entries: Array<Record<string, unknown>>
    }
    expect(journal.entries.at(-1)).toMatchObject({ version: '6', breakpoints: true })
  })
})
