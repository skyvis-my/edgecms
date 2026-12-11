import path from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import { tanstackRouter } from '@tanstack/router-plugin/vite'
import react from '@vitejs/plugin-react-swc'
import { defineConfig } from 'vite'

function toChunkSafeName(packageName: string): string {
  return packageName.replace(/[^a-zA-Z0-9_-]/g, '_')
}

function getTopLevelPackageName(id: string): string | null {
  const cleanId = id.split('?')[0] ?? id
  const marker = `${path.sep}node_modules${path.sep}`
  const markerIndex = cleanId.lastIndexOf(marker)
  if (markerIndex === -1) return null

  const packagePath = cleanId.slice(markerIndex + marker.length)
  const segments = packagePath.split(path.sep)
  const first = segments[0]
  if (!first) return null

  if (first.startsWith('@')) {
    const second = segments[1]
    if (!second) return null
    return `${first}/${second}`
  }

  return first
}

const INLINE_VENDOR_PACKAGES = new Set([
  'seroval',
  'seroval-plugins',
  '@better-auth/utils',
  'goober',
  'detect-node-es',
])

interface VendorChunkRule {
  readonly chunk: string
  readonly exact?: readonly string[]
  readonly prefix?: readonly string[]
}

// Order is significant: the first matching rule wins, same as the original chain.
const VENDOR_CHUNK_RULES: readonly VendorChunkRule[] = [
  { chunk: 'react-vendor', exact: ['react', 'react-dom', 'scheduler'] },
  { chunk: 'tanstack-vendor', prefix: ['@tanstack/'] },
  { chunk: 'radix-vendor', prefix: ['@radix-ui/'] },
  { chunk: 'floating-vendor', prefix: ['@floating-ui/'] },
  { chunk: 'editor-vendor', prefix: ['prosemirror-', '@tiptap/'] },
  { chunk: 'zod-vendor', exact: ['zod'] },
  { chunk: 'form-vendor', exact: ['react-hook-form', '@sinclair/typebox'], prefix: ['@hookform/'] },
  { chunk: 'date-vendor', exact: ['date-fns', 'react-day-picker'], prefix: ['@date-fns/'] },
  { chunk: 'storage-vendor', exact: ['dexie'], prefix: ['dexie-'] },
  { chunk: 'css-vendor', exact: ['tailwind-merge', 'clsx', 'class-variance-authority'] },
  { chunk: 'sonner-vendor', exact: ['sonner'] },
  { chunk: 'icons-vendor', exact: ['lucide-react'] },
  { chunk: 'command-vendor', exact: ['cmdk'] },
  { chunk: 'otp-vendor', exact: ['input-otp'] },
  { chunk: 'auth-vendor', exact: ['better-auth'], prefix: ['@better-auth/'] },
]

function matchesVendorChunkRule(packageName: string, rule: VendorChunkRule): boolean {
  if (rule.exact?.includes(packageName) === true) return true
  return rule.prefix?.some((prefix) => packageName.startsWith(prefix)) === true
}

function resolveVendorChunk(packageName: string): string {
  for (const rule of VENDOR_CHUNK_RULES) {
    if (matchesVendorChunkRule(packageName, rule)) return rule.chunk
  }
  return `vendor-${toChunkSafeName(packageName)}`
}

export default defineConfig({
  plugins: [
    tanstackRouter({
      target: 'react',
      autoCodeSplitting: true,
      routeFileIgnorePattern: '\\.(test|spec)\\.(ts|tsx)$',
    }),
    react(),
    tailwindcss(),
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    proxy: {
      '/api': {
        target: process.env.EDGECMS_API_PROXY_TARGET ?? 'http://localhost:8787',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    assetsDir: 'assets',
    target: 'es2022',
    cssMinify: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const packageName = getTopLevelPackageName(id)
          if (!packageName || INLINE_VENDOR_PACKAGES.has(packageName)) return undefined
          return resolveVendorChunk(packageName)
        },
      },
    },
  },
  base: '/',
})
