# Judge/Skeptic Setup Receipt

Result: blocked_read_only_integrated_by_main
Decision: not_complete
full_outcome_complete: false

Judge produced a read-only JSON receipt and did not write a note. Main thread integrates it as setup evidence.

## Acceptance Gates

- Candidate IDs must be exactly C101-C600.
- Each row needs source, status, title, outcome, likely files, risk, verification, claim hygiene, and memory lesson candidate.
- No Worker starts without Scout evidence and Judge-selected compatible scope.
- Completion requires all 500 rows met, no queued/proposed/blocked rows, direct evidence, docs claim scan, and final audit full_outcome_complete true.

## Overclaim Risks

- npm publication and external installability.
- deployed or staging proof.
- cold-start or p95 performance.
- marketplace or plugin ecosystem maturity.
- Strapi-level GraphQL/RBAC/admin ecosystem parity.
- public plugin route safety.
- untrusted plugin sandboxing.
- AI command execution safety.
- tenant isolation and cache correctness.
- migration and data safety.

## Stop If

Stop if a selected change needs files outside allowed_files, padded candidates, public plugin routes without tenant/auth/cache tests, deployed credentials, npm publish, product decision, repeated verification failure, or unrelated dirty work blocks proof.
