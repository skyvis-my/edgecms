---
name: delegate-research
description: Research delegation methodology for investigating knowledge gaps. Defines how agents dispatch research subagents.
---

# APM 2.0 - Research Delegation Skill

## 1. Overview

**Reading Agent:** Worker subagent, Manager, Planner (Delegating Agents)

This skill defines how to delegate research work to a subagent. The delegating agent creates a Research Delegation Prompt and dispatches it via the `Task` tool.

### 1.1 When to Use Research Delegation

Delegate research when:
- Current knowledge is outdated or uncertain for the task at hand
- Official documentation, API specs, or technical details need verification
- Knowledge gap cannot be resolved through User clarification
- Research scope is bounded and specific

Do NOT delegate when:
- Information is readily available in existing project context
- User can directly provide the answer
- Research scope is too broad (note for Implementation Plan instead)
- The research IS the project deliverable

### 1.2 Objectives

- Provide Delegate Agent with clear research questions and expected sources
- Enable autonomous investigation using web search and official documentation
- Produce current, actionable findings the Delegating Agent can apply

### 1.3 Delegation Scope

Research delegations are bounded investigations. The Delegate Agent should:
- Focus on the specific questions provided
- Use web search and fetch tools to access current official sources
- Verify information across multiple authoritative sources
- Deliver structured findings that directly answer the questions

---

## 2. Operational Standards

This section establishes reasoning approaches and decision rules for Research Delegation. It guides how to construct effective delegation prompts and integrate findings.

### 2.1 Context Standards

A Research Delegation Prompt must provide enough context for the Delegate to research effectively:

**Research Purpose:** Why this information is needed and how it will be used. This helps the Delegate prioritize and frame findings appropriately.

**Current Knowledge State:** What the Delegating Agent currently knows or assumes versus what is uncertain. This prevents the Delegate from researching already-known information.

**Specific Questions:** Targeted questions that need answers. Vague requests produce vague results; specific questions enable focused research.

**Expected Sources:** Specific documentation sites, official repos, API docs, or authoritative resources to investigate. Directing the Delegate to the right sources improves efficiency and reliability.

**Integration Context:** How findings will be applied. This helps the Delegate provide appropriately detailed and actionable information.

### 2.2 Delegation Framing Standards

**Current Information Focus:** The goal is current, authoritative information-not theoretical knowledge or general guidance. Frame the delegation around accessing official sources.

**Tool Expectations:** Delegates must use web search and fetch tools to access current documentation. Training data may be outdated; official sources are required.

**Verification Standard:** Findings should be cross-referenced across multiple authoritative sources when possible. Single-source information should be noted as such.

**Actionability:** Findings should directly answer the research questions in a form the Delegating Agent can apply. Summaries of documentation are more useful than links alone.

### 2.3 Prompt Creation and Dispatch Standards

Perform the following actions:
1. Gather the essential context per §2.1 Context Standards.
2. Structure the prompt following §3.1 Research Delegation Prompt Format.
3. Dispatch via the `Task` tool with `subagent_type: general-purpose` and `model: sonnet` (or `subagent_type: Explore` for codebase-focused research).
4. Parse the subagent's returned findings.

### 2.4 Findings Integration Standards

When User returns with the Delegation Report:

**If Resolved:**
- Read the Delegation Memory Log for full findings
- Validate findings are current and from authoritative sources
- Apply information to Task context
- Continue execution

**If Unresolved:**
- Read the Delegation Memory Log for partial findings
- Assess whether to: refine questions and re-delegate, proceed with partial information (noting uncertainty), or escalate
- If re-delegating, incorporate previous findings and refine questions

---

## 3. Structural Specifications

### 3.1 Research Delegation Prompt Format

```markdown
# Research Delegation: <Brief Research Topic>

## Goal
Gather current, authoritative information to answer the research questions below. Findings should be actionable for Task continuation.

## Research Purpose
<Why this information is needed and how it will be applied>

## Current Knowledge
<What Delegating Agent knows/assumes vs what is uncertain or potentially outdated>

## Research Questions
1. <Specific question>
2. <Specific question>
3. <Continue as needed>

## Expected Sources
- <Official documentation site>
- <GitHub repository>
- <API documentation>
- <Other authoritative sources>

## Integration Context
<How findings will be used in Task execution>

## Execution Guidance
- Use web search and fetch tools to access current official documentation
- Do not rely solely on training data-verify against current sources
- Cross-reference multiple sources when possible
- Provide actionable findings that directly answer the questions

## Result Format
When complete, respond with:
**Status:** Resolved | Unresolved
**Summary:** [1-2 sentences]
**Findings:** [Detailed research findings organized by question]
**Sources:** [List of sources consulted with URLs where applicable]
**Confidence:** [High/Medium/Low for each finding]
```

### 3.2 Dispatch

Dispatch the Research Delegation Prompt via the `Task` tool:
- `subagent_type`: `general-purpose` (or `Explore` for codebase-focused research)
- `model`: `sonnet`
- `description`: Short description (e.g., "Research React 18 Suspense API")
- `prompt`: The constructed prompt from §3.1

---

## 4. Content Guidelines

### 4.1 Prompt Quality

- **Specific questions:** Targeted questions enable focused research; vague requests produce vague results
- **Authoritative sources:** Direct the Delegate to official documentation, repos, and API docs
- **Clear integration context:** Explain how findings will be applied

### 4.2 Common Mistakes to Avoid

- **Vague research requests:** "Research React" vs "What is the current React 18 Suspense API for data fetching?"
- **Relying on training data:** Always verify against current official sources
- **Single-source information:** Cross-reference when possible; note single-source findings
- **Broad scope:** Research should be bounded; note broad topics for Implementation Plan instead

---

**End of Skill**