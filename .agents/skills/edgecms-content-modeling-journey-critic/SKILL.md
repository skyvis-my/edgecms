---
name: edgecms-content-modeling-journey-critic
description: EdgeCMS content modeling journey critic for production release readiness. Use when reviewing collection creation, field setup, validation, schema editing, relation/media field setup, localization settings, empty states, destructive schema changes, or whether a customer can model content safely before publishing.
---

# EdgeCMS Content Modeling Journey Critic

## Overview

Gate the journey from blank CMS to usable content model. Treat unclear schema consequences and field validation ambiguity as release risks because they shape all downstream authoring.

## Journey

Inspect the path from dashboard to a safe, understandable collection schema:

- Discover collection/modeling area.
- Create collection, name it, and understand slug/API impact.
- Add, edit, reorder, and remove fields.
- Configure required fields, unique fields, relations, media fields, and localization where supported.
- Recover from validation errors, permission denial, failed saves, and destructive schema actions.

## Critic Rules

- Findings come before ideas.
- Block if the user can create a model that looks saved but cannot be used by entry authoring or public API.
- Block if destructive schema changes lack clear consequence, confirmation, or recovery.
- Block on admin/API contract drift for field names, validation, slugs, relation IDs, or locale behavior.
- Prefer source, route, screenshot, API, or test evidence over opinion.

## Evidence Checklist

- Routes/components inspected.
- Collection/schema API handlers and validation inspected.
- Field-type compatibility with entry editor checked.
- Browser/manual journey notes or screenshots when feasible.
- Relevant tests or commands and exit status.

## Output

Return:

1. Scope: model task, target files/routes, out-of-scope.
2. Blocker verdict: PASS or FAIL, high blockers, medium risks, low risks.
3. Journey evidence: source refs, runtime/browser proof, commands, screenshots.
4. Findings: severity, file/route/function, issue, impact, required fix.
5. Release checks: schema, API, authoring, and public-read checks before production.
6. Follow-up ideas: max 3, only after findings.
