import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const api = new URL('../api/', import.meta.url)
const { unstable_startWorker: startWorker } = createRequire(new URL('package.json', api))('wrangler')

// Keep D1, dev vars and the custom Worker build rooted in the API workspace.
const worker = await startWorker({
  config: fileURLToPath(new URL('wrangler.toml', api)),
  build: {
    custom: {
      workingDirectory: fileURLToPath(api),
      watch: [fileURLToPath(new URL('src', api))],
    },
  },
  bindings: { ENVIRONMENT: { type: 'plain_text', value: 'development' } },
  dev: { server: { hostname: '127.0.0.1', port: 0 }, watch: true, inspector: false },
})
try {
  const server = await createServer({
    base: '/cms/',
    server: {
      port: 8787,
      strictPort: true,
      // Preserve the browser host for auth cookies and callback URLs.
      proxy: { '/api': { target: (await worker.url).origin, changeOrigin: false, ws: true } },
    },
  })
  server.httpServer.once('close', () => worker.dispose())
  await server.listen()
  server.printUrls()
} catch (error) {
  await worker.dispose()
  throw error
}
