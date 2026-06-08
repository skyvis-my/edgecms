# Operations And Security Boundaries

This guide records current local proof boundaries for operations, security, and backup work. It is not deployed proof.

## Smoke Fixtures

Smoke data should include:

- A tenant-scoped public asset fixture with a public asset path.
- A trusted plugin fixture such as `audit-trace`.
- Idempotent seed SQL so repeated local setup does not duplicate tenants, memberships, or collections.

## Admin Readiness Checklists

First-run admin readiness should cover:

- Create or confirm a tenant.
- Create a collection.
- Add an entry.
- Publish the entry.
- Read it through the public API.
- Confirm media upload when the workflow depends on media.

Content modeling empty states should point users to create the first collection or use Developer Export after fields exist. Publish screens should show validation, public-read, and cache/revalidation expectations before operators treat content as live.

The local checklist contract is complete only when tenant selection, collection creation, entry creation, publishing, and tenant-scoped public read are all recorded. UI copy can guide those steps, but it does not prove a deployed onboarding flow.

## Publish Readiness

Publish readiness proof should cover:

- SEO metadata required by the collection or frontend.
- Locale completeness for required localized fields.
- Media references needed by the entry.
- Schedule window expectations for scheduled publishing.

This contract does not claim a full publishing workflow UI or Strapi Releases parity.

## Autosave Conflict Warning

Autosave conflict proof requires both local and remote version numbers. Warn when the remote version is newer than the local optimistic version, and do not overwrite without user confirmation.

## Audit Log Redaction

Audit logs must not expose secrets. Redact at least:

- `password`
- `token`
- `secret`
- `tenantId`
- `tenantSlug`

Do not claim public-safe audit logs unless redaction tests cover the specific surface.

## Rate Limits

Current API rate limit proof lives in `apps/api/src/tests/auth/rate-limit.middleware.test.ts`. Public, admin, and auth limits must stay documented with window and limit values before being treated as stable.

## Media Access

Media access proof is local unless an operator supplies a deployed receipt. Current schema proof covers upload size and MIME policy, public immutable cache headers, and signed private asset policy shape. Do not claim production upload enforcement, Cloudflare Images parity, or a public private-asset route without focused API tests for that surface.

## Security Headers

Security header proof should include Content Security Policy and frame protection. Do not claim production header coverage until API/admin tests verify the headers on the shipped routes.

## Backup And Export

Backup/export proof needs an operator receipt:

- D1 export command and target environment.
- R2 lifecycle or object export plan.
- Date/time and operator.
- Restore or rollback expectation.

Docs-only backup notes do not prove a production backup exists.

## Data Portability

Current portability proof is export, docs, and non-destructive import-preview planning only. Do not claim destructive import apply, migration application, or full data-portability parity until the import path has schema, migration, tenant-isolation, and rollback tests.
