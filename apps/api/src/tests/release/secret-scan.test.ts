import { afterEach, describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

/**
 * Unit tests for scripts/secret-scan.ts, the scanner behind the
 * "secret scan: no committed credentials in git-tracked files" step of
 * scripts/check-release-readiness.sh (lane Q-2).
 *
 * Non-vacuity discipline: every planted credential is assembled at RUNTIME
 * from string fragments, so this source file never contains a contiguous
 * credential-shaped string (the scanner would otherwise flag its own test
 * once committed), and the fixture files are written into os.tmpdir() —
 * never into the repository. The suite asserts BOTH directions: a planted
 * fake-looking secret is detected, and placeholder forms pass.
 */

// apps/api/src/tests/release -> repo root (5 levels up).
const REPO_ROOT = path.resolve(import.meta.dir, '..', '..', '..', '..', '..')
const SCANNER = path.join(REPO_ROOT, 'scripts', 'secret-scan.ts')
const GATE = path.join(REPO_ROOT, 'scripts', 'check-release-readiness.sh')

// Planted fixtures, fragment-assembled (see note above).
const LEAK40 = ['Kf7q', 'Zx2m', 'Lb9R', 'd4Ts', 'Ng8Y', 'h3Jv', '6Wc1', 'Qp5r', 'Tz0e', 'mK4b'].join('') // 40 chars
const CF32 = ['A1b2', 'C3d4', 'E5f6', 'G7h8', 'I9j0', 'K1l2', 'M3n4', 'O5p6'].join('') // 32 chars, letters+digits
const AKIA = 'AKIA' + 'JQ6ME7XBRZ4YVU2K' // AKIA + 16 uppercase alphanumerics
const GHP = 'ghp_' + 'Kf7qZx2mLb9Rd4TsNg8Yh3Jv6Wc1Qp5rTz0e' // ghp_ + 36
const PAT = 'github_pat_' + '11B2fC4dE6gH8jK0mN2pQ4rS' // github_pat_ + 24
const XOX = 'xoxb-' + 'T1z2A3s4B5c6D7e8F9g0H'
const STRIPE = 'sk_live_' + '4aB7cD0eF2gH5iJ8kL1mN3p'

const createdRoots: string[] = []

afterEach(async () => {
  await Promise.all(createdRoots.splice(0).map((root) => rm(root, { force: true, recursive: true })))
})

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'edgecms-secret-scan-'))
  createdRoots.push(root)
  return root
}

async function put(root: string, rel: string, contents: string): Promise<void> {
  const target = path.join(root, rel)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, contents)
}

async function runScanner(args: string[]) {
  const proc = Bun.spawn(['bun', SCANNER, ...args], { stdout: 'pipe', stderr: 'pipe' })
  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const exitCode = await proc.exited
  return { exitCode, stdout, stderr }
}

/** Scan an explicit NUL-separated file list (no git needed) inside a temp root. */
async function scanList(root: string, rels: string[], contents: Record<string, string>) {
  for (const rel of rels) await put(root, rel, contents[rel] ?? '')
  const list = path.join(root, '.q2-file-list')
  await writeFile(list, rels.map((r) => r + '\0').join(''))
  return runScanner([root, '--files-from', list])
}

async function runGitInit(root: string) {
  const proc = Bun.spawnSync(['git', 'init', '-q', root], { stdout: 'pipe', stderr: 'pipe' })
  expect(proc.exitCode).toBe(0)
  const add = Bun.spawnSync(['git', '-C', root, 'add', '-A'], { stdout: 'pipe', stderr: 'pipe' })
  expect(add.exitCode).toBe(0)
}

async function runGate(root: string, env?: Record<string, string>) {
  const proc = Bun.spawn(['/bin/bash', GATE, root], {
    cwd: REPO_ROOT,
    env: env ?? { ...process.env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const exitCode = await proc.exited
  return { exitCode, stdout, stderr }
}

async function minimalPackageJson(root: string) {
  await put(root, 'package.json', JSON.stringify({ name: 'edgecms', version: '0.1.0', scripts: {} }, null, 2))
}

describe('secret-scan.ts detects planted credentials (non-vacuous)', () => {
  it('flags a PEM private key header even when the surrounding text looks like a fixture', async () => {
    const root = await makeRoot()
    // Header assembled at runtime; this source line is never a contiguous
    // BEGIN..PRIVATE KEY sequence.
    const pemHeader = ['-----BEGIN', ' RSA PRIVATE KEY-----'].join('')
    const { exitCode, stdout } = await scanList(root, ['certs/deploy-key.pem'], {
      'certs/deploy-key.pem': `# example rotation notes\n${pemHeader}\nMIIEpAIBAAKCAQ${LEAK40}\n-----END${' RSA PRIVATE KEY-----'}\n`,
    })
    expect(exitCode).toBe(1)
    expect(stdout).toContain('HIT|certs/deploy-key.pem:2|PEM-private-key|')
    expect(stdout).toMatch(/SUMMARY\|fail\|.*1 credential-shaped hit/)
  })

  it('flags a 40-char random base64 BETTER_AUTH_SECRET even under a tests/ path', async () => {
    const root = await makeRoot()
    const rel = 'apps/api/src/tests/unit/worker-loader.test.ts'
    const { exitCode, stdout } = await scanList(root, [rel], {
      [rel]: `export const env = { BETTER_AUTH_SECRET: "${LEAK40}" } as const\n`,
    })
    expect(exitCode).toBe(1)
    expect(stdout).toContain(`HIT|${rel}:1|assigned-secret|`)
    expect(stdout).toContain('Kf7q…')
    expect(stdout).toContain('…mK4b')
    // Placeholder words are exempt; a random-looking literal is NOT, even in
    // what is clearly a test directory (no path exemptions exist).
    expect(stdout).not.toContain(LEAK40)
  })

  it('flags AWS access key ids, GitHub tokens and personal access tokens', async () => {
    const root = await makeRoot()
    const files: Record<string, string> = {
      'aws/creds.env': `AWS_ID=${AKIA}\n`,
      'github/cli.txt': `token ${GHP}\n`,
      'github/pat.txt': `token ${PAT}\n`,
    }
    const { exitCode, stdout } = await scanList(root, Object.keys(files), files)
    expect(exitCode).toBe(1)
    expect(stdout).toContain('HIT|aws/creds.env:1|aws-access-key-id|AKIA…')
    expect(stdout).toContain('HIT|github/cli.txt:1|github-token|ghp_…')
    expect(stdout).toContain('HIT|github/pat.txt:1|github-pat|')
    expect(stdout).not.toContain(AKIA)
    expect(stdout).not.toContain(GHP)
    expect(stdout).not.toContain(PAT)
  })

  it('flags CF_API_TOKEN literals and other *_TOKEN keys holding 32-char base64url values', async () => {
    const root = await makeRoot()
    const rel = 'wrangler/vars.env'
    const { exitCode, stdout } = await scanList(root, [rel], {
      [rel]: `CF_API_TOKEN=${CF32}\nGCP_SYNC_TOKEN: '${CF32}'\n`,
    })
    expect(exitCode).toBe(1)
    expect(stdout).toContain(`HIT|${rel}:1|assigned-api-token|`)
    expect(stdout).toContain(`HIT|${rel}:2|token-named-32char-literal|`)
    expect(stdout).not.toContain(CF32)
  })

  it('flags Slack tokens and Stripe live keys', async () => {
    const root = await makeRoot()
    const files: Record<string, string> = {
      'integrations.env': `SLACK_BOT_TOKEN=${XOX}\nSTRIPE_KEY=${STRIPE}\n`,
    }
    const { exitCode, stdout } = await scanList(root, Object.keys(files), files)
    expect(exitCode).toBe(1)
    expect(stdout).toContain('slack-token|')
    expect(stdout).toContain('stripe-live-key|')
    expect(stdout).not.toContain(XOX)
    expect(stdout).not.toContain(STRIPE)
  })
})

describe('secret-scan.ts placeholder classification (no false positives on fixtures/templates)', () => {
  it('accepts documented placeholder forms and short/empty/unquoted values', async () => {
    const root = await makeRoot()
    const envRel = 'templates/.env.example'
    const codeRel = 'src/runtime/bootstrap.ts'
    const yamlRel = '.github/workflows/deploy.yml'
    const files: Record<string, string> = {
      [envRel]: [
        `E2E_ADMIN_PASSWORD=<your-admin-password-here-123456>`,
        `DEPLOY_API_TOKEN=\${DEPLOY_TOKEN_FROM_ENV}`,
        `HOOK_CLIENT_SECRET=`,
        `PREVIEW_SECRET=xxxxxxxxxxxxxxxxxxxxxxxx`,
        `JWT_HS256_SECRET=test-secret-at-least-32-characters`,
        `BOOTSTRAP_PASSWORD=changeme-totally-invalid-000`,
        `AWS_ID=AKIAIOSFODNN7EXAMPLE`,
        `GH_README_TOKEN=ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`,
        `QA_PASSWORD=short12`,
        `NOTIFY_CLIENT_SECRET=dummy-placeholder-value`,
        `SMTP_PASSWORD=sample-value-for-docs-only`,
      ].join('\n') + '\n',
      [codeRel]: [
        `const APP_SECRET = process.env.APP_SECRET_FALLBACK_LONG_NAME`,
        `const CF_API_TOKEN = getSecret('CF_API_TOKEN_NAME_FROM_VAULT')`,
        `const APP_PASSWORD = 'aB3d' + 'eF5g' + 'hI7j' + 'kL9m' + 'nO2p'`,
        `const JWT_HS256_SECRET: string = config.jwt`,
        `const DB_PASSWORD = 'test-secret-at-least-32-characters'`,
      ].join('\n') + '\n',
      [yamlRel]: [
        `jobs:`,
        `  deploy:`,
        `    steps:`,
        `      - run: echo hi`,
        `        env:`,
        `          CLOUDFLARE_API_TOKEN: \${{ secrets.CLOUDFLARE_API_TOKEN }}`,
        `          GITHUB_TOKEN: \${{ github.token }}`,
      ].join('\n') + '\n',
    }
    const { exitCode, stdout } = await scanList(root, Object.keys(files), files)
    expect({ exitCode, stdout }).toEqual({
      exitCode: 0,
      stdout: expect.stringContaining('SUMMARY|pass|explicit-list mode:'),
    })
    expect(stdout).not.toContain('HIT|')
  })
})

describe('secret-scan.ts fail-closed contract', () => {
  it('fails when an explicit file list contains no scannable files', async () => {
    const root = await makeRoot()
    const list = path.join(root, 'empty-list')
    await writeFile(list, '')
    const { exitCode, stdout } = await runScanner([root, '--files-from', list])
    expect(exitCode).toBe(2)
    expect(stdout).toMatch(/SUMMARY\|fail\|.*0 scannable files/)
    expect(stdout).not.toMatch(/SUMMARY\|pass\|/)
  })

  it('fails when the --files-from list cannot be read (no silent pass on scanner errors)', async () => {
    const root = await makeRoot()
    const { exitCode, stdout } = await runScanner([root, '--files-from', path.join(root, 'definitely-missing')])
    expect(exitCode).toBe(2)
    expect(stdout).toMatch(/SUMMARY\|fail\|.*could not be read/)
  })

  it('fails when the git repository tracks zero files', async () => {
    const root = await makeRoot()
    await runGitInit(root)
    const { exitCode, stdout } = await runScanner([root])
    expect(exitCode).toBe(2)
    expect(stdout).toMatch(/SUMMARY\|fail\|.*tracks zero files/)
  })

  it('surfaces an explicit fallback mode (never a silent pass) when root is not a git repo', async () => {
    const root = await makeRoot()
    const rel = 'deploy.env'
    const { exitCode, stdout } = await runScanner([root])
    // Nothing to enumerate beyond an empty directory: fail closed.
    expect(exitCode).toBe(2)
    expect(stdout).toContain('MODE|working-tree-fallback')
    // With real content the fallback still runs the detection rules.
    await put(root, rel, `CF_API_TOKEN=${CF32}\n`)
    const second = await runScanner([root])
    expect(second.exitCode).toBe(1)
    expect(second.stdout).toContain('MODE|working-tree-fallback')
    expect(second.stdout).toContain(`HIT|${rel}:1|assigned-api-token|`)
  })

  it('excludes node_modules, dist, coverage and .cloudflare even from an explicit list', async () => {
    const root = await makeRoot()
    const rels = ['node_modules/pkg/leak.env', 'dist/leak.env', 'coverage/leak.env', '.cloudflare/leak.env', '.git/leak.env']
    const contents: Record<string, string> = Object.fromEntries(rels.map((r) => [r, `CF_API_TOKEN=${CF32}\n`]))
    const { exitCode, stdout } = await scanList(root, rels, contents)
    expect(exitCode).toBe(2)
    expect(stdout).toMatch(/SUMMARY\|fail\|.*0 scannable files/)
    expect(stdout).not.toContain('HIT|')
  })
})

describe('secret-scan.ts against the real repository', () => {
  it('scans the git-tracked tree of this repo clean (the release gate stays green without exemptions)', async () => {
    const { exitCode, stdout, stderr } = await runScanner([REPO_ROOT])
    expect({ exitCode, stderr, mode: stdout.includes('MODE|git-tracked') }).toEqual({
      exitCode: 0,
      stderr: '',
      mode: true,
    })
    expect(stdout).toMatch(/SUMMARY\|pass\|git-tracked mode: \d+ files scanned, 0 credential-shaped hits/)
  }, 120_000)
})

describe('check-release-readiness.sh secret scan step', () => {
  const SECRET_LABEL = '[FAIL] secret scan: no committed credentials in git-tracked files'
  const SECRET_PASS = '[PASS] secret scan: no committed credentials in git-tracked files'

  it('fails the release gate when a tracked file carries a credential, with masked excerpts only', async () => {
    const root = await makeRoot()
    await minimalPackageJson(root)
    await put(root, 'infra/deploy.env', `CF_API_TOKEN=${CF32}\n`)
    await runGitInit(root)

    const { exitCode, stdout } = await runGate(root)
    expect(exitCode).toBe(1)
    expect(stdout).toContain(SECRET_LABEL)
    expect(stdout).toContain('infra/deploy.env:1')
    expect(stdout).toContain('assigned-api-token')
    // The gate output itself must never contain the full credential.
    expect(stdout).not.toContain(CF32)
  })

  it('passes the secret step on a clean tracked tree while other gate checks still run', async () => {
    const root = await makeRoot()
    await minimalPackageJson(root)
    await put(root, 'docs/deploy.md', 'Set `CF_API_TOKEN: ${{ secrets.CF_API_TOKEN }}` in the environment.\n')
    await runGitInit(root)

    const { exitCode, stdout } = await runGate(root)
    // exitCode is 1 because the fixture is missing the rest of the release
    // surface (wrangler.toml, workflows, ...); what this test pins is that
    // the SECRET step itself passes and every pre-existing check still fires.
    expect(exitCode).toBe(1)
    expect(stdout).toContain(SECRET_PASS)
    expect(stdout).not.toContain(SECRET_LABEL)
    expect(stdout).toContain('[FAIL] apps/api/wrangler.toml exists')
    expect(stdout).toContain('[FAIL] CHANGELOG.md exists')
    expect(stdout).toMatch(/Release readiness: NO-GO/)
  })

  it('warns (never silently passes) when the release root is not a git repository', async () => {
    const root = await makeRoot()
    await minimalPackageJson(root)
    await put(root, 'README.md', '# edgecms\n')

    const { stdout } = await runGate(root)
    expect(stdout).toContain('[WARN] secret scan: no committed credentials in git-tracked files: git-tracked enumeration unavailable')
    expect(stdout).toContain(SECRET_PASS)
  })

  it('fails closed when the bun runtime is unavailable', async () => {
    const root = await makeRoot()
    await minimalPackageJson(root)
    await runGitInit(root)

    const { exitCode, stdout } = await runGate(root, { PATH: '/usr/bin:/bin' })
    expect(exitCode).toBe(1)
    expect(stdout).toContain('[FAIL] bun runtime available')
    expect(stdout).toContain(SECRET_LABEL)
    expect(stdout).toContain('bun runtime unavailable')
    expect(stdout).not.toContain(SECRET_PASS)
  })
})
