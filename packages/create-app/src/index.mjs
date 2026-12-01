#!/usr/bin/env node
// Published CLI entry point for `create-edgecms-app`.
//
// This file must run on a plain Node install: `npm create edgecms-app` executes the
// manifest `bin` target through its shebang on machines that do not have Bun, so this
// entry deliberately uses only Node LTS primitives and no TypeScript syntax. The
// Bun-based implementation lives in src/index.ts; packages/create-app/scripts/check-package.ts
// runs THIS file under `env -i` with a PATH that lacks bun and byte-compares its output
// against the src/ implementation, so the two cannot drift silently.

import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const helpText = `create-edgecms-app

Usage:
  create-edgecms-app <target-dir> [--template starter] [--force]

Options:
  --template <name>  Template to generate. Only "starter" is supported.
  --force            Overwrite files in an existing non-empty target directory.
  -h, --help         Show this help message.
`

const requiredStarterEnv = {
  EDGE_CMS_URL: 'http://localhost:8787',
  EDGE_CMS_ADMIN_URL: 'http://localhost:5173',
  EDGE_CMS_TENANT: 'smoke',
  EDGE_CMS_COLLECTION: 'smoke-posts',
}

export function parseArgs(args) {
  const options = {
    force: false,
    help: false,
    template: 'starter',
  }

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]

    if (arg === '-h' || arg === '--help') {
      options.help = true
      continue
    }

    if (arg === '--force') {
      options.force = true
      continue
    }

    if (arg === '--template') {
      const next = args[index + 1]
      if (!next) {
        throw new Error('Missing value for --template.')
      }
      options.template = next
      index += 1
      continue
    }

    if (arg.startsWith('--template=')) {
      options.template = arg.slice('--template='.length)
      continue
    }

    if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`)
    }

    if (options.targetDir) {
      throw new Error(`Unexpected argument: ${arg}`)
    }

    options.targetDir = arg
  }

  return options
}

export function getTemplateDir(templateName) {
  if (templateName !== 'starter') {
    throw new Error(`Unknown template "${templateName}". Available templates: starter.`)
  }

  const packageDir = dirname(dirname(fileURLToPath(import.meta.url)))
  const bundledTemplateDir = resolve(packageDir, 'dist', 'templates', templateName)
  const workspaceTemplateDir = resolve(packageDir, '..', '..', 'templates', templateName)

  if (isWorkspaceCheckout(packageDir) && existsSync(workspaceTemplateDir)) {
    return workspaceTemplateDir
  }

  if (existsSync(bundledTemplateDir)) {
    return bundledTemplateDir
  }

  throw new Error(
    `Starter template not found. Looked in ${workspaceTemplateDir} and ${bundledTemplateDir}.`,
  )
}

// Same guard as src/index.ts: a packed tarball installs at <consumer>/node_modules/<name>,
// where dist/templates/ is the only valid source; only the workspace layout may read the
// root templates/ tree.
function isWorkspaceCheckout(packageDir) {
  return (
    basename(dirname(packageDir)) === 'packages' &&
    existsSync(resolve(packageDir, '..', '..', 'package.json'))
  )
}

export function assertCanWriteTarget(targetDir, force) {
  if (!existsSync(targetDir)) {
    return
  }

  const entries = readdirSync(targetDir)
  if (entries.length > 0 && !force) {
    throw new Error(`Target directory exists and is not empty: ${targetDir}. Use --force to overwrite.`)
  }
}

export function copyTemplate(sourceDir, targetDir) {
  mkdirSync(targetDir, { recursive: true })

  for (const entry of readdirSync(sourceDir)) {
    const sourcePath = join(sourceDir, entry)
    const targetPath = join(targetDir, entry)
    const stat = statSync(sourcePath)

    if (stat.isDirectory()) {
      copyTemplate(sourcePath, targetPath)
      continue
    }

    // COPYFILE_FICLONE grants no extra rights over a plain copy and stays inside
    // node:fs, which keeps this entry free of any runtime beyond Node itself.
    copyFileSync(sourcePath, targetPath, constants.COPYFILE_FICLONE)
  }
}

export function validateStarterEnvExample(content) {
  for (const [key, expectedValue] of Object.entries(requiredStarterEnv)) {
    const match = content.match(new RegExp(`^${key}=(.*)$`, 'm'))
    if (!match) {
      throw new Error(`Starter env preflight failed: missing ${key}.`)
    }

    const value = (match[1] ?? '').trim()
    if (!value) {
      throw new Error(`Starter env preflight failed: ${key} is empty. Expected ${expectedValue}.`)
    }
  }
}

export function runCreateApp(args, cwd = process.cwd()) {
  const options = parseArgs(args)

  if (options.help) {
    return helpText
  }

  if (!options.targetDir) {
    throw new Error('Missing target directory. Run create-edgecms-app --help for usage.')
  }

  const targetDir = resolve(cwd, options.targetDir)
  const templateDir = getTemplateDir(options.template)

  assertCanWriteTarget(targetDir, options.force)
  copyTemplate(templateDir, targetDir)
  validateStarterEnvExample(readFileSync(join(targetDir, '.env.example'), 'utf8'))

  return `Created EdgeCMS starter app in ${targetDir}

Next steps:
  cd ${options.targetDir}
  bun install
  bun run validate
`
}

// Direct execution (npm bin symlink, `node .../index.mjs`). Importing this module —
// which is what the Bun implementation does below — never enters this branch.
// Comparison is realpath-based: npm links bins as symlinks and macOS /tmp is itself
// a symlink, so raw argv[1] strings are not comparable to import.meta.url.
function invokedDirectly() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return pathToFileURL(realpathSync(resolve(entry))).href === import.meta.url
  } catch {
    return false
  }
}

async function runCli() {
  const argv = process.argv.slice(2)

  // Node >= 23 refuses to type-strip .ts sources under node_modules, so a bun-only
  // delegation from an installed consumer can never succeed. Detect the install
  // layout instead of spawning: inside <consumer>/node_modules/<name>, run the
  // self-contained logic in this file. In the workspace layout (<root>/packages/*),
  // delegate to the canonical TypeScript entry under bun when bun exists, keeping
  // one source of truth for developers; otherwise fall through to local execution.
  const moduleDir = dirname(fileURLToPath(import.meta.url))
  const underNodeModules = basename(dirname(moduleDir)) === 'node_modules' ||
    basename(dirname(dirname(moduleDir))) === 'node_modules'
  const tsEntry = join(moduleDir, 'index.ts')

  if (!underNodeModules && existsSync(tsEntry)) {
    const rerun = spawnSync('bun', [tsEntry, ...argv], { encoding: 'utf8' })
    if (!rerun.error) {
      if (rerun.status === 0) {
        process.stdout.write(rerun.stdout)
        return
      }
      process.stderr.write((rerun.stderr || rerun.stdout || '').trimEnd() + '\n')
      process.exit(rerun.status ?? 1)
    }
    if (rerun.error.code !== 'ENOENT') {
      process.stderr.write(`${String(rerun.error)}\n`)
      process.exit(1)
    }
    // ENOENT (no bun on PATH): fall through and execute locally.
  }

  try {
    process.stdout.write(runCreateApp(argv))
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}

if (invokedDirectly()) {
  await runCli()
} else if (typeof globalThis.Bun !== 'undefined') {
  // Executed by Bun via src/index.ts (which re-exports every helper above). Run the
  // canonical main guard there so `bun src/index.ts` keeps working unchanged.
  await import('./index.ts')
}
