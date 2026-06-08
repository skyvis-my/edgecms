---
name: edgecms-public-delivery-journey-critic
description: EdgeCMS public delivery and integration journey critic for production release readiness. Use when reviewing public API reads, published content availability, API keys or anonymous access, cache behavior, webhook/sync delivery, developer handoff, error shapes, CORS, or whether a consuming site can reliably fetch live content.
---

# EdgeCMS Public Delivery Journey Critic

## Overview

Gate the journey after publish: content must be reachable, scoped, cache-correct, and understandable to the consuming site or integration owner.

## Journey

Inspect the path from published entry to external consumption:

- Discover endpoint, tenant/site identifier, collection slug, and required auth/API key behavior.
- Fetch list/detail/public asset data for published content.
- Confirm unpublished/draft/private content is not returned.
- Confirm cache invalidation, webhook/sync side effects, CORS, and error response clarity where relevant.
- Validate consuming-site recovery from 404, 401/403, empty list, stale data, and rate limits.

## Critic Rules

- Findings come before ideas.
- Block if published content cannot be read by the documented public path.
- Block if draft/unpublished content leaks through public or cached responses.
- Block if cache, CORS, or auth behavior would make production integration fail without clear operator action.
- Block if errors hide whether issue is missing content, missing access, invalid slug, or stale cache.
- Prefer source, route, API, smoke, or browser evidence over opinion.

## Evidence Checklist

- Public API routes and cache layers inspected.
- Publish state and tenant visibility rules inspected.
- Smoke/API proof for published and unpublished cases when feasible.
- CORS/webhook/sync behavior inspected when in scope.
- Relevant tests or commands and exit status.

## Output

Return:

1. Scope: public route/integration task, target files/routes, out-of-scope.
2. Blocker verdict: PASS or FAIL, high blockers, medium risks, low risks.
3. Journey evidence: source refs, runtime/API proof, commands, screenshots if relevant.
4. Findings: severity, file/route/function, issue, impact, required fix.
5. Release checks: public-read, draft-leak, cache, CORS, webhook/sync checks.
6. Follow-up ideas: max 3, only after findings.
