import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'bun:test'
import { copyTemplate, getTemplateDir } from './index'

/**
 * Regression cover for the defect that made `npm create edgecms-app` ship a project that could
 * neither typecheck nor run: templates/starter/apps/admin/src/index.ts imported
 * `sanitizeHtmlString` from `@edgecms/client`, a still-`private` workspace package the registry
 * does not carry. Inside this repository the import can be masked by a root workspace symlink, so
 * every in-repo gate missed it; only a consumer outside the tree hit it.
 *
 * These tests therefore copy the template OUTSIDE the repository (`outsideRepo` below proves it)
 * and assert against that copy, so no workspace symlink can rescue module resolution.
 *
 * What this DOES prove, with no network and no `bun install`:
 *   - no template source contains an `@edgecms/*` import/export/require specifier, and no template
 *     manifest declares an `@edgecms/*` dependency;
 *   - the template's own tsconfig, run by the repository's pinned tsc, emits no
 *     "Cannot find module '@edgecms/...'" diagnostic for any real template file;
 *   - the copied admin entry resolves and executes under bun from outside the repo.
 *
 * What this does NOT prove: that `bun install` succeeds in the generated project, that the
 * template's remaining third-party imports resolve (its copy has no node_modules at all, so
 * non-`@edgecms` bare specifiers will legitimately error here and are not asserted on), or that
 * the published tarball matches the template -- that is `scripts/check-package.ts`'s job.
 *
 * Non-vacuity: the typecheck test injects a control file that DOES import `@edgecms/client` into
 * the same tsc program and requires its TS2307 diagnostic to be present. If the harness could not
 * detect the original defect, that assertion fails, so a green run is meaningful.
 */

const tempDirs: string[] = []
const CONTROL_FILE = '__control_edgecms_import__.ts'

function makeTempDir(): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'edgecms-starter-standalone-'))
  tempDirs.push(dir)
  return dir
}

function copyStarterOutsideRepo(targetRoot: string): string {
  const templateDir = getTemplateDir('starter')
  const copiedDir = join(targetRoot, 'starter')
  copyTemplate(templateDir, copiedDir)
  return copiedDir
}

/** The whole point of the harness: an in-repo copy would let the workspace symlink hide the bug. */
function assertOutsideRepo(dir: string, repoRoot: string): void {
  const real = realpathSync(dir)
  expect(relative(repoRoot, real).startsWith('..')).toBe(true)
}

function findPinnedTsc(): string {
  let dir = import.meta.dir
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = join(dir, 'node_modules', 'typescript', 'lib', 'tsc.js')
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error(
    'Could not locate node_modules/typescript/lib/tsc.js above packages/create-app. ' +
      'Run `bun install`; this test must fail loudly rather than skip and pass vacuously.',
  )
}

/**
 * Return a tsconfig path usable with no `bun install` in the copied tree.
 *
 * The template's own `apps/admin/tsconfig.json` sets `types: ["bun"]`, whose entry point only
 * exists after `bun install` fetches `@types/bun`. Without it tsc reports a config-level TS2688
 * and stops emitting per-file diagnostics, which would hide the TS2307 this test is looking for.
 * So the copy is written next to the original -- keeping every relative path (`include`,
 * `moduleResolution: "Bundler"` root behaviour, source layout) identical -- with `types` removed
 * and nothing else touched. Resolution semantics for `@edgecms/*` are unchanged by that removal.
 */
function standaloneTsconfig(adminDir: string): string {
  const originalPath = join(adminDir, 'tsconfig.json')
  const original = JSON.parse(readFileSync(originalPath, 'utf8')) as {
    compilerOptions?: Record<string, unknown>
    include?: string[]
    exclude?: string[]
  }

  const compilerOptions = { ...original.compilerOptions }
  delete compilerOptions.types
  delete compilerOptions.noEmit

  const derivedPath = join(adminDir, 'tsconfig.standalone-check.json')
  writeFileSync(
    derivedPath,
    `${JSON.stringify({ compilerOptions, include: original.include ?? ['src/**/*.ts'], exclude: original.exclude }, null, 2)}\n`,
  )
  return derivedPath
}

function listSourceFiles(dir: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) {
      found.push(...listSourceFiles(path))
      continue
    }
    if (/\.(?:ts|tsx|mts|cts|js|mjs|cjs|json)$/.test(entry)) found.push(path)
  }
  return found
}

const SPECIFIER_PATTERNS = [
  /\bfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]/g,
  /\bexport\s+\*\s+as\s+\w+\s+from\s*['"]([^'"]+)['"]/g,
]

function importedSpecifiers(source: string): string[] {
  const specifiers: string[] = []
  for (const pattern of SPECIFIER_PATTERNS) {
    for (const match of source.matchAll(pattern)) specifiers.push(match[1]!)
  }
  return specifiers
}

describe('starter template is standalone outside the monorepo', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('declares no @edgecms/* import specifier or manifest dependency in any template source', () => {
    const root = makeTempDir()
    const starter = copyStarterOutsideRepo(root)
    const files = listSourceFiles(starter)

    expect(files.length).toBeGreaterThan(0)

    const offenders: string[] = []
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      if (file.endsWith('.json')) {
        const manifest = JSON.parse(text) as {
          dependencies?: Record<string, string>
          devDependencies?: Record<string, string>
          peerDependencies?: Record<string, string>
          optionalDependencies?: Record<string, string>
        }
        for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const) {
          for (const name of Object.keys(manifest[field] ?? {})) {
            if (name.startsWith('@edgecms/')) {
              offenders.push(`${relative(starter, file)}: ${field}["${name}"]`)
            }
          }
        }
        continue
      }
      for (const specifier of importedSpecifiers(text)) {
        if (specifier.startsWith('@edgecms/')) {
          offenders.push(`${relative(starter, file)}: imports "${specifier}"`)
        }
      }
    }

    expect(offenders).toEqual([])
  })

  it('typechecks out-of-tree with no "Cannot find module @edgecms" error, and detects one when re-added (control)', () => {
    const root = makeTempDir()
    const starter = copyStarterOutsideRepo(root)
    const repoRoot = resolve(getTemplateDir('starter'), '..', '..', '..')
    assertOutsideRepo(starter, repoRoot)

    const tsc = findPinnedTsc()
    const controlPath = join(starter, 'apps', 'admin', 'src', CONTROL_FILE)
    writeFileSync(
      controlPath,
      "// Injected by template-standalone.test.ts. This is the original defect, restored on\n" +
        "// purpose: it must produce TS2307 out-of-tree, proving the assertion below can fail.\n" +
        "export { sanitizeHtmlString } from '@edgecms/client'\n",
    )

    const run = spawnSync(
      process.execPath,
      [tsc, '--noEmit', '--pretty', 'false', '-p', standaloneTsconfig(join(starter, 'apps', 'admin'))],
      { encoding: 'utf8', cwd: starter, timeout: 180_000 },
    )

    const output = `${run.stdout ?? ''}\n${run.stderr ?? ''}`
    // The control must be visible to tsc, otherwise the program ran over nothing.
    expect(output).toContain(CONTROL_FILE)

    const edgecmsErrors = output
      .split('\n')
      .filter((line) => /Cannot find module '@edgecms\//.test(line))

    // Non-vacuity: the defect IS detectable in this configuration.
    expect(edgecmsErrors.length).toBeGreaterThan(0)
    // Every such error must come from the injected control, never from a shipped template file.
    for (const line of edgecmsErrors) {
      expect(line).toContain(CONTROL_FILE)
    }

    rmSync(controlPath, { force: true })
  })

  it('runs the copied admin entry from outside the repo and renders the boot page', () => {
    const root = makeTempDir()
    const starter = copyStarterOutsideRepo(root)
    const repoRoot = resolve(getTemplateDir('starter'), '..', '..', '..')
    assertOutsideRepo(starter, repoRoot)

    const entry = join(starter, 'apps', 'admin', 'src', 'index.ts')
    const probe = join(root, 'probe.ts')
    writeFileSync(
      probe,
      `const mod = await import(${JSON.stringify(entry)})\n` +
        'const handler = mod.createAdminHandler(process.env.EDGE_CMS_URL)\n' +
        "const res = handler(new Request('http://localhost/'))\n" +
        "process.stdout.write(await res.text())\n",
    )

    const run = spawnSync(process.execPath, [probe], {
      encoding: 'utf8',
      cwd: starter,
      // Strip anything that could re-supply the package from the environment.
      env: { ...process.env, EDGE_CMS_URL: 'http://localhost:8787', NODE_PATH: '' },
      timeout: 120_000,
    })

    const output = `${run.stdout ?? ''}${run.stderr ?? ''}`
    expect(run.status).toBe(0)
    expect(output).not.toContain('Cannot find module')
    expect(output).toContain('EdgeCMS Starter Admin')
    expect(output).toContain('http://localhost:8787/health')
    // The interpolated origin must still be inert: no live handler or script sink.
    expect(output).not.toMatch(/<script/i)
    expect(output).not.toMatch(/\sonerror\s*=/i)
  })
})
