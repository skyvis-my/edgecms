#!/usr/bin/env bun
/**
 * secret-scan.ts — offline credential-shape scanner backing the secret step of
 * scripts/check-release-readiness.sh. Added by lane Q-2 (2026-12).
 *
 * Usage:
 *   bun scripts/secret-scan.ts <root>                  # git-tracked files under <root>
 *   bun scripts/secret-scan.ts <root> --files-from F   # explicit NUL-separated list (tests; - for stdin)
 *
 * Output protocol (parsed by check_secret_scan() in the gate; one STATUS line
 * per assertion, pipe-separated):
 *   MODE|<git-tracked|working-tree-fallback|explicit-list>
 *   HIT|<file>:<line>|<rule>|<masked excerpt>              (max 25, never the full value)
 *   SUMMARY|pass|<n> files scanned, 0 credential-shaped hits ...
 *   SUMMARY|fail|<reason or finding count>
 * Exit codes: 0 = clean scan; 1 = findings; 2 = scan could not run (fail closed).
 * SUMMARY|fail ALWAYS accompanies a non-zero exit; the gate also fails closed if
 * no SUMMARY line arrives at all.
 *
 * Scope and fail-closed contract:
 *   - Primary enumeration is `git ls-files -z` in <root>: ONLY git-tracked
 *     files are judged, never the working tree at large. On top of that,
 *     node_modules / dist / coverage / .cloudflare / .git path segments are
 *     excluded (defense in depth against force-added build artifacts).
 *   - git binary missing, a failing git invocation that is not "not a git
 *     repository", or a git repo that tracks ZERO files => SUMMARY|fail +
 *     exit 2. A scan that did not enumerate anything never reports clean.
 *   - <root> not being a git repository (CI archive checkout, gate fixtures)
 *     falls back to a bounded walk of the working tree under the same
 *     exclusions, so the credential rules still run over real content. The
 *     degraded mode is surfaced via MODE|working-tree-fallback and the gate
 *     prints an explicit [WARN] for it — never a silent pass. A fallback
 *     walk that enumerates zero files is a hard fail.
 *   - Fully offline: no network, no external tooling beyond `git`.
 *
 * DETECTED credential shapes (requirement set for the ticket):
 *   1. PEM private key material: a `-----BEGIN ... PRIVATE KEY/BLOCK` header.
 *      NEVER placeholder-exempt, regardless of surrounding words.
 *   2. AWS access key ids: AKIA/ASIA + 16 uppercase alphanumerics.
 *   3. GitHub tokens: gh[pousr]_ + 36 alphanumerics; github_pat_ + 22+.
 *   4. Slack tokens: xox[bosarpe]- / xapp_ variants.
 *   5. Stripe LIVE secret keys: sk_live_/rk_live_ + 16 alphanumerics.
 *      (sk_test_ is deliberately NOT flagged: it is a fixture-only prefix.)
 *   6. Generic assignments: a KEY whose name ends in _SECRET, _API_TOKEN,
 *      _API_KEY, _ACCESS_KEY, _CLIENT_SECRET or _PASSWORD (any case; at least
 *      one underscore before the suffix, so bare `password:` fields are out of
 *      scope) assigned a quoted or dotenv/YAML-inline LITERAL of length >= 16.
 *   7. Token-named context: any *_TOKEN key holding a 32-40 char
 *      base64url-looking literal ([A-Za-z0-9_-], letters AND digits) — the
 *      shape of a real Cloudflare API token (CF_API_TOKEN itself is already
 *      covered by rule 6).
 *
 * PLACEHOLDER CLASSIFICATION (the ticket requires allowlisting only genuine
 * placeholder forms; NO directory or path exemptions exist — a *_SECRET
 * holding a 40-char random base64 string FAILS even inside a test file):
 *   p0 the whole literal is an interpolation: starts with ${ / {{ / $( / $[ .
 *   p1 empty, or shorter than 16 characters ("short values").
 *   p2 wrapped in angle brackets: <...> (docs and .env template convention).
 *   p3 contains ${, {{, `process.env.` or `secrets.` (runtime lookup).
 *   p4 mask conventions: one repeated character only (aaaaaaaa...), an 8+ run
 *      of one repeated character anywhere inside the value (ghp_xxxxxxxx...),
 *      or built purely from x / star / dash / dot / backslash characters.
 *   p5 contains human fixture vocabulary (case-insensitive substring): test,
 *      exam(ple), dummy, sample, chang(e/me), placeholder, your, my-, my_,
 *      fake, mock, secret, token, key, password/passwd/pwd, credential,
 *      smoke, demo, local, dev-, dev_, stub, todo, redact, insert, replace,
 *      fixture, user_, user-, name_, name-, account, email. Random base64/hex
 *      credentials do not contain these words (p5 is the discriminator that
 *      lets `super-secret-key-that-must-never-leak` style fixtures pass while
 *      a real 40-char random `*_SECRET` still fails).
 *   p6 the right-hand side is not an inline literal: an identifier/call/
 *      concatenation/ternary in a code file, or any unquoted value in a code
 *      file (unquoted values ARE literals in .env/.example/.yml/.toml/.sh/
 *      .properties/.conf-style files, which is where committed secrets live).
 */

type Hit = { file: string; line: number; rule: string; excerpt: string }

const EXCLUDED_SEGMENTS = new Set(["node_modules", "dist", "coverage", ".cloudflare", ".git"])
const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_HITS_SHOWN = 25

// ---------------------------------------------------------------------------
// Detection rules
// ---------------------------------------------------------------------------

// Written so this source line never matches its own rule (the fragments are
// separated by regex metacharacters, not a contiguous "BEGIN X PRIVATE KEY").
const PEM_RULE = new RegExp("-----BEGIN [A-Z0-9 -]*(PRIVATE KEY|PRIVATE-BLOCK|ENCRYPTED PRIVATE KEY)")

const PREFIX_RULES: Array<[string, RegExp]> = [
  ["aws-access-key-id", new RegExp("\\b(?:AKIA|ASIA)[0-9A-Z]{16,}\\b", "g")],
  ["github-token", new RegExp("\\bgh" + "[pousr]_[A-Za-z0-9]{36}\\b", "g")],
  ["github-pat", new RegExp("\\bgithub" + "_pat_[A-Za-z0-9_]{22,}\\b", "g")],
  ["slack-token", new RegExp("\\bx(app_[A-Za-z0-9]{12,}|oxe\\.xox[pb]-[A-Za-z0-9-]{10,}|ox[baprs]-[A-Za-z0-9-]{10,})\\b", "g")],
  ["stripe-live-key", new RegExp("\\b[rs]k" + "_live_[A-Za-z0-9]{16,}\\b", "g")],
]

// KEY[:=] value — optional closing quote on the key covers JSON-style
// "APP_SECRET": "value". The leading \b plus the required _ before the suffix
// means bare `password:` / `secret:` fields never match.
const SECRET_SUFFIXES = ["SECRET", "API_TOKEN", "API_KEY", "ACCESS_KEY", "CLIENT_SECRET", "PASSWORD"]
const SUFFIX_ASSIGN_RE = new RegExp(
  "\\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*?_(" + SECRET_SUFFIXES.join("|") + "))['\"`]? ?[:=] ?(.*)",
  "gi",
)
const TOKEN_ASSIGN_RE = /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_TOKEN)['"`]? ?[:=] ?(.*)/gi
const CF_TOKEN_SHAPE = /^[A-Za-z0-9_-]{32,40}$/
const HAS_LETTER = /[A-Za-z]/
const HAS_DIGIT = /[0-9]/

// In these file types an unquoted right-hand side is a code expression, not a
// literal. In .env/.example/.yml/.yaml/.toml/.sh/.properties/.conf the
// unquoted value IS the literal and gets judged.
const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".jsonc", ".css", ".scss", ".html", ".vue", ".svelte", ".md"])

// ---------------------------------------------------------------------------
// Placeholder classification (rules p0-p5, see header)
// ---------------------------------------------------------------------------

const PLACEHOLDER_WORDS = [
  "test", "exam", "dummy", "sample", "chang", "placeholder", "your", "my-", "my_",
  "fake", "mock", "secret", "token", "key", "password", "passwor", "passwd", "pwd",
  "credential", "smoke", "demo", "local", "dev-", "dev_", "stub", "todo", "redact",
  "insert", "replace", "fixture", "user_", "user-", "name_", "name-", "account", "email",
]

function isPlaceholder(value: string): boolean {
  const v = value.trim()
  // p0 / p3: interpolation or runtime lookup
  if (/^\$\{|^\{\{|^\$\(|^\$\[/.test(v)) return true
  if (v.includes("${") || v.includes("{{") || v.includes("process.env.") || v.includes("secrets.")) return true
  // p1: empty or short
  if (v.length < 16) return true
  // p2: <angle-bracketed docs/env placeholder>
  if (/^<.*>$/.test(v)) return true
  // p4: mask conventions
  if (/^(.)\1{7,}$/.test(v)) return true
  if (/x{8,}/i.test(v) || /(.)\1{7,}/.test(v)) return true // masked runs inside the value (ghp_xxxxxxxx..., AAAAAAAA)
  if (/^[x*./\\_-]{8,}$/i.test(v)) return true
  // p5: human-readable fixture vocabulary
  const lower = v.toLowerCase()
  for (const word of PLACEHOLDER_WORDS) {
    if (lower.includes(word)) return true
  }
  return false
}

/**
 * Extract the inline literal assigned after KEY[:=] (rule p6). Returns null
 * when the right-hand side is not a single-line inline literal.
 */
function extractLiteral(rest: string, isCodeFile: boolean): string | null {
  const t = rest.trim()
  if (t === "") return ""
  const quote = t[0]
  if (quote === '"' || quote === "'" || quote === "`") {
    const end = t.indexOf(quote, 1)
    if (end < 0) return null // value continues on a later line: not judged here
    const after = t.slice(end + 1).trim()
    // `'...' + x`, `'...'.repeat()`, `'...' ? a : b` are expressions, not
    // literals; terminators (, ; ) }), comments and `as` casts are not.
    if (after !== "" && !/^(?:[,;)\]}]|\/\/|#|\bas\b)/.test(after)) return null
    return t.slice(1, end)
  }
  if (isCodeFile) return null // unquoted RHS in code is an expression
  let v = t.split(/[\s,;)"'`#\\]+/)[0] ?? ""
  return v
}

// ---------------------------------------------------------------------------
// Scanning
// ---------------------------------------------------------------------------

/** Masked excerpt: first 4 and last 4 characters at most, never the full value. */
export function mask(value: string): string {
  if (value.length <= 8) return "…" + "*".repeat(value.length) + "…"
  return value.slice(0, 4) + "…" + "*".repeat(Math.min(24, value.length - 8)) + "…" + value.slice(-4)
}

export function scanText(relFile: string, text: string): Hit[] {
  const hits: Hit[] = []
  const dot = relFile.lastIndexOf(".")
  const isCode = dot >= 0 && CODE_EXTENSIONS.has(relFile.slice(dot).toLowerCase())
  const lines = text.split("\n")
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line === "") continue

    // 1. PEM private key material — never exempt.
    if (PEM_RULE.test(line)) {
      // The excerpt must not reproduce the header text: this file is itself scanned
      // in CI (it becomes a tracked file after commit), and a literal header here
      // would make the gate red on its own source. Self-exemption was the other
      // option and is worse — the file that defines the rules would go unscanned.
      hits.push({ file: relFile, line: i + 1, rule: "PEM-private-key", excerpt: "PEM private key header (masked)" })
      continue
    }

    // 2. High-confidence prefixed tokens. Placeholder classes still exempt
    //    canonical documentation samples (AKIA...EXAMPLE, all-x masks).
    for (const [rule, re] of PREFIX_RULES) {
      for (const m of line.matchAll(re)) {
        if (isPlaceholder(m[0])) continue
        hits.push({ file: relFile, line: i + 1, rule, excerpt: mask(m[0]) })
      }
    }

    // 3. Generic *_SECRET / *_API_TOKEN / ... assignments with literal values.
    for (const m of line.matchAll(SUFFIX_ASSIGN_RE)) {
      const value = extractLiteral(m[3] ?? "", isCode)
      if (value === null) continue
      if (isPlaceholder(value)) continue
      hits.push({ file: relFile, line: i + 1, rule: "assigned-" + (m[2] ?? "").toLowerCase().replaceAll("_", "-"), excerpt: mask(value) })
    }

    // 4. Token-named context holding a CF-style 32-40 char base64url literal.
    for (const tm of line.matchAll(TOKEN_ASSIGN_RE)) {
      const value = extractLiteral(tm[2] ?? "", isCode)
      if (value !== null && CF_TOKEN_SHAPE.test(value) && HAS_LETTER.test(value) && HAS_DIGIT.test(value) && !isPlaceholder(value)) {
        hits.push({ file: relFile, line: i + 1, rule: "token-named-32char-literal", excerpt: mask(value) })
      }
    }
  }
  return hits
}

function isExcluded(relPath: string): boolean {
  return relPath.split("/").some((s) => EXCLUDED_SEGMENTS.has(s))
}

type Enumeration =
  | { kind: "git-tracked"; files: string[] }
  | { kind: "working-tree-fallback"; files: string[]; reason: string }
  | { kind: "hard-fail"; reason: string }

function enumerate(root: string): Enumeration {
  let proc: ReturnType<typeof Bun.spawnSync> | null = null
  try {
    proc = Bun.spawnSync({ cmd: ["git", "-C", root, "ls-files", "-z"], stdout: "pipe", stderr: "pipe" })
  } catch {
    proc = null
  }
  if (!proc) return { kind: "hard-fail", reason: "git could not be invoked (missing binary): the tracked-file list cannot be enumerated" }
  const stderr = (proc.stderr as Buffer | null)?.toString() ?? ""
  if (proc.exitCode === 0) {
    const files = (proc.stdout as Buffer).toString().split("\0").filter((p) => p.length > 0)
    if (files.length === 0) return { kind: "hard-fail", reason: `git tracks zero files under ${root}: nothing is proven clean` }
    return { kind: "git-tracked", files }
  }
  if (/not a git repository/i.test(stderr)) {
    return { kind: "working-tree-fallback", files: walkWorkingTree(root), reason: `${root} is not a git repository (archive checkout or fixture): scanned the working tree instead, with build-output paths excluded` }
  }
  return { kind: "hard-fail", reason: `git ls-files failed (exit ${proc.exitCode}): ${stderr.split("\n")[0] || "unknown error"}` }
}

/** Dependency-free recursive walk with the same exclusions (macOS find flags vary). */
function walkWorkingTree(root: string): string[] {
  const { lstatSync, readdirSync } = require("node:fs") as typeof import("node:fs")
  const normalizedRoot = root.replace(/\/+$/, "")
  const out: string[] = []
  const stack = [normalizedRoot]
  while (stack.length > 0 && out.length < 100_000) {
    const dir = stack.pop() as string
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names) {
      if (EXCLUDED_SEGMENTS.has(name)) continue
      const abs = dir + "/" + name
      let st
      try {
        st = lstatSync(abs)
      } catch {
        continue
      }
      if (st.isDirectory()) stack.push(abs)
      else if (st.isFile()) out.push(abs.slice(normalizedRoot.length + 1))
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export async function main(argv: string[]): Promise<number> {
  const filesFromIdx = argv.indexOf("--files-from")
  const root = argv[0] ?? ""
  if (!root || root === "--files-from") {
    console.log("SUMMARY|fail|usage: bun scripts/secret-scan.ts <root> [--files-from F]; no <root> given, nothing was scanned (fail closed)")
    return 2
  }

  let files: string[]
  let mode = "git-tracked"
  if (filesFromIdx >= 0) {
    const listArg = argv[filesFromIdx + 1]
    if (!listArg) {
      console.log("SUMMARY|fail|--files-from needs a path (or - for stdin): no file list, nothing was scanned (fail closed)")
      return 2
    }
    let raw: ArrayBuffer
    try {
      raw = listArg === "-" ? await Bun.stdin.arrayBuffer() : await Bun.file(listArg).arrayBuffer()
    } catch (e) {
      console.log(`SUMMARY|fail|the --files-from list ${listArg} could not be read (${String((e as Error)?.message ?? e)}); nothing was scanned, fail closed`)
      return 2
    }
    files = new TextDecoder().decode(raw).split("\0").filter((p) => p.length > 0)
    mode = "explicit-list"
    console.log("MODE|" + mode)
  } else {
    const enumeration = enumerate(root)
    if (enumeration.kind === "hard-fail") {
      console.log(`SUMMARY|fail|secret scan could not enumerate files (${enumeration.reason}); fail closed, this is NOT a clean scan`)
      return 2
    }
    files = enumeration.files
    mode = enumeration.kind === "git-tracked" ? "git-tracked" : "working-tree-fallback"
    console.log("MODE|" + mode)
    if (enumeration.kind === "working-tree-fallback") {
      console.log("NOTE|git-tracked enumeration unavailable: " + enumeration.reason)
    }
  }

  const candidates = files.filter((f) => !isExcluded(f))
  if (candidates.length === 0) {
    console.log(`SUMMARY|fail|secret scan enumerated 0 scannable files under ${root} (${mode}, after exclusions); nothing is proven clean, fail closed`)
    return 2
  }

  const hits: Hit[] = []
  let scanned = 0
  let skippedBinary = 0
  let skippedTooLarge = 0
  // Ticket 47 (MAIN parity, R11 P1-14): unreadable and oversized candidates
  // are NOT skipped clean — a credential in either would pass unseen.
  const unscannable: string[] = []
  for (const rel of candidates) {
    const file = Bun.file(root + "/" + rel)
    let size = -1
    try {
      size = file.size
    } catch {
      size = -1
    }
    if (size <= 0) continue // empty or deleted-but-tracked
    if (size > MAX_FILE_BYTES) {
      skippedTooLarge += 1
      unscannable.push(rel)
      continue
    }
    let bytes: Uint8Array
    try {
      bytes = await file.bytes()
    } catch {
      unscannable.push(rel)
      continue
    }
    if (bytes.includes(0)) {
      skippedBinary += 1
      continue
    }
    scanned += 1
    for (const hit of scanText(rel, new TextDecoder().decode(bytes))) hits.push(hit)
    if (hits.length > 4096) break // runaway guard; the verdict is FAIL regardless
  }

  if (unscannable.length > 0) {
    const shown = unscannable.slice(0, 10).join(", ")
    const more = unscannable.length > 10 ? ` (+${unscannable.length - 10} more)` : ""
    console.log(
      `SUMMARY|fail|secret scan could not scan ${unscannable.length} candidate(s) (${mode}): ${shown}${more}; a credential there would pass unseen, fail closed`
    )
    return 2
  }

  // R9 P2-48: a zero-scan PASS proves nothing — binary-only or all-empty
  // candidate sets must fail closed exactly like the empty-enumeration case.
  if (scanned === 0) {
    console.log(`SUMMARY|fail|secret scan read 0 scannable files under ${root} (${mode}, ${candidates.length} candidate(s)); nothing is proven clean, fail closed`)
    return 2
  }

  const tail =
    skippedBinary + skippedTooLarge > 0
      ? ` [${skippedBinary} binary, ${skippedTooLarge} oversized files skipped]`
      : ""

  if (hits.length === 0) {
    console.log(`SUMMARY|pass|${mode} mode: ${scanned} files scanned, 0 credential-shaped hits${tail}`)
    return 0
  }

  for (const hit of hits.slice(0, MAX_HITS_SHOWN)) {
    console.log(`HIT|${hit.file}:${hit.line}|${hit.rule}|${hit.excerpt}`)
  }
  if (hits.length > MAX_HITS_SHOWN) {
    console.log(`HIT|...|more-findings|${hits.length - MAX_HITS_SHOWN} further finding(s) suppressed from this output`)
  }
  console.log(
    `SUMMARY|fail|${mode} mode: ${scanned} files scanned, ${hits.length} credential-shaped hit(s)${tail}. Remove the credential from the tracked tree (and git history), rotate it, and reference it via secrets/environment instead of a literal.`,
  )
  return 1
}

if (import.meta.main) {
  let code = 2
  try {
    code = await main(process.argv.slice(2))
  } catch (e) {
    console.log(
      `SUMMARY|fail|the secret scanner crashed (${String((e as Error)?.message ?? e)}): nothing was proven clean, fail closed`,
    )
    code = 2
  }
  process.exit(code)
}
