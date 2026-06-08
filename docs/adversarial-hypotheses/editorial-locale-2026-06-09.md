# Editorial Locale Hypotheses - 2026-06-09

Surface: T009 C181-C190 editorial workflow and locale/public delivery proof.

## Hypotheses

1. Autosave or restore proof could imply destructive mutation unless tests keep it to request/contract validation.
   - Test evidence: `packages/schemas/src/__tests__/editorial-workflow.test.ts`, `apps/api/src/tests/versioning/versioning.service.test.ts`, `apps/admin/src/features/entries/entry-edit.test.tsx`.
2. Preview token docs could imply anonymous draft access unless proof remains signed/server-only.
   - Test/docs evidence: `packages/schemas/src/__tests__/editorial-workflow.test.ts`, `docs/public/public-api.md`.
3. Locale fallback and cache proof could bleed tenant or locale dimensions unless cache keys and public reads are tested locally.
   - Test evidence: `packages/schemas/src/__tests__/public-delivery.test.ts`, `apps/api/src/tests/public/public.controller.test.ts`, `examples/public-fetch/plain-fetch.test.ts`.

## Result

T009 verification kept proof local and contract-bound. No deployed cache, anonymous draft route, destructive restore, full i18n UI, or Strapi parity claim made.
