# MVP Release Hardening Design

**Date:** 2026-03-12
**Goal:** Bring EdgeCMS to a verifiable MVP release-ready state by restoring a green baseline, closing remaining release-critical gaps, and separating code-complete work from operator-side deployment actions.

## Context

The repository already contains an MVP production release plan in `docs/plans/2026-02-27-mvp-production-release-plan.md`, but the current codebase is not release-ready:

- `bun run check:all` fails in `apps/api`
- `bun run build` fails in `apps/api`
- there are no `v*` release tags
- release readiness must account for both code quality gates and operational release scaffolding

The current blocking failures are grouped into three clusters:

1. AI provider registry typing regressions introduced by failover support
2. RBAC typing inconsistencies across controller, repository, service, and authorization tests
3. Observability strict-mode typing regressions in metrics, tracing, and request metric flushing

## Scope

This release-hardening pass uses three workstreams:

### 1. Baseline Recovery

Restore a green release baseline before adding broader release changes.

- Fix the API type/build regressions in AI provider selection, RBAC typing, and observability
- Add targeted regression tests before each production fix
- Keep fixes minimal and aligned with existing project patterns

### 2. MVP Gap Closure

Audit the existing MVP release plan against the current repository and only implement items that are both unfinished and release-critical.

Priority order:

- deployability and CI coverage
- environment/schema/runtime consistency
- versioning and observability sanity
- clearly unfinished MVP-critical product/runtime behavior

Non-critical polish is out of scope unless it is required to satisfy a release blocker discovered during verification.

### 3. Release Packaging

Make release readiness measurable at the repository level.

- ensure minimum CI/CD workflow coverage exists
- verify deployment documentation and smoke-test steps are accurate
- ensure version and release metadata are coherent
- produce a final GO/NO-GO readiness report with explicit operator-side follow-ups

## Approaches Considered

### Approach A: Stabilize blockers first, then close highest-value MVP gaps

This is the recommended approach.

Pros:

- isolates current breakages before broader changes
- reduces regression risk
- makes later release-gap work easier to verify

Cons:

- requires disciplined sequencing

### Approach B: Parallel feature-and-fix sweep

Pros:

- potentially faster if nothing regresses

Cons:

- higher churn
- harder root-cause analysis when verification fails
- weaker signal from intermediate test results

### Approach C: Release-process only

Pros:

- low implementation churn

Cons:

- does not solve the current broken build/typecheck state
- cannot credibly produce an MVP-ready result

## Recommended Design

Use Approach A.

### Phase A: Recover the Green Baseline

- Write failing tests for each error cluster
- Fix AI provider registry typing without changing provider selection semantics
- Fix RBAC typing by aligning controller context access, repository insert types, and authorization test data with existing role models
- Fix observability strict typing without weakening runtime safety
- rerun targeted checks after each cluster

### Phase B: Close Remaining Release-Critical MVP Gaps

Audit the existing MVP plan and implement only items still missing and still material to release viability. Expected focus areas:

- CI workflows for lint, typecheck, tests, and build
- env-schema/runtime alignment for production variables
- API version metadata and release diagnostics
- any obviously unfinished MVP-critical runtime/editor behavior still present in current code

### Phase C: Release Packaging and Readiness Report

- run full repo verification
- confirm which planned release items are now complete
- identify remaining external prerequisites such as Cloudflare resource provisioning, secrets, and deployment execution
- produce a GO/NO-GO report based on evidence, not assumptions

## Constraints

- No broad refactors while recovering the broken baseline
- No speculative feature work
- No completion claims without fresh verification evidence
- External infrastructure actions will be documented, not simulated

## Testing Strategy

Apply TDD and staged verification:

1. Add or update a failing test for each blocker or release-critical gap
2. Implement the minimal code change to make that test pass
3. Run targeted file or suite verification
4. Run repo-wide verification at the end:
   - `bun run check:all`
   - `bun run build`

If release scaffolding is added, verify file-level correctness locally where practical.

## Exit Criteria

This pass is complete when:

- the codebase builds successfully
- canonical quality gates pass
- release-critical unfinished items are closed or explicitly downgraded with evidence
- remaining actions are only operator-side deployment and infrastructure tasks

## Deliverable

A final readiness report containing:

- GO or NO-GO decision
- verified commands and outcomes
- changes made
- MVP gaps closed
- remaining operator-side actions before production deployment
