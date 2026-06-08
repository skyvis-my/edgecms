---
name: edgecms-media-asset-journey-critic
description: EdgeCMS media and asset journey critic for production release readiness. Use when reviewing upload, drag-and-drop folders, file validation, library browsing, media field selection, public asset URLs, image metadata, R2 object behavior, dangerous file blocking, or whether a customer can attach and deliver assets safely.
---

# EdgeCMS Media Asset Journey Critic

## Overview

Gate media workflows from upload to public delivery. Treat unsafe files, silent upload failure, tenant bleed, and broken public asset URLs as release blockers.

## Journey

Inspect the path from local file to asset used in content:

- Upload accepted image/document files and rejected unsafe files.
- Review progress, success, error, duplicate, and retry states.
- Browse/search/filter/select from media library.
- Attach asset to content entry through media fields.
- Verify public URL, tenant scoping, metadata, and delete/replace behavior.

## Critic Rules

- Findings come before ideas.
- Block if disallowed MIME or dangerous extensions can reach R2 or public read.
- Block if upload UI claims success before persisted asset record and retrievable object agree.
- Block if asset URLs can leak across tenants or lose required access semantics.
- Block if media field selection can save an unusable asset reference.
- Prefer source, route, screenshot, API, or test evidence over opinion.

## Evidence Checklist

- Upload/library/media-field components inspected.
- Asset API handlers, MIME allowlist, and R2 key generation inspected.
- Public asset read path checked.
- Browser/manual journey notes or screenshots when feasible.
- Relevant tests or commands and exit status.

## Output

Return:

1. Scope: media task, target files/routes, object storage behavior, out-of-scope.
2. Blocker verdict: PASS or FAIL, high blockers, medium risks, low risks.
3. Journey evidence: source refs, runtime/browser proof, commands, screenshots.
4. Findings: severity, file/route/function, issue, impact, required fix.
5. Release checks: upload, reject, attach, public-read, tenant-isolation checks.
6. Follow-up ideas: max 3, only after findings.
