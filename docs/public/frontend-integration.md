# Frontend Integration

Frontend apps should consume EdgeCMS through public delivery routes, not admin routes.

Set these values in server-side env:

```bash
EDGE_CMS_URL=http://localhost:8787
EDGE_CMS_TENANT=smoke
```

## Plain Fetch

```ts
const tenantSlug = 'smoke'
const collectionSlug = 'smoke-posts'

const res = await fetch(
  `${EDGE_CMS_URL}/api/tenants/${tenantSlug}/api/public/${collectionSlug}?locale=en`,
)

if (!res.ok) {
  throw new Error(`EdgeCMS request failed: ${res.status}`)
}

const body = await res.json()
```

## Next.js

```ts
export async function getEdgeCmsEntries(collectionSlug: string) {
  const res = await fetch(
    `${process.env.EDGE_CMS_URL}/api/tenants/${process.env.EDGE_CMS_TENANT}/api/public/${collectionSlug}?locale=en`,
    {
      next: { tags: [`edgecms:collection:${collectionSlug}`, 'edgecms:locale:en'] },
    },
  )

  if (!res.ok) {
    throw new Error(`EdgeCMS request failed: ${res.status}`)
  }

  return res.json()
}
```

## Astro

```ts
const res = await fetch(
  `${import.meta.env.EDGE_CMS_URL}/api/tenants/${import.meta.env.EDGE_CMS_TENANT}/api/public/posts?locale=en`,
)
const posts = await res.json()
```

## Preview Mode

Preview mode should use a signed token or equivalent server-only secret. Do not expose admin credentials or preview secrets in browser bundles.

## Revalidation

Use webhook-driven revalidation after publish:

1. Author publishes entry.
2. EdgeCMS emits webhook or plugin hook.
3. Frontend app validates signature.
4. Frontend app revalidates route or cache tag.

### Next.js Revalidation Route

```ts
import { createHmac, timingSafeEqual } from 'node:crypto'
import { revalidatePath, revalidateTag } from 'next/cache'
import { NextResponse } from 'next/server'

function verifySignature(rawBody: string, signature: string, secret: string) {
  const expected = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`
  return signature.length === expected.length && timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
}

export async function POST(request: Request) {
  const rawBody = await request.text()
  const signature = request.headers.get('x-edgecms-signature') ?? ''

  if (!verifySignature(rawBody, signature, process.env.EDGECMS_WEBHOOK_SECRET!)) {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }

  const payload = JSON.parse(rawBody)
  for (const path of payload.data?.metadata?.revalidate?.paths ?? []) {
    revalidatePath(path)
  }
  for (const tag of payload.data?.metadata?.revalidate?.tags ?? []) {
    revalidateTag(`edgecms:${tag}`)
  }

  return NextResponse.json({ ok: true })
}
```

### Astro Revalidation Endpoint

```ts
import type { APIRoute } from 'astro'
import { createHmac, timingSafeEqual } from 'node:crypto'

export const POST: APIRoute = async ({ request, locals }) => {
  const rawBody = await request.text()
  const signature = request.headers.get('x-edgecms-signature') ?? ''
  const expected = `sha256=${createHmac('sha256', locals.runtime.env.EDGECMS_WEBHOOK_SECRET).update(rawBody).digest('hex')}`

  if (signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
    return new Response('Invalid signature', { status: 401 })
  }

  const payload = JSON.parse(rawBody)
  await locals.runtime.env.PUBLIC_CACHE.delete(`edgecms:${payload.data?.after?.slug}`)
  return new Response(JSON.stringify({ ok: true }), {
    headers: { 'content-type': 'application/json' },
  })
}
```

### Plain Fetch Revalidation Handler

```ts
import { createHmac, timingSafeEqual } from 'node:crypto'

export async function handleEdgeCmsWebhook(request: Request, secret: string) {
  const rawBody = await request.text()
  const signature = request.headers.get('x-edgecms-signature') ?? ''
  const expected = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`

  if (signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
    return new Response('Invalid signature', { status: 401 })
  }

  const payload = JSON.parse(rawBody)
  await Promise.all(
    (payload.data?.metadata?.revalidate?.paths ?? []).map((path: string) =>
      fetch(`https://frontend.example.com/internal/revalidate?path=${encodeURIComponent(path)}`, {
        method: 'POST',
      }),
    ),
  )

  return new Response(JSON.stringify({ ok: true }), {
    headers: { 'content-type': 'application/json' },
  })
}
```

Run webhook dry-run before enabling a destination. Dry-run records signature and policy validation without sending an outbound request.

## Verification

- Confirm frontend app reads only public routes.
- Confirm tenant slug is explicit.
- Confirm preview secrets stay server-side.
- Confirm publish triggers frontend refresh.
