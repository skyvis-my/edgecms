---
name: edgecms-editorial-publishing-journey-critic
description: EdgeCMS editorial authoring and publishing journey critic for production release readiness. Use when reviewing entry creation, editor validation, autosave/save, draft versus published state, preview, publish/unpublish, version history, bulk actions, localization, or whether a content editor can publish correct content safely.
---

# EdgeCMS Editorial Publishing Journey Critic

## Overview

Gate the core CMS promise: create content, know its state, publish intentionally, and recover from mistakes. Treat draft/live ambiguity as a production blocker.

## Journey

Inspect the path from collection selection to verified published content:

- Create entry from a modeled collection.
- Fill fields, handle validation, save draft, and recover from failed save.
- Understand status, timestamps, locale, version, and author identity.
- Preview or inspect content before publish when available.
- Publish, unpublish, update published content, and verify public read.

## Critic Rules

- Findings come before ideas.
- Block if draft, saved, published, unpublished, locale, or version state can be mistaken.
- Block if validation errors do not identify field and required action.
- Block if publish succeeds in UI but public API cannot read the same content.
- Block if destructive or bulk publish actions lack clear confirmation and result feedback.
- Prefer source, route, screenshot, API, or test evidence over opinion.

## Evidence Checklist

- Entry editor/list routes and components inspected.
- Entry/publish API handlers and tenant auth inspected.
- Public read path checked for published output.
- Browser/manual journey notes or screenshots when feasible.
- Relevant tests or commands and exit status.

## Output

Return:

1. Scope: editor task, content state, target files/routes, out-of-scope.
2. Blocker verdict: PASS or FAIL, high blockers, medium risks, low risks.
3. Journey evidence: source refs, runtime/browser proof, commands, screenshots.
4. Findings: severity, file/route/function, issue, impact, required fix.
5. Release checks: save, publish, unpublish, public-read, and rollback checks.
6. Follow-up ideas: max 3, only after findings.
