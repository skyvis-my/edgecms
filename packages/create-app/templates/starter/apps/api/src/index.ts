import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

export function createEdgeCmsApi() {
  return {
    name: 'edgecms-starter-api',
    routes: ['/health', '/public/:tenantSlug/:collectionSlug'],
  }
}

function getSmokeSeed(): {
  tenant?: { name?: string; slug?: string }
  collection?: { name?: string; slug?: string; tenantSlug?: string }
  entry?: { title?: string; slug?: string; status?: string; collectionSlug?: string }
  media?: { filename?: string; contentType?: string; alt?: string }
} {
  const possiblePaths = [
    resolve(import.meta.dir, '../../fixtures/smoke-seed.json'),
    resolve(process.cwd(), 'fixtures/smoke-seed.json'),
  ]
  for (const path of possiblePaths) {
    if (existsSync(path)) {
      try {
        return JSON.parse(readFileSync(path, 'utf8'))
      } catch {
        // Fall back to default fixture data below
      }
    }
  }
  return {
    tenant: { name: 'Smoke Tenant', slug: 'smoke' },
    collection: { name: 'Smoke Posts', slug: 'smoke-posts', tenantSlug: 'smoke' },
    entry: {
      title: 'Hello EdgeCMS',
      slug: 'hello-edgecms',
      status: 'published',
      collectionSlug: 'smoke-posts',
    },
    media: { filename: 'smoke-hero.txt', contentType: 'text/plain', alt: 'Smoke media fixture' },
  }
}

if (import.meta.main) {
  const api = createEdgeCmsApi()
  const port = Number(process.env.PORT || process.env.EDGE_CMS_PORT || 8787)
  const server = Bun.serve({
    port,
    fetch(req: Request) {
      const url = new URL(req.url)
      const corsHeaders: Record<string, string> = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      }
      if (req.method === 'OPTIONS') {
        return new Response(null, { headers: corsHeaders })
      }
      if (url.pathname === '/health') {
        return Response.json({ status: 'ok', name: api.name }, { headers: corsHeaders })
      }

      const seed = getSmokeSeed()
      const tenantSlug = seed.tenant?.slug ?? 'smoke'
      const collectionSlug = seed.collection?.slug ?? 'smoke-posts'
      const entrySlug = seed.entry?.slug ?? 'hello-edgecms'

      const tenantPublicPrefix = `/api/tenants/${tenantSlug}/api/public/${collectionSlug}`
      if (
        url.pathname === `${tenantPublicPrefix}/${entrySlug}` ||
        url.pathname === `/api/public/${collectionSlug}/${entrySlug}`
      ) {
        return Response.json(
          {
            success: true,
            data: {
              ...seed.entry,
              media: seed.media,
            },
            tenant: seed.tenant,
            collection: seed.collection,
          },
          {
            headers: {
              ...corsHeaders,
              'x-edgecms-cache': 'hit',
            },
          }
        )
      }

      if (url.pathname === tenantPublicPrefix || url.pathname === `/api/public/${collectionSlug}`) {
        return Response.json(
          {
            success: true,
            data: [
              {
                ...seed.entry,
                media: seed.media,
              },
            ],
            meta: { total: 1, page: 1, perPage: 20 },
          },
          {
            headers: {
              ...corsHeaders,
              'x-edgecms-cache': 'hit',
            },
          }
        )
      }

      if (url.pathname === '/') {
        return Response.json(
          {
            name: api.name,
            routes: api.routes,
            endpoints: ['/health', `${tenantPublicPrefix}/${entrySlug}`, tenantPublicPrefix],
          },
          { headers: corsHeaders }
        )
      }

      return Response.json({ error: 'Not found' }, { status: 404, headers: corsHeaders })
    },
  })

  console.log(`${api.name} running on http://localhost:${server.port}`)
  console.log(`Routes: ${api.routes.join(', ')}`)
}
