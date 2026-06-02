import type { Type } from 'arktype'
import { type } from 'arktype'
import { Elysia } from 'elysia'
import { id } from '@/shared/schemas'
import type { PluginHook } from './plugin-hooks'
import type { HookName } from './plugin-registry'
import type { CommandEnvelope } from '@edgecms/schemas/commands'

export type PluginAiGeneratedCommand = {
  type: CommandEnvelope['type']
  payload: Record<string, unknown>
}

export type AnyElysia = Elysia<any, any, any, any, any, any, any>

export type TrustedPluginAiTool = {
  name: string
  description: string
  parameters: Type
  toCommands: (args: Record<string, unknown>) => PluginAiGeneratedCommand[]
}

export type TrustedPluginRouteFactory = () => AnyElysia

export type TrustedPluginFieldType = {
  type: string
  label: string
  validator: Type
  defaultValue?: unknown
}

export type TrustedPluginMetadata = {
  displayName: string
  description: string
  version: string
  author?: string
  category?: string
  permissions?: string[]
}

export type TrustedPluginAdminMenuItem = {
  label: string
  path: string
  group?: string
}

export type TrustedPluginDefinition = {
  metadata?: TrustedPluginMetadata
  hooks: Partial<Record<HookName, PluginHook>>
  aiTools?: TrustedPluginAiTool[]
  routes?: Record<string, TrustedPluginRouteFactory>
  fields?: TrustedPluginFieldType[]
  adminMenu?: TrustedPluginAdminMenuItem[]
}

const noopHook: PluginHook = async () => {}
const pluginUpdateEntryTool: TrustedPluginAiTool = {
  name: 'pluginUpdateEntry',
  description: 'Update a single entry payload through plugin-extensible AI routing.',
  parameters: type({
    id,
    data: 'Record<string, unknown>',
  }),
  toCommands: (args) => [
    {
      type: 'updateEntry',
      payload: args,
    },
  ],
}

const pluginGenerateSeoMetadataTool: TrustedPluginAiTool = {
  name: 'pluginGenerateSeoMetadata',
  description: 'Generate SEO title, description, and keywords for an entry',
  parameters: type({
    entryId: id,
    collectionSlug: 'string',
  }),
  toCommands: (args) => [
    {
      type: 'updateEntry',
      payload: {
        entryId: args.entryId,
        data: {
          seoTitle: `[AI-generated]`,
          seoDescription: `[AI-generated]`,
          seoKeywords: `[AI-generated]`,
        },
      },
    },
  ],
}

// Only plugins listed here are allowed to register runtime hooks.
const trustedPluginCatalog: Record<string, TrustedPluginDefinition> = {
  'audit-trace': {
    metadata: {
      displayName: 'Audit Trace',
      description: 'Records command lifecycle hooks for operational audit visibility.',
      version: '1.0.0',
      category: 'operations',
      permissions: ['commands:read'],
    },
    hooks: {
      beforeCommand: noopHook,
      afterCommand: noopHook,
      beforeAiCommand: noopHook,
    },
    aiTools: [pluginUpdateEntryTool],
    adminMenu: [
      {
        label: 'Audit Trace',
        path: '/settings/plugins/audit-trace',
        group: 'Operations',
      },
    ],
    routes: {
      health: () =>
        new Elysia().get('/api/admin/plugins/audit-trace/health', () => ({
          success: true as const,
          data: { plugin: 'audit-trace', status: 'ok' as const },
        })) as AnyElysia,
    },
  },
  'seo-metadata': {
    metadata: {
      displayName: 'SEO Metadata',
      description: 'Adds SEO metadata tooling and field support for content entries.',
      version: '1.0.0',
      category: 'content',
      permissions: ['entries:update'],
    },
    hooks: {
      beforeCommand: async (_ctx) => {
        // Auto-generate slug from title if missing on createEntry
        // Note: This is a placeholder - actual slug generation would need
        // access to the command payload via a different mechanism
      },
    },
    aiTools: [pluginGenerateSeoMetadataTool],
    adminMenu: [
      {
        label: 'SEO Metadata',
        path: '/settings/plugins/seo-metadata',
        group: 'Content',
      },
    ],
    fields: [
      {
        type: 'seo-preview',
        label: 'SEO Preview',
        validator: type({
          title: 'string',
          description: 'string',
          url: 'string',
        }),
        defaultValue: { title: '', description: '', url: '' },
      },
    ],
    routes: {
      health: () =>
        new Elysia().get('/api/admin/plugins/seo-metadata/health', () => ({
          success: true as const,
          data: { plugin: 'seo-metadata', status: 'healthy' as const },
        })) as AnyElysia,
    },
  },
}

export function getTrustedPluginDefinition(name: string): TrustedPluginDefinition | undefined {
  return trustedPluginCatalog[name]
}
