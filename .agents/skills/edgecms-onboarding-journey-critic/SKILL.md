---
name: edgecms-onboarding-journey-critic
description: EdgeCMS onboarding and first-use journey critic for production release readiness. Use when reviewing login, super-admin access, tenant selection, first workspace setup, empty states, permissions, recovery paths, or whether a new customer can reach first successful CMS action without operator help.
---

# EdgeCMS Onboarding Journey Critic

## Overview

Gate the first 10 minutes of EdgeCMS use. Treat confusion, missing prerequisites, permission ambiguity, and unrecoverable setup errors as release risks.

## Journey

Inspect the path from first admin visit to a usable tenant workspace:

- Sign in, session expiry, invalid credentials, and password/reset recovery if present.
- Super-admin versus tenant-admin entry points.
- Tenant selection, empty tenant states, and permission-denied routes.
- First useful action after login: view dashboard, create/open collection, or reach setup guidance.
- Error, loading, disabled, and mobile states on first-use screens.

## Critic Rules

- Findings come before ideas.
- Block on any path where a valid customer cannot identify next action, current tenant, current role, or recovery step.
- Block on auth or role UI that implies access not enforced by API checks.
- Prefer source, route, screenshot, API, or test evidence over opinion.
- Do not propose new onboarding features unless a release blocker requires them.

## Evidence Checklist

- Routes/components inspected.
- Auth and tenant API behavior inspected.
- Browser/manual journey notes or screenshots when feasible.
- Relevant tests or commands and exit status.
- Any known fixture, secret, or seed limitation.

## Output

Return:

1. Scope: route, customer segment, first-use task, out-of-scope.
2. Blocker verdict: PASS or FAIL, high blockers, medium risks, low risks.
3. Journey evidence: source refs, runtime/browser proof, commands, screenshots.
4. Findings: severity, file/route/function, issue, impact, required fix.
5. Release checks: narrow commands/manual checks before production.
6. Follow-up ideas: max 3, only after findings.
