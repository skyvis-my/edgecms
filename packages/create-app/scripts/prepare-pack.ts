import { existsSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { copyTemplate } from '../src/index'

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)))
const repoTemplateDir = resolve(packageDir, '..', '..', 'templates', 'starter')
const packedTemplateDir = resolve(packageDir, 'dist', 'templates', 'starter')
const legacyTemplateDir = resolve(packageDir, 'templates', 'starter')

if (!existsSync(repoTemplateDir)) {
  throw new Error(`Missing starter template source: ${repoTemplateDir}`)
}

// getTemplateDir only reads the root tree (workspace) or dist/ (tarball). A copy left at the
// old location would be invisible to the resolver, which is how the snapshot drifted before.
if (existsSync(legacyTemplateDir)) {
  throw new Error(
    `Stale starter snapshot found: ${legacyTemplateDir}. Remove it; the packed copy is generated under dist/.`,
  )
}

rmSync(packedTemplateDir, { recursive: true, force: true })
copyTemplate(repoTemplateDir, packedTemplateDir)
