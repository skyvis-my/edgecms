import { existsSync, mkdirSync, rmSync, cpSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)))
const repoTemplateDir = resolve(packageDir, '..', '..', 'templates', 'starter')
const bundledTemplateDir = resolve(packageDir, 'templates', 'starter')

if (!existsSync(repoTemplateDir)) {
  throw new Error(`Missing starter template source: ${repoTemplateDir}`)
}

rmSync(bundledTemplateDir, { recursive: true, force: true })
mkdirSync(dirname(bundledTemplateDir), { recursive: true })
cpSync(repoTemplateDir, bundledTemplateDir, { recursive: true })
