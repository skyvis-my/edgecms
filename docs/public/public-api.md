# Public API Guide

EdgeCMS public delivery exposes published content by tenant and locale without requiring admin implementation knowledge.

## Contract Goals

- Tenant isolation is mandatory.
- Public reads return published content only. No anonymous preview/draft public route is shipped yet.
- Locale selection must be deterministic.
- Cache behavior must be visible to integrators.
- Error shapes should be stable enough for frontend apps.

## Request Shape

Current global public API routes:

```text
/api/public/:collectionSlug
/api/public/:collectionSlug/:entryIdOrSlug
/api/public/singleton/:collectionSlug
/api/public/assets/:assetId/:variant
/api/public/assets/:assetId/:variant/:format
```

Canonical tenant-scoped public API routes:

```text
/api/tenants/:tenantSlug/public/:collectionSlug
/api/tenants/:tenantSlug/public/:collectionSlug/:entryIdOrSlug
/api/tenants/:tenantSlug/public/singleton/:collectionSlug
/api/tenants/:tenantSlug/public/assets/:assetId/:variant
/api/tenants/:tenantSlug/public/assets/:assetId/:variant/:format
```

The Worker normalizes canonical tenant routes to the internal grouped route:

```text
/api/tenants/:tenantSlug/api/public/*
```

Use tenant-scoped routes for frontend adoption docs and smoke checks.

## Query Parameters

Recommended public parameters:

- `locale`: requested locale.
- `page`: pagination page for collection lists.
- `perPage`: pagination size for collection lists.
- `sort`: sort expression for collection lists.
- `filter[status]`: optional status filter. Public routes only accept `published`; draft and other status values are rejected.
- `filter[data.fieldName]`: custom-field filter for collection lists.
- `populate`: relation population for entry reads.
- `depth`: relation population depth for entry reads.

## Response Shape

Public content routes return the public payload directly on success. Error responses currently use simple objects:

```json
{
  "error": "Entry not found"
}
```

Keep frontend code tolerant of direct payloads plus simple error objects until a stable public response envelope is introduced.

Validation errors can include `details`:

```json
{
  "error": "Invalid filter parameters",
  "details": ["Field \"id\" is not filterable."]
}
```

## Cache And Revalidation

Public reads should declare cache behavior through headers or response metadata. Publish actions should invalidate or refresh public caches without blocking the authoring request path.

Successful public content reads set:

```text
Cache-Control: public, max-age=<browser ttl>, stale-while-revalidate=300, stale-if-error=86400
CDN-Cache-Control: public, max-age=<cdn ttl>, stale-while-revalidate=3600, stale-if-error=86400
Cache-Tag: collection:<slug>,locale:<locale>[,entry:<entry id or slug>]
Vary: Accept-Encoding
```

Public misses and validation failures set:

```text
Cache-Control: no-store
CDN-Cache-Control: no-store
```

Use signed webhooks or queue-backed revalidation for external frontend apps. Webhook deliveries include both `x-edgecms-signature` and `x-webhook-signature` using `sha256=<hex digest>` HMAC-SHA256 over the JSON request body. Delivery URLs must pass the destination policy: HTTPS, no embedded credentials, standard port 443, no local/private hosts, and optional `WEBHOOK_ALLOWED_HOSTS` allow-list matching.

Revalidation events should carry frontend-facing paths or cache tags in event metadata:

```json
{
  "event": "entry.published",
  "data": {
    "after": { "id": "entry-1", "slug": "hello-world" },
    "metadata": {
      "syncChannel": "global",
      "revalidate": {
        "paths": ["/blog/hello-world"],
        "tags": ["collection:posts", "entry:entry-1", "locale:en"]
      }
    }
  }
}
```

Dry-run webhook delivery validates tenant scope, destination policy, and HMAC signing, then records a delivery without outbound fetch.

## Preview

Preview must stay server-side. Use an authenticated admin/API flow or signed server-only token to resolve draft content. Do not expose preview secrets to browser bundles, and do not treat public routes as anonymous draft preview routes.

## Verification

Before treating a public route as stable:

- Create draft content through admin/API, publish it, then fetch it through the public API.
- Test tenant A cannot read tenant B content or tenant B cache snapshots.
- Test drafts are hidden from public reads.
- Test locale behavior and locale-scoped cache keys.
- Test `Cache-Control`, `CDN-Cache-Control`, and `Cache-Tag` headers.
- Test public error shape and `no-store` headers on public misses/validation failures.
